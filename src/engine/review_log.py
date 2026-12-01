"""The review log and its replay: the single source of truth for progress.

CLAUDE.md rule 1: every progress number is computed in code from this log.
The log is JSONL, append-only, one ``ReviewEntry``, ``MarkEntry`` or
``ResetEntry`` per line
(``data/review_log.jsonl``, gitignored). ``derive_state`` replays it through
the FSRS engine deterministically (fuzzing off), so the laptop client and,
later, the PWA reach the same memory state from the same lines.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import TypeAdapter, ValidationError

from src.contracts import (
    POSTPONE_STEP,
    CorrectionEntry,
    IssueEntry,
    LogEntry,
    MarkEntry,
    PhraseCard,
    PhraseUnit,
    RequestEntry,
    ResetEntry,
    ReviewEntry,
)
from src.engine.fsrs import FSRSEngine, FSRSRecord

DEFAULT_LOG_PATH = Path("data/review_log.jsonl")
_ENTRY: TypeAdapter[LogEntry] = TypeAdapter(LogEntry)


def parse_entry(line: str) -> LogEntry | None:
    """One log line, or ``None`` for a line that is not an entry (a partial
    write, a hand edit). Skipped, never fatal: the log is the learner's
    history and a corrupt line must not hide the rest."""
    line = line.strip()
    if not line:
        return None
    try:
        entry: LogEntry = _ENTRY.validate_json(line)
        return entry
    except ValidationError:
        return None


def read_entries(path: Path) -> list[LogEntry]:
    if not path.exists():
        return []
    entries = [parse_entry(line) for line in path.read_text(encoding="utf-8").splitlines()]
    return sorted((e for e in entries if e is not None), key=lambda e: (e.ts, e.seq))


def entries_since_reset(entries: Iterable[LogEntry]) -> list[LogEntry]:
    """What still counts: the entries after the last restart. The numbers a
    learner sees come from these, so a restart really does put the day's
    count, the total and the streak back to zero."""
    ordered = sorted(entries, key=lambda e: (e.ts, e.seq))
    for index in range(len(ordered) - 1, -1, -1):
        if isinstance(ordered[index], ResetEntry):
            return ordered[index + 1 :]
    return ordered


#: The verb drill's units (owner, 2026-11-04) share the log under this
#: prefix; see ``entries_for_mode``. ``src/phrases/verb_forms.py`` makes them.
DRILL_PREFIX = "pf:"
#: The adjective drill's (owner, 2026-12-01), from
#: ``src/phrases/adjective_forms.py``.
ADJECTIVE_PREFIX = "kp:"

Mode = Literal["deck", "verbs", "adjectives"]
#: Each drill's prefix; the deck is every unit with none of them.
MODE_PREFIXES: dict[str, str] = {"verbs": DRILL_PREFIX, "adjectives": ADJECTIVE_PREFIX}


def mode_of(unit_id: str) -> Mode:
    for mode, prefix in MODE_PREFIXES.items():
        if unit_id.startswith(prefix):
            return mode  # type: ignore[return-value]
    return "deck"


def entries_for_mode(entries: Iterable[LogEntry], mode: Mode) -> list[LogEntry]:
    """The entries one mode replays. The modes write to one log, synced as
    one, but each schedules on its own: replayed together, a verb review
    would spend the sentence deck's daily budget, count as one of its new
    units and space its cards. A reset carries no unit and belongs to all.
    The page does the same (``entriesForMode`` in ``web/lib/log.js``)."""
    out: list[LogEntry] = []
    for entry in entries:
        unit_id = getattr(entry, "unit_id", None)
        if unit_id is None or mode_of(unit_id) == mode:
            out.append(entry)
    return out


def entry_key(entry: LogEntry) -> tuple[str, str, datetime]:
    """What makes an entry the same entry on two devices. A reset carries no
    unit, so the empty string stands in for one; the JavaScript side builds
    the same key (``web/lib/log.js``)."""
    return (entry.type, getattr(entry, "unit_id", ""), entry.ts)


def merge_entries(*logs: Iterable[LogEntry]) -> list[LogEntry]:
    """Two devices' logs as one: the same review appearing in both (same
    ``unit_id`` and ``ts``) counts once; order is by time, then sequence."""
    seen: set[tuple[str, str, datetime]] = set()
    merged: list[LogEntry] = []
    for log in logs:
        for entry in log:
            key = entry_key(entry)
            if key in seen:
                continue
            seen.add(key)
            merged.append(entry)
    return sorted(merged, key=lambda e: (e.ts, e.seq))


class ReviewLog:
    """Append-only JSONL file. ``now`` is injected so tests control the clock."""

    def __init__(
        self, path: Path = DEFAULT_LOG_PATH, now: Callable[[], datetime] = lambda: datetime.now(UTC)
    ) -> None:
        self.path = path
        self.now = now
        self.entries: list[LogEntry] = read_entries(path)

    @property
    def next_seq(self) -> int:
        return max((e.seq for e in self.entries), default=0) + 1

    def append(self, entry: LogEntry) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as handle:
            handle.write(entry.model_dump_json() + "\n")
        self.entries.append(entry)

    def record_review(
        self,
        *,
        unit_id: str,
        card_id: str,
        rating: str,
        outcome: str,
        answers: list[str],
        expected: list[str],
        elapsed_ms: int,
        deck_version: str,
    ) -> ReviewEntry:
        entry = ReviewEntry(
            seq=self.next_seq,
            ts=self.now(),
            unit_id=unit_id,
            card_id=card_id,
            rating=rating,  # type: ignore[arg-type]
            outcome=outcome,  # type: ignore[arg-type]
            answers=answers,
            expected=expected,
            elapsed_ms=elapsed_ms,
            deck_version=deck_version,
        )
        self.append(entry)
        return entry

    def record_reset(self, *, note: str = "") -> ResetEntry:
        """Start over: everything before this entry stops counting."""
        entry = ResetEntry(seq=self.next_seq, ts=self.now(), note=note)
        self.append(entry)
        return entry

    def record_mark(self, *, unit_id: str, known: bool, source: str) -> MarkEntry:
        entry = MarkEntry(
            seq=self.next_seq,
            ts=self.now(),
            unit_id=unit_id,
            known=known,
            source=source,  # type: ignore[arg-type]
        )
        self.append(entry)
        return entry

    def record_request(
        self,
        *,
        unit_id: str,
        origin: str,
        unit: PhraseUnit | None = None,
        cards: list[PhraseCard] | None = None,
    ) -> RequestEntry:
        entry = RequestEntry(
            seq=self.next_seq,
            ts=self.now(),
            unit_id=unit_id,
            origin=origin,  # type: ignore[arg-type]
            unit=unit,
            cards=cards or [],
        )
        self.append(entry)
        return entry


@dataclass
class LearnerState:
    """What the log says about every unit it mentions."""

    #: FSRS memory state per unit, for units with at least one review.
    records: dict[str, FSRSRecord] = field(default_factory=dict)
    #: Units the learner marked known (the latest mark wins).
    known: set[str] = field(default_factory=set)
    #: Where the latest known-mark came from: "triage", "practice" or "defer"
    #: ("Später": parked as too hard for now, listed apart from the known).
    known_source: dict[str, str] = field(default_factory=dict)
    #: Units the learner has passed judgement on in triage, known or not.
    triaged: set[str] = field(default_factory=set)
    #: How many times "Später" has pushed each unit down the introduction
    #: order. Each press costs it ``POSTPONE_STEP`` places, so pressing twice
    #: moves it a hundred; it is never skipped, only moved.
    postponed: dict[str, int] = field(default_factory=dict)
    #: For each postponed unit, how many units must have been started before
    #: it may be introduced again: the count at the press plus
    #: ``POSTPONE_STEP``. Its learning record is dropped at the press.
    postponed_until: dict[str, int] = field(default_factory=dict)
    #: The card shown last per unit, so the next review rotates.
    last_card: dict[str, str] = field(default_factory=dict)
    #: Ratings per unit in log order, for the stats.
    ratings: dict[str, list[str]] = field(default_factory=dict)
    #: When each unit was first reviewed, so "new today" can be counted.
    first_review: dict[str, datetime] = field(default_factory=dict)
    #: Every review's time, for the statistics.
    review_times: list[datetime] = field(default_factory=list)
    #: Every review's time per unit, so a sitting can count how often one
    #: unit has been asked. Derived from the timestamps already in the log;
    #: no entry type and no field is added for it (CLAUDE.md 8).
    review_times_by_unit: dict[str, list[datetime]] = field(default_factory=dict)
    #: The unit of every review, in log order and parallel to
    #: ``review_times``, so "which units were the last N answered" is a
    #: slice rather than a sort.
    review_order: list[str] = field(default_factory=list)
    #: The times that spend the day's exercise budget. The first retry of a
    #: unit that is mid learning step is left out: finishing a step is not new
    #: work. Every retry after that is back in, so a unit the learner keeps
    #: failing drains the budget and stops new units being introduced
    #: (owner, 2026-09-22).
    budget_review_times: list[datetime] = field(default_factory=list)
    #: Reviews since each unit entered learning or relearning, cleared when it
    #: graduates. Only the exemption above reads it.
    retries_pending: dict[str, int] = field(default_factory=dict)
    #: Failures ("again", after corrections) since each unit last entered
    #: learning; cleared when it is set aside. ``should_set_aside`` reads it.
    fails: dict[str, int] = field(default_factory=dict)
    #: Units whose latest set-aside was the leech rule, not "Später", so the
    #: Einheiten screen can list them as "Schwierig".
    leeches: set[str] = field(default_factory=set)
    #: The unit of the last review, so the scheduler does not repeat it.
    last_unit: str | None = None
    #: Units the learner added from the page, oldest first. They are taught
    #: before the mined pool, the way ``requested_order`` works in the deck,
    #: except that this list is the learner's and lives in the log rather
    #: than in the artifact.
    requested: list[str] = field(default_factory=list)
    #: When each was asked for, so the scheduler can let a few other units
    #: go by first: the learner has just looked the word up, so asking it at
    #: once tests nothing (owner, 2026-10-07).
    requested_at: dict[str, datetime] = field(default_factory=dict)
    #: Units that exist only in the log: a word the reserve does not have.
    added_units: dict[str, PhraseUnit] = field(default_factory=dict)
    #: Cards written for an added unit, when no exported shard holds any.
    added_cards: dict[str, list[PhraseCard]] = field(default_factory=dict)


def derive_state(entries: Iterable[LogEntry], engine: FSRSEngine) -> LearnerState:
    """Replay the log. Deterministic: same entries, same engine parameters,
    same state, on any machine."""
    state = LearnerState()
    entries = list(entries)
    # "Als richtig werten" amends a review that is already in the log, so the
    # corrections are gathered first and the review is replayed with the
    # corrected rating, as if it had been graded that way.
    corrected = {
        (e.unit_id, e.review_ts): e.rating for e in entries if isinstance(e, CorrectionEntry)
    }
    for entry in sorted(entries, key=lambda e: (e.ts, e.seq)):
        if isinstance(entry, CorrectionEntry):
            continue
        if isinstance(entry, ResetEntry):
            state = LearnerState()
            continue
        if isinstance(entry, RequestEntry):
            if entry.unit_id not in state.requested:
                state.requested.append(entry.unit_id)
                state.requested_at[entry.unit_id] = entry.ts
            # Asking for a word brings it back from wherever it was set aside:
            # "Kannte ich schon", "Nicht mehr lernen", "Später". Until
            # 2026-10-24 the page offered "Als Nächstes lernen" for such a
            # word, wrote the request, and the scheduler skipped it, so the
            # button did nothing. A mark made after the request still wins.
            state.known.discard(entry.unit_id)
            state.known_source.pop(entry.unit_id, None)
            state.postponed_until.pop(entry.unit_id, None)
            state.leeches.discard(entry.unit_id)
            if entry.unit is not None:
                state.added_units[entry.unit_id] = entry.unit
            if entry.cards:
                state.added_cards[entry.unit_id] = list(entry.cards)
            continue
        if isinstance(entry, IssueEntry):
            # A report about a card, not a fact about the learner: it is
            # carried by the log so it reaches the laptop, and changes
            # nothing that is replayed.
            continue
        if isinstance(entry, MarkEntry):
            state.triaged.add(entry.unit_id)
            set_aside = entry.source in ("postpone", "leech")
            if set_aside:
                # "Später" takes the unit OUT of learning: its record goes,
                # so it is no longer due, pending or "lernend", and it can
                # only come back as a new unit once POSTPONE_STEP more units
                # have been started. Until 2026-10-22 the record was kept
                # and the unit merely hidden for twenty hours, after which it
                # returned as a learning card, which is what the owner had
                # asked it not to do. The leech rule sets a unit aside the
                # same way (2026-11-22); only "Später" counts as a press.
                if entry.source == "postpone":
                    state.postponed[entry.unit_id] = state.postponed.get(entry.unit_id, 0) + 1
                    state.leeches.discard(entry.unit_id)
                else:
                    state.leeches.add(entry.unit_id)
                state.postponed_until[entry.unit_id] = len(state.first_review) + POSTPONE_STEP
                state.records.pop(entry.unit_id, None)
                state.retries_pending.pop(entry.unit_id, None)
                state.fails.pop(entry.unit_id, None)
            if entry.known:
                state.known.add(entry.unit_id)
                state.known_source[entry.unit_id] = entry.source
                state.leeches.discard(entry.unit_id)
            else:
                state.known.discard(entry.unit_id)
                state.known_source.pop(entry.unit_id, None)
                # "Wieder lernen" brings a unit back from wherever it was set
                # aside, a postponement included; until 2026-10-22 it cleared
                # only the known flag, so a postponed unit could not be
                # brought back early.
                if not set_aside:
                    state.postponed_until.pop(entry.unit_id, None)
                    state.leeches.discard(entry.unit_id)
            continue
        until = state.postponed_until.get(entry.unit_id)
        if until is not None and len(state.first_review) < until:
            # The unit is postponed and its fifty units have not gone by, so
            # the scheduler would never have shown it: this review can only
            # come from a build before 2026-10-22, which still did. It was
            # real work and counts as such, but it does not put the unit
            # back into learning, because the learner had asked for it out.
            state.review_times.append(entry.ts)
            state.review_times_by_unit.setdefault(entry.unit_id, []).append(entry.ts)
            state.review_order.append(entry.unit_id)
            state.budget_review_times.append(entry.ts)
            state.last_unit = entry.unit_id
            continue
        rating = corrected.get((entry.unit_id, entry.ts), entry.rating)
        before = state.records.get(entry.unit_id)
        record = before or FSRSRecord(card_id=entry.unit_id, due=entry.ts)
        state.records[entry.unit_id] = engine.schedule_review(record, rating, now=entry.ts)
        state.last_card[entry.unit_id] = entry.card_id
        state.ratings.setdefault(entry.unit_id, []).append(rating)
        if rating == "again":
            state.fails[entry.unit_id] = state.fails.get(entry.unit_id, 0) + 1
        state.first_review.setdefault(entry.unit_id, entry.ts)
        state.review_times.append(entry.ts)
        state.review_times_by_unit.setdefault(entry.unit_id, []).append(entry.ts)
        state.review_order.append(entry.unit_id)
        if _spends_budget(state, entry.unit_id, before):
            state.budget_review_times.append(entry.ts)
        if state.records[entry.unit_id].state == "review":
            state.retries_pending.pop(entry.unit_id, None)
        state.last_unit = entry.unit_id
    return state


def _spends_budget(state: LearnerState, unit_id: str, before: FSRSRecord | None) -> bool:
    """Whether this review counts against the day's budget.

    A unit's first review and the one that lapses it both count: that is new
    work. The first retry while it is mid step does not, because the learner
    is finishing what they started and the budget should not strand them.
    Every retry after that counts again, so failing the same unit over and
    over drains the budget instead of introducing more units on top of it.
    """
    if before is None or before.state == "review":
        state.retries_pending[unit_id] = 0
        return True
    retries = state.retries_pending.get(unit_id, 0)
    state.retries_pending[unit_id] = retries + 1
    return retries > 0

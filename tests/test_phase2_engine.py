"""Phase 2: the review log, grading, the scheduler and the terminal client."""

from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from src.cli.train import Client
from src.contracts import (
    LEECH_FAILS,
    POSTPONE_STEP,
    CorrectionEntry,
    DeckManifest,
    GapSpan,
    IssueEntry,
    MarkEntry,
    PhraseCard,
    PhraseUnit,
    ResetEntry,
    ReviewEntry,
)
from src.engine.fsrs import FSRSEngine
from src.engine.grading import (
    grade_card,
    is_inflection_of,
    is_verb_form_of,
    render_marked,
    render_with_gaps,
)
from src.engine.review_log import (
    LearnerState,
    ReviewLog,
    derive_state,
    entry_key,
    merge_entries,
    read_entries,
)
from src.engine.session import (
    Deck,
    Settings,
    asks_this_session,
    budget_left,
    budget_spent_today,
    draw_weights,
    due_units,
    eligible_pending_units,
    introduction_order,
    is_postponed,
    new_unit_turn,
    next_unit,
    pending_to_finish,
    pick_card,
    recently_shown,
    requested_to_introduce,
    reviews_today,
    session_start,
    should_set_aside,
    showable_cards,
    stability_band,
    units_by_stage,
)
from src.engine.stats import compute_stats

T0 = datetime(2026, 9, 10, 8, 0, tzinfo=UTC)


def _unit(unit_id: str, rank: int, display: str, *, trivial: bool = False) -> PhraseUnit:
    kind = unit_id.split(":")[0]
    return PhraseUnit(
        unit_id=unit_id,
        kind={"vp": "verb_prep", "cn": "connector", "sv": "separable_verb"}[kind],  # type: ignore[arg-type]
        lemma_key=display.lower(),
        parts=display.split(),
        display_de=display,
        case="Akk" if kind == "vp" else None,
        cefr="A1",
        gloss_en=None,
        sentence_count=10,
        count_by_source={"tatoeba": 10},
        per_million=1.0,
        rank=rank,
        trivial=trivial,
        trivial_reason=None,
        source="mined",
        card_count=1,
        glossed_card_count=1,
    )


def _card(card_id: str, unit_id: str, text: str, answers: list[str], **extra: object) -> PhraseCard:
    gaps = []
    pos = 0
    for i, a in enumerate(answers):
        start = text.index(a, pos)
        gaps.append(GapSpan(start=start, end=start + len(a), answer=a, token_index=i))
        pos = start + len(a)
    fields: dict[str, object] = {
        "card_id": card_id,
        "unit_id": unit_id,
        "kind": "verb_prep" if unit_id.startswith("vp") else "connector",
        "sentence_de": text,
        "gloss_en": "gloss",
        "gloss_source": "azure",
        "gaps": gaps,
        "answers": answers,
        "form_key": "Fin",
        "corpus_source": "tatoeba",
        "corpus_line_id": card_id,
        "needs_context": False,
    }
    fields.update(extra)
    return PhraseCard.model_validate(fields)


def _deck() -> Deck:
    units = [
        _unit("vp:warten_auf", 1, "warten auf"),
        _unit("cn:und", 2, "und", trivial=True),
        _unit("cn:trotzdem", 3, "Trotzdem"),
        _unit("sv:aufstehen", 4, "aufstehen"),
    ]
    cards = {
        "vp:warten_auf": [
            _card("w10000000000", "vp:warten_auf", "Er wartet auf den Bus.", ["wartet", "auf"]),
            _card("w20000000000", "vp:warten_auf", "Wir warten auf dich.", ["warten", "auf"]),
        ],
        "cn:und": [_card("u10000000000", "cn:und", "Tom und Maria.", ["und"])],
        "cn:trotzdem": [
            _card(
                "t10000000000", "cn:trotzdem", "Trotzdem kam sie.", ["Trotzdem"], needs_context=True
            ),
            _card(
                "t20000000000",
                "cn:trotzdem",
                "Trotzdem ging er.",
                ["Trotzdem"],
                needs_context=True,
                context_de="Es regnete.",
                context_en="It rained.",
                context_source="gemini",
            ),
        ],
        "sv:aufstehen": [
            _card(
                "a10000000000",
                "sv:aufstehen",
                "Er steht früh auf.",
                ["steht", "auf"],
                gloss_en=None,
                gloss_source=None,
            )
        ],
    }
    manifest = DeckManifest(
        deck_version="test",
        built_at=T0,
        corpus={},
        unit_count=len(units),
        card_count=6,
        glossed_card_count=5,
        trivial_count=1,
        contexts_generated=1,
        kinds={},
        units_file="units.json",
        shards=[],
    )
    return Deck(manifest=manifest, units=units, cards_by_unit=cards)


# -- grading -------------------------------------------------------------------


def test_entries_for_mode_verb_drill_reviews_stay_out_of_the_deck() -> None:
    """The verb drill writes to the same log under "pf:" ids. Replayed
    together, its reviews would spend the sentence deck's daily budget, count
    as its new units and space its cards (owner, 2026-11-04)."""
    from src.engine.review_log import entries_for_mode

    t = datetime(2026, 11, 5, 8, tzinfo=UTC)

    def review(seq: int, unit_id: str) -> ReviewEntry:
        return ReviewEntry(
            seq=seq, ts=t + timedelta(minutes=seq), unit_id=unit_id, card_id="c" * 12,
            rating="good", outcome="exact", answers=["x"], expected=["x"], elapsed_ms=1,
            deck_version="v",
        )  # fmt: skip

    reset = ResetEntry(seq=9, ts=t)
    entries = [reset, review(1, "vb:gehen"), review(2, "pf:gehen"), review(3, "nn:haus")]
    deck = entries_for_mode(entries, "deck")
    verbs = entries_for_mode(entries, "verbs")
    assert [getattr(e, "unit_id", "") for e in deck] == ["", "vb:gehen", "nn:haus"]
    assert [getattr(e, "unit_id", "") for e in verbs] == ["", "pf:gehen"]
    state = derive_state(deck, FSRSEngine())
    assert "pf:gehen" not in state.records and len(state.review_times) == 2


def test_fsrs_engine_new_unit_right_twice_returns_in_five_days() -> None:
    """Fitted to the owner's log on 2026-11-04. With the library defaults a
    new unit answered right twice came back after 11 days, predicted at
    95% recall, and he recalled 66% of those; at the second to fourth
    review of a unit he recalled 63-74% where 83-90% was predicted."""
    from src.engine.fsrs import FSRSRecord

    engine = FSRSEngine()
    t = datetime(2026, 11, 5, 8, tzinfo=UTC)
    record = engine.schedule_review(FSRSRecord(card_id="u", due=t), "good", now=t)
    record = engine.schedule_review(record, "good", now=record.due)
    assert record.state == "review"
    assert record.last_review is not None
    assert round((record.due - record.last_review).total_seconds() / 86400) == 5


def test_grade_card_maps_outcomes_to_ratings() -> None:
    card = _card("w10000000000", "vp:warten_auf", "Er wartet auf den Bus.", ["wartet", "auf"])
    assert grade_card(card, ["wartet", "auf"]).rating == "good"
    assert grade_card(card, ["wartet", "auf"]).outcome == "exact"
    assert grade_card(card, ["wertet", "auf"]).rating == "hard"
    # A VERB in the wrong person or tense. From 2026-10-06 it passed as
    # "inflection"; on 2026-10-22 the owner called that too loose and asked
    # for "Als richtig werten" instead, so it failed as a near miss. Changed
    # back on 2026-11-08 at his request: in four days he pressed the button
    # 25 times, 18 of them for a verb form. It passes as "hard" again.
    assert grade_card(card, ["warte", "auf"]).outcome == "inflection"
    assert grade_card(card, ["warte", "auf"]).rating == "hard"
    assert not grade_card(card, ["warte", "auf"]).near_miss
    # A different word is still "again" and is NOT a near miss, which is what
    # keeps the button from turning a guess into a pass.
    assert grade_card(card, ["suchen", "auf"]).outcome == "wrong"
    assert grade_card(card, ["suchen", "auf"]).rating == "again"
    assert not grade_card(card, ["suchen", "auf"]).near_miss
    assert grade_card(card, [None, "auf"]).outcome == "revealed"
    assert not grade_card(card, [None, "auf"]).near_miss
    assert grade_card(card, ["Wartet", "auf"]).outcome == "case"
    assert grade_card(card, ["Wartet", "auf"]).near_miss
    with pytest.raises(ValueError):
        grade_card(card, ["wartet"])


def test_declension_still_passes_and_now_sees_an_umlaut_plural() -> None:
    """A noun or adjective ending stays an automatic "hard" (owner,
    2026-10-06); 2026-10-22 adds the umlauted plural it used to miss, while
    two words that differ ONLY by an umlaut stay two different words."""
    hand = _card("h10000000000", "nn:hand", "Er hat zwei Hände.", ["Hände"], form_key="Acc|Plur")
    assert grade_card(hand, ["Hand"]).outcome == "inflection"
    assert grade_card(hand, ["Hand"]).rating == "hard"
    assert is_inflection_of("Hände", "Hand") and is_inflection_of("Häuser", "Haus")
    assert not is_inflection_of("schon", "schön")
    assert not is_inflection_of("hatte", "hätte")


def test_verb_forms_the_owner_named_are_near_misses() -> None:
    """ "I miss the zu, or realise the sentence is in Perfekt" (2026-10-22)."""
    assert is_verb_form_of("macht", "gemacht")  # Präsens for the Perfekt participle
    assert is_verb_form_of("aufgemacht", "aufmachen")
    assert is_verb_form_of("anrufen", "anzurufen")  # the missed zu
    assert is_verb_form_of("wartet", "warten")
    assert not is_verb_form_of("suchen", "warten")
    zu = _card(
        "z10000000000",
        "vb:versuchen",
        "Er versucht zu schlafen.",
        ["zu", "schlafen"],
        form_key="Inf",
    )
    assert grade_card(zu, ["", "schlafen"]).near_miss


def _words_unit(unit_id: str, display: str, kind: str) -> PhraseUnit:
    return _unit("cn:x", 1, display).model_copy(update={"unit_id": unit_id, "kind": kind})


def test_a_typo_that_spells_another_deck_word_is_not_a_typo() -> None:
    """2026-11-08: 22 typo passes since 10-07 were another word ("bieten" for
    "bitten" six times, "Absage" for "Ansage"). They fail as a near miss now,
    so the learner can still count a real slip. The same verb in another
    form, a missed umlaut and the bare verb of a split separable verb stay
    typos."""
    from src.engine.grading import deck_words, unit_words

    units = [
        _words_unit("vb:bitten", "bitten", "verb"),
        _words_unit("vb:bieten", "bieten", "verb"),
        _words_unit("nn:ansage", "Ansage", "noun"),
        _words_unit("nn:absage", "Absage", "noun"),
        _words_unit("sv:ausgeben", "ausgeben", "separable_verb"),
        _words_unit("sv:aufgeben", "aufgeben", "separable_verb"),
        _words_unit("vb:entscheiden", "entscheiden", "verb"),
        _words_unit("aj:entschieden", "entschieden", "adjective"),
        _words_unit("sv:ansehen", "ansehen", "separable_verb"),
        _words_unit("sv:aussehen", "aussehen", "separable_verb"),
    ]
    cards = {
        "vb:bieten": [_card("b10000000000", "vb:bieten", "Wir bieten Platz.", ["bieten"])],
        "aj:entschieden": [_card("e10000000000", "aj:entschieden", "Er ist es.", ["es"])],
        "vb:entscheiden": [_card("e20000000000", "vb:entscheiden", "Wir haben entschieden.",
                                 ["entschieden"])],
        "sv:aussehen": [_card("s10000000000", "sv:aussehen", "Ihr seht gut aus.", ["seht", "aus"])],
    }  # fmt: skip
    index = deck_words(units, cards)

    def grade(unit_id: str, text: str, answer: str, typed: str, form_key: str = "Fin") -> str:
        unit = next(u for u in units if u.unit_id == unit_id)
        card = _card("t10000000000", unit_id, text, [answer], form_key=form_key)
        return grade_card(card, [typed], words=unit_words(unit, [card], index)).outcome

    assert grade("vb:bitten", "Ich werde ihn bitten.", "bitten", "bieten") == "wrong"
    assert grade("nn:ansage", "Eine klare Ansage.", "Ansage", "Absage", "Acc") == "wrong"
    assert grade("sv:ausgeben", "Was wir ausgeben.", "ausgeben", "aufgeben") == "wrong"
    assert grade("vb:entscheiden", "Wir entscheiden.", "entscheiden", "entschieden") == "typo"
    assert grade("sv:ansehen", "Er sieht es an.", "sieht", "seht") == "typo"
    # without the deck's words the grader is as it was
    card = _card("t10000000000", "vb:bitten", "Ich werde ihn bitten.", ["bitten"])
    assert grade_card(card, ["bieten"]).outcome == "typo"
    failed = grade_card(card, ["bieten"], words=unit_words(units[0], [card], index))
    assert failed.rating == "again" and failed.near_miss


def test_the_units_own_verb_in_a_changed_stem_is_its_form() -> None:
    """ "zugeben" for "zugibt" (report of 2026-11-05): the stem changes, so
    no ending rule sees it, but it is the unit's own infinitive."""
    from src.engine.grading import unit_words

    unit = _words_unit("sv:zugeben", "zugeben", "separable_verb")
    card = _card("z10000000000", "sv:zugeben", "Mehr als sie zugibt.", ["zugibt"])
    words = unit_words(unit, [card], {})
    assert grade_card(card, ["zugeben"], words=words).rating == "hard"
    assert grade_card(card, ["zugeben"]).rating == "again", "the card alone cannot see it"
    assert grade_card(card, ["zahlen"], words=words).rating == "again"


def test_grade_card_nis_plural_and_a_slipped_letter_in_the_ending() -> None:
    """The owner's reports of 2026-10-30. "Kenntnisse" for "Kenntnis" is the
    same noun in the plural, which passes as an ending slip like every other
    declension, but the -nis plural doubles its s and was not known.
    "vertraure" for "vertraue" is one letter slipped inside the ending,
    where the typo grader does not look: it fails, and the learner may
    count it."""
    kenntnis = _card(
        "k10000000000", "nn:kenntnis", "Der Rat nahm dies zur Kenntnis.", ["Kenntnis"],
        form_key="Dat|Sing",
    )  # fmt: skip
    grade = grade_card(kenntnis, ["Kenntnisse"])
    assert grade.rating == "hard" and grade.gaps[0].outcome == "inflection"
    vertrauen = _card(
        "v10000000000", "vb:vertrauen", "Du bist die Person, der ich vertraue.", ["vertraue"],
        form_key="Fin|Pres|1|Sing",
    )  # fmt: skip
    assert grade_card(vertrauen, ["vertraure"]).rating == "again"
    assert grade_card(vertrauen, ["vertraure"]).near_miss
    assert not grade_card(vertrauen, ["glaube"]).near_miss


def test_grade_card_fused_preposition_passes_and_sharp_s_is_a_near_miss() -> None:
    """The owner's three reports of 2026-10-23/24, each "no consider this
    right button": "zum" for "zu", "vom" for "von", "Nachweiß" for
    "Nachweis". A fused article failed as a near miss until 2026-11-16; he
    then counted it with the button every time (4 of 4 that week) and asked
    for it to pass, so it passes as "hard", like a verb form. An s the wrong
    shape still fails as a near miss."""
    fuehren = _card(
        "f10000000000",
        "vp:fuehren_zu",
        "Ich versuche alles, aber es führt zu nichts.",
        ["führt", "zu"],
        form_key="Fin|Pres|3|Sing",
    )
    assert grade_card(fuehren, ["führt", "zum"]).rating == "hard"
    assert grade_card(fuehren, ["führt", "zum"]).outcome == "inflection"
    erzaehlen = _card(
        "e10000000000",
        "vp:erzaehlen_von",
        "Ich begann, von unseren Abenteuern zu erzählen.",
        ["von", "erzählen"],
        form_key="Inf",
    )
    assert grade_card(erzaehlen, ["vom", "erzählen"]).rating == "hard"
    nachweis = _card(
        "n10000000000",
        "nn:nachweis",
        "Alle erhalten unter Nachweis ihres Wohnsitzes einen Rabatt.",
        ["Nachweis"],
        form_key="Dat|Sing",
    )
    assert grade_card(nachweis, ["Nachweiß"]).rating == "again"
    assert grade_card(nachweis, ["Nachweiß"]).near_miss
    # A different preposition is a different word, not a near miss.
    assert not grade_card(fuehren, ["führt", "von"]).near_miss
    assert not grade_card(erzaehlen, ["über", "erzählen"]).near_miss


def test_sentence_initial_gap_accepts_lower_case_and_umlaut_transliteration() -> None:
    card = _card("t10000000000", "cn:trotzdem", "Trotzdem kam sie.", ["Trotzdem"])
    assert grade_card(card, ["trotzdem"]).rating == "good"
    hoert = _card("h10000000000", "vp:hoeren_auf", "Er hört auf dich.", ["hört", "auf"])
    assert grade_card(hoert, ["hoert", "auf"]).outcome == "translit"


def test_render_gaps_and_marks() -> None:
    card = _card("w10000000000", "vp:warten_auf", "Er wartet auf den Bus.", ["wartet", "auf"])
    assert render_with_gaps(card) == "Er ___ ___ den Bus."
    assert render_marked(card) == "Er [wartet] [auf] den Bus."


# -- review log ----------------------------------------------------------------


def test_review_log_appends_and_replays_deterministically(tmp_path: Path) -> None:
    clock = [T0]
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: clock[0])
    log.record_review(
        unit_id="vp:warten_auf",
        card_id="w10000000000",
        rating="good",
        outcome="exact",
        answers=["wartet", "auf"],
        expected=["wartet", "auf"],
        elapsed_ms=1200,
        deck_version="t",
    )
    clock[0] = T0 + timedelta(days=1)
    log.record_review(
        unit_id="vp:warten_auf",
        card_id="w20000000000",
        rating="again",
        outcome="wrong",
        answers=["x", "auf"],
        expected=["warten", "auf"],
        elapsed_ms=900,
        deck_version="t",
    )
    log.record_mark(unit_id="cn:trotzdem", known=True, source="triage")
    reread = read_entries(tmp_path / "log.jsonl")
    assert [e.seq for e in reread] == [1, 2, 3]
    engine = FSRSEngine()
    a = derive_state(reread, engine)
    b = derive_state(read_entries(tmp_path / "log.jsonl"), engine)
    assert a.records == b.records
    assert a.records["vp:warten_auf"].lapses == 1 and a.records["vp:warten_auf"].reps == 2
    assert a.known == {"cn:trotzdem"} and a.triaged == {"cn:trotzdem"}
    assert a.last_card["vp:warten_auf"] == "w20000000000"


def test_corrupt_lines_are_skipped_and_merge_dedupes(tmp_path: Path) -> None:
    path = tmp_path / "log.jsonl"
    entry = MarkEntry(seq=1, ts=T0, unit_id="cn:und", known=True, source="triage")
    path.write_text(entry.model_dump_json() + "\n{broken\n\n", encoding="utf-8")
    entries = read_entries(path)
    assert len(entries) == 1
    other = [
        MarkEntry(seq=1, ts=T0, unit_id="cn:und", known=True, source="triage"),
        MarkEntry(
            seq=2, ts=T0 + timedelta(hours=1), unit_id="cn:und", known=False, source="practice"
        ),
    ]
    merged = merge_entries(entries, other)
    assert [e.seq for e in merged] == [1, 2]
    assert derive_state(merged, FSRSEngine()).known == set()


# -- session -------------------------------------------------------------------


def test_showable_cards_need_a_gloss_and_prefer_context() -> None:
    deck = _deck()
    assert showable_cards(deck.cards_by_unit["sv:aufstehen"]) == []
    assert [c.card_id for c in showable_cards(deck.cards_by_unit["cn:trotzdem"])] == [
        "t20000000000"
    ]


def test_next_unit_prefers_due_then_new_in_rank_order_and_skips_trivial_and_known() -> None:
    deck = _deck()
    engine = FSRSEngine()
    settings = Settings(cards_per_day=40)
    empty = derive_state([], engine)
    assert next_unit(deck, empty, engine, settings, T0).unit_id == "vp:warten_auf"
    entries = [
        ReviewEntry(
            seq=1,
            ts=T0,
            unit_id="vp:warten_auf",
            card_id="w10000000000",
            rating="good",
            outcome="exact",
            answers=["wartet", "auf"],
            expected=["wartet", "auf"],
            elapsed_ms=1,
            deck_version="t",
        ),
        MarkEntry(seq=2, ts=T0, unit_id="cn:trotzdem", known=True, source="triage"),
    ]
    state = derive_state(entries, engine)
    # a minute later: trotzdem is known, und trivial, aufstehen unglossed, and
    # one "good" graduates the unit past its single learning step, so it is
    # due tomorrow, not within the learn-ahead window
    soon = T0 + timedelta(minutes=1)
    assert state.records["vp:warten_auf"].state == "review"
    assert next_unit(deck, state, engine, settings, soon) is None
    later = state.records["vp:warten_auf"].due + timedelta(minutes=1)
    assert next_unit(deck, state, engine, settings, later).unit_id == "vp:warten_auf"


def test_budget_and_over_limit_and_no_back_to_back_unit() -> None:
    deck = _deck()
    engine = FSRSEngine()
    tight = Settings(cards_per_day=1)
    entries = [
        ReviewEntry(
            seq=1,
            ts=T0,
            unit_id="vp:warten_auf",
            card_id="w10000000000",
            rating="again",
            outcome="wrong",
            answers=["x", "auf"],
            expected=["wartet", "auf"],
            elapsed_ms=1,
            deck_version="t",
        ),
    ]
    state = derive_state(entries, engine)
    # The budget is spent (1 of 1) and warten is mid step. Until 2026-09-22
    # this asserted that nothing was offered until the ten-minute due time
    # passed, which is the defect: the session stopped and the step never
    # finished. The unit now comes back, because there is nothing else to
    # interleave with and finishing a step is not new work.
    soon = T0 + timedelta(minutes=1)
    assert next_unit(deck, state, engine, tight, soon).unit_id == "vp:warten_auf"
    assert soon < state.records["vp:warten_auf"].due
    # a new unit still waits for the budget, and is offered over the limit
    assert next_unit(deck, state, engine, tight, soon, over_limit=True).unit_id == "cn:trotzdem"
    later = state.records["vp:warten_auf"].due + timedelta(minutes=1)
    assert next_unit(deck, state, engine, tight, later).unit_id == "vp:warten_auf"


def test_a_pending_unit_yields_to_other_work_until_its_spacing_is_met() -> None:
    """With other units to show, the one just failed waits for them rather
    than looping: the loop is only the last resort (owner, 2026-09-22)."""
    deck = _deck()
    engine = FSRSEngine()
    roomy = Settings(cards_per_day=40, relearn_spacing=3)
    entries = [_review(1, T0, "vp:warten_auf", "again")]
    state = derive_state(entries, engine)
    soon = T0 + timedelta(seconds=30)
    # a new unit comes first: warten has had no other reviews to space it
    assert next_unit(deck, state, engine, roomy, soon).unit_id == "cn:trotzdem"

    for i, unit_id in enumerate(("cn:trotzdem", "sv:aufstehen", "cn:trotzdem"), start=2):
        entries.append(_review(i, T0 + timedelta(seconds=i * 10), unit_id, "good"))
    state = derive_state(entries, engine)
    spaced = T0 + timedelta(minutes=1)
    assert next_unit(deck, state, engine, roomy, spaced).unit_id == "vp:warten_auf"
    assert spaced < state.records["vp:warten_auf"].due


def test_pick_card_rotates_and_never_repeats_the_last_one() -> None:
    deck = _deck()
    engine = FSRSEngine()
    state = derive_state([], engine)
    unit = deck.by_id["vp:warten_auf"]
    first = pick_card(deck, unit, state)
    assert first is not None and first.card_id == "w10000000000"
    state.last_card["vp:warten_auf"] = "w10000000000"
    second = pick_card(deck, unit, state)
    assert second is not None and second.card_id == "w20000000000"
    assert pick_card(deck, unit, state, choose=lambda n: 0).card_id == "w20000000000"


# -- client --------------------------------------------------------------------


def _client(tmp_path: Path, answers: list[str], out: list[str]) -> Client:
    queue = list(answers)
    clock = [T0]

    def read(prompt: str) -> str | None:
        out.append(prompt)
        return queue.pop(0) if queue else None

    ticks = iter(range(0, 10_000))
    return Client(
        _deck(),
        ReviewLog(tmp_path / "log.jsonl", now=lambda: clock[0]),
        read=read,
        write=out.append,
        now=lambda: clock[0],
        clock=lambda: float(next(ticks)),
    )


def test_triage_records_marks_and_undo(tmp_path: Path) -> None:
    out: list[str] = []
    client = _client(tmp_path, ["1", "u", "2", "1", "q"], out)
    assert client.triage(batch=50) == 0
    state = client.state()
    assert state.known == {"cn:trotzdem"}
    assert state.triaged == {"vp:warten_auf", "cn:trotzdem"}
    assert "[1] warten auf +Akk" in out[1]


def test_practice_grades_and_logs_then_stats_reflect_it(tmp_path: Path) -> None:
    out: list[str] = []
    client = _client(tmp_path, ["wartet", "auf", "q"], out)
    assert client.practice(limit=5) == 0
    entries = client.log.entries
    reviews = [e for e in entries if isinstance(e, ReviewEntry)]
    assert (
        len(reviews) == 1 and reviews[0].rating == "good" and reviews[0].card_id == "w10000000000"
    )
    text = "".join(out)
    assert "Er ___ ___ den Bus." in text and "Richtig." in text and "warten auf +Akk" in text
    out.clear()
    assert client.stats() == 0
    joined = "".join(out)
    assert "jung 1" in joined and "gesamt 1" in joined and "Serie 1" in joined


def test_known_button_marks_the_unit_and_moves_on(tmp_path: Path) -> None:
    out: list[str] = []
    client = _client(tmp_path, ["!", "q"], out)
    client.practice(limit=3)
    assert client.state().known == {"vp:warten_auf"}


def test_stats_counts_bands_and_retention() -> None:
    deck = _deck()
    engine = FSRSEngine()
    entries = [
        ReviewEntry(
            seq=1,
            ts=T0 - timedelta(days=1),
            unit_id="vp:warten_auf",
            card_id="w10000000000",
            rating="again",
            outcome="wrong",
            answers=["x", "auf"],
            expected=["wartet", "auf"],
            elapsed_ms=1,
            deck_version="t",
        ),
        ReviewEntry(
            seq=2,
            ts=T0,
            unit_id="vp:warten_auf",
            card_id="w20000000000",
            rating="good",
            outcome="exact",
            answers=["warten", "auf"],
            expected=["warten", "auf"],
            elapsed_ms=1,
            deck_version="t",
        ),
    ]
    state = derive_state(entries, engine)
    s = compute_stats(deck, state, list(entries), engine, T0)
    assert s.reviews_total == 2 and s.reviews_today == 1 and s.streak_days == 2
    assert s.retention_30d == 0.5
    assert s.coverage[1] == (1, 4)
    assert s.new_remaining == 1  # trotzdem (und trivial, aufstehen unglossed)


def test_merge_appends_only_the_other_devices_new_entries(tmp_path: Path) -> None:
    out: list[str] = []
    client = _client(tmp_path, [], out)
    client.log.record_mark(unit_id="cn:und", known=True, source="triage")
    other = tmp_path / "phone.jsonl"
    phone = ReviewLog(other, now=lambda: T0 + timedelta(hours=2))
    phone.record_mark(unit_id="cn:und", known=True, source="triage")  # different time: kept
    phone.record_review(
        unit_id="vp:warten_auf",
        card_id="w10000000000",
        rating="good",
        outcome="exact",
        answers=["wartet", "auf"],
        expected=["wartet", "auf"],
        elapsed_ms=5,
        deck_version="t",
    )
    assert client.merge(other) == 0
    assert client.merge(other) == 0  # idempotent
    assert [e.seq for e in client.log.entries] == [1, 2, 3]
    assert "2 Einträge" in out[0] and "0 Einträge" in out[1]
    assert client.state().records["vp:warten_auf"].reps == 1


# -- feedback of 2026-09-13 ------------------------------------------------------


def test_pick_card_never_shows_a_praeteritum_card() -> None:
    """Owner's instruction of 2026-10-06. It used to be held back only until
    the unit reached review, so the learner met it eventually; now never.
    The card stage stopped selecting them in the same commit, so this guards
    a client running against a deck built before that, from cache."""
    deck = _deck()
    deck.cards_by_unit["vp:warten_auf"] = [
        _card(
            "p10000000000",
            "vp:warten_auf",
            "Er wartete auf den Bus.",
            ["wartete", "auf"],
            form_key="Fin|Past|3|Sing",
        ),
        _card(
            "w20000000000",
            "vp:warten_auf",
            "Wir warten auf dich.",
            ["warten", "auf"],
            form_key="Fin|Pres|1|Plur",
        ),
    ]
    engine = FSRSEngine()
    unit = deck.by_id["vp:warten_auf"]
    state = derive_state([], engine)
    assert pick_card(deck, unit, state).card_id == "w20000000000"
    state.last_card["vp:warten_auf"] = "w20000000000"
    # Even with the present form just shown, the past form is not offered;
    # repeating a card beats teaching the wrong tense.
    assert pick_card(deck, unit, state).card_id == "w20000000000"
    review = ReviewEntry(
        seq=1,
        ts=T0,
        unit_id="vp:warten_auf",
        card_id="w20000000000",
        rating="good",
        outcome="exact",
        answers=["warten", "auf"],
        expected=["warten", "auf"],
        elapsed_ms=1,
        deck_version="t",
    )
    good_twice = [review, review.model_copy(update={"seq": 2, "ts": T0 + timedelta(minutes=11)})]
    state = derive_state(good_twice, engine)
    assert state.records["vp:warten_auf"].state == "review"
    assert pick_card(deck, unit, state).card_id == "w20000000000"


def test_pick_card_falls_back_when_every_card_is_praeteritum() -> None:
    """A unit on an older deck whose only carriers are past tense stays
    answerable rather than silently vanishing from the session."""
    deck = _deck()
    deck.cards_by_unit["vp:warten_auf"] = [
        _card(
            "p10000000000",
            "vp:warten_auf",
            "Er wartete auf den Bus.",
            ["wartete", "auf"],
            form_key="Fin|Past|3|Sing",
        )
    ]
    state = derive_state([], FSRSEngine())
    assert pick_card(deck, deck.by_id["vp:warten_auf"], state).card_id == "p10000000000"


def test_near_synonyms_are_accepted_in_single_gap_cards_only() -> None:
    card = _card("d10000000000", "cn:deshalb", "Deshalb kam er.", ["Deshalb"])
    for typed in ("deswegen", "Deswegen", "daher"):
        grade = grade_card(card, [typed], alternatives=["deswegen", "daher"])
        assert grade.rating == "good" and grade.gaps[0].accepted, typed
    assert grade_card(card, ["darum"], alternatives=["deswegen"]).rating == "again"
    two = _card("w10000000000", "vp:warten_auf", "Er wartet auf den Bus.", ["wartet", "auf"])
    assert grade_card(two, ["hofft", "auf"], alternatives=["hofft"]).rating == "again"


def test_deferred_units_are_skipped_and_listed_apart_until_relearned() -> None:
    from src.engine.session import units_by_stage

    deck = _deck()
    engine = FSRSEngine()
    defer = MarkEntry(seq=1, ts=T0, unit_id="vp:warten_auf", known=True, source="defer")
    state = derive_state([defer], engine)
    assert next_unit(deck, state, engine, Settings(), T0).unit_id == "cn:trotzdem"
    groups = units_by_stage(deck, state, T0)
    assert [u.unit_id for u, _ in groups["deferred"]] == ["vp:warten_auf"] and groups["known"] == []
    back = MarkEntry(
        seq=2, ts=T0 + timedelta(hours=1), unit_id="vp:warten_auf", known=False, source="practice"
    )
    state = derive_state([defer, back], engine)
    assert next_unit(deck, state, engine, Settings(), T0).unit_id == "vp:warten_auf"
    assert units_by_stage(deck, state, T0)["deferred"] == []


# -- feedback of 2026-09-19 ------------------------------------------------------


def test_a_reset_starts_the_replay_over_but_keeps_the_lines() -> None:
    engine = FSRSEngine()
    history = [
        ReviewEntry(
            seq=1,
            ts=T0,
            unit_id="vp:warten_auf",
            card_id="w10000000000",
            rating="good",
            outcome="exact",
            answers=["wartet", "auf"],
            expected=["wartet", "auf"],
            elapsed_ms=1,
            deck_version="t",
        ),
        MarkEntry(
            seq=2, ts=T0 + timedelta(minutes=1), unit_id="cn:trotzdem", known=True, source="triage"
        ),
    ]
    before = derive_state(history, engine)
    assert before.records and before.known and before.review_times

    reset = ResetEntry(seq=3, ts=T0 + timedelta(minutes=2), note="restart")
    after = derive_state([*history, reset], engine)
    assert after.records == {} and after.known == set() and after.triaged == set()
    assert after.review_times == [] and after.last_unit is None

    # what comes after the reset counts again
    later = ReviewEntry(
        seq=4,
        ts=T0 + timedelta(minutes=3),
        unit_id="cn:trotzdem",
        card_id="t20000000000",
        rating="good",
        outcome="exact",
        answers=["Trotzdem"],
        expected=["Trotzdem"],
        elapsed_ms=1,
        deck_version="t",
    )
    assert list(derive_state([*history, reset, later], engine).records) == ["cn:trotzdem"]


def test_a_reset_puts_the_counters_back_to_zero() -> None:
    """The numbers come from the log, so the restart has to reach them too:
    a leftover "heute 1" after starting over is what the browser showed."""
    deck = _deck()
    engine = FSRSEngine()
    history = [
        ReviewEntry(
            seq=1,
            ts=T0,
            unit_id="vp:warten_auf",
            card_id="w10000000000",
            rating="good",
            outcome="exact",
            answers=["wartet", "auf"],
            expected=["wartet", "auf"],
            elapsed_ms=1,
            deck_version="t",
        ),
    ]
    before = compute_stats(deck, derive_state(history, engine), history, engine, T0)
    assert (before.reviews_total, before.reviews_today, before.streak_days) == (1, 1, 1)

    entries = [*history, ResetEntry(seq=2, ts=T0 + timedelta(minutes=1), note="restart")]
    after = compute_stats(deck, derive_state(entries, engine), entries, engine, T0)
    assert (after.reviews_total, after.reviews_today, after.streak_days) == (0, 0, 0)
    assert after.retention_30d is None and after.young == 0
    assert after.new_remaining == before.new_remaining + 1


def test_a_reset_round_trips_through_the_log_and_merges_once(tmp_path: Path) -> None:
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    log.record_review(
        unit_id="vp:warten_auf",
        card_id="w10000000000",
        rating="good",
        outcome="exact",
        answers=["wartet", "auf"],
        expected=["wartet", "auf"],
        elapsed_ms=1,
        deck_version="t",
    )
    reset = log.record_reset(note="restart")
    assert reset.type == "reset" and reset.note == "restart"
    reread = read_entries(tmp_path / "log.jsonl")
    assert [e.type for e in reread] == ["review", "reset"]
    assert entry_key(reset) == ("reset", "", T0)
    assert len(merge_entries(reread, reread)) == 2


def test_a_new_unit_is_drawn_from_the_next_pool_by_rank() -> None:
    deck = _deck()
    engine = FSRSEngine()
    state = derive_state([], engine)
    # two units are learnable here: warten auf (rank 1) and trotzdem (rank 3)
    assert next_unit(deck, state, engine, Settings(), T0).unit_id == "vp:warten_auf"
    assert (
        next_unit(deck, state, engine, Settings(), T0, choose=lambda n: 1).unit_id == "cn:trotzdem"
    )
    # the pool bounds the choice: with a pool of one only the next by rank
    tight = Settings(new_pool=1)
    assert next_unit(deck, state, engine, tight, T0, choose=lambda n: 1).unit_id == "vp:warten_auf"


def test_draw_weights_requested_units_weigh_more_the_fewer_are_left() -> None:
    """Owner, 2026-12-03: a small lead for his words while many are left, a
    large one for the last few, which a draw by count left behind ordinary
    words for weeks."""

    def pool(requested: int, size: int) -> list[PhraseUnit]:
        return [
            _unit(f"cn:u{i}", i + 1, f"u{i}").model_copy(
                update={"requested_order": i if i < requested else None}
            )
            for i in range(size)
        ]

    def share(requested: int, size: int) -> float:
        weights = draw_weights(pool(requested, size), None)
        return sum(weights[:requested]) / sum(weights)

    assert share(35, 50) == pytest.approx(1750 / 2275)  # 77%, against 70% by count
    assert share(5, 50) == pytest.approx(250 / 475)  # 53%, against 10%
    assert draw_weights(pool(0, 3), None) == [1, 1, 1]
    assert draw_weights(pool(3, 3), None) == [1, 1, 1]
    # a word added from the page counts as requested too
    state = derive_state([], FSRSEngine())
    state.requested.append("cn:u2")
    assert draw_weights(pool(0, 3), state) == [1, 1, 3]


def test_next_unit_draws_a_new_unit_by_weight() -> None:
    base = _deck()
    units = [
        u.model_copy(update={"requested_order": 0}) if u.unit_id == "cn:trotzdem" else u
        for u in base.units
    ]
    deck = Deck(manifest=base.manifest, units=units, cards_by_unit=base.cards_by_unit)
    engine = FSRSEngine()
    state = derive_state([], engine)
    seen: list[int] = []

    def ticket(t: int) -> Callable[[int], int]:
        def choose(n: int) -> int:
            seen.append(n)
            return t

        return choose

    # pool [trotzdem (requested), warten]: weights 2 and 1, three tickets
    chosen = next_unit(deck, state, engine, Settings(), T0, choose=ticket(1))
    assert chosen is not None and chosen.unit_id == "cn:trotzdem"
    assert seen == [3]
    chosen = next_unit(deck, state, engine, Settings(), T0, choose=ticket(2))
    assert chosen is not None and chosen.unit_id == "vp:warten_auf"


# -- sessions instead of minutes (owner, 2026-09-22) ---------------------------


def _review(seq: int, ts: datetime, unit_id: str, rating: str) -> ReviewEntry:
    return ReviewEntry(
        seq=seq,
        ts=ts,
        unit_id=unit_id,
        card_id=f"{unit_id[:1]}{seq:011d}",
        rating=rating,  # type: ignore[arg-type]
        outcome="exact" if rating != "again" else "wrong",
        answers=["x"],
        expected=["x"],
        elapsed_ms=1,
        deck_version="t",
    )


def _overdue_deck() -> tuple[Deck, list[str], list[ReviewEntry]]:
    """Eight units known for a month, all overdue a month after T0."""
    ids = [f"cn:{x}" for x in "abcdefgh"]
    units = [_unit(uid, i + 1, uid[3:]) for i, uid in enumerate(ids)]
    cards = {
        uid: [_card(f"{uid[3:]}{i:011d}", uid, f"{uid[3:]} kam sie.", [uid[3:]])]
        for i, uid in enumerate(ids)
    }
    entries: list[ReviewEntry] = []
    for i, uid in enumerate(ids):
        entries.append(_review(2 * i + 1, T0, uid, "good"))
        entries.append(_review(2 * i + 2, T0 + timedelta(minutes=11), uid, "good"))
    return Deck(manifest=_deck().manifest, units=units, cards_by_unit=cards), ids, entries


def test_a_failed_unit_comes_back_after_the_spacing_ahead_of_the_due_queue() -> None:
    """Owner, 2026-11-08: with many units due, a failed one came back only
    after the whole due queue, or the next day (57 of 92 failed cards since
    11-04). Its ten-minute FSRS step made it one more overdue unit, sorted by
    retrievability, where a card failed a minute ago sorts last."""
    engine = FSRSEngine()
    deck, ids, entries = _overdue_deck()
    later = T0 + timedelta(days=30)
    entries.append(_review(17, later, "cn:a", "again"))
    for i in range(1, 5):
        entries.append(_review(17 + i, later + timedelta(minutes=i), ids[i], "good"))
    settings = Settings()
    assert settings.relearn_spacing == 5
    state = derive_state(entries, engine)
    four = next_unit(deck, state, engine, settings, later + timedelta(minutes=5))
    assert four is not None and four.unit_id != "cn:a", "four cards are not five"
    entries.append(_review(22, later + timedelta(minutes=5), ids[5], "good"))
    state = derive_state(entries, engine)
    six = later + timedelta(minutes=6)
    assert "cn:g" in {u.unit_id for u in due_units(deck, state, engine, six, timedelta(0))}
    unit = next_unit(deck, state, engine, settings, six)
    assert unit is not None and unit.unit_id == "cn:a"


def test_new_every_mixes_a_new_unit_in_among_due_ones() -> None:
    """The owner, 2026-11-22 ("option D"): one new unit in every five cards
    while units are due, up to new_per_day. Before it new units came only
    once the due queue was empty, and on a day of dues there were none. The
    twin in tests/js pins the same."""
    engine = FSRSEngine()
    base, ids, entries = _overdue_deck()
    fresh = _unit("cn:neu", 9, "neu")
    neu_card = _card("n00000000099", "cn:neu", "neu kam sie.", ["neu"])
    deck = Deck(
        manifest=base.manifest,
        units=[*base.units, fresh],
        cards_by_unit={**base.cards_by_unit, "cn:neu": [neu_card]},
    )
    later = T0 + timedelta(days=30)
    mix = Settings(new_every=5, new_per_day=5)
    assert Settings().new_every == 0, "off unless the page turns it on"
    first = next_unit(deck, derive_state(entries, engine), engine, mix, later)
    assert first is not None and first.unit_id in ids, "the day's first card is a due one"
    for i in range(4):
        entries.append(_review(17 + i, later + timedelta(minutes=i), ids[i], "good"))
    state = derive_state(entries, engine)
    fifth = later + timedelta(minutes=4)
    assert new_unit_turn(state, mix, fifth)
    unit = next_unit(deck, state, engine, mix, fifth)
    assert unit is not None and unit.unit_id == "cn:neu"
    # off, or the day's cap reached: the due queue as before
    for settings in (Settings(new_per_day=5), Settings(new_every=5, new_per_day=0)):
        unit = next_unit(deck, state, engine, settings, fifth)
        assert unit is not None and unit.unit_id in ids
    # the count starts again from the new unit
    entries.append(_review(21, fifth, "cn:neu", "good"))
    state = derive_state(entries, engine)
    assert not new_unit_turn(state, mix, fifth + timedelta(minutes=1))
    for i in range(4, 8):
        entries.append(_review(18 + i, later + timedelta(minutes=i + 1), ids[i], "good"))
    state = derive_state(entries, engine)
    assert new_unit_turn(state, mix, later + timedelta(minutes=9))


def test_ahead_until_makes_what_is_due_by_then_due_now() -> None:
    """Twin of the page's "aheadUntil makes what is due by then due now"
    (owner, 2026-11-16: "make all heute fällig jetzt fällig button")."""
    deck = _deck()
    engine = FSRSEngine()
    entries = [
        _review(1, T0, "vp:warten_auf", "good"),
        _review(2, T0 + timedelta(minutes=11), "vp:warten_auf", "good"),
    ]
    state = derive_state(entries, engine)
    due = state.records["vp:warten_auf"].due
    before = due - timedelta(hours=2)
    plain = next_unit(deck, state, engine, Settings(), before)
    assert plain is not None and plain.unit_id == "cn:trotzdem", "a new unit, nothing is due"
    ahead = next_unit(deck, state, engine, Settings(), before, ahead_until=due + timedelta(hours=1))
    assert ahead is not None and ahead.unit_id == "vp:warten_auf"


def test_repeats_owed_at_the_days_target_are_finished_first() -> None:
    """The other half of the same report: a unit failed near the target was
    left for another day when the learner stopped there."""
    engine = FSRSEngine()
    deck, ids, entries = _overdue_deck()
    later = T0 + timedelta(days=30)
    entries.append(_review(17, later, "cn:a", "again"))
    state = derive_state(entries, engine)
    owed = pending_to_finish(deck, state, engine, Settings(), later + timedelta(minutes=1))
    assert [u.unit_id for u in owed] == ["cn:a"], "owed whatever the spacing"
    for i in range(1, 4):
        entries.append(_review(17 + i, later + timedelta(minutes=i), "cn:a", "again"))
    state = derive_state(entries, engine)
    assert pending_to_finish(deck, state, engine, Settings(), later + timedelta(minutes=5)) == [], (
        "not after the sitting's three asks"
    )


def test_session_start_walks_back_while_the_gaps_are_small() -> None:
    """The sitting is derived from the timestamps the log already has, so
    nothing is added to the log format for it."""
    gap = timedelta(minutes=60)
    assert session_start([], T0, gap) == T0

    recent = [T0 - timedelta(minutes=30), T0 - timedelta(minutes=20), T0 - timedelta(minutes=5)]
    assert session_start(recent, T0, gap) == recent[0]

    # a long pause ends the sitting: only what follows it counts
    split = [T0 - timedelta(hours=5), *recent]
    assert session_start(split, T0, gap) == recent[0]

    # nothing recent at all: the sitting starts now
    assert session_start([T0 - timedelta(hours=9)], T0, gap) == T0


def test_a_pending_unit_waits_for_other_cards_not_for_the_clock() -> None:
    """A unit the learner got wrong used to wait ten minutes. It now waits
    for `relearn_spacing` other reviews, so the clock stops deciding what the
    session shows (owner, 2026-09-22)."""
    deck = _deck()
    engine = FSRSEngine()
    settings = Settings(relearn_spacing=3)
    entries = [_review(1, T0, "vp:warten_auf", "again")]
    state = derive_state(entries, engine)
    soon = T0 + timedelta(seconds=30)
    assert state.records["vp:warten_auf"].state != "review"
    # nothing else has been answered yet, so it is not offered back at once
    assert [u.unit_id for u in eligible_pending_units(deck, state, engine, settings, soon)] == []

    for i, unit_id in enumerate(("cn:trotzdem", "sv:aufstehen", "cn:trotzdem"), start=2):
        entries.append(_review(i, T0 + timedelta(seconds=i * 10), unit_id, "good"))
    state = derive_state(entries, engine)
    later = T0 + timedelta(minutes=1)
    pending = [u.unit_id for u in eligible_pending_units(deck, state, engine, settings, later)]
    assert "vp:warten_auf" in pending  # three other reviews have gone by
    assert later < state.records["vp:warten_auf"].due  # and its due time has not


def test_a_unit_pending_from_an_earlier_sitting_skips_the_spacing() -> None:
    """The reviews that would have spaced it happened before the break."""
    deck = _deck()
    engine = FSRSEngine()
    settings = Settings(relearn_spacing=3)
    state = derive_state([_review(1, T0, "vp:warten_auf", "again")], engine)
    tomorrow = T0 + timedelta(days=1)
    pending = [u.unit_id for u in eligible_pending_units(deck, state, engine, settings, tomorrow)]
    assert pending == ["vp:warten_auf"]


def test_only_the_first_retry_is_free_of_the_days_budget() -> None:
    """Finishing a step is not new work, so the budget cannot strand a
    learner mid relearning. Failing the same unit again and again does spend
    it, so new units stop being introduced while they struggle
    (owner, 2026-09-22)."""
    engine = FSRSEngine()
    entries = [_review(1, T0, "vp:warten_auf", "again")]  # the lapse itself counts
    state = derive_state(entries, engine)
    assert len(state.budget_review_times) == 1

    entries.append(_review(2, T0 + timedelta(seconds=30), "vp:warten_auf", "again"))
    state = derive_state(entries, engine)
    assert len(state.review_times) == 2  # the statistics count every answer
    assert len(state.budget_review_times) == 1  # the first retry is free

    entries.append(_review(3, T0 + timedelta(seconds=60), "vp:warten_auf", "again"))
    state = derive_state(entries, engine)
    assert len(state.review_times) == 3
    assert len(state.budget_review_times) == 2  # the second retry is not


def test_the_budget_and_the_statistics_count_a_retry_differently() -> None:
    """The learner did the work, so the statistics count it; the budget does
    not charge for the first retry, so it cannot strand them mid step. The
    two numbers differ by the number of lapses (owner, 2026-09-22)."""
    engine = FSRSEngine()
    settings = Settings(cards_per_day=40)
    entries = [
        _review(1, T0, "vp:warten_auf", "again"),
        _review(2, T0 + timedelta(seconds=30), "vp:warten_auf", "again"),
    ]
    state = derive_state(entries, engine)
    assert reviews_today(state, T0) == 2
    assert budget_spent_today(state, T0) == 1
    assert budget_left(state, settings, T0) == 39

    # keep failing and the budget starts charging again
    entries.append(_review(3, T0 + timedelta(seconds=60), "vp:warten_auf", "again"))
    state = derive_state(entries, engine)
    assert reviews_today(state, T0) == 3
    assert budget_spent_today(state, T0) == 2
    assert budget_left(state, settings, T0) == 38


def test_a_requested_unit_is_introduced_before_any_mined_one() -> None:
    """The owner's list comes first, in his order, whatever the ranks say.
    Its twin in tests/js/session.test.mjs pins the same deck and state to
    the same answer, since nothing else guards the two engines from drifting
    (owner, 2026-09-22)."""
    deck = _deck()
    # aufstehen is rank 4 of 4; asking for it puts it first
    deck.units = [
        u.model_copy(update={"requested_order": 1}) if u.unit_id == "sv:aufstehen" else u
        for u in deck.units
    ]
    engine = FSRSEngine()
    state = derive_state([], engine)
    assert [u.unit_id for u in introduction_order(deck)][0] == "sv:aufstehen"
    # sv:aufstehen has no glossed card in the fixture, so the scheduler skips
    # it and takes the next in order; the ordering itself is what is pinned
    assert introduction_order(deck)[1].unit_id == "vp:warten_auf"
    assert next_unit(deck, state, engine, Settings(), T0).unit_id == "vp:warten_auf"

    # and with a glossed card it is what comes first
    deck.cards_by_unit["sv:aufstehen"] = [
        _card("a20000000000", "sv:aufstehen", "Er steht früh auf.", ["steht", "auf"])
    ]
    assert next_unit(deck, state, engine, Settings(), T0).unit_id == "sv:aufstehen"


def _minutes_review(seq: int, unit_id: str, minutes: int, rating: str = "good") -> ReviewEntry:
    return ReviewEntry(
        seq=seq,
        ts=T0 + timedelta(minutes=minutes),
        unit_id=unit_id,
        card_id=f"{seq:012d}",
        rating=rating,  # type: ignore[arg-type]
        outcome="exact" if rating == "good" else "wrong",
        answers=["x"],
        expected=["x"],
        elapsed_ms=1,
        deck_version="t",
    )


def test_postpone_takes_the_unit_out_of_learning_for_fifty_units() -> None:
    """ "Später": no longer lernend, back as a NEW unit after fifty others.

    Three versions before this one got it wrong, each in a way the owner
    found in use. The first wrote known=True and deleted the unit for good.
    The second pushed it fifty places down the introduction order but kept
    its learning record, so a unit already in learning came straight back
    through the due queue. The third hid it for twenty hours and then let it
    come back the same way: "geschehen" and "auftauchen" were the first two
    cards on the morning of 2026-10-22, both postponed the night before. The
    twin in tests/js/session.test.mjs pins the same answers.
    """
    deck = _deck()
    engine = FSRSEngine()
    unit_id = "vp:warten_auf"
    seen = [_minutes_review(1, unit_id, 0, "again"), _minutes_review(2, unit_id, 15, "good")]
    press = MarkEntry(
        seq=3, ts=T0 + timedelta(minutes=16), unit_id=unit_id, known=False, source="postpone"
    )

    # before the press it is in learning and comes back on its own
    before = derive_state(seen, engine)
    assert unit_id in before.records

    state = derive_state([*seen, press], engine)
    # out of learning: no record, so not due, not pending, not "lernend"
    assert unit_id not in state.records
    assert unit_id not in state.known, "postponed, not deleted"
    morning = T0 + timedelta(hours=11)
    week = T0 + timedelta(days=7)
    for when in (morning, week):
        assert unit_id not in {
            u.unit_id for u in due_units(deck, state, engine, when, timedelta(0))
        }
        pending = eligible_pending_units(deck, state, engine, Settings(), when, ignore_spacing=True)
        assert unit_id not in {u.unit_id for u in pending}
        nxt = next_unit(deck, state, engine, Settings(), when)
        assert nxt is None or nxt.unit_id != unit_id
    assert is_postponed(state, unit_id)

    # one unit short of fifty more started, it is still waiting ...
    others = [_minutes_review(10 + i, f"vb:other_{i}", 20 + i) for i in range(POSTPONE_STEP)]
    almost = derive_state([*seen, press, *others[:-1]], engine)
    assert is_postponed(almost, unit_id)
    # ... and at fifty it is a new unit again, not resurrected as learning
    back = derive_state([*seen, press, *others], engine)
    assert not is_postponed(back, unit_id)
    assert unit_id not in back.records
    assert back.postponed == {unit_id: 1}


def test_answering_a_postponed_unit_does_not_put_it_back_into_learning() -> None:
    """The owner's actual log, 2026-10-22: "geschehen" postponed at night,
    shown again by the old build in the morning, and answered. Replayed by
    this build, the answer must not rebuild the learning record, or the word
    stays "lernend" despite the press. The twin in tests/js pins the same."""
    engine = FSRSEngine()
    unit_id = "vb:geschehen"
    night = MarkEntry(
        seq=3, ts=T0 + timedelta(minutes=16), unit_id=unit_id, known=False, source="postpone"
    )
    morning = _minutes_review(4, unit_id, 11 * 60, "good")
    state = derive_state(
        [_minutes_review(1, unit_id, 0, "again"), _minutes_review(2, unit_id, 15), night, morning],
        engine,
    )
    assert unit_id not in state.records
    assert is_postponed(state, unit_id)
    # the answer still counts as work done that day
    assert morning.ts in state.review_times


def test_postpone_leaves_every_status_and_wieder_lernen_brings_it_back() -> None:
    """The owner, 2026-10-22: "it should also leave frisch or any other
    statuses". A postponed unit is listed under Später and nowhere else, and
    "Wieder lernen" ends the postponement early, which it could not before."""
    deck = _deck()
    engine = FSRSEngine()
    unit_id = "vp:warten_auf"

    def where(state: LearnerState) -> list[str]:
        groups = units_by_stage(deck, state, T0 + timedelta(days=30))
        return [name for name, items in groups.items() if unit_id in {u.unit_id for u, _ in items}]

    # answer it right until FSRS graduates it out of Lernend into a band
    seen: list[ReviewEntry] = []
    for step in range(10):
        seen.append(_minutes_review(step + 1, unit_id, step * 60 * 24))
        if derive_state(seen, engine).records[unit_id].state == "review":
            break
    before = derive_state(seen, engine)
    assert where(before) not in ([], ["learning"]), where(before)

    last = seen[-1].ts
    press = MarkEntry(
        seq=20, ts=last + timedelta(minutes=1), unit_id=unit_id, known=False, source="postpone"
    )
    postponed = derive_state([*seen, press], engine)
    assert where(postponed) == ["deferred"]

    back = MarkEntry(
        seq=21, ts=last + timedelta(minutes=2), unit_id=unit_id, known=False, source="practice"
    )
    relearnt = derive_state([*seen, press, back], engine)
    assert not is_postponed(relearnt, unit_id)
    assert where(relearnt) == []  # a new unit again, in no list until it is answered


def test_leech_rule_eighth_failure_sets_unit_aside_as_difficult() -> None:
    """The owner, 2026-11-22: units failed five times or more took a third of
    his reviews and new units had stopped. A unit failed LEECH_FAILS times is
    set aside the way "Später" sets one aside, listed as "Schwierig", and
    starts counting afresh when it comes back. The twin in tests/js pins the
    same."""
    deck = _deck()
    engine = FSRSEngine()
    unit_id = "vp:warten_auf"
    fails = [_minutes_review(i + 1, unit_id, 15 * i, "again") for i in range(LEECH_FAILS)]
    # a correction to a pass is not a failure
    fix = CorrectionEntry(
        seq=50, ts=fails[-1].ts, unit_id=unit_id, review_ts=fails[-1].ts, rating="hard"
    )
    assert not should_set_aside(derive_state([*fails[:-1]], engine), unit_id)
    assert not should_set_aside(derive_state([*fails, fix], engine), unit_id)
    state = derive_state(fails, engine)
    assert state.fails[unit_id] == LEECH_FAILS
    assert should_set_aside(state, unit_id)

    mark = MarkEntry(
        seq=60, ts=fails[-1].ts + timedelta(minutes=1), unit_id=unit_id, known=False, source="leech"
    )
    aside = derive_state([*fails, mark], engine)
    assert unit_id not in aside.records
    assert is_postponed(aside, unit_id)
    assert aside.postponed == {}, "not a press of Später"
    assert not should_set_aside(aside, unit_id)
    groups = units_by_stage(deck, aside, T0 + timedelta(days=1))
    assert [u.unit_id for u, _ in groups["difficult"]] == [unit_id]
    assert groups["deferred"] == []

    # "Wieder lernen" brings it back, counting from nought
    back = MarkEntry(
        seq=61, ts=mark.ts + timedelta(minutes=1), unit_id=unit_id, known=False, source="practice"
    )
    again = _minutes_review(62, unit_id, 15 * LEECH_FAILS + 5, "again")
    relearnt = derive_state([*fails, mark, back, again], engine)
    assert not is_postponed(relearnt, unit_id)
    assert unit_id not in relearnt.leeches
    assert relearnt.fails[unit_id] == 1


def test_never_is_listed_apart_from_known() -> None:
    """ "Nicht mehr lernen" and "Kannte ich schon" are different judgements,
    so the Einheiten screen keeps them in different lists."""
    deck = _deck()
    engine = FSRSEngine()
    state = derive_state(
        [
            MarkEntry(seq=1, ts=T0, unit_id="vp:warten_auf", known=True, source="never"),
            MarkEntry(seq=2, ts=T0, unit_id="cn:trotzdem", known=True, source="practice"),
        ],
        engine,
    )
    groups = units_by_stage(deck, state, T0)
    assert [u.unit_id for u, _ in groups["never"]] == ["vp:warten_auf"]
    assert [u.unit_id for u, _ in groups["known"]] == ["cn:trotzdem"]


def test_a_correction_replays_the_review_as_a_pass() -> None:
    """ "Als richtig werten" leaves the graded review in the log and adds a
    correction; replay must schedule as if it had passed. The twin in
    tests/js pins the same."""
    engine = FSRSEngine()
    wrong = _minutes_review(1, "vp:warten_auf", 0, "again")
    fix = CorrectionEntry(
        seq=2,
        ts=wrong.ts + timedelta(seconds=5),
        unit_id="vp:warten_auf",
        review_ts=wrong.ts,
        rating="hard",
    )
    failed = derive_state([wrong], engine)
    passed = derive_state([wrong, fix], engine)
    assert failed.ratings["vp:warten_auf"] == ["again"]
    assert passed.ratings["vp:warten_auf"] == ["hard"]
    assert passed.records["vp:warten_auf"].due > failed.records["vp:warten_auf"].due


def test_never_is_known_recorded_apart_from_practice() -> None:
    """ "Nicht mehr lernen" skips the unit like "Kannte ich schon" does, but
    the log says which button it was (owner, 2026-10-21)."""
    engine = FSRSEngine()
    state = derive_state(
        [MarkEntry(seq=1, ts=T0, unit_id="vp:warten_auf", known=True, source="never")], engine
    )
    assert "vp:warten_auf" in state.known
    assert state.known_source["vp:warten_auf"] == "never"


def test_an_issue_entry_replays_into_nothing() -> None:
    """A report about a card is not a fact about the learner.

    It rides the log so it reaches the laptop, and derive_state must ignore
    it rather than treat it as a review or crash on it.
    """
    engine = FSRSEngine()
    issue = IssueEntry(
        seq=1, ts=T0, unit_id="vp:warten_auf", card_id="a10000000000", note="gap is wrong"
    )
    state = derive_state([issue], engine)
    assert state.records == {} and not state.known and not state.triaged
    # and it survives a round trip through the log's own adapter
    assert IssueEntry.model_validate_json(issue.model_dump_json()) == issue


# ==============================================================================
# Words the learner adds from the page (the request entry)
# ==============================================================================


def _added_unit() -> PhraseUnit:
    return PhraseUnit(
        unit_id="wn:hähnchen",
        kind="noun",
        lemma_key="hähnchen",
        parts=["hähnchen"],
        display_de="das Hähnchen",
        sentence_count=46,
        rank=99_999,
        source="mined",
        card_count=1,
        glossed_card_count=1,
    )


def _added_card(unit: PhraseUnit) -> PhraseCard:
    return _card("cafecafecafe", unit.unit_id, "Das Hähnchen ist fertig.", ["Hähnchen"])


def test_request_entry_round_trips_and_orders_added_units_first(tmp_path: Path) -> None:
    """A word added on the page is taught before anything the corpus ranked,
    and before the owner's own requested.yaml list: the learner asked for it
    a moment ago."""
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    unit = _added_unit()
    log.record_request(
        unit_id=unit.unit_id, origin="generated", unit=unit, cards=[_added_card(unit)]
    )
    state = derive_state(read_entries(tmp_path / "log.jsonl"), FSRSEngine())

    assert state.requested == ["wn:hähnchen"]
    assert state.added_units["wn:hähnchen"].display_de == "das Hähnchen"
    deck = _deck().with_added(state)
    assert [u.unit_id for u in introduction_order(deck, state)][0] == "wn:hähnchen"
    # and the card came with it, so the unit is answerable
    assert [c.card_id for c in deck.cards_by_unit["wn:hähnchen"]] == ["cafecafecafe"]


def test_a_reserve_word_carries_no_payload_because_both_devices_fetch_the_same_shard(
    tmp_path: Path,
) -> None:
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    log.record_request(unit_id="wn:bügeln", origin="reserve")
    state = derive_state(read_entries(tmp_path / "log.jsonl"), FSRSEngine())

    assert state.requested == ["wn:bügeln"]
    assert not state.added_units and not state.added_cards
    # Nothing is invented for it: the shard is the deck's job, not the log's.
    assert _deck().with_added(state).by_id.get("wn:bügeln") is None


def test_the_deck_wins_when_a_written_word_is_later_mined_for_real(tmp_path: Path) -> None:
    """Once a real build teaches the word, its reviewed cards replace the
    written ones. The unit_id is the same either way, so the learner's
    history carries over rather than forking (rule 5)."""
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    unit = _added_unit().model_copy(update={"unit_id": "vp:warten_auf"})
    log.record_request(
        unit_id="vp:warten_auf",
        origin="generated",
        unit=unit,
        cards=[_card("dddddddddddd", "vp:warten_auf", "Erfundener Satz hier.", ["Satz"])],
    )
    state = derive_state(read_entries(tmp_path / "log.jsonl"), FSRSEngine())

    deck = _deck().with_added(state)
    assert deck.by_id["vp:warten_auf"].display_de == "warten auf"  # the deck's, not "das Haehnchen"
    assert [c.card_id for c in deck.cards_by_unit["vp:warten_auf"]] != ["dddddddddddd"]


def test_requesting_the_same_word_twice_does_not_queue_it_twice(tmp_path: Path) -> None:
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    log.record_request(unit_id="wn:bügeln", origin="reserve")
    log.record_request(unit_id="wn:bügeln", origin="reserve")
    state = derive_state(read_entries(tmp_path / "log.jsonl"), FSRSEngine())
    assert state.requested == ["wn:bügeln"]


def test_a_reset_forgets_the_added_words_like_everything_else(tmp_path: Path) -> None:
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    unit = _added_unit()
    log.record_request(unit_id=unit.unit_id, origin="generated", unit=unit)
    log.record_reset(note="starting over")
    state = derive_state(read_entries(tmp_path / "log.jsonl"), FSRSEngine())
    assert not state.requested and not state.added_units


def test_an_entry_type_this_client_does_not_know_is_skipped_not_fatal(tmp_path: Path) -> None:
    """The log gains entry types over time and the two clients update
    separately, so an older one must read past a newer line rather than
    lose the history after it."""
    path = tmp_path / "log.jsonl"
    log = ReviewLog(path, now=lambda: T0)
    log.record_mark(unit_id="cn:trotzdem", known=True, source="triage")
    with path.open("a", encoding="utf-8") as fh:
        fh.write('{"type":"something_new","seq":9,"ts":"2026-09-10T09:00:00Z"}\n')
    log2 = ReviewLog(path, now=lambda: T0 + timedelta(hours=2))
    log2.record_mark(unit_id="sv:aufstehen", known=True, source="triage")

    state = derive_state(read_entries(path), FSRSEngine())
    assert state.known == {"cn:trotzdem", "sv:aufstehen"}


# ==============================================================================
# 2026-10-06: the owner's feedback after three weeks of real use
# ==============================================================================


def test_a_request_entry_survives_being_written_and_read_back(tmp_path: Path) -> None:
    """The JavaScript client dropped every "request" line when parsing, which
    deleted the words the owner had added: sync replaces the local log with
    the merge and pushes the merge back, so one parse on one device loses
    them everywhere. Python never had the bug (``parse_entry`` validates
    against the whole union), and this is here so it cannot acquire one."""
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    unit = _added_unit()
    log.record_request(unit_id=unit.unit_id, origin="generated", unit=unit)
    text = (tmp_path / "log.jsonl").read_text(encoding="utf-8")
    assert '"type":"request"' in text

    back = read_entries(tmp_path / "log.jsonl")
    assert [e.type for e in back] == ["request"]
    assert derive_state(back, FSRSEngine()).requested == [unit.unit_id]


def test_an_added_word_is_offered_before_the_due_queue(tmp_path: Path) -> None:
    """The owner added words and never saw one: with a hundred cards due the
    new-unit tier is days away, so the button's promise was false."""
    deck = _deck()
    clock = [T0]
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: clock[0])
    unit = _added_unit()
    log.record_request(
        unit_id=unit.unit_id, origin="generated", unit=unit, cards=[_added_card(unit)]
    )
    # warten is passed twice, so it is in review and due weeks later: a due
    # unit, not a failed one waiting for its repeat, which goes first (test
    # below).
    for minute in (0, 11):
        clock[0] = T0 + timedelta(minutes=minute)
        log.record_review(
            unit_id="vp:warten_auf",
            card_id="w20000000000",
            rating="good",
            outcome="exact",
            answers=["warten", "auf"],
            expected=["warten", "auf"],
            elapsed_ms=1,
            deck_version="t",
        )
    engine = FSRSEngine()
    state = derive_state(read_entries(tmp_path / "log.jsonl"), engine)
    full = deck.with_added(state)
    later = T0 + timedelta(days=20)
    settings = Settings()

    assert state.records["vp:warten_auf"].state == "review"
    assert any(
        u.unit_id == "vp:warten_auf" for u in due_units(full, state, engine, later, timedelta(0))
    )
    # Not at once: the learner looked the word up a moment ago, so
    # ``requested_delay`` other units go by first (owner, 2026-10-07).
    chosen = next_unit(full, state, engine, settings, later)
    assert chosen is not None and chosen.unit_id != unit.unit_id

    # Once enough other reviews have gone by it comes first, ahead of the
    # due queue, which is the whole point.
    for index in range(1, settings.requested_delay + 1):
        state.review_times.append(T0 + timedelta(minutes=index))
        state.review_order.append(f"other:{index}")
    chosen = next_unit(full, state, engine, settings, later)
    assert chosen is not None and chosen.unit_id == unit.unit_id


def test_an_added_word_waits_behind_a_failed_cards_repeat(tmp_path: Path) -> None:
    """Owner, 2026-12-03: words he added came before the repeat of a card he
    had just failed. The repeat comes first once its spacing is met; while it
    waits out the spacing, the added word may be shown."""
    deck = _deck()
    clock = [T0]
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: clock[0])
    unit = _added_unit()
    log.record_request(
        unit_id=unit.unit_id, origin="generated", unit=unit, cards=[_added_card(unit)]
    )

    def review(unit_id: str, card_id: str, rating: str, minute: int) -> None:
        clock[0] = T0 + timedelta(minutes=minute)
        log.record_review(
            unit_id=unit_id,
            card_id=card_id,
            rating=rating,  # type: ignore[arg-type]
            outcome="exact" if rating != "again" else "wrong",
            answers=["x"],
            expected=["x"],
            elapsed_ms=1,
            deck_version="t",
        )

    engine = FSRSEngine()
    settings = Settings(requested_delay=0, relearn_spacing=3)
    review("vp:warten_auf", "w20000000000", "again", 1)
    state = derive_state(read_entries(tmp_path / "log.jsonl"), engine)
    full = deck.with_added(state)
    # Just failed: warten waits out its spacing, and the added word may go.
    chosen = next_unit(full, state, engine, settings, T0 + timedelta(minutes=1, seconds=30))
    assert chosen is not None and chosen.unit_id == unit.unit_id

    for minute in (2, 3, 4):
        review("cn:trotzdem", "t20000000000", "good", minute)
    state = derive_state(read_entries(tmp_path / "log.jsonl"), engine)
    # Spacing met: the repeat comes before the added word.
    chosen = next_unit(full, state, engine, settings, T0 + timedelta(minutes=5))
    assert chosen is not None and chosen.unit_id == "vp:warten_auf"


def test_adding_many_words_does_not_cost_the_days_reviews(tmp_path: Path) -> None:
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    for index in range(9):
        unit = _added_unit().model_copy(
            update={
                "unit_id": f"nn:wort{index}",
                "lemma_key": f"wort{index}",
                "rank": 90_000 + index,
            }
        )
        log.record_request(
            unit_id=unit.unit_id, origin="generated", unit=unit, cards=[_added_card(unit)]
        )
    state = derive_state(read_entries(tmp_path / "log.jsonl"), FSRSEngine())
    full = _deck().with_added(state)
    # The delay is a separate rule, tested above; this is about the per-day
    # cap, so it is taken out of the way.
    settings = Settings(requested_delay=0)
    assert len(requested_to_introduce(full, state, settings, T0)) == settings.requested_per_day


def test_one_unit_is_not_asked_for_ever_in_a_single_sitting(tmp_path: Path) -> None:
    """Spacing alone cannot stop the loop: a unit the learner never gets
    right stays eligible, so the sitting narrows onto it. The cap is per
    sitting, so tomorrow it comes back."""
    deck = _deck()
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    clock = [T0]
    log.now = lambda: clock[0]
    for minute in (0, 2, 4):
        clock[0] = T0 + timedelta(minutes=minute)
        log.record_review(
            unit_id="vp:warten_auf",
            card_id="w20000000000",
            rating="again",
            outcome="wrong",
            answers=["x", "auf"],
            expected=["warten", "auf"],
            elapsed_ms=1,
            deck_version="t",
        )
    engine = FSRSEngine()
    state = derive_state(read_entries(tmp_path / "log.jsonl"), engine)
    settings = Settings()
    now = T0 + timedelta(minutes=6)

    assert asks_this_session(state, settings, now)["vp:warten_auf"] == 3
    chosen = next_unit(deck, state, engine, settings, now)
    assert chosen is None or chosen.unit_id != "vp:warten_auf"

    tomorrow = T0 + timedelta(days=1)
    again = next_unit(deck, state, engine, settings, tomorrow)
    assert again is not None and again.unit_id == "vp:warten_auf"


def test_a_unit_answered_wrong_waits_for_other_units_in_every_tier(tmp_path: Path) -> None:
    """The spacing used to be checked only in the pending tier. A unit
    answered wrong goes to relearning with its due ten minutes out, so once
    those passed it came back through the OVERDUE tier, which had no spacing,
    and the learner met it again far sooner than the setting said (owner,
    2026-10-07)."""
    deck = _deck()
    log = ReviewLog(tmp_path / "log.jsonl", now=lambda: T0)
    log.record_review(
        unit_id="vp:warten_auf",
        card_id="w20000000000",
        rating="again",
        outcome="wrong",
        answers=["x", "auf"],
        expected=["warten", "auf"],
        elapsed_ms=1,
        deck_version="t",
    )
    engine = FSRSEngine()
    state = derive_state(read_entries(tmp_path / "log.jsonl"), engine)
    settings = Settings()
    # Eleven minutes on: FSRS now calls it due, so the old code offered it.
    later = T0 + timedelta(minutes=11)
    assert any(
        u.unit_id == "vp:warten_auf" for u in due_units(deck, state, engine, later, timedelta(0))
    )
    assert "vp:warten_auf" in recently_shown(state, settings, later)
    chosen = next_unit(deck, state, engine, settings, later)
    assert chosen is None or chosen.unit_id != "vp:warten_auf"

    # After the spacing is paid, in other units rather than in minutes.
    for index in range(settings.relearn_spacing):
        state.review_times.append(T0 + timedelta(minutes=1 + index))
        state.review_order.append(f"other:{index}")
    assert "vp:warten_auf" not in recently_shown(state, settings, later)


def test_stability_lands_a_unit_in_the_right_band() -> None:
    assert stability_band(3.0) == "fresh"
    assert stability_band(7.0) == "young"
    assert stability_band(20.9) == "young"
    assert stability_band(21.0) == "mature"
    assert stability_band(89.0) == "mature"
    assert stability_band(400.0) == "solid"


@pytest.mark.parametrize("source", ["practice", "triage", "never", "postpone"])
def test_derive_state_request_after_a_mark_brings_the_unit_back(source: str) -> None:
    """Found 2026-10-24, answering the owner's "what happens when we add a
    word that is already being learned": for a word marked "Kannte ich
    schon", "Nicht mehr lernen" or "Später", the page offered "Als Nächstes
    lernen" and wrote the request, and the scheduler skipped the unit, so
    the button did nothing. Twin of the same test in tests/js/session.test.mjs."""
    from src.contracts import RequestEntry

    engine = FSRSEngine()
    known = source != "postpone"
    mark = MarkEntry(seq=1, ts=T0, unit_id="vp:warten_auf", known=known, source=source)  # type: ignore[arg-type]
    request = RequestEntry(
        seq=2, ts=T0 + timedelta(minutes=1), unit_id="vp:warten_auf", origin="deck"
    )
    state = derive_state([mark, request], engine)
    assert "vp:warten_auf" not in state.known
    assert "vp:warten_auf" not in state.postponed_until
    assert state.requested == ["vp:warten_auf"]
    # a mark made after the request still wins
    again = MarkEntry(
        seq=3, ts=T0 + timedelta(minutes=2), unit_id="vp:warten_auf", known=known, source=source
    )  # type: ignore[arg-type]
    later = derive_state([mark, request, again], engine)
    assert ("vp:warten_auf" in later.known) or ("vp:warten_auf" in later.postponed_until)


def test_grade_card_preposition_slip_and_feminine_form_are_near_misses() -> None:
    """The owner's reports of 2026-10-25/26, "no consider this right button":
    "vom" and "von" typed for "vor" in "schützen vor", and "beraterinen"
    for "Berater". The right word with a one-letter preposition slip, or in
    its feminine form; it fails, and the learner decides."""
    schuetzen = _card(
        "s20000000000", "vp:schuetzen_vor", "Wir schützen Sie vor Kälte!", ["schützen", "vor"]
    )
    assert grade_card(schuetzen, ["schützen", "vom"]).near_miss
    assert grade_card(schuetzen, ["schützen", "von"]).near_miss
    assert not grade_card(schuetzen, ["schützen", "für"]).near_miss
    berater = _card(
        "b20000000000",
        "nn:berater",
        "Berater entbinden nicht von Verantwortung.",
        ["Berater"],
        form_key="Nom|Plur",
    )
    assert grade_card(berater, ["beraterinen"]).near_miss
    assert grade_card(berater, ["Beraterinnen"]).near_miss
    assert not grade_card(berater, ["Lehrer"]).near_miss

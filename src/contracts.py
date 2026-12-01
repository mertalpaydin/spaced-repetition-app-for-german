"""Shared types and constants.

Every persisted record of the phrase deck is defined here, once: the units
the deck teaches, the cards that test them, the generated context sentences,
and the exported deck's manifest. Nothing else may define a shared type.
"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

# ==============================================================================
# Core enumerations
# ==============================================================================

CEFR = Literal["A1", "A2", "B1", "B2"]
Difficulty = Literal[1, 2, 3]
FsrsRating = Literal["again", "hard", "good", "easy"]

# ==============================================================================
# Model routing (CLAUDE.md section 9). No model string appears inline anywhere
# else in ``src/``.
# ==============================================================================

MODEL_LIVE: str = "gemini-3.5-flash-lite"
#: The generation model. Moved from gemini-3.5-flash-lite to 3.8 Flash on
#: 2026-09-21 at the owner's instruction. Introductory pricing runs to
#: 2026-12-31; standard pricing doubles it.
MODEL_GENERATE: str = "gemini-3.8-flash"
MODEL_VERIFY: str = "gemini-3.7-flash"
# gemini-3.7-flash's own default is "medium"; restated so the level stays a
# named, greppable config value.
THINKING_VERIFY: str = "medium"
# Flash-Lite's own default is "minimal"; "low" is the smallest step up. Keyed
# on the model, not the purpose (``GeminiLlmClient._thinking_config_for``).
#: The thinking level for MODEL_GENERATE. "low", not "minimal": 3.8 Flash
#: does not support minimal at all, and the name is kept for the constant
#: the client already imports.
THINKING_FLASH_LITE: str = "low"

# ``purpose=`` values passed to ``GeminiLlmClient.generate``. One constant per
# workload so the cost log and the thinking gate never drift from a hand-typed
# literal.
PURPOSE_SENTENCE_GENERATION: str = "sentence_generation"
PURPOSE_PHRASE_CONTEXT: str = "phrase_context"
PURPOSE_UNIT_GLOSS: str = "unit_gloss"
PURPOSE_SENTENCE_GLOSS: str = "sentence_gloss"
PURPOSE_DECK_REVIEW: str = "deck_review"

# ==============================================================================
# The phrase deck
# ==============================================================================

#: The word kinds teach one word; the rest teach a multi-word phrase. Both
#: are ranked together (``units.py``), interleaved by ``Thresholds.word_share``.
WordKind = Literal["noun", "verb", "adjective", "adverb"]

PhraseKind = Literal[
    "noun",
    "verb",
    "adjective",
    "adverb",
    "verb_prep",
    "reflexive_verb",
    "separable_verb",
    "noun_verb",
    "adj_verb",
    "adj_noun",
    "connector",
    "two_part_connector",
    "idiom",
    "expression",
]

#: The single-word kinds, as a set for the many ``kind in ...`` tests.
WORD_KINDS: frozenset[str] = frozenset({"noun", "verb", "adjective", "adverb"})

#: ``unit_id`` prefix per kind. Ids are stable across builds because they are
#: derived from the unit's lemma key, never from a row number: the review log
#: joins on them.
UNIT_ID_PREFIX: dict[str, str] = {
    "noun": "nn",
    "verb": "vb",
    "adjective": "aj",
    "adverb": "av",
    "adj_verb": "jv",
    "expression": "ex",
    "verb_prep": "vp",
    "reflexive_verb": "rv",
    "separable_verb": "sv",
    "noun_verb": "nv",
    "adj_noun": "an",
    "connector": "cn",
    "two_part_connector": "c2",
    "idiom": "id",
}

Case = Literal["Akk", "Dat", "Gen"]
UnitSource = Literal["mined", "curated", "mined+curated"]
#: Only machine glosses reach a learner (CLAUDE.md rule 9). ``tatoeba`` is
#: deliberately not a member.
GlossSource = Literal["azure", "gemini"]
#: A corpus name from the build script's corpus list ("tatoeba",
#: "leipzig_news_2025", "opensubtitles_2018", ...). Widened from a two-value
#: Literal on 2026-09-09 when the corpus grew; flagged per CLAUDE.md rule 8.
CorpusSource = str

DECK_SCHEMA_VERSION: int = 1


class GapSpan(BaseModel):
    """One blank: a character span of ``sentence_de`` and the token it covers."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    start: int = Field(ge=0)
    end: int = Field(gt=0)
    answer: str = Field(min_length=1)
    token_index: int = Field(ge=0)

    @model_validator(mode="after")
    def _span_is_forward(self) -> "GapSpan":
        if self.start >= self.end:
            raise ValueError(f"gap span must be forward, got {self.start}..{self.end}")
        return self


class PhraseUnit(BaseModel):
    """A phrase the deck teaches. What FSRS schedules."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    unit_id: str = Field(min_length=4)
    kind: PhraseKind
    #: Lowercased lemma key the miners aggregate on, e.g. ``"warten auf"``.
    lemma_key: str = Field(min_length=1)
    #: The unit's parts in citation order, e.g. ``["warten", "auf"]``.
    parts: list[str] = Field(min_length=1)
    #: What the learner sees after answering, e.g. ``"warten auf"`` or
    #: ``"zur Verfügung stehen"``.
    display_de: str = Field(min_length=1)
    case: Case | None = None
    cefr: CEFR | None = None
    #: Unit-level English, curated lists only. Mined units have none until an
    #: opt-in gloss run adds them.
    gloss_en: str | None = None
    #: Near-synonyms accepted in this unit's gaps and rated as correct
    #: ("deswegen" for "deshalb"): curated, single-token words only, from
    #: connectors.yaml and synonyms.yaml.
    also_accepted: list[str] = Field(default_factory=list)
    #: Other units whose English overlaps this one's, in the same word class
    #: (src/phrases/rivals.py). A form of one typed into this unit's gap is
    #: the right idea and the wrong word: the learner is told another word is
    #: wanted and tries again, nothing recorded (owner, 2026-10-24). Additive
    #: field, 2026-10-24.
    rivals: list[str] = Field(default_factory=list)
    #: Rival words the deck has no unit for ("wegen" beside "aufgrund"),
    #: from data/phrases/rivals.yaml; typing one earns the same retry.
    #: Additive field, 2026-11-04.
    rival_words: list[str] = Field(default_factory=list)
    #: Distinct corpus sentences containing the unit, all corpora together.
    sentence_count: int = Field(ge=0)
    count_by_source: dict[str, int] = Field(default_factory=dict)
    #: Mean over the corpora of the unit's sentences per million sentences
    #: of that corpus. Ranking uses this, so no single register dominates;
    #: additive field, 2026-09-09.
    per_million: float = Field(default=0.0, ge=0)
    #: 1 is the most frequent unit in the deck.
    rank: int = Field(ge=1)
    trivial: bool = False
    trivial_reason: str | None = None
    #: Where this unit sits in the owner's hand-written request list, and
    #: ``None`` for every mined unit. The clients introduce requested units
    #: before mined ones, in this order; ``rank`` keeps meaning corpus
    #: frequency (owner, 2026-09-22).
    requested_order: int | None = None
    source: UnitSource
    card_count: int = Field(ge=0)
    glossed_card_count: int = Field(default=0, ge=0)


class PhraseCard(BaseModel):
    """One corpus sentence with one unit's tokens blanked."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: ``sha1(unit_id + "\n" + sentence_de)[:12]``; stable across builds.
    card_id: str = Field(min_length=12, max_length=12)
    unit_id: str
    kind: PhraseKind
    sentence_de: str = Field(min_length=1)
    #: ``None`` until the monthly Azure job has glossed this sentence; a
    #: client shows only cards with a gloss (the translation is the cue).
    gloss_en: str | None = None
    gloss_source: GlossSource | None = None
    gaps: list[GapSpan] = Field(min_length=1)
    #: Always a list, one per gap, in gap order (CLAUDE.md rule 6).
    answers: list[str] = Field(min_length=1)
    #: Which surface realisation of the unit this card shows, e.g.
    #: ``"Fin|Pres|3|Sing|discontinuous"``; cards for one unit are chosen to
    #: cover distinct keys so the unit is taught, not memorised as a string.
    form_key: str
    corpus_source: CorpusSource
    corpus_line_id: str
    #: A sentence-initial connector needs a preceding sentence to connect to.
    needs_context: bool = False
    context_de: str | None = None
    context_en: str | None = None
    context_source: Literal["gemini"] | None = None

    @model_validator(mode="after")
    def _gaps_slice_back(self) -> "PhraseCard":
        if [g.answer for g in self.gaps] != self.answers:
            raise ValueError("answers must equal the gap answers, in gap order")
        previous_end = -1
        for gap in self.gaps:
            if gap.start < previous_end:
                raise ValueError("gaps must be sorted and disjoint")
            if self.sentence_de[gap.start : gap.end] != gap.answer:
                raise ValueError(
                    f"gap {gap.start}..{gap.end} does not slice to {gap.answer!r} "
                    f"in {self.sentence_de!r}"
                )
            previous_end = gap.end
        if (self.gloss_en is None) != (self.gloss_source is None):
            raise ValueError("gloss_en and gloss_source come together or not at all")
        if (self.context_de is None) != (self.context_en is None):
            raise ValueError("context_de and context_en come together or not at all")
        if self.context_de is not None and self.context_source is None:
            raise ValueError("a context needs a context_source")
        return self


# ------------------------------------------------------------------------------
# Context generation (the one LLM stage; opt-in)
# ------------------------------------------------------------------------------


class ContextRequest(BaseModel):
    """What the prompt is built from, and therefore what the cache key covers."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    card_id: str
    unit_id: str
    connector_display: str
    sentence_de: str
    gloss_en: str
    prompt_version: int = Field(ge=1)


class ContextResponse(BaseModel):
    """The JSON the model must return. Anything else is a rejection."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    context_de: str = Field(min_length=1)
    context_en: str = Field(min_length=1)


class ContextRecord(BaseModel):
    """One row of ``data/phrases/contexts.jsonl``: accepted or rejected, with why."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    card_id: str
    unit_id: str
    sentence_de: str
    context_de: str | None = None
    context_en: str | None = None
    accepted: bool
    reject_reason: str | None = None
    model: str
    prompt_version: int
    generated_at: datetime


class UnitGlossRecord(BaseModel):
    """One row of ``data/phrases/unit_glosses.jsonl``: the English of one
    phrase unit, most common rendering first, or a rejection with why."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    unit_id: str
    display_de: str
    glosses: list[str] = Field(default_factory=list)
    accepted: bool
    reject_reason: str | None = None
    model: str
    prompt_version: int
    generated_at: datetime


# ------------------------------------------------------------------------------
# The exported deck
# ------------------------------------------------------------------------------


class ShardInfo(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    file: str
    band: int = Field(ge=0)
    rank_from: int = Field(ge=1)
    rank_to: int = Field(ge=1)
    unit_count: int = Field(ge=0)
    card_count: int = Field(ge=0)


class DeckManifest(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    #: Changes whenever the deck content changes; the PWA keys its cache on it.
    deck_version: str
    built_at: datetime
    corpus: dict[str, int] = Field(default_factory=dict)
    unit_count: int = Field(ge=0)
    card_count: int = Field(ge=0)
    #: Cards a client can show today.
    glossed_card_count: int = Field(default=0, ge=0)
    trivial_count: int = Field(ge=0)
    contexts_generated: int = Field(ge=0)
    kinds: dict[str, int] = Field(default_factory=dict)
    units_file: str
    shards: list[ShardInfo]
    #: The model the page names when it writes a card for a word the deck
    #: does not have. Carried here because model ids live in this file and
    #: nowhere else (CLAUDE.md section 9), and the page cannot import it.
    model_generate: str = MODEL_GENERATE
    #: The verb-forms drill (owner, 2026-11-04): its file and a content hash
    #: of it. Additive and defaulted (rule 9). The hash is its own because the
    #: page caches deck files by URL and deck_version covers units and cards
    #: only; the page asks for ``verbs_file?v=<verbs_version>``.
    verbs_file: str | None = None
    verbs_version: str | None = None
    verb_count: int = Field(default=0, ge=0)
    #: The Komparativ/Superlativ drill (owner, 2026-12-01), the same way.
    adjectives_file: str | None = None
    adjectives_version: str | None = None
    adjective_count: int = Field(default=0, ge=0)


#: What the drill asks for the Perfekt: the auxiliary, as the learner types it.
Auxiliary = Literal["hat", "ist"]


class VerbFormsRecord(BaseModel):
    """One row of ``data/phrases/verb_forms.jsonl``: the past forms of one
    verb, or a rejection with why. Drafted by agy, checked by
    ``src/phrases/verb_forms.py``; keyed by the infinitive, because the deck
    can carry the same verb under two kinds."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    infinitive: str
    #: The English shown before the answer, used when the deck unit has none.
    gloss_en: str | None = None
    #: Third person singular, the usual form first; a separable verb's
    #: particle comes after it ("stand auf").
    praeteritum: list[str] = Field(default_factory=list)
    auxiliary: list[Auxiliary] = Field(default_factory=list)
    partizip: list[str] = Field(default_factory=list)
    accepted: bool
    reject_reason: str | None = None
    model: str
    generated_at: datetime


class VerbCard(BaseModel):
    """One verb as the drill asks it: the infinitive and its English, then
    Präteritum and Perfekt for er/sie/es. Every list holds the accepted
    answers, the usual one first."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: "pf:" and the infinitive's slug: its own FSRS unit, kept apart from the
    #: deck's units in the review log by that prefix.
    unit_id: str
    infinitive: str
    gloss_en: str
    #: The deck rank of the verb it comes from: the drill's order.
    rank: int = Field(ge=1)
    source_unit_id: str | None = None
    praeteritum: list[str] = Field(min_length=1)
    auxiliary: list[Auxiliary] = Field(min_length=1)
    partizip: list[str] = Field(min_length=1)
    #: The forms are what the weak-verb rule gives, so they can be worked out.
    weak: bool


class VerbsIndex(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    verbs: list[VerbCard]


class AdjectiveFormsRecord(BaseModel):
    """One row of ``data/phrases/adjective_forms.jsonl``: the Komparativ and
    Superlativ of one adjective, or a rejection with why ("not_gradable" for
    "tot" or "deutsch"). Drafted by agy, checked by
    ``src/phrases/adjective_forms.py``; keyed by the positive form."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    adjective: str
    #: The English shown before the answer, used when the deck unit has none.
    gloss_en: str | None = None
    #: The usual form first ("schneller"; "dunkler").
    komparativ: list[str] = Field(default_factory=list)
    #: The form after "am", without it ("schnellsten"). The attributive
    #: form after an article drops its last letter ("schnellste").
    superlativ: list[str] = Field(default_factory=list)
    accepted: bool
    reject_reason: str | None = None
    model: str
    generated_at: datetime


#: How an adjective's degree forms are made: by the plain rule
#: ("schnell, schneller, am schnellsten"), the rule with an umlaut ("alt,
#: älter, am ältesten"), or neither ("gut, besser, am besten").
AdjectivePattern = Literal["regular", "umlaut", "irregular"]


class AdjectiveCard(BaseModel):
    """One adjective as the drill asks it: the positive and its English, then
    the Komparativ and a Superlativ, "am schnellsten" or "der schnellste" by
    turns (owner, 2026-12-01). Every list holds the accepted answers, the
    usual one first."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: "kp:" and the adjective's slug: its own FSRS unit, kept apart from the
    #: deck's and the verb drill's in the review log by that prefix.
    unit_id: str
    adjective: str
    gloss_en: str
    #: The drill's order: the irregular ones first, then deck rank.
    rank: int = Field(ge=1)
    source_unit_id: str | None = None
    komparativ: list[str] = Field(min_length=1)
    #: After "am", without it.
    superlativ: list[str] = Field(min_length=1)
    pattern: AdjectivePattern
    #: Whether the Superlativ may be asked after an article ("der
    #: schnellste"); not for an adverb ("am ehesten", never "der eheste").
    attributive: bool = True


class AdjectivesIndex(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    adjectives: list[AdjectiveCard]


class UnitsIndex(BaseModel):
    """Every unit, no cards: what the triage screen loads."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    units: list[PhraseUnit]


class DeckShard(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    band: int = Field(ge=0)
    units: list[PhraseUnit]
    cards: list[PhraseCard]


class ReserveShard(BaseModel):
    """One letter of the reserve: the words the frequency floor keeps out.

    The deck teaches what the corpus uses often enough, so a word the corpus
    is thin in is never taught, however ordinary it is. The reserve holds
    those words, already mined and already carded, so the page can activate
    one the moment the learner asks for it: no build, no API call, no
    network beyond one file. Sharded by the first letter of the lemma,
    because a lookup knows the word it wants and nothing else.

    Nothing here is taught until the learner asks for it by name, which is
    also why it is not reviewed: an entry nobody looks up costs the bytes it
    occupies and nothing else.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    #: The folded first letter of every lemma in this shard, or "_" for a
    #: lemma that does not start with a-z.
    letter: str = Field(min_length=1, max_length=1)
    units: list[PhraseUnit]
    cards: list[PhraseCard]


class ReserveIndex(BaseModel):
    """What the page fetches once to know the reserve exists and how big it
    is. The shard for a word follows from its first letter, so there is no
    lemma-to-file map to keep in step."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: int = DECK_SCHEMA_VERSION
    built_at: datetime
    #: Letters that have a shard, sorted. A letter absent here has no words.
    letters: list[str]
    unit_count: int = Field(ge=0)
    card_count: int = Field(ge=0)
    #: The corpus sentence count below which a word is reserve rather than
    #: deck, recorded so a later build can tell why a word is on one side.
    deck_word_min_count: int = Field(ge=1)


# ==============================================================================
# Phase 2: the review log (the single source of truth for progress, rule 1)
# ==============================================================================

#: The three ratings the grader can produce. There is no "easy": the learner
#: never self-rates, the grade decides.
ReviewRating = Literal["again", "hard", "good"]
#: What happened to the typed answers, for the stats and for replay.
#: "inflection" was added 2026-10-06: the right word in the wrong form
#: ("starken" for "stark"). It rates "hard", not "again". Additive to a
#: persisted format (rule 8); an older reader of the log sees an outcome it
#: does not know on a review entry whose rating it does understand, and
#: ``derive_state`` reads the rating, never the outcome.
ReviewOutcome = Literal["exact", "translit", "typo", "inflection", "case", "wrong", "revealed"]


class ReviewEntry(BaseModel):
    """One graded card. ``ts`` is UTC; ``seq`` is the log's own counter, so two
    logs (laptop, phone) can be merged on ``(unit_id, ts)`` and replayed in
    order. ``deck_version`` records which deck the card came from."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["review"] = "review"
    seq: int = Field(ge=1)
    ts: datetime
    unit_id: str
    card_id: str
    rating: ReviewRating
    outcome: ReviewOutcome
    answers: list[str]
    expected: list[str]
    elapsed_ms: int = Field(ge=0)
    deck_version: str


class MarkEntry(BaseModel):
    """The learner marked a unit known (``known=True``, skipped by the
    scheduler) or unmarked it. ``source`` says where: the one-time triage, or
    the "Kannte ich schon" button in practice; ``known=False`` from any source
    brings a unit back.

    ``never`` is "Nie wieder zeigen": the same effect on the scheduler as
    ``practice`` (``known=True``, skipped) but recorded apart, because "I knew
    this already" and "do not teach me this" are different judgements and the
    owner wants to tell them apart later (2026-10-21).

    ``postpone`` is the odd one out, and it always carries ``known=False``: it
    does not skip the unit, it pushes it ``POSTPONE_STEP`` places down the
    introduction order and leaves it there. It is what "Später" should always
    have meant. Until 2026-10-20 that button wrote ``source="defer"`` with
    ``known=True``, which marked the unit known and dropped it for good,
    exactly like "Kannte ich schon" but under a label promising the opposite
    (owner: "what does the 'später' button do?"). ``defer`` is still read, so
    the old lines in the log keep replaying as they always did.

    ``leech`` (added 2026-11-22) is written by the page, not by a button: a
    unit failed ``LEECH_FAILS`` times is set aside exactly as ``postpone``
    sets one aside, and listed apart under "Schwierig".
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["mark"] = "mark"
    seq: int = Field(ge=1)
    ts: datetime
    unit_id: str
    known: bool
    source: Literal["triage", "practice", "defer", "postpone", "never", "leech"]


class IssueEntry(BaseModel):
    """The learner pressed "Problem melden" on a card.

    It rides the review log for the same reason a request does: the log is
    the one thing that already syncs off the phone, so a report written on
    the sofa reaches the laptop without the learner having to screenshot the
    card and describe it later (owner, 2026-10-20). It changes no state;
    ``derive_state`` skips it. ``scripts/read_issues.py`` prints these
    against the deck.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["issue"] = "issue"
    seq: int = Field(ge=1)
    ts: datetime
    unit_id: str
    card_id: str
    #: Free text from the learner. Empty is fine: the card alone is often
    #: enough to see what is wrong with it.
    note: str = ""
    deck_version: str = ""


class ResetEntry(BaseModel):
    """The learner started over. ``derive_state`` replays only what follows
    this line, so every unit is new again and the day's counters start from
    zero. The earlier entries stay in the file: the restart is auditable, and
    it reaches the other device like any other line rather than by deleting
    history behind its back."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["reset"] = "reset"
    seq: int = Field(ge=1)
    ts: datetime
    note: str = ""


class RequestEntry(BaseModel):
    """The learner added a word from the page, and it is taught from now on.

    The deck is a static artifact on GitHub Pages, so a word added on the
    phone cannot be written into it. It rides the review log instead, which
    already syncs between devices through the gist, and the other device
    replays this line and teaches the same unit. That is why the payload is
    here and not in a store of its own: one thing syncs, so one thing can be
    out of step.

    ``unit`` and ``cards`` carry the whole word, so the entry stands on its
    own. The reserve is committed and both devices could in principle fetch
    the same shard, but relying on that makes the feature depend on the
    other device having a deck new enough to have a reserve at all, on the
    shard still being there, and on a network at replay time. A word added
    on the phone then silently fails to appear on the laptop, which is the
    one thing this entry exists to prevent. The payload is a few hundred
    bytes per hand-added word.

    ``cards`` is empty only while a word is waiting for sentences, for
    instance when the model's daily quota ran out between adding the word
    and writing them. The unit is taught as soon as it has one.

    ``unit_id`` is always present and is always ``unit_id_for(kind, lemma)``,
    so a word added twice, or added here and mined into the deck later, is
    one unit with one history rather than two (rule 5, and the reason
    ``requested.yaml`` demands the kind rather than guessing it).
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["request"] = "request"
    seq: int = Field(ge=1)
    ts: datetime
    unit_id: str
    #: Where the unit came from, so the page knows whether to trust the deck
    #: for it and so a later audit can find every generated card.
    origin: Literal["deck", "reserve", "generated"]
    unit: PhraseUnit | None = None
    cards: list[PhraseCard] = Field(default_factory=list)


class CorrectionEntry(BaseModel):
    """The learner pressed "Als richtig werten" on a card the grader failed.

    Offered only for a near miss, the right word in the wrong form (owner,
    2026-10-22). The review it amends stays in the log as graded; replay uses
    ``rating`` in its place. It names the review by ``unit_id`` and
    ``review_ts`` rather than by seq, because seq is per device and two
    devices' logs are merged.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["correction"] = "correction"
    seq: int = Field(ge=1)
    ts: datetime
    unit_id: str
    review_ts: datetime
    rating: ReviewRating


LogEntry = ReviewEntry | MarkEntry | ResetEntry | RequestEntry | IssueEntry | CorrectionEntry

#: How many more units must be started before a postponed one comes back.
#: Fifty was the owner's number (2026-10-20): "ship that phrase like 50 in
#: the ranking"; a hundred since 2026-11-11 ("make spater button move
#: words for 100 not 50"). "Später" drops the unit's learning record, so it
#: is no longer "lernend", and it returns as a NEW unit after a hundred
#: others, at sixteen a day about a week. A unit postponed before the change
#: is replayed with the new step.
#:
#: Two earlier versions got this wrong. The first wrote known=True and
#: deleted the unit for good. The second pushed it fifty places down the
#: introduction order but kept its learning record, and later hid it for
#: twenty hours; either way a unit already in learning came back through the
#: due queue as a learning card, the owner's "geschehen" and "auftauchen" on
#: 2026-10-22 among them.
POSTPONE_STEP = 100

#: A unit failed this many times since it last entered learning is set
#: aside at its next failure, the way "Später" sets one aside: its record
#: goes and it comes back as a new unit after ``POSTPONE_STEP`` others. On
#: 2026-11-22 the 96 units the owner had failed five times or more took a
#: third of his reviews, and new units had all but stopped; he asked for
#: this rule. Eight is Anki's leech threshold.
LEECH_FAILS = 8

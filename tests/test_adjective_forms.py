"""The adjective drill's forms: the shape checks, the order, the cards and
their export (owner, 2026-12-01)."""

from datetime import UTC, datetime
from pathlib import Path

from src.contracts import AdjectiveFormsRecord, PhraseUnit, ReviewEntry
from src.engine.review_log import entries_for_mode, mode_of
from src.phrases.adjective_forms import (
    FIRST,
    adjective_cards,
    adjective_unit_id,
    answer_in_gloss,
    attributive,
    check_record,
    doubtful,
    drill_adjectives,
    pattern_of,
    regular_komparativ,
)
from src.phrases.export import check_deck, export_deck

T = datetime(2026, 12, 1, tzinfo=UTC)


def _record(
    adjective: str, komparativ: list[str], superlativ: list[str], gloss: str | None = None
) -> AdjectiveFormsRecord:
    return AdjectiveFormsRecord(
        adjective=adjective, gloss_en=gloss or f"{adjective}-ish", komparativ=komparativ,
        superlativ=superlativ, accepted=True, model="test", generated_at=T,
    )  # fmt: skip


def _unit(unit_id: str, kind: str, display: str, rank: int, gloss: str | None = None) -> PhraseUnit:
    return PhraseUnit.model_validate(
        {
            "unit_id": unit_id, "kind": kind, "lemma_key": display, "parts": [display],
            "display_de": display, "gloss_en": gloss, "sentence_count": 10, "rank": rank,
            "source": "mined", "card_count": 1,
        }
    )  # fmt: skip


def test_regular_komparativ_drops_the_e_where_german_does() -> None:
    assert regular_komparativ("schnell") == "schneller"
    assert regular_komparativ("leise") == "leiser"
    assert regular_komparativ("dunkel") == "dunkler"
    assert regular_komparativ("teuer") == "teurer"
    assert regular_komparativ("sicher") == "sicherer"


def test_pattern_tells_regular_umlaut_and_irregular_apart() -> None:
    assert pattern_of("schnell", "schneller") == "regular"
    assert pattern_of("alt", "älter") == "umlaut"
    assert pattern_of("gesund", "gesünder") == "umlaut"
    assert pattern_of("gut", "besser") == "irregular"
    assert pattern_of("dunkel", "dunkler") == "regular"


def test_check_record_shapes() -> None:
    assert check_record(_record("schnell", ["schneller"], ["schnellsten"])) is None
    assert check_record(_record("alt", ["älter"], ["ältesten"])) is None
    assert check_record(_record("dunkel", ["dunkler"], ["dunkelsten"])) is None
    assert check_record(_record("teuer", ["teurer"], ["teuersten"])) is None
    assert check_record(_record("leise", ["leiser"], ["leisesten"])) is None
    assert check_record(_record("schnell", [], ["schnellsten"])) == "missing_form"
    assert check_record(_record("schnell", ["schneller"], ["am schnellsten"])) == "not_one_word"
    assert check_record(_record("schnell", ["schnell"], ["schnellsten"])) == "komparativ_shape"
    assert check_record(_record("schnell", ["schneller"], ["schnellste"])) == "superlativ_shape"
    assert check_record(_record("schnell", ["rascher"], ["raschesten"])) == (
        "not_built_on_the_adjective"
    )
    assert check_record(_record("alt", ["älter"], ["altesten"])) == "umlaut_mismatch"


def test_check_record_holds_the_irregular_ones_to_their_forms() -> None:
    assert check_record(_record("gut", ["besser"], ["besten"])) is None
    assert check_record(_record("gut", ["guter"], ["gutesten"])) == "irregular_form"
    assert check_record(_record("oft", ["öfter"], ["häufigsten", "öftesten"])) is None
    assert check_record(_record("oft", ["öfter"], ["öftesten"])) == "irregular_form"


def test_answer_in_gloss_catches_a_form_in_the_english() -> None:
    assert answer_in_gloss(_record("gut", ["besser"], ["besten"], "good (besser)")) == "besser"
    assert answer_in_gloss(_record("gut", ["besser"], ["besten"], "good / well")) is None
    # a form inside an English word is not a leak
    assert answer_in_gloss(_record("arm", ["ärmer"], ["ärmsten"], "poor / armless")) is None


def test_doubtful_lists_what_the_dictionary_does_not_know() -> None:
    dictionary = frozenset({"schneller", "schnellsten", "schnellste"})
    assert doubtful(_record("schnell", ["schneller"], ["schnellsten"]), dictionary) == []
    assert doubtful(_record("schnell", ["schnellerer"], ["schnellsten"]), dictionary) == [
        "schnellerer"
    ]
    # the irregular table vouches for its own forms; an adverb has no
    # attributive form to check
    assert doubtful(_record("bald", ["eher"], ["ehesten"]), frozenset()) == []
    assert attributive("schnellsten") == "schnellste"


def test_drill_order_is_the_irregular_ones_then_the_deck_by_rank() -> None:
    units = [
        _unit("aj:schnell", "adjective", "schnell", 40),
        _unit("aj:gut", "adjective", "gut", 10),
        _unit("av:bald", "adverb", "bald", 230),
        _unit("aj:alt", "adjective", "alt", 20),
        _unit("av:heute", "adverb", "heute", 5),
        _unit("aj:angewiesen", "adjective", "angewiesen (auf)", 900),
    ]
    order = drill_adjectives(units)
    assert [a for a, _ in order] == [*FIRST, "alt", "schnell"]
    by_name = dict(order)
    assert by_name["gut"] is not None and by_name["gut"].unit_id == "aj:gut"
    assert by_name["bald"] is not None and by_name["bald"].unit_id == "av:bald"
    assert by_name["viel"] is None, "not a deck unit, asked all the same"


def test_adjective_cards_and_export_round_trip(tmp_path: Path) -> None:
    units = [
        _unit("aj:alt", "adjective", "alt", 20, gloss="old"),
        _unit("aj:schnell", "adjective", "schnell", 40),
        _unit("aj:tot", "adjective", "tot", 50, gloss="dead"),
        _unit("av:bald", "adverb", "bald", 230, gloss="soon"),
    ]
    records = {
        "gut": _record("gut", ["besser"], ["besten"], "good / well"),
        "bald": _record("bald", ["eher"], ["ehesten"]),
        "alt": _record("alt", ["älter"], ["ältesten"]),
        "schnell": _record("schnell", ["schneller"], ["schnellsten"], "fast"),
        "tot": _record("tot", [], []).model_copy(
            update={"accepted": False, "reject_reason": "not_gradable"}
        ),
    }
    cards = adjective_cards(units, records)
    assert [c.adjective for c in cards] == ["gut", "bald", "alt", "schnell"]
    assert [c.rank for c in cards] == [1, 2, 3, 4]
    by_name = {c.adjective: c for c in cards}
    assert by_name["alt"].gloss_en == "old", "the deck's English wins"
    assert by_name["schnell"].gloss_en == "fast", "the record's when the deck has none"
    assert by_name["alt"].pattern == "umlaut" and by_name["gut"].pattern == "irregular"
    assert by_name["schnell"].pattern == "regular"
    assert not by_name["bald"].attributive and by_name["alt"].attributive
    assert adjective_unit_id("groß") == "kp:gross"

    manifest = export_deck(units, [], tmp_path, adjectives=cards)
    assert manifest.adjectives_file == "adjectives.json" and manifest.adjective_count == 4
    assert check_deck(tmp_path) == []
    (tmp_path / "adjectives.json").write_text(
        (tmp_path / "adjectives.json").read_text(encoding="utf-8").replace("älter", "alter"),
        encoding="utf-8",
    )
    assert "manifest adjectives_version does not match the adjectives" in check_deck(tmp_path)


def _review(seq: int, unit_id: str) -> ReviewEntry:
    return ReviewEntry(
        seq=seq, ts=T, unit_id=unit_id, card_id=unit_id, rating="good", outcome="exact",
        answers=["x"], expected=["x"], elapsed_ms=1, deck_version="t",
    )  # fmt: skip


def test_each_mode_replays_only_its_own_units() -> None:
    log = [_review(1, "vb:gehen"), _review(2, "pf:gehen"), _review(3, "kp:alt")]
    assert [e.unit_id for e in entries_for_mode(log, "deck")] == ["vb:gehen"]  # type: ignore[attr-defined]
    assert [e.unit_id for e in entries_for_mode(log, "verbs")] == ["pf:gehen"]  # type: ignore[attr-defined]
    assert [e.unit_id for e in entries_for_mode(log, "adjectives")] == ["kp:alt"]  # type: ignore[attr-defined]
    assert mode_of("kp:alt") == "adjectives" and mode_of("aj:alt") == "deck"

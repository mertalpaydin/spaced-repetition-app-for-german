"""The Komparativ and Superlativ of the deck's adjectives, for their drill.

Owner, 2026-12-01: a tab like the verb drill that gives an adjective and its
English and asks the Komparativ ("schneller") and a Superlativ, "am
schnellsten" or "der schnellste" by turns. The irregular ones come first
(``FIRST``), then the deck's adjectives by rank; an adjective with no degrees
("tot", "deutsch") is left out.

The forms are drafted by agy (``scripts/agy_jobs.py adjective-forms``) into
``data/phrases/adjective_forms.jsonl`` and checked here, deterministically,
before anything is exported:

* shape: one word each; the Komparativ ends in -er and the Superlativ, as it
  stands after "am", in -sten; both are built on the adjective, with or
  without an umlaut, and carry the same umlaut;
* the irregular ones must give the forms ``IRREGULAR`` holds;
* every form should be a real German word (``carrier_validation``'s
  dictionary). As with the verbs, a form the dictionary does not know is
  reported for a reader (``doubtful``), not rejected.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable, Mapping
from pathlib import Path

from src.atomic_write import write_text_atomic
from src.contracts import AdjectiveCard, AdjectiveFormsRecord, AdjectivePattern, PhraseUnit
from src.lexicon.lemmatizer import normalise
from src.phrases.units import slug

DEFAULT_ADJECTIVE_FORMS_PATH = Path("data/phrases/adjective_forms.jsonl")

#: Where the forms cannot be worked out, and what they are: (Komparativ,
#: Superlativ after "am"), the usual one first. "am öftesten" is heard but
#: "am häufigsten" is the standard superlative of "oft".
IRREGULAR: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "gut": (("besser",), ("besten",)),
    "viel": (("mehr",), ("meisten",)),
    "gern": (("lieber",), ("liebsten",)),
    "groß": (("größer",), ("größten",)),
    "hoch": (("höher",), ("höchsten",)),
    "nah": (("näher",), ("nächsten",)),
    "bald": (("eher",), ("ehesten",)),
    "oft": (("öfter",), ("häufigsten", "öftesten")),
}

#: Asked first, in this order (owner's choice, 2026-12-01), whatever their
#: rank, and whether or not the deck carries them: "viel" and "gern" are no
#: deck units, "bald" and "oft" are adverbs.
FIRST: tuple[str, ...] = ("gut", "viel", "gern", "groß", "hoch", "nah", "bald", "oft")

#: Adverbs: their Superlativ only ever stands after "am". "der eheste" and
#: "der öfteste" are no German, so the drill never asks it after an article.
NO_ATTRIBUTIVE: frozenset[str] = frozenset({"bald", "oft", "gern"})

#: The deck's kinds whose units the drill takes after ``FIRST``.
DRILL_KINDS: frozenset[str] = frozenset({"adjective"})

_UMLAUT = str.maketrans("äöü", "aou")
_WORD = re.compile(r"[a-zäöüß]+")


def adjective_unit_id(adjective: str) -> str:
    return f"kp:{slug(adjective)}"


def attributive(superlativ: str) -> str:
    """The form after an article: "schnellsten" -> "schnellste"."""
    return superlativ[:-1]


def _plain(word: str) -> str:
    return word.translate(_UMLAUT)


def _root(adjective: str) -> str:
    """The adjective as the Komparativ builds on it: a final -e goes
    ("leise", "leiser"), so does the e of -el ("dunkel", "dunkler") and of
    -er after a diphthong ("teuer", "teurer")."""
    if adjective.endswith("e"):
        return adjective[:-1]
    if adjective.endswith("el") or adjective.endswith(("euer", "auer")):
        return adjective[:-2] + adjective[-1]
    return adjective


def regular_komparativ(adjective: str) -> str:
    return f"{_root(adjective)}er" if not adjective.endswith("e") else f"{adjective}r"


def pattern_of(adjective: str, komparativ: str) -> AdjectivePattern:
    if adjective in IRREGULAR:
        return "irregular"
    regular = regular_komparativ(adjective)
    if komparativ == regular:
        return "regular"
    if _plain(komparativ) == _plain(regular):
        return "umlaut"
    return "irregular"


def _umlauts(word: str) -> str:
    return "".join(sorted(c for c in word if c in "äöü"))


def check_record(record: AdjectiveFormsRecord) -> str | None:
    """Why the record cannot be exported, or None. Shape only; see
    ``doubtful`` for the dictionary."""
    if not (record.komparativ and record.superlativ):
        return "missing_form"
    if any(not _WORD.fullmatch(f) for f in [*record.komparativ, *record.superlativ]):
        return "not_one_word"
    adjective = record.adjective
    known = IRREGULAR.get(adjective)
    if known is not None:
        komparativ, superlativ = known
        if record.komparativ[0] != komparativ[0] or record.superlativ[0] != superlativ[0]:
            return "irregular_form"
        return None
    if not all(f.endswith("er") for f in record.komparativ):
        return "komparativ_shape"
    if not all(f.endswith("sten") for f in record.superlativ):
        return "superlativ_shape"
    stems = (_plain(adjective), _plain(_root(adjective)))
    if not all(_plain(f).startswith(stems) for f in [*record.komparativ, *record.superlativ]):
        return "not_built_on_the_adjective"
    if _umlauts(record.komparativ[0]) != _umlauts(record.superlativ[0]):
        return "umlaut_mismatch"
    return None


def answer_in_gloss(record: AdjectiveFormsRecord) -> str | None:
    """A form the English gives away, or None: the English is shown before
    the answer (rule 3)."""
    gloss = f" {record.gloss_en or ''} ".lower()
    forms = [*record.komparativ, *record.superlativ, *map(attributive, record.superlativ)]
    for form in forms:
        if re.search(rf"(?<![a-zäöüß]){re.escape(form.lower())}(?![a-zäöüß])", gloss):
            return form
    return None


def doubtful(record: AdjectiveFormsRecord, dictionary: frozenset[str]) -> list[str]:
    """Forms nothing vouches for: not in ``IRREGULAR`` and not a word the
    dictionary knows, the attributive form included."""
    known = IRREGULAR.get(record.adjective, ((), ()))
    vouched = {*known[0], *known[1]}
    forms = [*record.komparativ, *record.superlativ]
    if record.adjective not in NO_ATTRIBUTIVE:
        forms += map(attributive, record.superlativ)
    return [f for f in forms if f not in vouched and normalise(f) not in dictionary]


def drill_adjectives(units: Iterable[PhraseUnit]) -> list[tuple[str, PhraseUnit | None]]:
    """(adjective, source unit) for every adjective the drill asks, in its
    order: ``FIRST``, each with the deck unit of that name if there is one,
    then the deck's adjectives by rank, one per word. A display with a space
    or a bracket in it is a phrase ("angewiesen (auf)") and waits."""
    units = sorted(units, key=lambda u: u.rank)
    by_display: dict[str, PhraseUnit] = {}
    for unit in units:
        by_display.setdefault(unit.display_de, unit)
    out: list[tuple[str, PhraseUnit | None]] = [(a, by_display.get(a)) for a in FIRST]
    seen = set(FIRST)
    for unit in units:
        adjective = unit.display_de
        if unit.kind not in DRILL_KINDS or not _WORD.fullmatch(adjective) or adjective in seen:
            continue
        seen.add(adjective)
        out.append((adjective, unit))
    return out


def adjective_cards(
    units: Iterable[PhraseUnit], records: Mapping[str, AdjectiveFormsRecord]
) -> list[AdjectiveCard]:
    """The drill's adjectives: every one with an accepted, well-formed record
    and an English to show, ranked by its place in ``drill_adjectives``."""
    cards: list[AdjectiveCard] = []
    for adjective, unit in drill_adjectives(units):
        record = records.get(adjective)
        if record is None or not record.accepted or check_record(record):
            continue
        gloss = (unit.gloss_en if unit is not None else None) or record.gloss_en
        if not gloss:
            continue
        cards.append(
            AdjectiveCard(
                unit_id=adjective_unit_id(adjective),
                adjective=adjective,
                gloss_en=gloss,
                rank=len(cards) + 1,
                source_unit_id=unit.unit_id if unit is not None else None,
                komparativ=list(record.komparativ),
                superlativ=list(record.superlativ),
                pattern=pattern_of(adjective, record.komparativ[0]),
                attributive=adjective not in NO_ATTRIBUTIVE,
            )
        )
    return cards


def adjectives_version(cards: Iterable[AdjectiveCard]) -> str:
    digest = hashlib.sha1()
    for card in cards:
        digest.update(card.model_dump_json().encode("utf-8"))
    return digest.hexdigest()[:12]


def load_records(path: Path = DEFAULT_ADJECTIVE_FORMS_PATH) -> dict[str, AdjectiveFormsRecord]:
    if not path.exists():
        return {}
    out: dict[str, AdjectiveFormsRecord] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            record = AdjectiveFormsRecord.model_validate_json(line)
            out[record.adjective] = record
    return out


def save_records(
    records: Iterable[AdjectiveFormsRecord], path: Path = DEFAULT_ADJECTIVE_FORMS_PATH
) -> None:
    ordered = sorted(records, key=lambda r: r.adjective)
    write_text_atomic(
        path,
        "".join(
            json.dumps(r.model_dump(mode="json"), ensure_ascii=False, sort_keys=True) + "\n"
            for r in ordered
        ),
    )

# Building the phrase deck

The phase 1 runbook. `scripts/build_phrase_deck.py` is the only entry point;
everything it writes is under `data/phrases/build/` (gitignored) until the
export stage writes `web/data/deck/` (committed; GitHub Pages serves it).

## Inputs

| Input | Path | Notes |
|---|---|---|
| Tatoeba German sentences | `data/raw/_extract/tatoeba_deu.tsv` | `id<TAB>lang<TAB>sentence`, gitignored, staged by hand |
| Leipzig news 2025 | `data/raw/_extract/leipzig_news_2025.txt` | 1M lines, `id<TAB>sentence`, gitignored |
| Leipzig news 2024, mixed 2011, web 2021 | `data/raw/_extract/<package>-sentences.txt` | 1M lines each; the `-sentences.txt` member of each `*_1M.tar.gz` from `downloads.wortschatz-leipzig.de/corpora/` |
| OpenSubtitles 2018, German | `data/raw/_extract/opensubtitles_2018_sample.txt` | a seeded 1M-line reservoir sample of plausible carriers from OPUS `v2018/mono/de.txt.gz`, numbered |
| Gloss store | `data/fixtures/translations/de_en.jsonl` | operational, gitignored, never delete; only `azure`/`gemini` rows become cards |
| Frequency list | `data/fixtures/corpus/frequency/de_opensubtitles2018_top50k.txt` | surface ranks, used for the trivial flag |
| CEFR lemmas | `data/fixtures/corpus/vocab_levels.json` | |
| Verb government | `data/fixtures/verb_government/lexicon.v1.jsonl` | frozen fixture; reflexive pronoun case fallback |
| Curated lists | `data/phrases/*.yaml` | see below |

A missing corpus file is an error. The build never produces a smaller deck
silently. `--no-default-extras` reads only Tatoeba and Leipzig news 2025;
`--extra-corpus name=path` adds another `id<TAB>sentence` file.

Ranking uses the mean, over the corpora, of a unit's sentences per million
sentences of that corpus, so a 400k everyday corpus and a 1M news corpus get
one vote each and no register dominates. Thresholds still use raw counts.
Subtitle lines become cards only when the sentence validator passes them.

## The curated lists

| File | Holds | Effect |
|---|---|---|
| `connectors.yaml` | connectors and two-part connectors, with forms, POS guards, `needs_context_when_initial`, `trivial` | matched, never mined |
| `idioms.yaml` | fixed expressions as token patterns with `max_gap` | matched, never mined |
| `verb_prep_seed.yaml` | verb + preposition (and reflexive) units with case, CEFR, gloss | unit whatever the counts say; seed case wins, disagreement reported |
| `collocation_seed.yaml` | noun-verb, adjective-noun or adjective-verb collocations with display form, CEFR, gloss | unit whatever the association says |
| `trivial_stoplist.yaml` | lemma keys flagged trivial | skipped by the scheduler by default |
| `exclude.yaml` | lemma keys dropped outright, each with its reason | the curation round; grows from `report.json` and from reviews |
| `excluded_cards.yaml` | card ids a review rejected | never selected again |
| `unit_overrides.yaml` | reviewer corrections: case, citation form, CEFR | applied after the unit decision |
| `requested.yaml` | words the owner asks for by hand, each with its kind | unit whatever the frequency floor says, and taught before the mined units |

## Stages

```
uv run python scripts/build_phrase_deck.py --stage parse     # 2-3 h: spaCy over six corpora, 4.1M sentences
uv run python scripts/build_phrase_deck.py --stage mine      # ~1 min (~15 when the cache rebuilds): build/units.jsonl, build/report.json
uv run python scripts/build_phrase_deck.py --stage cards     # ~3 min: build/cards.jsonl, wanted_carriers.txt
uv run python scripts/build_phrase_deck.py --stage reserve   # ~40 min: web/data/deck/reserve/, the words below the floor
uv run python scripts/build_phrase_deck.py --stage export    # seconds: web/data/deck/, the JSON schema fixture
uv run python scripts/build_phrase_deck.py --stage all       # the four above, never contexts
uv run python scripts/build_phrase_deck.py --check           # validate web/data/deck/ (CI, no corpus needed)
```

Every stage is deterministic and idempotent over `build/`; re-run `mine`
after editing a curated list without re-parsing. A lock file in `build/`
stops two builds from overlapping.

### The build caches

`mine` and `cards` both need every occurrence the parse wrote, canonicalised.
That pass over the 3 GB `occurrences.jsonl` cost about 15 minutes in each
stage on every run, so a one-line fix to `requested.yaml` cost over an hour of
build (2026-10-28). It now runs once and is kept in `build/cache/`:

- `parse_stats.pickle`, the miner's tally of the parse file, and
  `parse_canonical.tsv`, its canonical occurrences, each tagged with the unit
  ids it can serve, so `cards` parses only the lines its units can use.
  `parse_key.json` records what they were made from: the parse file's size
  and timestamp, the vocabulary, dictionary, frequency and government files,
  and a digest of the code that canonicalises (`src/phrases/units.py`
  without `UnitBuilder`, and every `src` module it imports). When any of
  those changes, the next `mine` or `cards` says so and rebuilds the cache
  (about 15 minutes). A change to a curated list or to a decision in
  `UnitBuilder` does not.
- `carrier_verdicts.json`, the carrier validator's verdict per sentence,
  keyed on the validator's code, the spaCy model and the dictionary. A rerun
  validates only the sentences it has not seen.

The small occurrence files of the targeted stages (requests, expressions,
written cards) are always read fresh, after the parse file, exactly as one
pass over every file would read them. A cache never changes the output: a
rerun from it writes the same bytes as a cold run, which the golden test
checks. To force a cold run, delete `build/cache/`.

### Words the owner asks for

Add the word to `data/phrases/requested.yaml` with its kind, run `--stage
mine`, and read the report's `requested` buckets. A word that is already
mined, or that is only under the frequency floor, is now a unit and is
taught before every mined one; nothing else is needed.

`requested_missing` is the case that needs work: the corpus uses the word
but no sentence that uses it has an English gloss, so the parse emitted no
occurrence for it at all.

```
uv run python scripts/build_phrase_deck.py --stage requests   # minutes: finds and parses its corpus sentences
uv run python scripts/monthly_translation_topup.py \
    --carriers-file data/phrases/build/requested_carriers.txt --carriers-only
uv run python scripts/build_phrase_deck.py --stage mine       # now the word is a unit
uv run python scripts/build_phrase_deck.py --stage cards
```

The translation step is Azure F0, free, and it is the owner's call: ask
before running it, and check `data/fixtures/translations/azure_f0_ledger.json`
afterwards. It reads only the carriers file, so it spends a few thousand
characters of the 2,000,000, not the month.

A key the stage names as NOT IN THE CORPUS has no sentence that teaches it.
Nothing can be built for that word; remove it from `requested.yaml` or
accept that it stays card-less.

### What each stage decides

- **parse** writes one `Occurrence` per match per sentence, generously.
  Detectors: verb + preposition (`op`/`mo` prepositions on a lexical verb,
  time and measure frames excluded), reflexive verbs (pronouns with
  `Reflex=Yes` or subject agreement), separable verbs (`svp` particle;
  fused infinitives and participles), noun-verb, adjective-noun and
  adjective-verb collocations (`cvc` for Funktionsverbgefüge), connectors and
  idioms from the lists, and the single words.

  The **single-word detector** (`src/phrases/mining/words.py`) is bounded in
  two ways a phrase detector is not, because a common word occurs in millions
  of sentences. It emits only from sentences that already carry an Azure or
  Gemini gloss, since `select_cards` could never use any other sentence, and
  at most `--word-cap` sentences per word per corpus (12). Its frequency for
  the ranking therefore does NOT come from the occurrence tally: it comes
  from `lemma_counts.json`, which counts every sentence. A word must be in
  the CEFR list or the dictionary filter to be emitted at all, so names and
  typos never enter; the frequency threshold is applied in `mine`, where it
  is cheap to re-tune.

  The tagger calls a predicative adjective an adverb ("er nimmt das ernst"),
  so ADJ and ADV are both emitted under the provisional kind `adjective` and
  `mine` settles which a lemma mostly is. Keying on the token's part of
  speech would teach one word twice.

  The parse also counts surface 2-to-4-grams over the commonest 20,000
  words, for the expression kind, over the glossed sentences only.
  `--no-ngrams` skips it.
- **mine** applies the thresholds in `src/phrases/units.py` (`Thresholds`):
  count, verb ratio and lift for verb + preposition; share or hand list for
  reflexives, with `sich V prep` replacing `sich V` when it covers 60%; a
  fused-only separable verb is dropped; collocations need count, both lemmas
  attested 20 times, G² ≥ 15.13 and lift ≥ 5, capped per verb and per noun.
  A single word needs `word_min_count` sentences, or to be a component of an
  accepted collocation: "Frage", "stellen" and "eine Frage stellen" are three
  units by design. An adjective + verb pair needs its modifier to be used as
  an adjective somewhere, or every adverb that modifies a verb would qualify.

  **Words and phrases are interleaved, not sorted together.** A word is at
  least as frequent as any phrase containing it, so one ranking by frequency
  would put some two thousand words before almost every phrase.
  `Thresholds.word_share` (0.6) is the proportion of the ranking given to
  single words; each group keeps its own frequency order. Flags trivial
  units: a single word inside the 300 commonest is trivial, as a connector
  is. Writes
  `report.json`: top 200 per kind, rejections by reason, seed disagreements,
  zero-hit curated entries.
- **cards** picks from the whole corpus: one occurrence of the unit per
  sentence, no Konjunktiv I, no answer token repeated outside the gaps, no
  stray quotation mark, passes `carrier_validation`, not on the excluded
  list; covers distinct surface forms first, a glossed sentence winning a
  tie, then fills to 6 per unit (2 for trivial ones). A card without an
  Azure or Gemini gloss is exported with `gloss_en: null` and is not shown
  until glossed. Writes `wanted_carriers.txt`: every chosen sentence still
  without a gloss, for the monthly Azure job.

  **A card the deck at `--out` already shows keeps its place** (2026-11-04).
  Its cards with English are chosen first, still subject to every rule above
  and to the excluded list, and a sentence that gains English later fills
  only an empty or hidden slot. Without this, a month of new glosses swapped
  shown, reviewed cards for unread ones because a shorter sentence had become
  eligible: 363 in the top 1500 after the November run. `--fresh-cards`
  chooses every card afresh, ignoring the deck.
- **export** joins accepted contexts, sets `card_count`, and writes
  `manifest.json`, `units.json` and `shards/band_NNN.json` (200 units each,
  ranked). `deck_version` is a content hash.

## The verb drill

The page's "Verben" screen asks a verb and its English and wants the
Präteritum and the Perfekt for er/sie/es ("ging", "ist gegangen"); owner,
2026-11-04. Its verbs are the deck's plain and separable verbs, one per
infinitive in deck rank order, with "sein" and "tun" in front because the
deck does not carry them as verb units. Reflexive verbs wait for a second
version.

The forms live in `data/phrases/verb_forms.jsonl` (committed, keyed by the
infinitive) and are drafted by agy:

```
uv run python scripts/agy_jobs.py verb-forms                 # only the verbs not yet stored
uv run python scripts/agy_jobs.py verb-forms --slice 0/3 --verb-forms <file> --skip-done-in data/phrases/verb_forms.jsonl
```

`--slice` lets several agents run side by side into files of their own, to
be merged into the store afterwards. Every row is checked by
`src/phrases/verb_forms.py` before it counts: a separable verb's particle
after the verb in the Präteritum and in front in the participle, an
auxiliary of "hat" or "ist", no answer in the English. `doubtful` lists the
forms the real-word dictionary does not know; read those before an export,
because "gehte" and "gegeht" look regular and are wrong.

`--stage export` writes `web/data/deck/verbs.json` and names it in the
manifest with a hash of its own (`verbs_version`), which the page puts in the
file's URL so the service worker never serves a stale one. The drill's units
are `pf:` ids in the same review log; each mode replays only its own entries
(`entries_for_mode` in `src/engine/review_log.py`, `entriesForMode` in
`web/lib/log.js`), so a verb review never spends the sentence deck's daily
budget. Its allowance is "Verben pro Tag" and "Neue Verben pro Tag" in the
settings.

## The adjective drill

The page's "Adjektive" screen asks an adjective and its English and wants
the Komparativ and a Superlativ, after "am" or after "der" by turns ("älter",
"am ältesten" or "der älteste"); owner, 2026-12-01. The irregular ones come
first (`FIRST` in `src/phrases/adjective_forms.py`: gut, viel, gern, groß,
hoch, nah, bald, oft), then the deck's adjectives in rank order. One with no
degrees ("tot", "deutsch", "wirklich") is left out. The adverbs bald, oft
and gern are only ever asked after "am", since "der eheste" is no German.

The forms live in `data/phrases/adjective_forms.jsonl` (committed, keyed by
the adjective) and are drafted by agy:

```
uv run python scripts/agy_jobs.py adjective-forms             # only the adjectives not yet stored
uv run python scripts/agy_jobs.py adjective-forms --limit 30  # a trial
```

Every row is checked by `src/phrases/adjective_forms.py` before it counts:
one word each, a Komparativ in -er and a Superlativ in -sten built on the
adjective, the same umlaut in both, and the irregular ones held to the forms
in `IRREGULAR`. The job ends by listing the forms the real-word dictionary
does not know; read those before an export.

`--stage export` writes `web/data/deck/adjectives.json` and names it in the
manifest with its own hash (`adjectives_version`), as for the verbs. The
drill's units are `kp:` ids in the same review log, replayed apart from the
deck and the verb drill (`entries_for_mode`), with their own allowance,
"Adjektive pro Tag" and "Neue Adjektive pro Tag" (20 and 5).

## The reserve, and the page's add-a-word button

`--stage reserve` mines and cards the words the deck's frequency floor keeps
out, so the page can teach one the moment the learner asks for it. Same
occurrences, same curated lists, same kind rules, same exclusions: the only
threshold that moves is `word_min_count`, 100 down to 8. Measured 2026-09-23:
6,207 units, 7,727 cards, 24 shards by first letter, 6.1 MB, of which 1,692
units have no glossed carrier and carry no card.

Three things worth knowing before changing it.

- **It is keyed off the EXPORTED deck**, `web/data/deck/units.json`, not off
  `build/units.jsonl`. The two drift: on 2026-09-23 the build directory still
  held five units from a verification run of `requested.yaml` that the deck
  never shipped, and the reserve duly left out `stur` and `bewoelkt` as
  already taught while the learner had no way to reach either.
- **A unit with no card is kept, not dropped.** Dropping them cost exactly
  the words the owner asked for: `ledig` and the ADJECTIVE reading of `stur`
  are mined happily and have no surviving glossed carrier, so dropping them
  left `stur` represented only by `die Stur`, a surname the tagger read as a
  noun. A card-less unit still carries the kind, the citation form and the
  article, which is what the page needs to ask a model for a sentence.
- **Both readings ship.** `braten` is a verb and a noun, `stur` an adjective
  and (in the corpus) a surname. The page offers every reading and the
  learner picks; the kind is never guessed, because the unit id derives from
  it and a wrong guess forks the review log.

The reserve is not reviewed. Nothing in it is taught until the learner names
the word, so an entry nobody looks up costs only the bytes it occupies.

A word the reserve has no unit for at all (`Haehnchen`: 46 corpus sentences,
none glossed, so it was never mined) is written by Gemini in the browser,
from the owner's own key. That is the one call outside `src/llm/client.py`;
CLAUDE.md rule 4 states the waiver and its bounds, and `web/lib/gemini.js`
carries the cache, the per-attempt record, the RPM/RPD distinction and the
daily ceiling that pay for it.

## Words the corpus does not use at all

`--stage write-cards` is the last resort for a requested word. Of the owner's
list of 2026-10-07, six words ("Angestellte", "aufgrund", "dazu", "dieselbe",
"solche", "wodurch") had not one corpus sentence between them, so the choice
was to refuse those words or to write their sentences; he chose to write them.

```
uv run python scripts/build_phrase_deck.py --stage write-cards                  # says what it would do
uv run python scripts/build_phrase_deck.py --stage write-cards --write-cards --approved-by-owner
uv run python scripts/build_phrase_deck.py --stage mine                         # picks up the new occurrences
```

Opt-in, free lane, refused without `--approved-by-owner`, like every model
stage here. A written sentence is stored as an ordinary gloss (source
`gemini`, which rule 9 allows on a card) and then handed to the REAL parser
and detectors, so its occurrence is the same shape as a mined one. Before
that it must clear every gate a corpus sentence clears
(`src/phrases/written_carriers.py`): the surface form must really occur in
the sentence so the gap lines up (rule 6), the English must not quote the
German it translates (rule 2), the gloss must pass `gloss_is_sane`, and the
sentence must pass `carrier_validation`'s 21 rules.

`web/lib/gemini.js` does the same job in the browser for a word the learner
adds there. The two prompts and gates are deliberately alike; change one and
change the other.

### Glossing when Azure's month is closed

Once Azure refuses a month on quota, `monthly_translation_topup.py` sends
nothing at all until the month rolls over, Gemini fallback included: the
fallback catches a batch Azure refuses mid-run, it is not a route into a
closed month. To gloss a handful of carriers anyway, use the gloss job with
the free lane:

```
uv run python scripts/api_jobs.py glosses --wanted <carriers file> --free-lane-only --approved-by-owner
```

Cards use six carriers per unit, so trim the carriers file first rather than
glossing every sentence the corpus offers for a word.

## The one model stage

```
uv run python scripts/build_phrase_deck.py --stage contexts --generate-contexts --approved-by-owner
```

Cards whose connector opens the sentence need a preceding sentence. The stage
asks `gemini-3.5-flash-lite` on the free lane only (refuses without
`GEMINI_FREE_API_KEY`), parses the JSON strictly, rejects deterministically
(length, punctuation, quotes, the connector itself, `carrier_validation`),
and stores every result in `data/phrases/contexts.jsonl` (committed) so a
re-run never re-asks. Without both flags it reports and does nothing. The
owner approves each run in chat on top of the flag.

## The unit glosses (opt-in, the second model stage)

```
uv run python scripts/build_phrase_deck.py --stage unit-glosses --generate-unit-glosses --approved-by-owner
```

Mined units have no English of their own until this stage asks
`gemini-3.5-flash-lite` for one to three renderings per unit, most common
first, one sense each when the phrase has several ("sich vorstellen: to
imagine / to introduce oneself"). Units go in rank order, 40 per call, with
the unit's shortest card sentence as an example; the free lane is used
first and the paid lane takes the overflow. Replies are parsed strictly and
checked for shape (empty, German echoed back, over 60 characters) and every
result lands in `data/phrases/unit_glosses.jsonl` (committed) so a re-run
never re-asks. The export stage joins the accepted renderings with " / "
into `gloss_en`; curated glosses always win. First run 2026-09-12: 182
calls, 7,245 units, approved by the owner for up to 2 USD.

## Growing the deck (the recurring round)

The Windows task "LLA monthly translation" (`run-monthly-translation.cmd`,
owner's machine, daily) spends Azure's free allowance on the sentences the
last build asked for in `build/wanted_carriers.txt`. It never rebuilds the
deck: new cards are reviewed before they reach the learner. The rebuild is
a manual round, every month or two:

```bash
uv run python scripts/build_phrase_deck.py --stage cards
uv run python scripts/build_phrase_deck.py --stage export
uv run python scripts/review_deck.py batches <dir> --card-batch 200
uv run python scripts/api_jobs.py review <dir> --approved-by-owner
uv run python scripts/review_deck.py apply <dir>/findings --round <label>
uv run python scripts/build_phrase_deck.py --stage cards
uv run python scripts/build_phrase_deck.py --stage export
git add web/data/deck data/phrases docs/audits && git commit && git push
```

`batches` lists only cards no reviewer has read; if it lists none, stop
after the first export. Repeat review, apply and rebuild until it lists
nothing. Run `--stage mine` first when the store gained many sentences, so
ranks and overrides refresh. Units keep their ids across rebuilds, so an
existing review log keeps working.

## The API jobs (when the agent quota is spent)

```
uv run python scripts/api_jobs.py glosses --approved-by-owner            # build/wanted_carriers.txt, 50 a call
uv run python scripts/api_jobs.py review <batch-dir> --approved-by-owner  # the card batches review_deck.py wrote
```

The same two jobs through `src/llm/client.py`: sentence glosses on
`gemini-3.5-flash-lite` into the translation store (`source="gemini"`,
same shape checks as the agent job), and the card review on
`gemini-3.7-flash`, writing `findings/<batch>.jsonl` in the shape
`review_deck.py apply` reads. Free lane first, paid overflow, one cost-log
row per call, and both refuse without `--approved-by-owner`. First used
2026-09-12 under a 2 USD allowance: 1,290 glosses and 15 review batches
for 0.46 USD.

## The agent jobs (no API spend)

Since 2026-09-09 the context sentences and the glosses come from the Gemini
agent (`agy`, the Antigravity CLI, headless) rather than the API stage above,
at the owner's instruction; the API stage stays as the fallback.

```
uv run python scripts/agy_jobs.py contexts                       # sentence-initial connector cards
uv run python scripts/agy_jobs.py glosses --max-batches 400      # build/wanted_carriers.txt, 150 a batch
```

Both treat the agent's output as untrusted: contexts go through the same
deterministic checks as the API stage; glosses are checked for shape and
stored in the translation store with `source: "gemini"`. The gloss job stops
after two empty batches in a row, which is how a spent quota looks. Then
`--stage cards`, `--stage export`, commit `web/data/deck/`.

## Growing the deck

Cards are picked first and glossed afterwards. The monthly Azure job
(`docs/monthly-translation-job.md`) reads `build/wanted_carriers.txt` as
pass 0, so each month's 2,000,000 characters go to the sentences the deck
wants first. After it runs: `--stage cards` then `--stage export`, commit
`web/data/deck/`.

## Review

Zero-defect policy: every card is read before a learner sees it, by two
reviewers from different vendors. The record of each round is in
`docs/audits/phase-1-review/`. `scripts/review_deck.py` drives it:

```
uv run python scripts/review_deck.py batches <dir>              # cards and units not yet reviewed
uv run python scripts/review_deck.py gemini <dir>               # Gemini via the agy CLI, one process per batch
uv run python scripts/review_deck.py apply <dir>/findings --round <label>
```

The Claude pass is run from the agent session, one agent per batch file,
writing the same findings shape into `<dir>/findings/`. `apply` turns the
findings into curated-list entries with the reviewer's reason on every line
and records the round's findings and reviewed ids under `docs/audits/`.
Systematic causes become code rules with tests. After a rebuild, `batches`
writes only what no round has read yet; the loop ends when a rebuild adds
nothing new.

## Tuning

Ranking: `per_million` is a weighted mean over the corpora of sentences
per million, `SOURCE_WEIGHTS` in `src/phrases/units.py` (everyday corpora
ten, the rest one). Raise the everyday weight to push news register down.

Read `build/report.json` after every build. Noise goes into `exclude.yaml`;
a missing unit goes into a seed list; a threshold change is a code change to
`Thresholds` with the report numbers in the commit body. The golden test
`tests/test_build_phrase_deck.py` pins the output over a 300-line sample, so
any of those changes needs its expected files regenerated in the same commit.

# Project state, 8 October 2026

Written for the next person to work on this repository. It says what the
project is, what is built, what is not, and what will trip you up.

Read `README.md` first for setup. Read `CLAUDE.md` for the rules. Open work is
in `TODO.md`, by phase.

---

## What this is

A personal, German-only vocabulary spaced-repetition trainer. The learner reads
a real German sentence with the tokens of one unit blanked, sees the sentence's
English translation, and types the missing tokens. FSRS schedules the units;
they are introduced most-frequent first, trivial function words are skipped,
and a one-time triage lets the learner mark units already known.

A unit is a **single word** (a noun cited with its gender, a verb, an adjective,
an adverb) or a **phrase**: a verb with its preposition (`warten auf`), a
reflexive verb (`sich interessieren für`), a separable verb (`aufstehen`), a
noun-verb, adjective-verb or adjective-noun collocation (`eine Entscheidung
treffen`, `ernst nehmen`), a connector including two-part ones (`trotzdem`,
`zwar … aber`), a curated idiom, or a mined fixed expression (`auf jeden Fall`).
A unit may be discontinuous in the sentence and is taught across its surface
forms, never as one fixed string. Sentence-initial connectors get a generated
preceding sentence so the connector has something to connect.

Until 2026-09-20 the deck taught phrases only. Single words were out of scope
by an assumption nobody had checked with the owner, and the check against his
own Lingvist list is what surfaced it; see the entry for that date below.

## Where it came from

Until 2026-09-08 this repository was an interleaved German grammar trainer.
It was shut down that day after its first bank audit found 3.7% defective
items, 76% of them wrong topic attribution that the design could not catch
(`docs/audits/cycle-31-bank-audit.md`). The owner decided to salvage the
corpus, the translation store, the sentence validator and the frequency data
into a phrase trainer instead.

The grammar trainer's code survives on `main` and `feat/generate-then-blank`.
Its design record (`docs/plan/`, `docs/00-` to `04-*.md`,
`docs/building-the-bank.md`, `docs/known-defects.md`) carries a dated STALE
header and is kept for the reasoning, not as instructions. Since 2026-09-20
none of it is tracked by git: it lives on the owner's machine only, because
the repository is public and none of it helps a visitor. The same goes for
`docs/audits/`, which is
untouched.

## The phases

Owner's instruction: strictly ordered, each confirmed before the next starts.

1. **Exercise generation.** Mine every phrase kind from the corpus, pick
   glossed sentences, export a deck. If the mined units are junk, stop here.
2. **FSRS and a terminal client.** Usable on the laptop without any web part.
3. **The PWA.** GitHub Pages, offline, phone. Least critical.

---

## What is built and working

As of 2026-09-08, phase 0 (the prune) is done on branch `feat/phrase-deck`.

- **The corpus reader.** `scripts/corpus_reading.py` reads both corpora: about
  400,000 Tatoeba and 205,000 Leipzig lines under `data/raw/_extract/`.
- **The sentence validator.** `src/phrases/carrier_validation.py`,
  21 deterministic rules over a spaCy parse, measured on the grammar trainer.
  It is the only module that loads the German parser.
- **Verb tables and government.** `src/phrases/paradigms.py` (reflexive hand
  lists, modal and auxiliary lemmas, prefix tables) and
  `src/phrases/verb_government.py` over the frozen fixture
  `data/fixtures/verb_government/lexicon.v1.jsonl` (2,720 verbs, corpus
  counts of reflexive and object case).
- **Frequency and CEFR.** `src/lexicon/` with the OpenSubtitles 50k list and
  a 16,825-lemma CEFR list.
- **The gloss store and its top-up.** `data/fixtures/translations/de_en.jsonl`
  holds 289,397 records, of which only the Azure and Gemini ones may be shown. `scripts/monthly_translation_topup.py` spends Azure's free 2,000,000
  characters a month and now takes `--carriers-file` so the deck can steer it.
- **The LLM client** with cost log, cache and the two-lane policy, unchanged.
  `client_from_env` moved to `src/llm/env.py`.
- **The FSRS wrapper** (`src/engine/fsrs.py`, over the `fsrs` package) and the
  typo grader, kept for phase 2.
- **903 tests pass.** `ruff`, `ruff format --check` and
  `mypy --strict src/ scripts/` are clean. Coverage on `src/` is 87%.

- **The deck build, phase 1.** `scripts/build_phrase_deck.py` parses both
  corpora once (about 80 minutes over the six corpora), mines every kind, ranks units by
  distinct sentence count, picks glossed cards covering distinct surface
  forms, and exports `data/deck/` with a content-hashed `deck_version`.
  `docs/phrase-deck.md` is the runbook; `data/phrases/build/report.json` is
  what to read after a build. The one model stage (context sentences for
  sentence-initial connectors) is opt-in and has not been run.

- **Eight review rounds on the first deck, 2026-09-08/09.** Every unit and
  every card was read by Claude Opus agents under the owner's zero-defect
  policy (`docs/audits/phase-1-review/`). All systematic causes are rules
  with tests; the rest are curated-list entries with reasons.
- **The wide corpus, 2026-09-09.** Six sources (Tatoeba, three Leipzig 1M
  packages, the full 2025 news file, an OpenSubtitles sample), ranked by the
  mean per-source sentences per million so no register dominates. Parsing
  takes about six hours; `--stage mine` onward reruns from the stored parse.
- **The stepped review, from 2026-09-09.** The wide-corpus deck is read from
  the top of the ranking down, by Claude Opus and Gemini Flash (the
  `gemini-executor` skill), with a rebuild after each step so the rules of
  one step remove the same defects from the unread part. Five steps on 9
  September 2026 read every unit and every glossed card, both vendors,
  and converged: the last rebuild produced nothing unread. 26 causes
  became rules; the audit README has each step's cross-vendor diff.

- **Phase 2, the laptop client, 2026-09-09.** `src/engine/review_log.py`
  (append-only JSONL at `data/review_log.jsonl`, gitignored; `derive_state`
  replays it through FSRS deterministically), `grading.py` (per-gap grading
  with the scoped typo grader; exact or transliteration is good, a scoped
  typo is hard, anything else is again; a sentence-initial gap accepts the
  lower-case form), `session.py` (due units by retrievability, then new
  units in rank order up to `new_per_day`, then learn-ahead; only cards with
  a machine gloss are shown, and a sentence-initial connector card only with
  its context sentence), `stats.py`, and `src/cli/train.py` with triage,
  practice and stats modes. `uv run python -m src.cli.train practice`.
- **Deck jobs through the Gemini agent, 2026-09-09.** `scripts/agy_jobs.py`
  generates connector context sentences (21 of 22 accepted) and English
  glosses for the picked sentences through `agy`, checked deterministically
  before they are stored; glosses land in the translation store with
  `source: "gemini"`.
- **Complement prepositions are gaps.** A unit whose display carries a
  governing preposition its mined parts lack (`Wert legen auf +Akk`) gets
  that preposition as one more gap on every card that has exactly one
  candidate token for it.
- **Prepositional adjective-noun units.** An adjective-noun pair governed by
  one preposition in at least 80% of its sentences is a three-token unit
  with three gaps (`auf freiem Fuß`); 44 such units.

- **Everyday corpora weigh tenfold in the ranking, 2026-09-11.** With
  one vote per corpus the four news and web corpora put `jedoch` and
  `zudem` (B1, B2) at ranks 9 and 13; with Tatoeba and subtitles weighted
  ten they sit at 27 and 42 behind `anrufen`, `anfangen` and `zu Hause`.
  Unit ids are unchanged, so the review lists and the learner's log still
  apply; only the order of introduction moved.
- **First learner feedback applied, 2026-09-11.** The day's limit is an
  exercise budget (`cards_per_day`, default 40), not a unit cap; one
  FSRS learning step (10 minutes) instead of two; a unit is never shown
  twice in a row; "Tagesziel erreicht" offers to continue anyway. The
  page has dark mode, a today counter in the header, a units-by-stage
  view, a history view (the ◀ button), a stop button, one font for
  context, sentence and gloss, and the unit's glosses listed after an
  answer. Connector glosses list their common renderings ("zudem:
  moreover / in addition / also"). Changing the learning steps changes
  how an existing log replays; the log written before this date was 46
  reviews and was left as is.
- **Phase 3a, the browser page on a local server, 2026-09-09.**
  `uv run python -m src.cli.serve` serves `web/` and a JSON API over the
  phase 2 engine (standard library only); the page has practice (inline
  gap inputs, umlaut bar, reveal, "Kannte ich schon"), triage and stats
  views and works on the laptop and on the phone over the same Wi-Fi. The
  review log stays on the laptop. Kept as the development server.
- **Phase 3b, the page on GitHub Pages, 2026-09-11.** The product is now
  `web/` alone: no server, no command. `web/lib/engine.js` is a direct port
  of the py-fsrs 6 scheduler as `src/engine/fsrs.py` configures it (one
  learning step, no fuzz); ts-fsrs was tried first and dropped, because it
  measures elapsed time in calendar days and orders the hard/good/easy
  intervals, and both moved due dates away from the Python engine's.
  `grader.js`, `session.js` and `log.js` port the grader, the scheduler and
  the replay; node tests (`tests/js/`, run by `tests/test_web.py`) pin them
  against fixtures the Python side generates (`--regen-web`). The log is in
  IndexedDB and, with a fine-grained GitHub token (gist scope only, entered
  under ⚙), in one private gist that every device pulls, merges and pushes,
  so laptop and phone replay the same log; the merge is by (type, unit,
  time), which is why entries carry no device id. A service worker caches
  the shell (bump `APP_VERSION` in `web/sw.js` when the shell changes) and
  the deck shards under the deck version, so the page works offline after
  one visit. The deck moved to `web/data/deck/`; `deploy_pages.yml` also
  deploys `feat/phrase-deck`. Pages must be set to deploy from GitHub
  Actions once, in the repository settings.

- **Unit glosses for the mined units, 2026-09-12.** The learner saw
  `aussehen` after answering with no English. A second opt-in model stage
  (`--stage unit-glosses`, `src/phrases/unit_glosses.py`) asks
  `gemini-3.5-flash-lite` for one to three renderings per unit, most common
  first, one per sense, 40 units a call in rank order, free lane first with
  paid overflow, approved by the owner for up to 2 USD. Results are in
  `data/phrases/unit_glosses.jsonl` (committed); the export joins them with
  " / " into `gloss_en`, curated glosses winning.
- **Partial answers stay wrong (owner's decision, 2026-09-12).** On a
  multi-gap phrase the worst gap rates the card: one wrong gap is "again".
  The feedback colours each gap so the learner sees which part failed.
- **The translation backlog is closed, 2026-09-12.** `scripts/api_jobs.py`
  runs the sentence glosses and the card review through the project's
  client when the agent quota is spent (owner's allowance 2 USD, spent
  0.50). Every sentence the deck wanted is glossed, every new card read,
  Gemini's unread tail of the gloss review read; record in
  `docs/audits/phase-1-review/README.md`. The 89 unit overrides whose
  display carried "+Case" (shown as "+Dat +Dat") are split at load time.
- **Second feedback round, 2026-09-13.** Präteritum cards (16% of the
  deck) are held back until a unit is in review state, on both engines;
  the phrase's English is shown before the answer ("Gesucht: …", rule 2
  reworded); the day's budget now stops the session even when cards are
  due, except mid learning step; connectors that translate alike accept
  each other (`also_accepted` on the curated list, `deshalb`/`deswegen`/
  `daher`/`darum`, `trotzdem`/`dennoch`, `außerdem`/`zudem`,
  `jedoch`/`allerdings`), rated correct with the sentence's own word shown;
  and "Später" parks a unit (a mark with source `defer`, additive to the
  log format) until "Wieder lernen" under Einheiten brings it back. The
  ranking residue the owner noticed is real: units introduced before the
  reweighting of 2026-09-11 stay in the log; "Später" is the way out.
- **Two seed glosses quoted their own German, 2026-09-14.** "gehen um" was
  glossed "to be about (es geht um)" and "sich handeln um" likewise, hand
  written in `verb_prep_seed.yaml` during phase 1 as a note to the deck
  author. Harmless until the phrase gloss started being shown before the
  answer on 2026-09-13, from when it printed the answer on the card. Both
  fixed; `german_leak` in `src/phrases/unit_glosses.py` now rejects such a
  gloss on the model path and `check_deck` fails the deck on any path, so
  CI catches it whatever writes it. The other 7,245 model-written glosses
  and every other curated one were checked and are clean; the parentheses
  that remain are English hints ("to answer (a question)", "since (then)").
- **Restart, and a less rigid introduction order, 2026-09-19.** "Von vorne
  anfangen" under the settings writes a `ResetEntry` to the log; `derive_state`
  replays only what follows it, so every unit is new again and the counters
  start at zero, while the old lines stay in the file and the restart reaches
  the other device like any other entry. **This adds a third entry type to the
  review log** (rule 8): both engines parse it, and a reader that does not
  know it would silently ignore the restart, so the Python and JavaScript
  sides were changed together. `entries_since_reset` is what the statistics
  and the history panel count. A new unit is now drawn at random from the next
  `new_pool` by rank (50, settable) instead of always the next one, so two
  sessions do not march down the ranking in lockstep; the draw is a runtime
  choice and does not affect replay.
- **The deck checked against an outside list, 2026-09-19.** 1,420 entries the
  owner had saved over two years of Lingvist: about four in five of its real
  phrases are taught, median rank 190, and 46 of 55 matched units sit in the
  first 500. One structural gap found, adjective + verb collocations
  (`ernst nehmen`, `bereit machen`), recorded in `docs/audits/lingvist-coverage.md`.
- **Single words became units, 2026-09-20.** The Lingvist check above also
  showed the real gap: 897 single nouns and adjectives and 391 single verbs on
  the owner's own list were classed "out of scope", 452 of them reachable only
  inside a collocation. The owner's verdict was that this was never the intent.
  Four word kinds were added (noun with its gender, verb, adjective, adverb),
  adjective + verb collocations are mined, a noun-verb collocation now yields
  three units (`Frage`, `stellen`, `eine Frage stellen`), and `adj_noun` was cut
  from 1,549 to the 236 genuinely set phrases because its parts now stand on
  their own. **Words and phrases are interleaved by quota**, six to four, each
  group in its own frequency order: a word is always at least as frequent as any
  phrase containing it, so one ranking would have put two thousand words ahead
  of almost every phrase. A single word occurs in millions of sentences, so its
  carriers are bounded to the glossed ones and capped per corpus, and its
  frequency for the ranking comes from a separate full-corpus count instead.
  This needed the full re-parse (80 minutes, not the 10 the runbook claimed).
- **Fixed expressions are mined, 2026-09-21.** `scripts/count_ngrams.py` counts
  surface n-grams over all four million sentences in two minutes (no parsing),
  and `--stage expressions` selects from them by the weakest seam (minimum split
  PMI), then matches the chosen 600 over the glossed sentences alone in two and
  a half minutes. Three gates do what the measure cannot: dictionary words only
  (the PMI ranking's head is proper names), a minimum everyday share (or the
  head is Leipzig news boilerplate), and two content words for a pair. 316 units
  at ranks 49 to 8,314. An expression's occurrence tally counts carriers, not
  frequency, so each occurrence carries the whole-corpus count and its everyday
  half; without that `tut mir leid` ranked 2,717 instead of 49.
- **Deck format, 2026-09-21 (rule 8).** The exported units carry six kind values
  phase 2 has not seen: `noun`, `verb`, `adjective`, `adverb`, `adj_verb`,
  `expression`. They are additive and every consumer switches on kind with a
  default, but the deck version changed with them.
- **The ranks 1-1000 review, 2026-09-21.** Gemini (`gemini-3.1-pro-high`) and
  Sonnet each read all 1,974 cards and 345 units at ranks 1 to 1000 that no
  earlier round had seen: 295 card findings and 81 unit findings. Four mining
  rules came out of it and removed 495 units, against 30 excluded by hand.
  A noun the corpus never puts behind an article is a capitalised imperative
  (`die Hör` 0 of 16, `das Gib` 0 of 21, against 0.31 for the thinnest real
  noun). A verb used reflexively at least half the time is taught as the
  reflexive unit, a rule `verb_prep` had and the new plain verb kind did not.
  A conjugated form is not a modifier, and the test now runs after the
  adjective/adverb split so `wert` survives it. And a modifier the corpus uses
  three times more often as a verb is a mislabelled infinitive (`wissen` as an
  adverb on 152 uses against 37,413).
- **The ranks 1000 to 2000 review, 2026-09-21.** The same two reviewers over
  3,734 cards and 681 units, in four rounds: 655 card findings and 185 unit
  findings. Six more mining rules came out of it. A noun's article now comes
  from the corpus rather than the tagger, counted over nominative singulars
  only, because the plural takes "die" whatever the gender ("die Fan") and
  the dative "der" says nothing ("der Stadt"); that fixed "der Fan", "der
  Kuchen", "das Medium" and "das Schloss", which the reviewers had wanted
  dropped. An intensity adverb no longer anchors a collocation, which took
  535 compositional adj_verb units while leaving "hart arbeiten" and "schwer
  fallen". A separable verb no longer also stands as a plain verb, 353
  duplicates. A governed preposition counts before the verb in its
  pronominal form ("darauf achten"). A dative reflexive blocks a plain-verb
  card ("sich etwas merken"), and a bare imperative is a verb form
  ("stell"). And an adj_verb whose verb is reflexive carries "sich" in its
  citation, 61 units.
  **The deck is reviewed to rank 2000 only.** Below that it is unread; see
  `TODO.md`.

- **Words the owner asks for by hand** (2026-09-22). `data/phrases/requested.yaml`
  takes a word and its kind; the miner accepts it ahead of the frequency
  floor, the trivial flag and the kind rules, though never against
  `exclude.yaml`, and both schedulers introduce it before any mined unit
  (`PhraseUnit.requested_order`, additive, defaults to `None`). The measured
  need: checked against the owner's Lingvist list, 98 single words were
  missing and 26 of them only because the corpus uses them under 100 times.

  `--stage requests` is the case where the corpus uses the word but no
  sentence that uses it carries an English gloss, so the parse emitted
  nothing at all for it. It lifts the gloss bound for those keys only, over a
  few hundred prefiltered sentences, and writes `requested_occurrences.jsonl`
  and `requested_carriers.txt`. `monthly_translation_topup.py --carriers-only`
  translates exactly that file through the same Azure ledger the monthly job
  uses, so the spend is visible; it reads the carriers file rather than the
  corpus, which also means a carrier from one of the four extra corpora is
  not silently lost (the corpus-wide reader takes only Tatoeba and Leipzig
  2025). The runbook is in `docs/phrase-deck.md`.

- **A word the learner adds from the page** (2026-09-23). The Einheiten
  screen takes a word and teaches it next, on every device. Three cases: the
  deck already has it and it only moves to the front; the reserve has it,
  with cards or without; nothing has it, the learner says which kind of word
  it is, and Gemini writes the sentences.

  `web/data/deck/reserve/` is the data half, written by `--stage reserve`:
  the 6,207 word units the deck's frequency floor keeps out, 7,727 cards,
  24 shards by first letter, 6.1 MB. Keyed off the EXPORTED deck rather than
  the build directory, because the two drift. Card-less units are kept, and
  every reading of an ambiguous word ships, both for the same reason: the
  words the owner actually wanted (`ledig`, `bewoelkt`, the adjective `stur`)
  are mined fine and have no surviving glossed carrier, so dropping them left
  `stur` represented only by `die Stur`, a surname the tagger read as a noun.

  It rides the review log as a `RequestEntry` (additive to the log union,
  rule 8), carrying the unit and its cards so the entry stands on its own:
  the other device must not need a deck new enough to have a reserve, the
  shard still to be there, and a network at replay time. `Deck.with_added`
  folds them in, so the scheduler, the grader and the statistics never learn
  where a unit came from, and the deck wins on a collision, so a word later
  mined for real replaces the written cards and keeps its history.

  **The Gemini call is made from the browser**, `web/lib/gemini.js`, with the
  owner's own key held in the page's settings beside the GitHub token that
  already lives there. This is a waiver of rule 4, granted 2026-09-23 and
  stated in CLAUDE.md: the page has no backend and the learner should not
  wait for a laptop. The module owes what the Python client provides and the
  tests in `tests/js/gemini.test.mjs` hold it to them: cache first, a record
  of every attempt rather than every success, the per-minute 429 backed off
  and the per-day one obeyed, and a daily ceiling refused before the call.
  The model id comes from `manifest.model_generate`, so no model string is
  written into the page.

- **Three weeks of real use, 2026-10-06.** The owner practised daily and
  reported eight things. Each fix carries its date in the code.

  The one that mattered most: **a wrong ending was graded "again"**, which
  sent the unit back to learning step 0, where the spacing of 3 brought it
  back every fourth card. He knew the words and was being drilled on them
  because of the ending. A wrong inflection of the right word is now the
  outcome `inflection`, rated `hard` like a typo
  (`src/engine/grading.is_inflection_of`, mirrored in `web/lib/grader.js`).
  Not a morphology engine: both forms must share a stem of three or more
  characters and differ only by a known ending, so `starken`/`stark` and
  `gut`/`gute` pass while `Hund`/`Hand`, `legen`/`liegen` and
  `geben`/`gegeben` do not.

  With it: `relearn_spacing` 3 to 8, and `max_asks_per_session` 3, because
  spacing alone cannot stop a loop (a unit never answered right stays
  eligible for ever, so the sitting narrows onto it). Präteritum is dropped
  at card selection and never shown by either client, on his instruction:
  7,442 of 68,939 glossed cards, and the 101 units that lost their last card
  are all below rank 2952, median 12,973. `fällig` is day-granular, because
  minutes moved while he watched them. The Einheiten screen has four
  stability bands (under 7 days, 7 to 21, 21 to 90, over 90) instead of one
  "young" holding 110 units; `stats.py` deliberately keeps the classic
  21-day split, so "jung" is narrower on Einheiten than in the statistics.
  Retention is a settings field now, left at 0.90.

  Two bugs. **The umlaut buttons always typed into the first gap**, because
  pressing a button moves focus off the input before the handler runs and
  `document.activeElement` was therefore the button; fixed by preventing
  `mousedown` and remembering the last focused gap. And **the gist push was
  a 1.5-second debounce with no flush on unload**, so backgrounding the tab
  dropped it and he reloaded the page to force a sync he could not see the
  state of; it now flushes on `visibilitychange` and `pagehide` and the
  status line counts unsynced entries. Nothing was ever at risk locally:
  `record()` awaits the IndexedDB write.

- **The added words were lost, and why (2026-10-06).** `parseJsonl` in
  `web/lib/log.js` carried an allow-list of `review`, `mark` and `reset`.
  `request` went into the log in a329dbd and never into that list, so every
  added word was dropped on parse; because `sync()` replaces the local log
  with the merge and `pushGist` writes the merge back, one parse on one
  device deleted them on all of them. The owner's exported log held 1,158
  entries and not one request. The list is now a named `KNOWN_TYPES` set
  with a comment saying that adding an entry type means adding it there, in
  the same commit, with a round-trip test; both suites have one. The JS
  tests had built `request` entries by hand and never sent one through
  `parseJsonl`, which is exactly the gap.

  The same feedback found a design fault, not just a bug: an added word sat
  in the new-unit tier behind every due and relearning card, so with a
  hundred due it would not have appeared for days even had it survived.
  `requested_to_introduce` now puts it ahead of the due queue,
  `requested_per_day` (5) at a time. (Since 2026-12-03 behind a failed
  card's repeat; see below.)

- **Every adverb in the deck was unteachable (found 2026-10-07).** Not one
  of the 430 adverb units had a single card: "einmal", "oft", "fast",
  "bald", "sofort", "manchmal". The word detector files both ADJ and ADV
  tokens under the provisional kind "adjective", because the tagger calls a
  predicative adjective an adverb, and `units._decide_word` settles which a
  lemma mostly is. So an adverb unit is `av:oft` while every one of its
  occurrences maps to `aj:oft`, and the card stage matched on that id and
  found nothing. `match_to_unit` in the build script now bridges the two
  kinds, next to the adjective-noun bridge that was already there.

  It surfaced from a question about missing translations: 5.0% of the
  non-trivial units in the top 500 had no card and every one of them was an
  adverb. After the fix: 410 of 430 adverbs carded, 0.0% of the top 500
  without a card, 0.2% of the top 2000.

- **A second round of feedback, 2026-10-07.** A newly added word now waits
  `requested_delay` (10) reviews before it is asked, counted in reviews
  since the request so closing the app does not skip the wait; the learner
  has just looked the word up, so asking it at once tests nothing. Adding a
  word twice reports where it stands instead of silently offering the word
  kinds again and writing a second entry.

  The day's target was not being enforced: "Trotzdem weiter" set a flag that
  stayed set for the rest of the session, so after one press the day ran on
  unbounded. Each press now buys `extraCards` (10) more and the panel
  returns. A second panel asks before moving on to new units, and only ever
  after the target panel, because its condition requires the target to have
  been passed.

  And the spacing between repeats was only ever applied in the pending tier.
  A unit answered wrong goes to relearning with its FSRS due ten minutes
  out, so once those passed it came back through the OVERDUE tier, which had
  no spacing at all, and the learner met it far sooner than
  `relearn_spacing` implied. `recently_shown` now applies the gap in every
  tier.

- **The owner's second word list, 2026-10-07.** 84 lines, routed by shape:
  59 single words to `requested.yaml` (37 of them already in the deck, so the
  request only pulls them forward), nine idioms, three collocations and
  `sich engagieren fuer` to their seed files. Seven typos corrected against
  the corpus, two words given both readings because the list was ambiguous
  ("verwandten" as noun and adjective, "Vorhersagen" as verb and noun).

  Three decisions were the owner's, not guesses: "jemandem eine freude sein"
  is not idiomatic so the bare noun was pulled forward instead; "Verhaeltnis"
  was wanted in the ratio sense, not the affair sense "ein Verhaeltnis
  haben"; and "bleib dran" is taught as the separable verb "dranbleiben"
  rather than as a fixed imperative.

  `beitragen` was refused by `exclude.yaml` as a duplicate of
  `vp:beitragen_zu`, correctly, so the request became "beitragen zu".

- **An over-broad exclusion, found 2026-10-07.** `exclude.yaml` carried "im
  gegensatz zu" as BAD_UNIT, "citation form is miscapitalised". That was true
  of the mined expression, but an exclusion key blocks EVERY kind with that
  lemma, including the curated connector in `connectors.yaml`, whose display
  was already the correct "im Gegensatz zu + Dat". So the exclusion was not
  fixing a citation form, it was deleting the good unit along with the bad
  one, and the phrase was taught nowhere. Worth checking whether other
  exclusions shadow a curated key the same way.

- **Five requested units, 2026-12-05** (no format changes). Added to
  `requested.yaml`: `benötigen`, `verpflichten` ("verfplichten" in his
  message, confirmed), `erfüllen`, `verpflichten zu`, and `sich verpflichten
  zu`. The two prepositional units were seeded in `verb_prep_seed.yaml` with
  Dativ. `benötigen` (rank 1243) and `erfüllen` (rank 901) were already
  reviewed; `agy_jobs.py glosses` glossed 14 carriers for `verpflichten zu`
  and `sich verpflichten zu`. Rounds `req1205` and `req1205b` read all
  unread cards and units and dropped 6 cards (including a mistranslation of
  "Ansehen verpflichtet nicht zum Kauf" and a `verpflichten zu` sentence
  under plain `verpflichten`). Deck is 16,338 units and 79,606 cards.

- **Added words wait behind a failed card's repeat, 2026-12-03** (no
  format changes). A word added from the page jumped every tier, the
  repeat of a card failed five cards ago included; the owner asked that
  his added words not come before those repeats. `next_unit` /
  `nextUnit` now ask the pending repeat first, then the added word, then
  the due queue. While a repeat waits out its spacing the added word may
  still be shown. Words from `requested.yaml` were already behind both,
  since they arrive as new units. App 3b.40.

  The same day's list, into `requested.yaml`: Ernennung, Belastung,
  Anweisung, Lücke, entsprechen, leihen, Unterscheidung, Leistung,
  Gelegenheit, and "im Vergleich zu" (a new idiom, with "zum" and "zur").
  "Vertreten" (11-11) and "entfernen" were already there. "Bei
  gelegebheit" is "bei Gelegenheit", he confirmed; its unit existed, and
  rounds req1203d to req1203g read its cards (six dropped: two senses it
  does not have, an English that leaves it out, a near-duplicate, an
  infinitive note, a double entendre; agy glossed the six replacements). Unterscheidung had 162 corpus
  sentences and three with English; `--stage requests` found them and agy
  glossed 30 short ones, with 30 Tatoeba sentences for "im Vergleich zu",
  whose Tatoeba English is never shown. Rounds req1203 to req1203c read
  every card not read before (45) and drop 6; Lücke and Anweisung are B1.
  All twelve have six read cards with English and a unit gloss. The cache
  under `build/cache/` was rebuilt (26 min), since `src/contracts.py`
  changed with the adjective drill.

  **Requested words weigh more in the new-unit draw**, the same day. A
  new unit is drawn at random from the next 50 by introduction order, and
  the requested ones sit at the front of it, but a draw by count gave
  each the same chance as an ordinary word: with 27 left, half arrived in
  a week and the last few took about five weeks more (some 195 draws in
  all, at 5 a day). The owner asked for a lead that grows as fewer are left.
  `draw_weights` / `drawWeights`: each requested unit weighs pool /
  requested, so 35 in a pool of 50 weigh 1.4 each (77% that the next new
  unit is one, against 70%) and 5 weigh 10 each (53% against 10%). Twenty
  seven now take about 46 draws, nine days. The order stays random and
  ordinary units still come about half the time. App 3b.41.

- **An adjective drill, 2026-12-01** (log: a third unit prefix, `kp:`;
  deck: `adjectives.json` and three defaulted manifest fields, additive).
  No sentence card ever asked a Komparativ or Superlativ: the miner drops
  every non-positive adjective (`_word_of`, `Degree != Pos`). The owner
  wanted them as a tab of their own like Verben rather than inside the
  sentence deck. The "Adjektive" screen gives the adjective and its English
  and asks the Komparativ and a Superlativ, after "am" and after "der" by
  turns (his choice; counted in the unit's reviews, so a reload keeps it);
  the adverbs bald, oft and gern always after "am". Order, his choice: gut,
  viel, gern, groß, hoch, nah, bald, oft, then the deck's adjectives by
  rank, never drawn at random. 20 a day, 5 new, its own replay and budget.
  A vowel slip is wrong, not a typo, as in the verb drill, so "alter" for
  "älter" fails. Forms drafted by agy and checked in
  `src/phrases/adjective_forms.py`; see `docs/phrase-deck.md`. A client
  older than 3b.39 replays `kp:` reviews as deck units it does not have;
  both devices take the new version on their next load. agy had dropped
  both models the scripts named (`gemini-4-argon-high`,
  `gemini-3.8-flash-medium`); the defaults are now `gemini-4-neon-high` for
  the review and `gemini-4-neon-medium` for the jobs.

- **Units failed eight times are set aside, 2026-11-22** (log format:
  one new mark source, additive). The owner's log to 11-20: he answered
  85 to 97% of due reviews right, the scheduler's 90% target, but new units
  had all but stopped (7 in the nine days from 11-12) because due units
  always come first and some were due every day, and he stopped using the
  app for two days. The 96 units he had failed five times or more took a
  third of his reviews from 11-11 to 11-20. At his word, a unit failed
  `LEECH_FAILS` (8) times since it last entered learning is set aside at
  its next failure: the page writes a mark with the new source `leech`,
  which both replays treat as "Später" (record dropped, back as a new unit
  after `POSTPONE_STEP`), and the Einheiten screen lists it under
  "Schwierig" with "Wieder lernen". A correction to a pass is not a
  failure; the check runs on "Weiter", after "Als richtig werten" could
  have changed the rating. Only the sentence deck, not the verb drill. His
  four reports: the losgehen card in the "attack" sense is excluded, and
  beginnen mit / anfangen mit, sammeln / abholen and allerdings / dennoch /
  jedoch / trotzdem are rival groups (one more try, nothing recorded); he
  had typed those four connectors for each other about thirty times.

- **New units mixed in among due ones, retention 0.88, 2026-11-22** (no
  log or deck format change; a page setting). The owner chose "option D"
  of a simulation from his state: one new unit in every five cards while
  units are due, five a day, Zielgenauigkeit 0.85; then 0.88 instead,
  once he saw what 0.85 did on the first evening (below). `Settings.new_every` /
  `newEvery` (0 is off and is the library default, so the terminal client
  and the tests are unchanged) makes every `new_every`-th card of the day a
  new unit, counted from the day's last new unit, under `new_per_day`. A
  press of "Neue Einheiten" past the cap does not extend the mix-in; it is
  for when nothing is due. The page lays `newEvery 5, newPerDay 5,
  retention 0.88` once over what each device stored (`settingsRevision` 1
  in its settings), since the page saves its whole settings object and a
  changed default never arrives; Settings can change all three after that.
  The verb drill keeps new verbs only once nothing is due. Retention is
  applied by replay, so every interval in the log stretches at once: due by
  the evening of 11-22 was 183 at 0.90, 121 at 0.89, 94 at 0.88, 63 at
  0.87 and 29 at 0.85. He wanted about 90, so 0.88. The simulation, rerun
  from that state with his due-review pass rate taken down to 87%, gives
  72 to 102 due a day over ten days with five new a day (30 to 85 at 0.85
  and 84%), against 88 to 197 under the old rule, which let dozens of new
  units in whenever the due queue was cleared.

- **The header counts the target's cards, and the queue says when it is
  empty, 2026-11-17** (no format changes). The owner's complaints on the
  day after: "heute 147/100" stood beside a panel saying "Tagesziel
  erreicht (130)", and at 130 one press of Weiter made the target 110, so
  it took three presses to see a card. The header now counts
  `budgetSpentToday`, the panel's number, and `pressMore` counts a block
  from the cards already done (grants are not saved, so a reload past the
  target lost them). Under "Heute fällige jetzt" the header's "jetzt" counts
  the whole day, so a press moves it, with a flash and a line under the
  header; the button shows whenever "heute" is more than "jetzt". When
  "jetzt" reaches nought a line says so, once a day per mode. The button
  had seemed to need a refresh because the old service worker serves the
  old shell until a reload; the page now reloads itself when a new version
  takes over, at the next card if an answer is being typed. On the 11-16
  log, 1 card in 5 in his queue carries a form tag (555 of 2,755; 289 of
  468 units have at least one), as the rule says: none for connectors,
  adverbs, idioms or a nominative, accusative or present-tense gap. At his
  word an adjective or adjective-noun gap in the accusative now says
  Akkusativ (2,293 cards in the deck, 28 more in his queue; a noun's
  accusative does not, its form almost never changes). Komparativ and
  Superlativ cannot be tagged: the miner drops every non-positive
  adjective (`_word_of`, `Degree != Pos`), so no card asks one.

- **Form tags, Heute fällige jetzt, and two grader changes, 2026-11-16**
  (no format changes; CLAUDE.md rule 3 now names the tags). Before the
  answer a card shows small tags for the form its gap asks, read from the
  parser's form_key: Plural, Dativ, Genitiv for a noun or adjective,
  Partizip II for a verb, zu-Infinitiv only when the "zu" is the learner's
  to type (`formHints`). 22,784 of 75,853 shown cards carry one. The tags
  are as right as the parser's case and number, which is usually but not
  always. "Heute fällige jetzt" in the header asks everything due by
  tonight now (`aheadUntil` / `ahead_until`). A fused preposition ("an" for
  "am") passes as hard in both engines, which agree on all 4,846 logged
  answers since 10-07; the owner had counted it with the button 4 of 4
  times. In the verb drill a one-letter edit that changes a vowel is
  wrong, not a typo ("kennte", "fäng an", "geliegen").

- **No B2 in the top 1000, twelve requested words, and Später, 2026-11-11**
  (additive: `CuratedLists.rank_hold`; `POSTPONE_STEP` is 100, so a unit
  postponed earlier is replayed with the longer step). After ranking, the
  B2 units among the first 1000 move to just behind it (55 moved); only
  that stretch is renumbered, and the units moving up come from 1001 to
  about 1055, all reviewed. A unit in requested.yaml or in
  `data/phrases/rank_hold.yaml` keeps its place: the 760 units his log of
  11-10 shows him answering, marking or adding, generated from that log,
  so a unit he met later is not in it until it is regenerated. 35 B2 units
  remain in the top 1000, all of them his.

  Requested: Gefängnis, Strafe, Gewalt, begrenzen, fördern, Verbrechen,
  Gebiet, zuständig, Vereidigung ("Vereibigung" in his list), wirken,
  Geheimnis, vertreten, and Vereinigung ("Vereibigung" in his list; I first
  read it as "Vereidigung" without asking and built that, which he
  corrected: it is excluded, and an unclear word is now asked about first).
  "fördern" had been kept out by a kind rule, which a request clears. The
  corpus has "Vereinigung" mostly as "kriminelle Vereinigung", so agy wrote
  three sentences for its other uses.
  All twelve have six read cards with English and a unit gloss (rounds
  req1111 to req1111d dropped 10 cards).

  The page: "Später" in Sortieren (key 3), writing the practice mark; the
  header shows what is due now, by tonight and tomorrow (`dueCounts`, local
  days), and the drill's own counts on the Verben screen.

- **The owner's log of 2026-11-08 to 11-10** (no format changes). The
  re-queue works: of 61 failed cards, 40 came back in the same sitting,
  nine in ten within five cards, and the other 21 were all ones he set
  aside with "Später" or "Kannte ich schon" right after.

  Five reports. "Sie verliebten sich in denselben Kerl" was a Präteritum
  the tagger called present, and the stored forms that catch one anyway
  covered only the drill's verbs: 276 verbs of prepositional and reflexive
  units had none. `form_requests` now covers every verb the cards stage
  checks, and agy drafted them (226 accepted; "umgehen" fixed by hand to
  the separable "ging um" of "umgehen mit"); 111 more past-tense sentences
  are caught. "sodass" had five cards written "so dass", two gaps for a
  one-word unit; a one-word connector, adverb, adjective or noun written as
  two is no card now. Behind that was a validator bug: the small model
  reads "sodass" as a verb, so every one-word "sodass" clause was rejected
  and only the split spelling and news fragments got through; the
  validator now parses a copy respelled "so dass", and agy wrote six
  sentences for the unit. Rivals for danken / sich bedanken für,
  vorgehen / weitergehen, hart / stark; the drill takes a reflexive's
  "sich" in any position. A lower-case noun still fails with the button:
  he has counted 8 of 20.

- **A failed card comes back five cards later, and the grader's near
  misses, 2026-11-08** (no persisted format changes: a verb form is logged
  with the existing outcome `inflection`). From the owner's log of 11-05 to
  11-08: 10 reports, 598 reviews.

  Scheduling, both engines. With many units due, a failed unit came back
  after the whole due queue or the next day: of 92 failed cards since
  11-04, 10 returned in the same sitting and 57 only on a later day, and
  since 10-07 half of the same-sitting repeats fell in the sitting's last
  quarter. The pending tier sat behind the overdue one, and once a failed
  unit's ten-minute FSRS step passed it was one more overdue unit, sorted by
  retrievability, where a card failed a minute ago sorts last. Pending now
  comes first, `relearn_spacing` is 5 (was 8), and at the day's target a
  repeat still owed is finished before the stop, with one card between it
  and the failure (`pending_to_finish`). The page drops a stored
  `relearnSpacing`, since it saves its whole settings object.

  Grading, both engines, and the two agree on all 3,878 logged answers
  since 10-07. The right verb in the wrong form passes as `hard` again (it
  failed from 10-22 and offered "Als richtig werten", which he then pressed
  18 times in four days for a verb form), and the unit's own words count
  as its verb, which catches a changed stem ("zugeben" for "zugibt"). A
  typo that spells another unit's word ("bieten" for "bitten", "Absage" for
  "Ansage") fails as a near miss instead of passing (`is_other_word`, over
  `deck_words`). Rivals match a verb form ("aufzuhören"), and eight more
  groups are in `rivals.yaml`. The page draws a wrong ending gray, not red,
  and the "gilt auch" note no longer fires on a trailing space. The verb
  drill takes "is" for "ist" as a typo and a reflexive verb's forms without
  "sich".

  Patterns in his own errors, nothing to fix: "auf" for "aus" in separable
  verbs (auslösen five times, aussuchen without "aus" five times), "sich
  bewerben für" for "um" three times, weak forms of strong verbs in the
  drill ("denkte", "bringte").

- **The owner's reports of 2026-10-28 to 11-03, and four open items,
  2026-11-04/05** (rule 9: `PhraseUnit.rival_words`, additive, defaulted).
  Twelve reports. Grading, both engines: a -nis plural ("Kenntnisse") is an
  ending slip, and one letter slipped inside an ending ("vertraure") is a
  near miss. Rivals by hand in `data/phrases/rivals.yaml`, for pairs the
  English cannot find (Gegend/Umgebung, gegenüber/dagegen, sich
  unterhalten/sprechen) and words the deck has no unit for (wegen,
  Durchsage), which go into `rival_words`. "Wir boten ..." reached him
  because the tagger called it present; the cards stage now also drops a gap
  that is any person of the verb's Präteritum from the drill's store, minus
  forms that are also the participle ("entschieden"). Six cards dropped
  (odd structures, an idiom glossed literally, two near-duplicates of "wie
  es weitergeht").

  Open items done the same night: the build cache follows only the imports
  its own code reads, so a curated list or a detector no longer forces a
  14-minute rebuild; a noun card whose gap is another word goes ("Rings
  um" under "der Ring", "einen Neuen" under "das Neue"); adverb units whose
  cards show another word got their display fixed by override ("meistens",
  "außerdem", "beliebt", "angewiesen (auf)"); the drill asks the bare
  reflexive verbs, derived from the base verb, always with "hat".

  The cited articles of nouns the corpus never puts behind "ein"/"eine"
  were checked against agy's article for each of 5,739 nouns: 405
  disagreed. 160 real nouns got their article by display override
  (`only_kind: "noun"`: "der Code", "das Passwort", "der Bär", ...). 121
  were not nouns at all but verb forms, adjectives and names the tagger
  capitalised ("die Bringen", "die Ähnlich", "die Kate"); an exclusion may
  now name one kind (`noun:<key>`), so these go without taking the verb or
  adjective of the same key with them. None of them had been started.
  Plural citations and ambiguous ones (Band, Harz, Ostern) were left
  alone.

  Two more card rules. A word card whose gap sits inside one of the
  deck's curated idioms goes ("Ich verstehe es mehr oder [weniger]",
  "keine [Ahnung]", "zum [Glück]"): the idiom is its own unit, and five of
  the six "weniger" cards had been this one. 70 cards had the shape. Mined
  expressions do not count, they are mostly free collocations ("eine gute
  Idee"). And the carrier validator rejects a verb-final clause with its
  opening cut off ("Februar das Licht der Welt erblickt hat."): 14 deck
  sentences matched the shape, 11 of them fragments; the 3 main clauses
  among them are kept by requiring the non-finite verb to stand directly
  before the finite one (section 16 of the validator's docstring).

  Ranks 1501 to 2000 were read the same night: rounds rank1105 (agy, 1,065
  cards, then Claude for the last batches when agy's reviewer quota ran
  out), rank1105b and rank1105c (Claude, 196 and 54 replacements); 268
  cards and 5 units dropped, 9 findings overruled and recorded beside the
  round. The top 2000 now has cards and English for every unit; 18 units
  carry an unread replacement and 5 have fewer than 3 cards (TODO.md).
  Three units had no card: "äußerst" lost every occurrence to its
  Swiss-spelled twin "äusserst", whose id slugs to the same
  "aj:aeusserst" and which `match_to_unit` tries first; the twin is
  excluded as an adjective. "sich auswirken" (a separable-verb unit) and
  "sich darum kümmern" can never have a card, since their reflexive
  occurrences belong to "sich auswirken auf" and "sich kümmern um", which
  teach them; both excluded by kind.

  What the rounds kept finding was then fixed at the source, the morning
  of 2026-11-05. The prepositional reading spans the verb's clause instead
  of four words, and counts a bare preposition before a clause-final verb
  ("auf großes Interesse stoßen"), but not the infinitive "zu", "um ...
  zu", "am besten", or a decimal comma as a clause break: 464 deck cards
  were read before the change, almost all the prepositional verb. The
  drill reads a reflexive verb from its citation form, not its key, which
  fixed five bases ("sich ausbreiten" for "sich breiten") and took out
  thirteen that are not bare ("sich einschüchtern lassen"). The plain
  verb "verabschieden" had carried the display "sich verabschieden" since
  2026-09-21, so its cards ("ein Gesetz verabschieden") were shown under
  the wrong word, while the A1 reflexive had no unit; the override is
  gone and "sich verabschieden von" is seeded. "der Erbe" became "das
  Erbe" (its gloss and most cards are the inheritance), and "das Gut"
  became "das Gute", since the lemmatiser files "Gute" under "gut" and
  that is most of the unit's sentences. Two more rounds (rank1105d and e,
  Claude) read the replacements.

- **The verb drill, 2026-11-04** (rule 9: the manifest gained `verbs_file`,
  `verbs_version` and `verb_count`, all defaulted; the review log's format is
  unchanged). A "Verben" screen gives a verb and its English and asks the
  Präteritum and the Perfekt for er/sie/es, auxiliary and participle in two
  boxes. The forms are drafted by agy into `data/phrases/verb_forms.jsonl`
  and checked by `src/phrases/verb_forms.py` (particle placement, auxiliary,
  no answer in the English, every form a known word); see "The verb drill"
  in `docs/phrase-deck.md`. Verbs: the deck's plain and separable ones in
  rank order, plus "sein" and "tun"; reflexive verbs joined on 2026-11-05
  (entry above).

  Its reviews go into the same log under `pf:` unit ids, and each mode
  replays only its own entries (`entries_for_mode`, `entriesForMode`): one
  log replayed as one would have let verb reviews spend the sentence deck's
  daily budget, count as its new units and space its cards. The drill has
  its own allowance (20 a day, 5 new, both in the settings) and the same
  grader: a typo is hard, a wrong form or auxiliary is again, "sein" typed
  for "ist" is the right auxiliary in the wrong person and counts as a typo.

- **FSRS fitted to the owner, typo marks, and CEFR in the ranking,
  2026-11-04.** Three changes from his log and his asks of that day.

  FSRS: the library defaults aimed at 90% recall and got 78% on reviews a
  day or more apart, all of the gap at the start of a unit's life (second
  to fourth review recalled 63-74% where 83-90% was predicted; from the
  sixth review on the defaults were right). `FITTED_PARAMETERS` in
  `src/engine/fsrs.py`, the same list in `web/lib/engine.js`, fitted with
  `fsrs` 6.3.2's optimizer in a throwaway environment (it needs torch).
  Fitted on the reviews before 10-21 they predicted the next two weeks
  better (log loss 0.456 to 0.446). A new unit right twice now comes back
  after 5 days, not 11. Replay semantics changed, not the format: the same
  log replays to earlier due dates. Simulated at 15 new units a day, week
  one is about 335 reviews a day at his 90% target and about 234 at 85%,
  against 215 with the old parameters; "Zielgenauigkeit" in the settings is
  the lever. Refit when the log has grown by a few thousand reviews.

  Typos: a near spelling is shown as one word marked letter by letter
  (`web/lib/letterdiff.js`, display only, no Python twin), and a typo is
  neutral gray, not the warning yellow.

  Ranking: among single words the frequency score is multiplied by the
  CEFR level the learner is shown (`UnitBuilder.CEFR_RANK_PULL`: A1 1.6,
  A2 1.25, B1 1, B2 or unlisted 0.75). "der Kerl" was 566 on film
  dialogue while "der Bus" and "kalt" waited behind it. Weighing speech and
  writing as equal registers was tried first and rejected: it removed the
  film words but also regnen, müde, Schuh, schwimmen, and brought in
  Politik and international. With the pull: Kerl 1068, töten 436, Bus
  486; A1 among the first 1000 single words 453 to 521, B2 64 to 24. The
  CEFR levels themselves: A1 to B1 from the Goethe-Institut lists, B2 the
  next 6,000 words of an OpenSubtitles frequency list, and a word on no
  list is labelled B2. The units the new order pulled into the top 1500
  were reviewed the same day (round `rank1104`).

- **The November translations, 2026-11-04.** The scheduled job's run of
  2026-11-01 translated 37,400 sentences (Azure, free; the Gemini fallback
  tried the free lane after Azure refused and spent nothing). About 194,000
  usable sentences are left, five more months. Two defects surfaced when
  the glosses went into the deck:

  - Rebuilding the cards swapped 363 shown, reviewed top-band cards for
    unread ones, because a shorter sentence had gained English. The cards
    stage now keeps every card the deployed deck shows (`--fresh-cards`
    opts out). With that, 25 top-band cards changed instead of 390.
  - Pass 0 of the job, the deck's own untranslated card sentences, only
    covered the two corpora the job reads, while the deck uses six: 750 of
    7,244 were glossed and the other 6,492 could never be. They are read
    from the wanted file now, so December's run does them first (about a
    fifth of the month). The 549 that belong to units ranked up to 4000
    were translated by agy the same day.
  - **Checked 2026-12-01: it worked.** The December run's pass 0 read
    3,720 wanted sentences, 3,715 of them from corpora the job does not
    read, and afterwards every one of the 3,730 lines in
    `wanted_carriers.txt` (built 11-22) had an Azure or Gemini gloss. The
    run translated 36,000 sentences (32,283 first glosses), Azure closed
    the month at 2,405,563 counted characters, one batch of 100 failed on a
    Gemini 503 with nothing spent, and 161,332 sentences are still
    untrusted, about four more months. The deck was rebuilt the same day
    (mine, cards, export; version f073a62460bb): 79,583 cards, about 3,700
    more, and 3 sentences still wanted. In ranks 1 to 2000 only the
    losgehen card that replaced the excluded one was unread; Gemini and
    Claude read it, no findings (round 20261201). The new cards are below
    rank 2000, which no reviewer has read yet. `review_deck.py gemini`
    needed a new default model: agy had dropped "gemini-4-argon-high".

  The `still untrusted` figure differs between runs of one month: a run
  with budget filters unusable sentences out first (193,587 on 11-01), a
  run of a spent month skips that filter (304,352 on 11-02). The first is
  the one to compare month on month.

- **The owner's reports and words of 2026-10-28.** Nine "Problem melden"
  reports from his log of 2026-10-25 to 27, the words he had added from the
  page, and two new words.

  Grading, in both engines: a preposition one letter from the expected one
  ("vom" or "von" for "vor") and a person noun in its feminine form
  ("beraterinen" for "Berater") are near misses; a rival typed in another
  ending or with one letter slipped ("bekannte" for "berühmte",
  "Verhältnise" for "Beziehung") now gets its retry. A noun gap written
  lowercase ("die verhandlung") is a corpus typo and no card
  (`lowercase_noun`, 337 carriers).

  Words: "Maßnahme" was mined at rank 1500 and is now requested. "umgehen"
  has both senses, as he chose: "umgehen mit" (to deal with, rank 489) is
  requested, and "etwas umgehen" (to get around) is a new curated idiom the
  requests stage matched over the corpus. A verb-final clause fuses the
  separable "umgehen mit" into "umgehst", the other verb's form, so idiom
  patterns gained `unless` words that rule a sentence out ("mit", "damit",
  "womit", "miteinander"); the intransitive umgehen ("eine Grippe, die
  umgeht") is excluded card by card. Its pattern for "zu umgehen" put the
  "zu" in the gap, which no other verb does; it matches "umgehen" alone now.

  The page-added words all had cards, and reading them dropped 37 (wrong
  sense, broken sentences, glosses that miss an idiom: "durch die Blume",
  "Katastrophe mit Ansage", "eine Ansage raushauen"). "die Tafel" was cited
  "der Tafel"; a scan of the stored sentences for an indefinite article that
  contradicts the cited one found eight more ("das Ente", "die Imbiss",
  "die Zwilling", ...), all fixed by display override. Nouns the scan cannot
  see are a TODO. Ranks 1 to 1500 audit at zero on every line again,
  `treten` and `weniger` included.

- **A request lifts a mark, 2026-10-24** (replay semantics, not format: no
  new field, flagged here because old logs replay differently). A request
  entry clears "Kannte ich schon", "Nicht mehr lernen" and "Später" for its
  unit; a mark made after the request still wins. Before, the page offered
  "Als Nächstes lernen" for a marked word, wrote the request, and the
  scheduler skipped the unit. None of the owner's requests to date was for a
  marked word, so his state is unchanged. A word already being learned is
  left exactly as it is.

- **A requested unit keeps its case, 2026-10-24.** The mine stage replaced a
  requested unit's decision with a bare accept, so every requested
  verb + preposition seed lost its "+ Akk"/"+ Dat" (thirteen in the deck,
  "sich freuen auf" among them). The decision now stands, only the accept is
  forced; the kind still comes from the detector, because it is in the id.

- **The owner's verb + preposition list, 2026-10-24.** 27 phrases; 17 were
  in the deck and are now requested, 8 needed seeds (the corpus counts had
  not made them units), and "für etwas sein" / "gegen etwas sein" have no
  parse at all (the parser never pairs sein with a preposition, and "Das ist
  für dich" would swamp a pattern), so agy wrote their sentences and the
  forced occurrence learned multi-word surfaces. "sich sicher sein" is a
  curated idiom matched by the requests stage, which can now match idioms;
  the conjugated "ich bin mir sicher" is excluded.

- **Ranks 1001 to 1500 read, 2026-10-24.** Three review rounds (882, 77 and
  14 cards; 136 cards and 3 units dropped, 9 findings overruled on reading),
  30 missing unit hints written (12 of them cognates by hand: agy's echo
  check refuses "restaurant" for "das Restaurant"), 16 carriers translated.
  Two reviewer drops were article errors, "das Fluss" and "der Deutsch",
  fixed by display instead; the second needed `only_kind` on the override,
  because "deutsch" is also the adjective. Stopped with six replacement cards
  unread, see TODO.

- **The deck's units gained `rivals`, 2026-10-24** (rule 9: additive,
  defaulted to an empty list, flagged here). Two things for words that are
  easy to mix up, after the owner's log showed 245 pairs he had confused and
  a scan found 806 more pairs ahead sharing their English. `rivals` is found
  mechanically at export (`src/phrases/rivals.py`): units of one word class
  sharing an English sense, about different words. Typing a rival's form
  ("kriegt" for "bekommt") is the right idea and the wrong word: the page says
  another word is wanted and lets him try again, nothing recorded, once per
  rival per card. The note names only what he typed, never the answer
  (rule 3). And `data/phrases/synonyms.yaml` lists words that are simply the
  same word in the same slot (statt and anstatt, bisher and bislang); those
  accept each other through `also_accepted`, also at export. Both are
  computed from the glosses, so a gloss change can add or remove a rival.

- **The review log gained a third entry type, 2026-10-22** (rule 9: additive,
  flagged here; the verb-form part below was reversed on 2026-11-08, see
  that entry). `CorrectionEntry` is "Als richtig werten": the graded review
  stays as written and replay rates it `hard` in its place, keyed by
  `unit_id` and `review_ts` because seq is per device. The button is offered
  only for a near miss, the right word in the wrong form (a verb in another
  tense or person, a wrong capital, a missed "zu"; from 2026-10-24 also a
  fused preposition, "zum" for "zu" or "vom" for "von", and an s written as
  ß, "Nachweiß" for "Nachweis", both from the owner's reports), and since the same day a
  verb in the wrong form no longer passes on its own; declension still does,
  now including umlauted plurals ("Hände" for "Hand"). `MarkEntry.source`
  also gained `"never"` ("Nicht mehr lernen"), and "Später" now drops the
  unit's learning record on replay rather than hiding it for a while, so the
  existing postpone marks in a log took effect on the next load.

- **The review log gained two entry types, 2026-10-20** (rule 9: additive,
  defaulted, flagged here). `IssueEntry` carries a "Problem melden" report
  from a card, and `MarkEntry.source` gained `"postpone"`. Old logs replay
  unchanged, and `"defer"` is still read so the lines already written keep
  their old meaning.

  The test that should have existed since September exists now:
  `KNOWN_TYPES` in `web/lib/log.js` must equal the `LogEntry` union.
  `parseJsonl` drops a line whose type it does not know and `sync()` writes
  the filtered log back to the gist, so a type added on one side only is
  DELETED from the learner's history on the next sync. That is exactly how
  the added words were lost before 2026-10-06, and nothing was guarding it.

- **"Später" was a delete, found 2026-10-20** (owner: "what does the 'später'
  button do?"). It wrote `known=True`, which marked the unit known and
  dropped it for good, identical to "Kannte ich schon" apart from the label
  in the log, under a word that promises the opposite. It now writes
  `known=False, source="postpone"` and the unit sorts at `rank +
  POSTPONE_STEP` per press, so it moves and is never skipped.

- **The sync status could say "gesichert" while an answer had never been
  pushed (found 2026-10-20).** `unpushed()` was `entries.length -
  pushedCount`, and a count cancels out: with 100 local and 102 remote, one
  answer given during the `await` leaves 101 local against a merge of 102, so
  the arithmetic reads zero. Nothing was lost locally, but the entry sat
  there until some later sync happened to run, and a tab closed first made
  that the next session (owner: "logging to git is still a problem once in a
  while"). It is a set of entry keys now, which cannot cancel, plus five
  retries with backoff so one flaky request no longer strands the log.

- **The dictionary is Swiss-spelled and the corpus is not (found
  2026-10-08).** This is the largest single defect found since the pivot. The
  word detector admits a lemma only if it is in the CEFR list or the
  dictionary (`WordGate.wants`), and the dictionary half spells the sharp s
  as "ss". The test was a literal string match, so every corpus lemma written
  with "ss" spelled as "ß" was invisible: 1,061 lemmas, measured.

  It was not merely a gap. Where the corpus also contained the Swiss
  spelling, that minority became the unit, so the deck taught a spelling the
  learner should not write, at a rank thousands of places too deep:

  | unit id | before | after |
  | --- | --- | --- |
  | `aj:gross` | "gross", rank 4095 | "groß", rank 31 |
  | `vb:heissen` | "heissen", rank 12186 | "heißen", rank 178 |
  | `nn:strasse` | "die Strasse", rank 9841 | "die Straße", rank 265 |
  | `nn:fuss` | absent | "der Fuß", rank 458 |
  | `nn:spass` | absent | "der Spaß", rank 483 |
  | `aj:weiss` | absent | "weiß", rank 723 |
  | `vb:geniessen` | absent | "genießen", rank 1215 |
  | `nn:massnahme` | absent | "die Maßnahme", rank 1500 |
  | `nn:groesse` | absent | "die Größe", rank 1718 |

  Found by chasing one word: the owner asked for "genießen", which had 2,754
  corpus sentences and zero occurrences. `WordGate.knows` now folds the sharp
  s one way only, so a request spelled with "ß" cannot drag in an unrelated
  "ss" word. `unit_id_for` already folded "ß" to "ss", so the ids are
  unchanged and no review history forked; where both spellings now collide on
  one id, the higher-frequency one wins, which is always the correct German.

  The fix needed a full parse (82 minutes) because the occurrences on disk
  predated it. It added only 5,552 occurrences, because the gate caps
  carriers at twelve per word per corpus: what was scarce for these words was
  never their corpus hits, it was a detector that could see them at all.

- **A review round of 84 findings, 49 of which were rule 1 violations
  (2026-10-08).** Round top1000f returned "drop_unit" against `solche`,
  `diejenige`, `dieselbe` (seven each), `entlang`, `aufgrund`, `dazu` (six
  each), `wieso`, `wodurch`, `heutzutage` and `gegenueber`. Every one of those
  is a word the owner asked for by name, and not one finding said the card
  was broken: all of them objected to the KIND label, because the detector
  files ADJ and ADV under one provisional kind and `_decide_word` then guesses
  from corpus counters.

  So the fix was a `kind` override on seven of them, applied after `unit_id`
  is derived so the id and history survive, and nothing was dropped.
  `solche`, `diejenige` and `dieselbe` were left as adjectives on purpose:
  they are determiners, the reviewer is right, but they decline like
  attributive adjectives and the deck has no determiner kind.

  The lesson for the next band is procedural: **filter a findings directory
  for drop_unit against requested units before applying it.** The reviewer
  has not read CLAUDE.md and will propose this again.

- **Ranks 1 to 1000 are finished (2026-10-08).** Every unit in the band has a
  card, an English sentence, its own phrase English, and a reviewer has read
  the unit. Five units of 972 carry one card nobody has read, promoted by the
  last round's drops. The band ran 504, 78, 12, 9 units unreviewed, then 75
  after the parse promoted 5,778 new cards, then 13, then 5; the defect rate
  in the replacements went 11.2%, 19%, 24%, 54%, which is why it was stopped
  rather than run again. A rising replacement rate means the good carriers are
  used up, not that the deck is getting worse.

- **The owner's third word list, 2026-10-08.** Fourteen entries, twelve of
  which were already mined and sat at ranks 462 to 9915, so their
  `requested.yaml` entries only pull them forward. `sich beschaeftigen mit`
  (987) and `gratulieren zu` (2889) were mined with no seed. "genießen" was
  the only one absent from the deck, for the sharp-s reason above.

  The audit and the review batches were both filtering on corpus rank, which
  meant a requested unit outside the band was reported finished while being
  taught in the first week. `audit_top_units.band_units` and
  `review_deck.in_band` now admit every requested unit whatever its rank.

- **A unit with one translated card is not finished, 2026-10-22.** The page
  shows only cards with English. "sich anmelden fuer" had six cards and one
  translation, so the owner met one sentence every time, and the audit passed
  it because it asked for at least one translated card ("vorhersagen", 1 of 3,
  got through the same way). `audit_top_units` now reports a unit with fewer
  than `MIN_SHOWABLE` (3) cards with English. Eleven band units were thin: six
  had untranslated carriers waiting (25 translated through agy), five had no
  more corpus sentences (agy wrote 27, two dropped on reading). The review
  round `thin1022` read all 74 cards of those units and dropped two corpus
  cards ("wohl", "gegenueber"), which left "gegenueber" at two, so agy wrote
  six more; two were the particle of a separable verb (gegenueberstehen,
  gegenuebersitzen) and were dropped on reading. Round `thin1023` read the
  rest; its four "postposition, not the adverb" complaints were held back
  under rule 1, and its one gloss note ("babble" for "ausplappern") was
  overruled by hand, because the gloss gets "wohl" right. The band now has
  none.

  The same apply round showed `merge_overrides` writing the second line of
  the `unit_overrides.yaml` header again on every run; seventeen copies had
  piled up. Fixed, with a test.

- **A rebuild after a small fix takes minutes, not two hours, 2026-10-28.**
  The owner asked why every small fix took so long. Measured on that day's
  rebuild: `mine` 35 to 43 minutes, `requests` 18, `cards` 36, and a word
  request runs mine twice, so over two hours of build before anything was
  translated. Four causes, four fixes, each checked byte for byte against
  the old code on the real build (units, report, cards, wanted carriers,
  card stats, requested occurrences and carriers all identical):

  - `_decide_reflexive` scanned every unit for each bare reflexive verb to
    see whether a prepositional one had taken it over, a quadratic loop
    worth about 25 of mine's minutes. It looks the extensions up in an
    index now.
  - mine and cards both reread, revalidated and recanonicalised all 7.5M
    occurrences of the parse file, about 15 minutes each. The result of that
    pass is now cached in `build/cache/`, keyed on the file and on the code
    that canonicalises; see "The build caches" in `docs/phrase-deck.md`.
    Rebuilding the cache takes about 14 minutes and happens only after a
    parse or a change to that code.
  - cards validated 82k carriers with spaCy on every run. Verdicts are kept
    by sentence, keyed on the validator's code and model.
  - requests ran up to forty uncompiled regex searches on each of the 4.1M
    corpus sentences; one compiled alternation now rejects almost all of
    them first. 18 minutes to 4.

  Warm, mine takes about a minute and cards about two and a half. The cache
  is a pickle and a TSV in the gitignored build directory, written and read
  by `src/phrases/build_cache.py` alone; nothing persisted or shared changed
  format. `match_to_unit` moved from the build script into
  `src/phrases/units.py`, beside the tagger that has to agree with it.

## What is not built

- **An installable icon flow on iOS** is untested; Android and desktop
  Chrome install from the page's manifest.
- **Nothing else of phase 2**; `train merge <other.jsonl>` folds the page's
  exported log into the terminal client's if that is ever wanted.

---

## What would bite you first

1. **`data/fixtures/translations/de_en.jsonl` is not a test fixture.** It is a
   48 MB operational store built a bit at a time against a free monthly
   allowance, gitignored, existing only on the owner's machine. Never delete
   it, never commit it.
2. **Only a third of the stored glosses may reach a learner.** Cards need an
   Azure or Gemini gloss. Coverage grows about 33,000 sentences a month; the
   deck build tells the monthly job which sentences to gloss first.
3. **Set `GEMINI_FREE_API_KEY` from an unbilled project.** The client falls
   back to `GEMINI_API_KEY`, which on the owner's machine is the billed key.
4. **The corpora are not in the repository** and the raw corpora are already
   split into shuffled sentences: adjacent Leipzig lines are unrelated, so
   two-sentence context cannot be mined, only generated.
5. **The Windows scheduled task "LLA monthly translation" is still enabled.**
   It sends nothing until October's Azure allowance and runs the script on
   this branch's code once the branch is checked out.

   An earlier version of this note blamed it for a "scheduling collision"
   that never happened, and the correction is worth keeping because the
   mistake is easy to repeat. On 2026-10-08 and again on 2026-10-11 the cards
   stage looked as though it had silently done nothing: it printed its first
   log line and `build/cards.jsonl` kept an old timestamp. The stage was fine.
   The agent had piped it through PowerShell's `Select-Object -First`, which
   stops reading as soon as it has its match and returns, so the shell moved
   on, printed an elapsed time and checked the file WHILE python was still
   running. Do not pipe a long build through `Select-Object -First`; run it
   plainly and read the artifacts afterwards. `src/run_lock.py` is what
   actually protects a build from a second one, and it works: the second
   attempt exits 3 and names the pid holding the lock.
6. **Do not weaken a test to make it pass.** The spend ceiling, the retry
   shapes and the Tatoeba trust decision are pinned by tests whose job is to
   make you ask the owner first.

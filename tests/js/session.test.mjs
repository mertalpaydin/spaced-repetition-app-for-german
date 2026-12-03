// The session rules that mirror src/engine/session.py: Präteritum cards wait
// until the unit is in review, deferred units are listed apart, and the
// grader accepts a connector's near-synonyms in single-gap cards only.
import test from "node:test";
import assert from "node:assert/strict";

import { createEngine } from "../../web/lib/engine.js";
import { gradeCard } from "../../web/lib/grader.js";
import { deriveState, entryKey, makeCorrection, makeIssue, makeRequest, makeReset, mergeEntries, parseJsonl, toJsonl } from "../../web/lib/log.js";
import { reserveLetter, withAdded } from "../../web/lib/deck.js";
import { DEFAULT_SETTINGS, LEECH_FAILS, POSTPONE_STEP, shouldSetAside, asksThisSession, budgetLeft, budgetSpentToday, computeStats, drawWeights, dueCounts, dueUnits, eligiblePendingUnits, introductionOrder, isPostponed, newUnitTurn, nextUnit, pickCard, practiceStep, pressMore, recentlyShown, requestedToIntroduce, reviewsToday, sessionStart, stabilityBand, unitsByStage, untriagedUnits } from "../../web/lib/session.js";

const T0 = "2026-09-01T08:00:00Z";
const unit_ = (unit_id, rank, display_de, extra = {}) => ({ unit_id, kind: "verb_prep", display_de, rank, trivial: false, gloss_en: null, also_accepted: [], ...extra });
const card = (card_id, unit_id, sentence_de, answers, form_key = "Fin|Pres") => {
  const gaps = []; let pos = 0;
  for (const a of answers) { const start = sentence_de.indexOf(a, pos); gaps.push({ start, end: start + a.length, answer: a }); pos = start + a.length; }
  return { card_id, unit_id, sentence_de, gaps, answers, form_key, gloss_en: "gloss", needs_context: false, context_de: null };
};
const deck = () => {
  const units = [unit_("vp:warten_auf", 1, "warten auf"), unit_("cn:trotzdem", 2, "trotzdem", { kind: "connector" })];
  const cardsByUnit = {
    "vp:warten_auf": [card("p1", "vp:warten_auf", "Er wartete auf den Bus.", ["wartete", "auf"], "Fin|Past|3|Sing"), card("w2", "vp:warten_auf", "Wir warten auf dich.", ["warten", "auf"])],
    "cn:trotzdem": [card("t1", "cn:trotzdem", "Trotzdem kam sie.", ["Trotzdem"], "initial")],
  };
  return { units, byId: Object.fromEntries(units.map((u) => [u.unit_id, u])), cardsByUnit };
};

// Owner's instruction of 2026-10-06: Präteritum is never shown. It used to
// be held back only until the unit reached review, so the learner met it
// eventually. The Python side asserts the same in tests/test_phase2_engine.py.
test("a Präteritum card is never shown, even once the unit is in review", () => {
  const d = deck(); const engine = createEngine();
  let state = deriveState([], engine);
  assert.equal(pickCard(d, d.byId["vp:warten_auf"], state).card_id, "w2");
  state.lastCard["vp:warten_auf"] = "w2";
  assert.equal(pickCard(d, d.byId["vp:warten_auf"], state).card_id, "w2");
  const review = (seq, ts) => ({ type: "review", seq, ts, unit_id: "vp:warten_auf", card_id: "w2", rating: "good", outcome: "exact", answers: ["warten", "auf"], expected: ["warten", "auf"], elapsed_ms: 1, deck_version: "t" });
  state = deriveState([review(1, T0), review(2, "2026-09-01T08:11:00Z")], engine);
  assert.equal(state.records["vp:warten_auf"].state, "review");
  assert.equal(pickCard(d, d.byId["vp:warten_auf"], state).card_id, "w2");
});

test("a unit whose only card is Präteritum stays answerable on an old deck", () => {
  const d = deck();
  d.cardsByUnit["vp:warten_auf"] = [card("p1", "vp:warten_auf", "Er wartete auf den Bus.", ["wartete", "auf"], "Fin|Past|3|Sing")];
  const state = deriveState([], createEngine());
  assert.equal(pickCard(d, d.byId["vp:warten_auf"], state).card_id, "p1");
});

test("a deferred unit is skipped and listed apart until relearned", () => {
  const d = deck(); const engine = createEngine();
  const defer = { type: "mark", seq: 1, ts: T0, unit_id: "vp:warten_auf", known: true, source: "defer" };
  let state = deriveState([defer], engine);
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, T0).unit_id, "cn:trotzdem");
  let groups = unitsByStage(d, state, T0);
  assert.deepEqual(groups.deferred.map(([u]) => u.unit_id), ["vp:warten_auf"]);
  assert.deepEqual(groups.known, []);
  state = deriveState([defer, { type: "mark", seq: 2, ts: "2026-09-01T09:00:00Z", unit_id: "vp:warten_auf", known: false, source: "practice" }], engine);
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, T0).unit_id, "vp:warten_auf");
  assert.deepEqual(unitsByStage(d, state, T0).deferred, []);
});

test("near-synonyms count as correct in single-gap cards only", () => {
  const c = card("d1", "cn:deshalb", "Deshalb kam er.", ["Deshalb"], "initial");
  for (const typed of ["deswegen", "Deswegen", "daher"]) assert.equal(gradeCard(c, [typed], ["deswegen", "daher"]).rating, "good", typed);
  assert.equal(gradeCard(c, ["darum"], ["deswegen"]).rating, "again");
  const two = card("w1", "vp:warten_auf", "Er wartet auf den Bus.", ["wartet", "auf"]);
  assert.equal(gradeCard(two, ["hofft", "auf"], ["hofft"]).rating, "again");
});

test("a reset starts the replay over, and the entry survives a round trip", () => {
  const d = deck(); const engine = createEngine();
  const review = { type: "review", seq: 1, ts: T0, unit_id: "vp:warten_auf", card_id: "w2", rating: "good", outcome: "exact", answers: ["warten", "auf"], expected: ["warten", "auf"], elapsed_ms: 1, deck_version: "t" };
  const mark = { type: "mark", seq: 2, ts: "2026-09-01T08:01:00Z", unit_id: "cn:trotzdem", known: true, source: "triage" };
  const before = deriveState([review, mark], engine);
  assert.ok(Object.keys(before.records).length && before.known.size);

  const reset = makeReset([review, mark], "restart", "2026-09-01T08:02:00Z");
  assert.equal(reset.type, "reset");
  const after = deriveState([review, mark, reset], engine);
  assert.deepEqual(after.records, {});
  assert.equal(after.known.size, 0);
  assert.equal(after.reviewTimes.length, 0);
  assert.equal(after.lastUnit, null);
  assert.equal(nextUnit(d, after, engine, DEFAULT_SETTINGS, "2026-09-01T08:03:00Z").unit_id, "vp:warten_auf");

  // it crosses the gist like any other line, and merges once
  const text = toJsonl([review, mark, reset]);
  assert.equal(parseJsonl(text).length, 3);
  assert.equal(entryKey(reset), `reset||${reset.ts}`);
  assert.equal(mergeEntries(parseJsonl(text), [reset]).length, 3);
});

test("a new unit is drawn from the next pool by rank", () => {
  const d = deck(); const engine = createEngine();
  const state = deriveState([], engine);
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, T0).unit_id, "vp:warten_auf");
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, T0, { choose: () => 1 }).unit_id, "cn:trotzdem");
  const tight = { ...DEFAULT_SETTINGS, newPool: 1 };
  assert.equal(nextUnit(d, state, engine, tight, T0, { choose: () => 1 }).unit_id, "vp:warten_auf");
});

test("requested units weigh more in the draw the fewer are left", () => {
  // Owner, 2026-12-03: a small lead for his words while many are left, a
  // large one for the last few. Matches the Python suite.
  const pool = (r, n) => Array.from({ length: n }, (_, i) => ({ unit_id: `cn:u${i}`, requested_order: i < r ? i : null }));
  const share = (r, n) => { const w = drawWeights(pool(r, n), null); return w.slice(0, r).reduce((a, b) => a + b, 0) / w.reduce((a, b) => a + b, 0); };
  assert.ok(Math.abs(share(35, 50) - 1750 / 2275) < 1e-12); // 77%, against 70% by count
  assert.ok(Math.abs(share(5, 50) - 250 / 475) < 1e-12); // 53%, against 10%
  assert.deepEqual(drawWeights(pool(0, 3), null), [1, 1, 1]);
  assert.deepEqual(drawWeights(pool(3, 3), null), [1, 1, 1]);
  // a word added from the page counts as requested too
  assert.deepEqual(drawWeights(pool(0, 3), { requested: ["cn:u2"] }), [1, 1, 3]);

  // pool [trotzdem (requested), warten]: weights 2 and 1, three tickets
  const d = deck(); d.byId["cn:trotzdem"].requested_order = 0;
  const engine = createEngine(); const state = deriveState([], engine);
  const seen = [];
  const at = (t) => nextUnit(d, state, engine, DEFAULT_SETTINGS, T0, { choose: (n) => { seen.push(n); return t; } }).unit_id;
  assert.equal(at(1), "cn:trotzdem");
  assert.deepEqual(seen, [3]);
  assert.equal(at(2), "vp:warten_auf");
});

test("a reset puts the counters back to zero", () => {
  const d = deck(); const engine = createEngine();
  const review = { type: "review", seq: 1, ts: T0, unit_id: "vp:warten_auf", card_id: "w2", rating: "good", outcome: "exact", answers: ["warten", "auf"], expected: ["warten", "auf"], elapsed_ms: 1, deck_version: "t" };
  const before = computeStats(d, deriveState([review], engine), [review], engine, T0);
  assert.equal(before.reviews_total, 1);
  assert.equal(before.reviews_today, 1);
  const entries = [review, makeReset([review], "restart", "2026-09-01T08:01:00Z")];
  const after = computeStats(d, deriveState(entries, engine), entries, engine, T0);
  assert.equal(after.reviews_total, 0);
  assert.equal(after.reviews_today, 0);
  assert.equal(after.streak_days, 0);
  assert.equal(after.retention_30d, null);
});

// -- sessions instead of minutes (owner, 2026-09-22) --------------------------

const rev = (seq, ts, unit_id, rating) => ({
  type: "review", seq, ts, unit_id, card_id: "c1", rating,
  outcome: rating === "again" ? "wrong" : "exact",
  answers: ["x"], expected: ["x"], elapsed_ms: 1, deck_version: "t",
});

test("sessionStart walks back while the gaps are small", () => {
  const gap = 60 * 60000;
  assert.equal(sessionStart([], T0, gap), new Date(T0).getTime());
  const recent = ["2026-09-01T07:30:00Z", "2026-09-01T07:40:00Z", "2026-09-01T07:55:00Z"];
  assert.equal(sessionStart(recent, T0, gap), new Date(recent[0]).getTime());
  // a long pause ends the sitting
  assert.equal(sessionStart(["2026-09-01T03:00:00Z", ...recent], T0, gap), new Date(recent[0]).getTime());
  assert.equal(sessionStart(["2026-08-31T23:00:00Z"], T0, gap), new Date(T0).getTime());
});

test("a pending unit waits for other cards, not for the clock", () => {
  const d = deck(); const engine = createEngine();
  const settings = { ...DEFAULT_SETTINGS, relearnSpacing: 3 };
  const entries = [rev(1, T0, "vp:warten_auf", "again")];
  let state = deriveState(entries, engine);
  const soon = "2026-09-01T08:00:30Z";
  assert.notEqual(state.records["vp:warten_auf"].state, "review");
  assert.deepEqual(eligiblePendingUnits(d, state, engine, settings, soon).map((u) => u.unit_id), []);

  entries.push(rev(2, "2026-09-01T08:00:20Z", "cn:trotzdem", "good"));
  entries.push(rev(3, "2026-09-01T08:00:30Z", "cn:trotzdem", "good"));
  entries.push(rev(4, "2026-09-01T08:00:40Z", "cn:trotzdem", "good"));
  state = deriveState(entries, engine);
  const later = "2026-09-01T08:01:00Z";
  assert.deepEqual(eligiblePendingUnits(d, state, engine, settings, later).map((u) => u.unit_id), ["vp:warten_auf"]);
  assert.ok(new Date(later).getTime() < new Date(state.records["vp:warten_auf"].due).getTime());
});

test("a unit pending from an earlier sitting skips the spacing", () => {
  const d = deck(); const engine = createEngine();
  const settings = { ...DEFAULT_SETTINGS, relearnSpacing: 3 };
  const state = deriveState([rev(1, T0, "vp:warten_auf", "again")], engine);
  const tomorrow = "2026-09-02T08:00:00Z";
  assert.deepEqual(eligiblePendingUnits(d, state, engine, settings, tomorrow).map((u) => u.unit_id), ["vp:warten_auf"]);
});

test("only the first retry is free of the day's budget", () => {
  const engine = createEngine();
  const entries = [rev(1, T0, "vp:warten_auf", "again")];
  let state = deriveState(entries, engine);
  assert.equal(state.budgetReviewTimes.length, 1);

  entries.push(rev(2, "2026-09-01T08:00:30Z", "vp:warten_auf", "again"));
  state = deriveState(entries, engine);
  assert.equal(state.reviewTimes.length, 2);
  assert.equal(state.budgetReviewTimes.length, 1);

  entries.push(rev(3, "2026-09-01T08:01:00Z", "vp:warten_auf", "again"));
  state = deriveState(entries, engine);
  assert.equal(state.reviewTimes.length, 3);
  assert.equal(state.budgetReviewTimes.length, 2);
});

test("a pending unit yields to other work until its spacing is met", () => {
  const d = deck(); const engine = createEngine();
  const roomy = { ...DEFAULT_SETTINGS, cardsPerDay: 40, relearnSpacing: 3 };
  const entries = [rev(1, T0, "vp:warten_auf", "again")];
  let state = deriveState(entries, engine);
  // a new unit comes first: warten has had no other reviews to space it
  assert.equal(nextUnit(d, state, engine, roomy, "2026-09-01T08:00:30Z").unit_id, "cn:trotzdem");

  for (let i = 2; i <= 4; i += 1) entries.push(rev(i, `2026-09-01T08:00:${10 * i}Z`, "cn:trotzdem", "good"));
  state = deriveState(entries, engine);
  const spaced = "2026-09-01T08:01:00Z";
  assert.equal(nextUnit(d, state, engine, roomy, spaced).unit_id, "vp:warten_auf");
  assert.ok(new Date(spaced).getTime() < new Date(state.records["vp:warten_auf"].due).getTime());
});

test("with nothing else to show, the pending unit comes back at once", () => {
  const d = deck(); const engine = createEngine();
  const tight = { ...DEFAULT_SETTINGS, cardsPerDay: 1, relearnSpacing: 3 };
  const state = deriveState([rev(1, T0, "vp:warten_auf", "again")], engine);
  const soon = "2026-09-01T08:01:00Z";
  assert.equal(nextUnit(d, state, engine, tight, soon).unit_id, "vp:warten_auf");
  assert.ok(new Date(soon).getTime() < new Date(state.records["vp:warten_auf"].due).getTime());
});

// Eight units known for a month, all overdue at LATER.
const overdueDeck = () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"].map((x) => `cn:${x}`);
  const units = ids.map((id, i) => unit_(id, i + 1, id.slice(3), { kind: "connector" }));
  const cardsByUnit = Object.fromEntries(ids.map((id) => [id, [card(`${id}1`, id, `${id.slice(3)} kam sie.`, [id.slice(3)])]]));
  const entries = [];
  ids.forEach((id, i) => {
    entries.push(rev(2 * i + 1, T0, id, "good"));
    entries.push(rev(2 * i + 2, "2026-09-01T08:11:00Z", id, "good"));
  });
  return { d: { units, byId: Object.fromEntries(units.map((u) => [u.unit_id, u])), cardsByUnit }, ids, entries };
};
const at = (minute) => `2026-10-01T08:${String(minute).padStart(2, "0")}:00Z`;

test("a failed unit comes back after relearnSpacing cards, ahead of the overdue queue", () => {
  // Owner, 2026-11-08: with many units due, a failed one came back only after
  // the whole due queue, or the next day: 57 of 92 failed cards since 11-04.
  // Its ten-minute FSRS step put it among the overdue units sorted by
  // retrievability, where a card failed a minute ago sorts last.
  const engine = createEngine();
  const { d, ids, entries } = overdueDeck();
  entries.push(rev(17, at(0), "cn:a", "again"));
  for (let i = 1; i <= 4; i += 1) entries.push(rev(17 + i, at(i), ids[i], "good"));
  let state = deriveState(entries, engine);
  assert.equal(DEFAULT_SETTINGS.relearnSpacing, 5);
  assert.notEqual(nextUnit(d, state, engine, DEFAULT_SETTINGS, at(5)).unit_id, "cn:a", "four cards are not five");
  entries.push(rev(22, at(5), ids[5], "good"));
  state = deriveState(entries, engine);
  assert.ok(dueUnits(d, state, engine, at(6), 0).some((u) => u.unit_id === "cn:g"), "cn:g is still overdue");
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, at(6)).unit_id, "cn:a");
});

test("newEvery mixes a new unit in among due ones, up to newPerDay", () => {
  // The owner, 2026-11-22 ("option D"): one new unit in every five cards
  // while units are due. Before it new units came only once the due queue
  // was empty, and on a day of dues there were none. Twin in
  // tests/test_phase2_engine.py.
  const engine = createEngine();
  const { d, ids, entries } = overdueDeck();
  const fresh = unit_("cn:neu", 9, "neu", { kind: "connector" });
  d.units.push(fresh); d.byId["cn:neu"] = fresh;
  d.cardsByUnit["cn:neu"] = [card("cn:neu1", "cn:neu", "neu kam sie.", ["neu"])];
  const mix = { ...DEFAULT_SETTINGS, newEvery: 5, newPerDay: 5 };
  assert.equal(DEFAULT_SETTINGS.newEvery, 0, "off unless the page turns it on");
  let state = deriveState(entries, engine);
  assert.ok(ids.includes(nextUnit(d, state, engine, mix, at(0)).unit_id), "the day's first card is a due one");
  for (let i = 0; i < 4; i += 1) entries.push(rev(17 + i, at(i), ids[i], "good"));
  state = deriveState(entries, engine);
  assert.equal(newUnitTurn(state, mix, at(4)), true);
  assert.equal(nextUnit(d, state, engine, mix, at(4)).unit_id, "cn:neu");
  // off, or the day's cap reached: the due queue as before
  for (const settings of [{ ...DEFAULT_SETTINGS, newPerDay: 5 }, { ...mix, newPerDay: 0 }]) {
    assert.ok(ids.includes(nextUnit(d, state, engine, settings, at(4)).unit_id));
  }
  // the count starts again from the new unit
  entries.push(rev(21, at(4), "cn:neu", "good"));
  state = deriveState(entries, engine);
  assert.equal(newUnitTurn(state, mix, at(5)), false);
  for (let i = 4; i < 8; i += 1) entries.push(rev(18 + i, at(i + 1), ids[i], "good"));
  state = deriveState(entries, engine);
  assert.equal(newUnitTurn(state, mix, at(9)), true);
});

test("at the day's target the repeats are finished before the stop", () => {
  // The other half of the same report: a card failed near the target was
  // left for another day if the learner stopped there.
  const engine = createEngine();
  const { d, ids, entries } = overdueDeck();
  const settings = { ...DEFAULT_SETTINGS, cardsPerDay: 3 };
  entries.push(rev(17, at(0), ids[1], "good"), rev(18, at(1), ids[2], "good"), rev(19, at(2), "cn:a", "again"));
  let state = deriveState(entries, engine);
  assert.ok(budgetSpentToday(state, at(3)) >= 3, "the target is reached");
  // cn:a was the last card: one other card goes between it and its repeat
  const filler = practiceStep(d, state, engine, settings, at(3));
  assert.equal(filler.panel, "card");
  assert.notEqual(filler.unit.unit_id, "cn:a");
  entries.push(rev(20, at(3), filler.unit.unit_id, "good"));
  state = deriveState(entries, engine);
  const repeat = practiceStep(d, state, engine, settings, at(4));
  assert.equal(repeat.panel, "card");
  assert.equal(repeat.unit.unit_id, "cn:a");
  entries.push(rev(21, at(4), "cn:a", "good"));
  state = deriveState(entries, engine);
  assert.equal(practiceStep(d, state, engine, settings, at(5)).panel, "target", "then it stops");
});

test("the budget and the statistics count a retry differently", () => {
  const engine = createEngine();
  const settings = { ...DEFAULT_SETTINGS, cardsPerDay: 40 };
  const entries = [rev(1, T0, "vp:warten_auf", "again"), rev(2, "2026-09-01T08:00:30Z", "vp:warten_auf", "again")];
  let state = deriveState(entries, engine);
  assert.equal(reviewsToday(state, T0), 2);
  assert.equal(budgetSpentToday(state, T0), 1);
  assert.equal(budgetLeft(state, settings, T0), 39);

  entries.push(rev(3, "2026-09-01T08:01:00Z", "vp:warten_auf", "again"));
  state = deriveState(entries, engine);
  assert.equal(reviewsToday(state, T0), 3);
  assert.equal(budgetSpentToday(state, T0), 2);
  assert.equal(budgetLeft(state, settings, T0), 38);
});

test("a requested unit is introduced before any mined one", () => {
  // The twin of test_a_requested_unit_is_introduced_before_any_mined_one in
  // tests/test_phase2_engine.py: same deck, same answer. Nothing else guards
  // the two engines from drifting apart (owner, 2026-09-22).
  const d = deck(); const engine = createEngine();
  d.units = d.units.map((u) => (u.unit_id === "cn:trotzdem" ? { ...u, requested_order: 1 } : u));
  d.byId = Object.fromEntries(d.units.map((u) => [u.unit_id, u]));
  const state = deriveState([], engine);
  assert.deepEqual(introductionOrder(d).map((u) => u.unit_id), ["cn:trotzdem", "vp:warten_auf"]);
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, T0).unit_id, "cn:trotzdem");

  // without the request, rank order decides as before
  const plain = deck();
  assert.deepEqual(introductionOrder(plain).map((u) => u.unit_id), ["vp:warten_auf", "cn:trotzdem"]);
  assert.equal(nextUnit(plain, state, engine, DEFAULT_SETTINGS, T0).unit_id, "vp:warten_auf");
});

// ---------------------------------------------------------------------------
// Words the learner adds from the page. The Python side of each of these is
// in tests/test_phase2_engine.py; the two must agree or a word added on the
// phone is taught in a different order on the laptop.
// ---------------------------------------------------------------------------

test("a word the learner added is introduced before anything the corpus ranked", () => {
  const d = deck(); const engine = createEngine();
  const added = unit_("wn:hähnchen", 99999, "das Hähnchen", { kind: "noun" });
  const entries = [makeRequest([], { unitId: "wn:hähnchen", origin: "generated", unit: added, cards: [card("h1", "wn:hähnchen", "Das Hähnchen ist fertig.", ["Hähnchen"])] }, T0)];
  const state = deriveState(entries, engine);

  assert.deepEqual(state.requested, ["wn:hähnchen"]);
  const full = withAdded(d, state);
  assert.equal(introductionOrder(full, state)[0].unit_id, "wn:hähnchen");
  assert.equal(full.cardsByUnit["wn:hähnchen"][0].card_id, "h1");
  // and without the learner's state it falls back to rank, as before
  assert.equal(introductionOrder(full)[0].unit_id, "vp:warten_auf");
});

test("a reserve word carries no payload: both devices fetch the same shard", () => {
  const engine = createEngine();
  const state = deriveState([makeRequest([], { unitId: "wn:bügeln", origin: "reserve" }, T0)], engine);
  assert.deepEqual(state.requested, ["wn:bügeln"]);
  assert.deepEqual(state.addedUnits, {});
  assert.equal(withAdded(deck(), state).byId["wn:bügeln"], undefined);
});

test("the deck wins when a written word is later mined for real", () => {
  const d = deck(); const engine = createEngine();
  const invented = unit_("vp:warten_auf", 99999, "erfunden");
  const state = deriveState([makeRequest([], { unitId: "vp:warten_auf", origin: "generated", unit: invented, cards: [card("x9", "vp:warten_auf", "Erfundener Satz hier.", ["Satz"])] }, T0)], engine);
  const full = withAdded(d, state);
  assert.equal(full.byId["vp:warten_auf"].display_de, "warten auf");
  assert.ok(!full.cardsByUnit["vp:warten_auf"].some((c) => c.card_id === "x9"));
});

test("adding the same word twice does not queue it twice", () => {
  const engine = createEngine();
  const first = makeRequest([], { unitId: "wn:bügeln", origin: "reserve" }, T0);
  const second = makeRequest([first], { unitId: "wn:bügeln", origin: "reserve" }, "2026-09-01T09:00:00Z");
  assert.deepEqual(deriveState([first, second], engine).requested, ["wn:bügeln"]);
});

test("a reset forgets the added words like everything else", () => {
  const engine = createEngine();
  const req = makeRequest([], { unitId: "wn:bügeln", origin: "reserve" }, T0);
  const state = deriveState([req, makeReset([req], "", "2026-09-01T10:00:00Z")], engine);
  assert.deepEqual(state.requested, []);
});

test("an entry type this client does not know is skipped, not fatal", () => {
  const engine = createEngine();
  const entries = parseJsonl([
    JSON.stringify({ type: "mark", seq: 1, ts: T0, unit_id: "cn:trotzdem", known: true, source: "triage" }),
    JSON.stringify({ type: "something_new", seq: 2, ts: "2026-09-01T09:00:00Z" }),
  ].join("\n"));
  const state = deriveState(entries, engine);
  assert.ok(state.known.has("cn:trotzdem"));
});

test("the reserve shard for a word follows from its folded first letter", () => {
  assert.equal(reserveLetter("Ärger"), "a");
  assert.equal(reserveLetter("bügeln"), "b");
  assert.equal(reserveLetter("1990er"), "_");
  assert.equal(reserveLetter(""), "_");
});

// ---------------------------------------------------------------------------
// 2026-10-06. Each of these pins something that was wrong in practice.
// ---------------------------------------------------------------------------

test("a request entry survives parseJsonl, which is how the added words were lost", () => {
  // The regression: parseJsonl had an allow-list of review/mark/reset, so
  // every "request" line was dropped. sync() replaces the local log with the
  // merge and pushGist writes the merge back, so one parse on one device
  // deleted the owner's added words everywhere.
  const unit = unit_("nn:hähnchen", 99999, "das Hähnchen", { kind: "noun" });
  const entry = makeRequest([], { unitId: "nn:hähnchen", origin: "generated", unit, cards: [] }, T0);
  const round = parseJsonl(toJsonl([entry]));
  assert.equal(round.length, 1, "a request entry must survive a round trip");
  assert.equal(round[0].type, "request");
  assert.equal(round[0].unit.display_de, "das Hähnchen");
  // and it still reaches the state after the trip
  assert.deepEqual(deriveState(round, createEngine()).requested, ["nn:hähnchen"]);
});

test("an added word is shown before the due queue, not after it", () => {
  // The owner added words and never saw them: with a hundred cards due, the
  // new-unit tier is days away (2026-10-06).
  const d = deck(); const engine = createEngine();
  const added = unit_("nn:hähnchen", 99999, "das Hähnchen", { kind: "noun" });
  const addedCard = card("h1", "nn:hähnchen", "Das Hähnchen ist fertig.", ["Hähnchen"]);
  const req = makeRequest([], { unitId: "nn:hähnchen", origin: "generated", unit: added, cards: [addedCard] }, T0);
  // warten is overdue and would otherwise win. Passed twice, so it is a due
  // unit in review, not a failed one waiting for its repeat, which goes
  // first (test below).
  const good = (seq, ts) => ({ type: "review", seq, ts, unit_id: "vp:warten_auf", card_id: "w2", rating: "good", outcome: "exact", answers: ["warten", "auf"], expected: ["warten", "auf"], elapsed_ms: 1, deck_version: "t" });
  const state = deriveState([req, good(2, T0), good(3, "2026-09-01T08:11:00Z")], engine);
  const full = withAdded(d, state);
  const later = "2026-09-21T08:00:00Z";
  assert.equal(state.records["vp:warten_auf"].state, "review");
  assert.ok(dueUnits(full, state, engine, later, 0).some((u) => u.unit_id === "vp:warten_auf"));
  // Not at once: the learner looked it up a moment ago (owner, 2026-10-07).
  assert.notEqual(nextUnit(full, state, engine, DEFAULT_SETTINGS, later)?.unit_id, "nn:hähnchen");
  // Once the delay is paid in other reviews, it comes before the due queue.
  const settings = { ...DEFAULT_SETTINGS, requestedDelay: 0 };
  assert.equal(nextUnit(full, state, engine, settings, later).unit_id, "nn:hähnchen");
});

test("an added word waits behind a failed card's repeat", () => {
  // Owner, 2026-12-03: words he added came before the repeat of a card he
  // had just failed. The repeat comes first once its spacing is met; while
  // it waits out the spacing, the added word may be shown.
  const d = deck(); const engine = createEngine();
  const added = unit_("nn:hähnchen", 99999, "das Hähnchen", { kind: "noun" });
  const addedCard = card("h1", "nn:hähnchen", "Das Hähnchen ist fertig.", ["Hähnchen"]);
  const entries = [makeRequest([], { unitId: "nn:hähnchen", origin: "generated", unit: added, cards: [addedCard] }, T0)];
  const settings = { ...DEFAULT_SETTINGS, requestedDelay: 0, relearnSpacing: 3 };
  entries.push(rev(2, "2026-09-01T08:01:00Z", "vp:warten_auf", "again"));
  let state = deriveState(entries, engine);
  const full = withAdded(d, state);
  assert.equal(nextUnit(full, state, engine, settings, "2026-09-01T08:01:30Z").unit_id, "nn:hähnchen");

  for (let i = 3; i <= 5; i++) entries.push(rev(i, `2026-09-01T08:0${i - 1}:00Z`, "cn:trotzdem", "good"));
  state = deriveState(entries, engine);
  assert.equal(nextUnit(full, state, engine, settings, "2026-09-01T08:05:00Z").unit_id, "vp:warten_auf");
});

test("adding many words at once does not cost the day's reviews", () => {
  const d = deck(); const engine = createEngine();
  const entries = [];
  for (let i = 0; i < 9; i++) {
    const u = unit_(`nn:wort${i}`, 90000 + i, `das Wort ${i}`, { kind: "noun" });
    entries.push(makeRequest(entries, { unitId: u.unit_id, origin: "generated", unit: u, cards: [card(`c${i}`, u.unit_id, `Das Wort ${i} ist da.`, ["Wort"])] }, T0));
  }
  const state = deriveState(entries, engine);
  const full = withAdded(d, state);
  // The delay is a separate rule; this is about the per-day cap.
  const settings = { ...DEFAULT_SETTINGS, requestedDelay: 0 };
  assert.equal(requestedToIntroduce(full, state, settings, T0).length, settings.requestedPerDay);
});

test("one unit is not asked for ever in a single sitting", () => {
  const d = deck(); const engine = createEngine();
  const wrong = (seq, ts) => ({ type: "review", seq, ts, unit_id: "vp:warten_auf", card_id: "w2", rating: "again", outcome: "wrong", answers: ["x", "auf"], expected: ["warten", "auf"], elapsed_ms: 1, deck_version: "t" });
  const stamps = ["2026-09-01T08:00:00Z", "2026-09-01T08:02:00Z", "2026-09-01T08:04:00Z"];
  const state = deriveState(stamps.map((ts, i) => wrong(i + 1, ts)), engine);
  const now = "2026-09-01T08:06:00Z";
  assert.equal(asksThisSession(state, DEFAULT_SETTINGS, now)["vp:warten_auf"], 3);
  // Three asks is the cap, so the next card is something else, or nothing,
  // but never warten again.
  const next = nextUnit(d, state, engine, DEFAULT_SETTINGS, now);
  assert.notEqual(next?.unit_id, "vp:warten_auf");
  // A fresh sitting the next day offers it again: the cap is per sitting.
  const tomorrow = "2026-09-02T08:00:00Z";
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, tomorrow).unit_id, "vp:warten_auf");
});

test("a unit answered wrong waits for other units in every tier", () => {
  // It used to come back through the overdue tier once its ten-minute FSRS
  // due had passed, with no spacing applied there (owner, 2026-10-07).
  const d = deck(); const engine = createEngine();
  const wrong = { type: "review", seq: 1, ts: T0, unit_id: "vp:warten_auf", card_id: "w2", rating: "again", outcome: "wrong", answers: ["x", "auf"], expected: ["warten", "auf"], elapsed_ms: 1, deck_version: "t" };
  const state = deriveState([wrong], engine);
  const later = "2026-09-01T08:11:00Z";
  assert.ok(dueUnits(d, state, engine, later, 0).some((u) => u.unit_id === "vp:warten_auf"));
  assert.ok(recentlyShown(state, DEFAULT_SETTINGS, later).has("vp:warten_auf"));
  assert.notEqual(nextUnit(d, state, engine, DEFAULT_SETTINGS, later)?.unit_id, "vp:warten_auf");
});

test("stability lands a unit in the right band", () => {
  assert.equal(stabilityBand(3), "fresh");
  assert.equal(stabilityBand(7), "young");
  assert.equal(stabilityBand(20.9), "young");
  assert.equal(stabilityBand(21), "mature");
  assert.equal(stabilityBand(89), "mature");
  assert.equal(stabilityBand(400), "solid");
});

const review_ = (seq, unitId, minutes, rating = "good") => ({
  type: "review", seq, ts: new Date(Date.parse(T0) + minutes * 60000).toISOString(), unit_id: unitId,
  card_id: String(seq).padStart(12, "0"), rating, outcome: rating === "good" ? "exact" : "wrong",
  answers: ["x"], expected: ["x"], elapsed_ms: 1, deck_version: "t",
});

test("postpone takes the unit out of learning for fifty units", () => {
  // Twin of test_postpone_takes_the_unit_out_of_learning_for_fifty_units in
  // tests/test_phase2_engine.py. "Später": no longer lernend, back as a NEW
  // unit after POSTPONE_STEP others. "geschehen" and "auftauchen" came back
  // as learning cards the morning after the owner postponed them, 2026-10-22.
  const d = deck();
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const unitId = "vp:warten_auf";
  const seen = [review_(1, unitId, 0, "again"), review_(2, unitId, 15)];
  const press = { type: "mark", seq: 3, ts: new Date(Date.parse(T0) + 16 * 60000).toISOString(), unit_id: unitId, known: false, source: "postpone" };

  assert.ok(unitId in deriveState(seen, engine).records, "in learning before the press");

  const state = deriveState([...seen, press], engine);
  assert.ok(!(unitId in state.records), "no longer lernend");
  assert.ok(!state.known.has(unitId), "postponed, not deleted");
  for (const when of ["2026-09-01T19:00:00Z", "2026-09-08T08:00:00Z"]) {
    assert.ok(!dueUnits(d, state, engine, when, 0).some((u) => u.unit_id === unitId));
    assert.ok(!eligiblePendingUnits(d, state, engine, DEFAULT_SETTINGS, when, true).some((u) => u.unit_id === unitId));
    const nxt = nextUnit(d, state, engine, DEFAULT_SETTINGS, when);
    assert.ok(nxt === null || nxt.unit_id !== unitId);
  }
  assert.ok(isPostponed(state, unitId));

  const others = Array.from({ length: POSTPONE_STEP }, (_, i) => review_(10 + i, `vb:other_${i}`, 20 + i));
  assert.ok(isPostponed(deriveState([...seen, press, ...others.slice(0, -1)], engine), unitId), "49 is not enough");
  const back = deriveState([...seen, press, ...others], engine);
  assert.ok(!isPostponed(back, unitId), "fifty more and it is new again");
  assert.ok(!(unitId in back.records), "new, not resurrected as learning");
  assert.deepEqual(back.postponed, { [unitId]: 1 });
});

test("an issue entry survives the parser and replays into nothing", () => {
  // The type must be in KNOWN_TYPES or sync() deletes it from the gist, the
  // way the added words were lost before 2026-10-06.
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const issue = makeIssue([], { unitId: "vp:warten_auf", cardId: "w2", note: "gap is wrong", deckVersion: "t" }, T0);
  const line = toJsonl([issue]);
  assert.deepEqual(parseJsonl(line), [issue], "parseJsonl must not drop an issue");
  const state = deriveState([issue], engine);
  assert.deepEqual(state.records, {});
  assert.equal(state.known.size, 0);
  assert.equal(state.triaged.size, 0);
});


test("answering a postponed unit does not put it back into learning", () => {
  // Twin of test_answering_a_postponed_unit_does_not_put_it_back_into_learning.
  // The owner's log, 2026-10-22: postponed at night, shown by the old build in
  // the morning, answered. The answer must not make it "lernend" again.
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const unitId = "vb:geschehen";
  const night = { type: "mark", seq: 3, ts: new Date(Date.parse(T0) + 16 * 60000).toISOString(), unit_id: unitId, known: false, source: "postpone" };
  const morning = review_(4, unitId, 11 * 60);
  const state = deriveState([review_(1, unitId, 0, "again"), review_(2, unitId, 15), night, morning], engine);
  assert.ok(!(unitId in state.records), "still out of learning");
  assert.ok(isPostponed(state, unitId));
  assert.ok(state.reviewTimes.includes(morning.ts), "the answer still counts as work done");
});

test("postpone leaves every status and Wieder lernen brings it back", () => {
  // Twin of test_postpone_leaves_every_status_and_wieder_lernen_brings_it_back.
  // Owner, 2026-10-22: "it should also leave frisch or any other statuses".
  const d = deck();
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const unitId = "vp:warten_auf";
  const where = (state) => Object.entries(unitsByStage(d, state, "2026-10-01T08:00:00Z"))
    .filter(([, items]) => items.some(([u]) => u.unit_id === unitId)).map(([name]) => name);

  const seen = [];
  for (let step = 0; step < 10; step++) {
    seen.push(review_(step + 1, unitId, step * 60 * 24));
    if (deriveState(seen, engine).records[unitId].state === "review") break;
  }
  const before = where(deriveState(seen, engine));
  assert.ok(before.length === 1 && before[0] !== "learning", `in a stability band first: ${before}`);

  const last = Date.parse(seen[seen.length - 1].ts);
  const press = { type: "mark", seq: 20, ts: new Date(last + 60000).toISOString(), unit_id: unitId, known: false, source: "postpone" };
  assert.deepEqual(where(deriveState([...seen, press], engine)), ["deferred"]);

  const back = { type: "mark", seq: 21, ts: new Date(last + 120000).toISOString(), unit_id: unitId, known: false, source: "practice" };
  const relearnt = deriveState([...seen, press, back], engine);
  assert.ok(!isPostponed(relearnt, unitId), "Wieder lernen ends the postponement");
  assert.deepEqual(where(relearnt), []);
});

test("Nicht mehr lernen is listed apart from Kannte ich schon", () => {
  const d = deck();
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const state = deriveState([
    { type: "mark", seq: 1, ts: T0, unit_id: "vp:warten_auf", known: true, source: "never" },
    { type: "mark", seq: 2, ts: T0, unit_id: "cn:trotzdem", known: true, source: "practice" },
  ], engine);
  const g = unitsByStage(d, state, T0);
  assert.deepEqual(g.never.map(([u]) => u.unit_id), ["vp:warten_auf"]);
  assert.deepEqual(g.known.map(([u]) => u.unit_id), ["cn:trotzdem"]);
});

test("never marks a unit known and says which button it was", () => {
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const state = deriveState([{ type: "mark", seq: 1, ts: T0, unit_id: "vp:warten_auf", known: true, source: "never" }], engine);
  assert.ok(state.known.has("vp:warten_auf"));
  assert.equal(state.knownSource["vp:warten_auf"], "never");
});

test("every press of Weiter at the day's target moves on", () => {
  // Found 2026-10-23: the button chose its meaning from the state, not from
  // the panel on screen. At the target a second time with nothing due it
  // allowed new units instead of granting cards, the learner was still over
  // the target, and the same panel came straight back, every press.
  const d = deck(); const engine = createEngine();
  d.units.push(unit_("vb:gehen", 3, "gehen"));
  d.byId["vb:gehen"] = d.units[2];
  d.cardsByUnit["vb:gehen"] = [card("g1", "vb:gehen", "Wir gehen heim.", ["gehen"])];
  const settings = { ...DEFAULT_SETTINGS, cardsPerDay: 2, extraCards: 2 };
  const state = deriveState([
    rev(1, T0, "vp:warten_auf", "good"), rev(2, "2026-09-01T08:01:00Z", "cn:trotzdem", "good"),
    rev(3, "2026-09-01T08:11:00Z", "vp:warten_auf", "good"), rev(4, "2026-09-01T08:12:00Z", "cn:trotzdem", "good"),
  ], engine);
  const later = "2026-09-01T09:00:00Z";
  assert.equal(dueUnits(d, state, engine, later, 0).length, 0, "nothing is due");

  let grant = { grantedExtra: 0, newAllowed: false };
  const panels = [];
  for (let press = 0; press < 4; press += 1) {
    const step = practiceStep(d, state, engine, settings, later, grant);
    panels.push(step.panel);
    if (step.panel === "card") break;
    grant = pressMore(step.panel, grant, settings.extraCards);
  }
  assert.deepEqual(panels, ["target", "target", "new", "card"]);
  assert.equal(grant.grantedExtra, 4, "both target presses granted a block");
});

test("the day's new-unit cap stops and asks instead of saying there is nothing", () => {
  // Owner, 2026-11-06, on the verb drill's first day: five new verbs, the
  // cap, and the page said "Keine Verben fällig und keine neuen" with 4,150
  // waiting and no way on. Under the day's target, nothing due, new units
  // left: that is the cap, and "Weiter" lifts it like the "new" panel does.
  const d = deck(); const engine = createEngine();
  d.units.push(unit_("vb:gehen", 3, "gehen"));
  d.byId["vb:gehen"] = d.units[2];
  d.cardsByUnit["vb:gehen"] = [card("g1", "vb:gehen", "Wir gehen heim.", ["gehen"])];
  const settings = { ...DEFAULT_SETTINGS, cardsPerDay: 20, newPerDay: 2, extraCards: 2 };
  const state = deriveState([
    rev(1, T0, "vp:warten_auf", "good"), rev(2, "2026-09-01T08:01:00Z", "cn:trotzdem", "good"),
    rev(3, "2026-09-01T08:11:00Z", "vp:warten_auf", "good"), rev(4, "2026-09-01T08:12:00Z", "cn:trotzdem", "good"),
  ], engine);
  const later = "2026-09-01T09:00:00Z";
  assert.equal(dueUnits(d, state, engine, later, 0).length, 0, "nothing is due");

  const capped = practiceStep(d, state, engine, settings, later);
  assert.deepEqual(capped, { panel: "cap", started: 2, cap: 2 });
  const grant = pressMore("cap", { grantedExtra: 0, newAllowed: false }, settings.extraCards);
  assert.deepEqual(grant, { grantedExtra: 0, newAllowed: true });
  const step = practiceStep(d, state, engine, settings, later, grant);
  assert.equal(step.panel, "card");
  assert.equal(step.unit.unit_id, "vb:gehen");
  // With every unit started there is truly nothing: still "empty".
  delete d.byId["vb:gehen"]; d.units.pop();
  assert.equal(practiceStep(d, state, engine, settings, later).panel, "empty");
});

test("aheadUntil makes what is due by then due now, ahead of new units", () => {
  // Owner, 2026-11-16: "make all heute fällig jetzt fällig button".
  const d = deck(); const engine = createEngine();
  const state = deriveState([rev(1, T0, "vp:warten_auf", "good"), rev(2, "2026-09-01T08:11:00Z", "vp:warten_auf", "good")], engine);
  const due = new Date(state.records["vp:warten_auf"].due).getTime();
  const before = new Date(due - 2 * 3600000).toISOString();
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, before).unit_id, "cn:trotzdem", "a new unit, nothing is due");
  const ahead = { aheadUntil: due + 3600000 };
  assert.equal(nextUnit(d, state, engine, DEFAULT_SETTINGS, before, ahead).unit_id, "vp:warten_auf");
  assert.equal(practiceStep(d, state, engine, DEFAULT_SETTINGS, before, ahead).unit.unit_id, "vp:warten_auf");
});

test("due counts for now, the rest of today and tomorrow, in local days", () => {
  // Owner, 2026-11-11: "show fällig for jetzt/heute/morgen not just jetzt".
  const at = (d, h) => new Date(2026, 8, d, h, 0).toISOString();
  const units = ["a", "b", "c", "d", "e"].map((x, i) => unit_(`cn:${x}`, i + 1, x, { kind: "connector" }));
  const d = { units, byId: Object.fromEntries(units.map((u) => [u.unit_id, u])), cardsByUnit: {} };
  const state = { known: new Set(["cn:e"]), records: {
    "cn:a": { due: at(1, 9) }, "cn:b": { due: at(1, 20) }, "cn:c": { due: at(2, 9) },
    "cn:d": { due: at(3, 9) }, "cn:e": { due: at(1, 9) },
  } };
  const engine = { retrievability: () => 0.5 };
  assert.deepEqual(dueCounts(d, state, engine, at(1, 12)), { now: 1, today: 2, tomorrow: 1 });
  // Under "Heute fällige jetzt", "jetzt" is the whole day: pressed, the
  // number did not move and the press looked like nothing (owner, 2026-11-17).
  const endOfDay = new Date(2026, 8, 2).getTime() - 1;
  assert.deepEqual(dueCounts(d, state, engine, at(1, 12), endOfDay), { now: 2, today: 2, tomorrow: 1 });
  // A window left from yesterday counts nothing extra.
  assert.deepEqual(dueCounts(d, state, engine, at(2, 12), endOfDay), dueCounts(d, state, engine, at(2, 12)));
});

test("the eighth failure sets a unit aside as difficult", () => {
  // Twin of test_leech_rule_eighth_failure_sets_unit_aside_as_difficult
  // (owner, 2026-11-22).
  const d = deck(); const engine = createEngine();
  const id = "vp:warten_auf";
  const fails = Array.from({ length: LEECH_FAILS }, (_, i) => review_(i + 1, id, 15 * i, "again"));
  const last = fails[fails.length - 1];
  const fix = { type: "correction", seq: 50, ts: last.ts, unit_id: id, review_ts: last.ts, rating: "hard" };
  assert.equal(shouldSetAside(deriveState(fails.slice(0, -1), engine), id), false);
  assert.equal(shouldSetAside(deriveState([...fails, fix], engine), id), false, "a correction is not a failure");
  const state = deriveState(fails, engine);
  assert.equal(state.fails[id], LEECH_FAILS);
  assert.equal(shouldSetAside(state, id), true);

  const at = (m) => new Date(Date.parse(last.ts) + m * 60000).toISOString();
  const mark = { type: "mark", seq: 60, ts: at(1), unit_id: id, known: false, source: "leech" };
  const aside = deriveState([...fails, mark], engine);
  assert.ok(!(id in aside.records));
  assert.ok(isPostponed(aside, id));
  assert.deepEqual(aside.postponed, {}, "not a press of Später");
  assert.equal(shouldSetAside(aside, id), false);
  const groups = unitsByStage(d, aside, at(60 * 24));
  assert.deepEqual(groups.difficult.map(([u]) => u.unit_id), [id]);
  assert.deepEqual(groups.deferred, []);
  assert.deepEqual(parseJsonl(toJsonl([mark])), [mark], "the mark survives a sync");

  const back = { type: "mark", seq: 61, ts: at(2), unit_id: id, known: false, source: "practice" };
  const again = review_(62, id, 15 * LEECH_FAILS + 5, "again");
  const relearnt = deriveState([...fails, mark, back, again], engine);
  assert.ok(!isPostponed(relearnt, id));
  assert.ok(!relearnt.leeches.has(id));
  assert.equal(relearnt.fails[id], 1);
});

test("a press past the target counts its block from the cards already done", () => {
  // Owner, 2026-11-17: grants are not saved, so after a reload at 130 cards
  // of 100 a press of Weiter made the target 110, the panel came straight
  // back, and it took three presses to see a card.
  const d = deck(); const engine = createEngine();
  d.units.push(unit_("vb:gehen", 3, "gehen"));
  d.byId["vb:gehen"] = d.units[2];
  d.cardsByUnit["vb:gehen"] = [card("g1", "vb:gehen", "Wir gehen heim.", ["gehen"])];
  const settings = { ...DEFAULT_SETTINGS, cardsPerDay: 1, extraCards: 2 };
  const state = deriveState([
    rev(1, T0, "vp:warten_auf", "good"), rev(2, "2026-09-01T08:01:00Z", "cn:trotzdem", "good"),
    rev(3, "2026-09-01T08:11:00Z", "vp:warten_auf", "good"), rev(4, "2026-09-01T08:12:00Z", "cn:trotzdem", "good"),
  ], engine);
  const later = "2026-09-01T09:00:00Z";
  const spent = budgetSpentToday(state, later);
  assert.ok(spent >= settings.cardsPerDay + settings.extraCards, "already a block past the target");
  assert.equal(practiceStep(d, state, engine, settings, later).panel, "target");
  const grant = pressMore("target", { grantedExtra: 0, newAllowed: false }, settings.extraCards, spent - settings.cardsPerDay);
  assert.equal(grant.grantedExtra, spent - settings.cardsPerDay + settings.extraCards);
  assert.notEqual(practiceStep(d, state, engine, settings, later, grant).panel, "target", "one press is enough");
  // A grant already beyond the cards done is kept and added to.
  assert.equal(pressMore("target", { grantedExtra: 9, newAllowed: false }, 2, 3).grantedExtra, 11);
});

test("Später in Sortieren takes the unit out of the sorting", () => {
  // Owner, 2026-11-11: "add spater to Sortieren section". The mark is the
  // practice screen's own: the unit counts as sorted, and practice brings it
  // back as a new unit after POSTPONE_STEP others.
  const d = deck(); const engine = createEngine();
  const state = deriveState([{ type: "mark", seq: 1, ts: T0, unit_id: "cn:trotzdem", known: false, source: "postpone" }], engine);
  assert.deepEqual(untriagedUnits(d, state).map((u) => u.unit_id), ["vp:warten_auf"]);
  assert.equal(POSTPONE_STEP, 100);
});

test("a correction replays the review as a pass", () => {
  // Twin of test_a_correction_replays_the_review_as_a_pass. The correction
  // type must also be in KNOWN_TYPES, or sync would delete it from the gist.
  const engine = createEngine(DEFAULT_SETTINGS.retention);
  const wrong = review_(1, "vp:warten_auf", 0, "again");
  const fix = makeCorrection([wrong], { unitId: "vp:warten_auf", reviewTs: wrong.ts, rating: "hard" }, "2026-09-01T08:00:05Z");
  assert.deepEqual(parseJsonl(toJsonl([fix])), [fix], "parseJsonl must keep a correction");
  const failed = deriveState([wrong], engine);
  const passed = deriveState([wrong, fix], engine);
  assert.deepEqual(failed.ratings["vp:warten_auf"], ["again"]);
  assert.deepEqual(passed.ratings["vp:warten_auf"], ["hard"]);
  assert.ok(Date.parse(passed.records["vp:warten_auf"].due) > Date.parse(failed.records["vp:warten_auf"].due));
});

test("a request after a mark brings the unit back", () => {
  // Twin of test_derive_state_request_after_a_mark_brings_the_unit_back.
  const engine = createEngine();
  for (const source of ["practice", "triage", "never", "postpone"]) {
    const known = source !== "postpone";
    const mark = { type: "mark", seq: 1, ts: T0, unit_id: "vp:warten_auf", known, source };
    const request = { type: "request", seq: 2, ts: "2026-09-01T08:01:00Z", unit_id: "vp:warten_auf", origin: "deck" };
    const state = deriveState([mark, request], engine);
    assert.ok(!state.known.has("vp:warten_auf"), source);
    assert.ok(!("vp:warten_auf" in state.postponedUntil), source);
    const again = { ...mark, seq: 3, ts: "2026-09-01T08:02:00Z" };
    const later = deriveState([mark, request, again], engine);
    assert.ok(later.known.has("vp:warten_auf") || "vp:warten_auf" in later.postponedUntil, source);
  }
});

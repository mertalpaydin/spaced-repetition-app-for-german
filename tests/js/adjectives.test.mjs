// The adjective drill (owner, 2026-12-01): grading, the "am"/"der" turns,
// its deck, and keeping its reviews out of the other two replays.
import test from "node:test";
import assert from "node:assert/strict";

import { createEngine } from "../../web/lib/engine.js";
import { deriveState, entriesForMode, makeReview, modeOf } from "../../web/lib/log.js";
import { DEFAULT_SETTINGS, nextUnit } from "../../web/lib/session.js";
import { adjectiveDeck, gradeAdjective, superlativeAnswers, superlativeForm } from "../../web/lib/adjectives.js";

const ALT = { unit_id: "kp:alt", adjective: "alt", gloss_en: "old", rank: 9, source_unit_id: "aj:alt",
  komparativ: ["älter"], superlativ: ["ältesten"], pattern: "umlaut", attributive: true };
const GUT = { unit_id: "kp:gut", adjective: "gut", gloss_en: "good", rank: 1, source_unit_id: "aj:gut",
  komparativ: ["besser"], superlativ: ["besten"], pattern: "irregular", attributive: true };
const BALD = { unit_id: "kp:bald", adjective: "bald", gloss_en: "soon", rank: 7, source_unit_id: "av:bald",
  komparativ: ["eher"], superlativ: ["ehesten"], pattern: "irregular", attributive: false };

test("both right is good, after am and after der", () => {
  assert.equal(gradeAdjective(ALT, { komparativ: "älter", superlativ: "ältesten" }, "am").rating, "good");
  assert.equal(gradeAdjective(ALT, { komparativ: "älter", superlativ: "älteste" }, "der").rating, "good");
  assert.deepEqual(superlativeAnswers(ALT, "der"), ["älteste"]);
});

test("the form for the other slot is wrong", () => {
  assert.equal(gradeAdjective(ALT, { komparativ: "älter", superlativ: "ältesten" }, "der").rating, "again");
  assert.equal(gradeAdjective(ALT, { komparativ: "älter", superlativ: "älteste" }, "am").rating, "again");
});

test("a missing umlaut is wrong, not a typo; a slip elsewhere is a typo", () => {
  const plain = gradeAdjective(ALT, { komparativ: "alter", superlativ: "ältesten" }, "am");
  assert.equal(plain.rating, "again");
  assert.equal(plain.gaps[0].outcome, "wrong");
  assert.equal(gradeAdjective(GUT, { komparativ: "bessre", superlativ: "besten" }, "am").rating, "hard");
  assert.equal(gradeAdjective(GUT, { komparativ: "guter", superlativ: "gutesten" }, "am").rating, "again");
});

test("the words the card prints in front may be typed too", () => {
  assert.equal(gradeAdjective(GUT, { komparativ: "besser", superlativ: "am besten" }, "am").rating, "good");
  assert.equal(gradeAdjective(GUT, { komparativ: "besser", superlativ: "Die beste" }, "der").rating, "good");
});

test("Zeigen reveals and is again", () => {
  const r = gradeAdjective(GUT, { komparativ: null, superlativ: null }, "am");
  assert.equal(r.rating, "again");
  assert.deepEqual(r.gaps.map((g) => g.expected), ["besser", "besten"]);
});

test("am and der take turns by the unit's reviews; an adverb is always am", () => {
  const engine = createEngine();
  const review = (seq, unitId) => makeReview([], { unit_id: unitId, card_id: unitId, rating: "good", outcome: "exact",
    answers: ["x"], expected: ["x"], elapsed_ms: 1, deck_version: "t" }, new Date(Date.UTC(2026, 11, 1, 8, seq)));
  let state = deriveState([], engine);
  assert.equal(superlativeForm(ALT, state), "am");
  state = deriveState([review(1, "kp:alt")], engine);
  assert.equal(superlativeForm(ALT, state), "der");
  assert.equal(superlativeForm(BALD, state), "am");
  state = deriveState([review(1, "kp:alt"), review(2, "kp:alt")], engine);
  assert.equal(superlativeForm(ALT, state), "am");
});

test("the deck asks in drill order, and each mode replays only its own units", () => {
  const deck = adjectiveDeck({ adjectives: [ALT, BALD, GUT] }, "v1");
  assert.deepEqual(deck.units.map((u) => u.unit_id), ["kp:gut", "kp:bald", "kp:alt"]);
  const state = deriveState([], createEngine());
  assert.equal(nextUnit(deck, state, createEngine(), { ...DEFAULT_SETTINGS, newPool: 1 }, new Date("2026-12-01T08:00:00Z")).unit_id, "kp:gut");
  const log = [{ unit_id: "vb:gehen" }, { unit_id: "pf:gehen" }, { unit_id: "kp:alt" }, { type: "reset" }];
  assert.deepEqual(entriesForMode(log, "deck").map((e) => e.unit_id || ""), ["vb:gehen", ""]);
  assert.deepEqual(entriesForMode(log, "verbs").map((e) => e.unit_id || ""), ["pf:gehen", ""]);
  assert.deepEqual(entriesForMode(log, "adjectives").map((e) => e.unit_id || ""), ["kp:alt", ""]);
  assert.equal(modeOf("kp:alt"), "adjectives");
});

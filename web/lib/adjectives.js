// The adjective drill (owner, 2026-12-01): an adjective and its English, and
// the learner types the Komparativ and a Superlativ, "am schnellsten" or
// "der schnellste" by turns. No sentence. The forms come from
// web/data/deck/adjectives.json (src/phrases/adjective_forms.py); scheduling
// is session.js over a deck of its own, whose units are the "kp:" ids, and
// the page replays the log for it with entriesForMode, so it never spends
// the sentence deck's budget or the verb drill's.

import { gradeForm } from "./verbs.js";

// null when the deck has no adjectives. See loadVerbs.
export async function loadAdjectives(manifest, base = "./data/deck") {
  if (!manifest.adjectives_file) return null;
  const v = encodeURIComponent(manifest.adjectives_version || "");
  const res = await fetch(`${base}/${manifest.adjectives_file}?v=${v}`);
  return res.ok ? res.json() : null;
}

// The shape session.js schedules over, as verbDeck makes it.
export function adjectiveDeck(index, version = "") {
  const units = [...(index?.adjectives || [])]
    .map((a) => ({ ...a, kind: "adjective_drill", display_de: a.adjective, trivial: false }))
    .sort((a, b) => a.rank - b.rank);
  const byId = Object.fromEntries(units.map((u) => [u.unit_id, u]));
  const cardsByUnit = Object.fromEntries(units.map((u) => [
    u.unit_id, [{ card_id: u.unit_id, unit_id: u.unit_id, gloss_en: u.gloss_en }],
  ]));
  const cardById = Object.fromEntries(Object.values(cardsByUnit).flat().map((c) => [c.card_id, c]));
  return { manifest: { deck_version: version }, units, byId, cardsByUnit, cardById };
}

// Which Superlativ this showing asks: "am" and "der" by turns, counted in
// the unit's reviews so far, so a reload does not change it. An adverb
// ("bald", "am ehesten") is always "am".
export function superlativeForm(unit, state) {
  if (unit.attributive === false) return "am";
  const seen = (state?.reviewTimesByUnit?.[unit.unit_id] || []).length;
  return seen % 2 === 0 ? "am" : "der";
}

// The Superlativ's accepted answers in the form asked: "schnellsten" after
// "am", "schnellste" after an article.
export function superlativeAnswers(unit, form) {
  return form === "am" ? unit.superlativ : unit.superlativ.map((s) => s.slice(0, -1));
}

// What the learner may type in front of the Superlativ and still be right:
// the words the card prints there.
const LEADING = /^\s*(am|der|die|das)\s+/i;

const SEVERITY = { revealed: 3, wrong: 2, typo: 1, exact: 0 };

// typed: {komparativ, superlativ}, each a string or null when the learner
// pressed "Zeigen"; form: "am" or "der". Rated as the verb drill rates: all
// exact is good, a typo is hard, anything wrong or shown is again. A typo
// that changes a vowel is wrong, so "alter" for "älter" does not pass.
export function gradeAdjective(unit, typed, form) {
  const sup = typed.superlativ === null || typed.superlativ === undefined
    ? typed.superlativ : typed.superlativ.replace(LEADING, "");
  const supAccepted = superlativeAnswers(unit, form);
  const fields = [
    ["komparativ", gradeForm(typed.komparativ, unit.komparativ), unit.komparativ, typed.komparativ],
    ["superlativ", gradeForm(sup, supAccepted), supAccepted, sup],
  ];
  const gaps = fields.map(([field, outcome, accepted, t]) => ({
    field, outcome, accepted: outcome === "exact" || outcome === "typo",
    typed: t ?? "", expected: accepted[0],
  }));
  const worst = gaps.reduce((w, g) => (SEVERITY[g.outcome] > SEVERITY[w] ? g.outcome : w), "exact");
  const rating = worst === "exact" ? "good" : worst === "typo" ? "hard" : "again";
  return { gaps, rating, outcome: worst };
}

// How the forms are made, for the line after the answer.
export const PATTERN_LABEL = { regular: "regelmäßig", umlaut: "mit Umlaut", irregular: "unregelmäßig" };

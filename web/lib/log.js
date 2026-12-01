// The review log and its replay, matching src/engine/review_log.py. Entries
// are the same JSON objects the Python client writes, so a log from either
// side replays here.

import { newRecord } from "./engine.js";

// How many more units must be started before a postponed one comes back.
// Lives here rather than in session.js because the replay needs it and
// session.js already imports this module. Matches POSTPONE_STEP in
// src/contracts.py.
export const POSTPONE_STEP = 100;

// A unit failed this many times since it last entered learning is set aside
// at its next failure, as "Später" sets one aside (owner, 2026-11-22).
// Matches LEECH_FAILS in src/contracts.py.
export const LEECH_FAILS = 8;

// A reset carries no unit, so the empty string stands in for one; the
// Python side builds the same key (src/engine/review_log.entry_key).
export function entryKey(e) { return `${e.type}|${e.unit_id || ""}|${e.ts}`; }

export function sortEntries(entries) {
  return [...entries].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));
}

// Two devices' logs as one: the same entry (type, unit, time) counts once.
export function mergeEntries(...logs) {
  const seen = new Set();
  const out = [];
  for (const log of logs) {
    for (const e of log) {
      const k = entryKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
  }
  return sortEntries(out);
}

// Every entry type this client knows. A type missing from this set is
// DROPPED, and dropping is destructive: sync() replaces the local log with
// the merge and pushGist writes the merge back, so one parse on one device
// deletes the entry on all of them. That is how the words the owner added
// were lost: "request" went into the log in a329dbd and never came here
// (found 2026-10-06). Adding an entry type means adding it here, in the
// same commit, with a test that round-trips one through this function.
// EVERY type the log can carry must be listed here. parseJsonl drops what it
// does not recognise, and sync() then writes the filtered log back to the
// gist, so a type missing from this set is deleted from the learner's history
// on the next sync. That is exactly how the words added before 2026-10-06
// were lost ("request" was not in the set). Matches LogEntry in
// src/contracts.py; add to both.
const KNOWN_TYPES = new Set(["review", "mark", "reset", "request", "issue", "correction"]);

export function parseJsonl(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      const e = JSON.parse(s);
      if (e && KNOWN_TYPES.has(e.type) && e.ts && (e.type === "reset" || e.unit_id)) out.push(e);
    } catch (err) { /* a corrupt line never hides the rest */ }
  }
  return out;
}

export function toJsonl(entries) {
  return sortEntries(entries).map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
}

function freshState() {
  return {
    records: {}, known: new Set(), knownSource: {}, triaged: new Set(), postponed: {}, postponedUntil: {}, lastCard: {}, ratings: {},
    firstReview: {}, reviewTimes: [], budgetReviewTimes: [], retriesPending: {}, lastUnit: null,
    // Words the learner added from the page, oldest first, and the units and
    // cards that exist only here because no exported shard holds them.
    // Matches LearnerState in src/engine/review_log.py.
    requested: [], requestedAt: {}, addedUnits: {}, addedCards: {},
    // Review times per unit, so a sitting can count how often one unit has
    // been asked. Matches review_times_by_unit in review_log.py.
    reviewTimesByUnit: {},
    // The unit of every review in log order, parallel to reviewTimes, so
    // "the last N units answered" is a slice. Matches review_order in
    // src/engine/review_log.py.
    reviewOrder: [],
    // Failures since each unit last entered learning, and the units whose
    // latest set-aside was the leech rule. Matches fails and leeches in
    // src/engine/review_log.py.
    fails: {}, leeches: new Set(),
  };
}

// Whether a review counts against the day's budget. A unit's first review
// and the one that lapses it both count: that is new work. The first retry
// while it is mid step does not, so the budget cannot strand a learner in the
// middle of relearning. Every retry after that counts again, so failing the
// same unit over and over drains the budget instead of piling new units on
// top of it (owner, 2026-09-22). Matches _spends_budget in review_log.py.
function spendsBudget(state, unitId, before) {
  if (!before || before.state === "review") { state.retriesPending[unitId] = 0; return true; }
  const retries = state.retriesPending[unitId] || 0;
  state.retriesPending[unitId] = retries + 1;
  return retries > 0;
}

export function deriveState(entries, engine) {
  let state = freshState();
  // "Als richtig werten" amends a review already in the log: gather the
  // corrections first and replay that review with the corrected rating.
  // Matches derive_state in src/engine/review_log.py.
  const corrected = new Map();
  for (const e of entries) if (e.type === "correction") corrected.set(`${e.unit_id}|${e.review_ts}`, e.rating);
  for (const e of sortEntries(entries)) {
    if (e.type === "correction") continue;
    // A restart: everything before it is history, the replay starts over.
    if (e.type === "reset") { state = freshState(); continue; }
    // A word the learner added. The payload is only what the other device
    // cannot look up for itself: a reserve word with cards carries nothing,
    // because both devices fetch the same committed shard.
    if (e.type === "request") {
      if (!state.requested.includes(e.unit_id)) {
        state.requested.push(e.unit_id);
        state.requestedAt[e.unit_id] = e.ts;
      }
      // Asking for a word brings it back from "Kannte ich schon", "Nicht mehr
      // lernen" or "Später"; a later mark still wins. Matches derive_state.
      state.known.delete(e.unit_id);
      delete state.knownSource[e.unit_id];
      delete state.postponedUntil[e.unit_id];
      state.leeches.delete(e.unit_id);
      if (e.unit) state.addedUnits[e.unit_id] = e.unit;
      if (e.cards && e.cards.length) state.addedCards[e.unit_id] = e.cards;
      continue;
    }
    // A report about a card, not a fact about the learner: carried by the
    // log so it reaches the laptop, replayed into nothing.
    if (e.type === "issue") continue;
    if (e.type === "mark") {
      state.triaged.add(e.unit_id);
      // "Später" moves a unit down the introduction order, it does not skip
      // it. Matches derive_state in src/engine/review_log.py.
      // "Später" takes the unit OUT of learning: its record goes, so it is no
      // longer due, pending or "lernend", and it comes back only as a new
      // unit once POSTPONE_STEP more have been started. Matches derive_state
      // in src/engine/review_log.py.
      // The leech rule sets a unit aside the same way (2026-11-22); only
      // "Später" counts as a press.
      const setAside = e.source === "postpone" || e.source === "leech";
      if (setAside) {
        if (e.source === "postpone") {
          state.postponed[e.unit_id] = (state.postponed[e.unit_id] || 0) + 1;
          state.leeches.delete(e.unit_id);
        } else state.leeches.add(e.unit_id);
        state.postponedUntil[e.unit_id] = Object.keys(state.firstReview).length + POSTPONE_STEP;
        delete state.records[e.unit_id];
        delete state.retriesPending[e.unit_id];
        delete state.fails[e.unit_id];
      }
      if (e.known) { state.known.add(e.unit_id); state.knownSource[e.unit_id] = e.source; state.leeches.delete(e.unit_id); }
      else {
        state.known.delete(e.unit_id);
        delete state.knownSource[e.unit_id];
        // "Wieder lernen" brings a unit back from a postponement too. Matches
        // derive_state in src/engine/review_log.py.
        if (!setAside) { delete state.postponedUntil[e.unit_id]; state.leeches.delete(e.unit_id); }
      }
      continue;
    }
    // A review of a unit still postponed can only come from a build before
    // 2026-10-22, which showed postponed units. It counts as work done, but it
    // does not put the unit back into learning. Matches derive_state in
    // src/engine/review_log.py.
    const until = state.postponedUntil[e.unit_id];
    if (until !== undefined && Object.keys(state.firstReview).length < until) {
      state.reviewTimes.push(e.ts);
      (state.reviewTimesByUnit[e.unit_id] ||= []).push(e.ts);
      state.reviewOrder.push(e.unit_id);
      state.budgetReviewTimes.push(e.ts);
      state.lastUnit = e.unit_id;
      continue;
    }
    const rating = corrected.get(`${e.unit_id}|${e.ts}`) || e.rating;
    const before = state.records[e.unit_id];
    const record = before || newRecord(e.unit_id, e.ts);
    state.records[e.unit_id] = engine.schedule(record, rating, e.ts);
    state.lastCard[e.unit_id] = e.card_id;
    (state.ratings[e.unit_id] ||= []).push(rating);
    if (rating === "again") state.fails[e.unit_id] = (state.fails[e.unit_id] || 0) + 1;
    if (!(e.unit_id in state.firstReview)) state.firstReview[e.unit_id] = e.ts;
    state.reviewTimes.push(e.ts);
    (state.reviewTimesByUnit[e.unit_id] ||= []).push(e.ts);
    state.reviewOrder.push(e.unit_id);
    if (spendsBudget(state, e.unit_id, before)) state.budgetReviewTimes.push(e.ts);
    if (state.records[e.unit_id].state === "review") delete state.retriesPending[e.unit_id];
    state.lastUnit = e.unit_id;
  }
  return state;
}

export function nextSeq(entries) {
  return entries.reduce((m, e) => Math.max(m, e.seq || 0), 0) + 1;
}

export function makeReview(entries, fields, now) {
  return { type: "review", seq: nextSeq(entries), ts: new Date(now).toISOString(), ...fields };
}

// What still counts: the entries after the last restart. Matches
// src/engine/review_log.entries_since_reset.
export function entriesSinceReset(entries) {
  const ordered = sortEntries(entries);
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i].type === "reset") return ordered.slice(i + 1);
  }
  return ordered;
}

// The verb drill's units share the log under this prefix (owner,
// 2026-11-04). Each mode replays only its own entries, so a verb review
// never spends the sentence deck's budget, counts as one of its new units or
// spaces its cards. A reset carries no unit and belongs to both. Matches
// entries_for_mode in src/engine/review_log.py.
export const DRILL_PREFIX = "pf:";
// The adjective drill's (owner, 2026-12-01). The deck is every unit with
// none of the drills' prefixes. Matches MODE_PREFIXES in review_log.py.
export const ADJECTIVE_PREFIX = "kp:";
const MODE_PREFIXES = { verbs: DRILL_PREFIX, adjectives: ADJECTIVE_PREFIX };

export function modeOf(unitId) {
  for (const [mode, prefix] of Object.entries(MODE_PREFIXES)) if (unitId.startsWith(prefix)) return mode;
  return "deck";
}

export function entriesForMode(entries, mode) {
  return entries.filter((e) => !e.unit_id || modeOf(e.unit_id) === mode);
}

export function makeReset(entries, note, now) {
  return { type: "reset", seq: nextSeq(entries), ts: new Date(now).toISOString(), note };
}

export function makeMark(entries, unitId, known, source, now) {
  return { type: "mark", seq: nextSeq(entries), ts: new Date(now).toISOString(), unit_id: unitId, known, source };
}

export function makeIssue(entries, { unitId, cardId, note = "", deckVersion = "" }, now) {
  return {
    type: "issue", seq: nextSeq(entries), ts: new Date(now).toISOString(),
    unit_id: unitId, card_id: cardId, note, deck_version: deckVersion,
  };
}

// "Als richtig werten": the review stays as graded, this re-rates it on
// replay. Matches CorrectionEntry in src/contracts.py.
export function makeCorrection(entries, { unitId, reviewTs, rating = "hard" }, now) {
  return {
    type: "correction", seq: nextSeq(entries), ts: new Date(now).toISOString(),
    unit_id: unitId, review_ts: reviewTs, rating,
  };
}

export function makeRequest(entries, { unitId, origin, unit = null, cards = [] }, now) {
  const entry = { type: "request", seq: nextSeq(entries), ts: new Date(now).toISOString(), unit_id: unitId, origin };
  if (unit) entry.unit = unit;
  if (cards.length) entry.cards = cards;
  return entry;
}

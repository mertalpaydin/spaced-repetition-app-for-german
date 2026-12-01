// Phrasen: the page. Everything runs in the browser: the deck is fetched from
// ./data/deck, grading and scheduling are web/lib (ports of src/engine), the
// review log lives in IndexedDB and, when a token is set, in a private GitHub
// Gist so every device replays the same log. No server, no build step.

import { loadDeck, loadReserveIndex, lookupReserve, withAdded } from "./lib/deck.js";
import { createEngine } from "./lib/engine.js";
import { closeTo, deckWords, formHints, gradeCard, renderMarked, rivalTyped, unitForms, unitWords } from "./lib/grader.js";
import { isCloseEnough, letterDiff } from "./lib/letterdiff.js";
import { deriveState, entriesForMode, entriesSinceReset, makeCorrection, makeIssue, makeMark, makeRequest, makeReset, makeReview, mergeEntries, parseJsonl, toJsonl } from "./lib/log.js";
import { gradeVerb, loadVerbs, verbDeck } from "./lib/verbs.js";
import { PATTERN_LABEL, adjectiveDeck, gradeAdjective, loadAdjectives, superlativeForm } from "./lib/adjectives.js";
import { QuotaExhaustedError, callSummary, writeCards } from "./lib/gemini.js";
import {
  DEFAULT_SETTINGS, LEECH_FAILS, POSTPONE_STEP, budgetSpentToday, computeStats, dueCounts, dueUnits, isPostponed, pickCard, practiceStep, pressMore,
  shouldSetAside, unitsByStage, untriagedUnits,
} from "./lib/session.js";
import { appendEntries, kv, loadSettings, readLog, replaceLog, saveSettings } from "./lib/store.js";
import { syncLog } from "./lib/sync.js";

const $ = (id) => document.getElementById(id);
const now = () => new Date();
//: which of the new units on offer to introduce next; see session.nextUnit.
const pickAny = (n) => Math.floor(Math.random() * n);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// The wanted word with the learner's slips marked in it: a missing letter
// underlined, an extra one struck through, a wrong one struck and followed
// by the right one, a swapped pair marked as such. Underline and strike, not
// colour alone, so it reads without colour too.
function diffHtml(typed, expected) {
  return letterDiff(typed, expected).map((s) => {
    if (s.op === "same") return escapeHtml(s.expected);
    if (s.op === "missing") return `<ins title="fehlt">${escapeHtml(s.expected)}</ins>`;
    if (s.op === "extra") return `<del title="zu viel">${escapeHtml(s.typed)}</del>`;
    if (s.op === "wrong") return `<del title="getippt">${escapeHtml(s.typed)}</del><ins title="richtig">${escapeHtml(s.expected)}</ins>`;
    return `<span class="swap" title="vertauscht: ${escapeHtml(s.typed)}">${escapeHtml(s.expected)}</span>`;
  }).join("");
}

// -- state --------------------------------------------------------------------

// The verb drill's own daily allowance and new-verb cap; it schedules apart
// from the sentence deck (see the verbs section below).
const VERB_DEFAULTS = { verbCardsPerDay: 20, verbNewPerDay: 5 };
// The adjective drill's, the same (owner, 2026-12-01).
const ADJ_DEFAULTS = { adjCardsPerDay: 20, adjNewPerDay: 5 };
// The page saves its whole settings object, so a default no screen edits
// was stored with it and a changed default never arrived: relearnSpacing
// went from 8 to 5 on 2026-11-08. The stored copy is dropped.
const { relearnSpacing: _storedSpacing, ...storedSettings } = loadSettings();
// The owner's choice of 2026-11-22 ("option D"): a new unit in every five
// cards while units are due, five a day; Zielgenauigkeit 0.88, his pick
// over 0.85 for about 90 due on the first evening rather than 29. Simulated
// over his log, dues held at 72 to 102 a day with five new words a day,
// against 88 to 197 before. Laid once over what a device stored, for the
// reason above, and the screen can change it after that.
const PAGE_SETTINGS = { newEvery: 5, newPerDay: 5, retention: 0.88 };
const SETTINGS_REVISION = 1;
const migrated = (storedSettings.settingsRevision ?? 0) < SETTINGS_REVISION;
if (migrated) Object.assign(storedSettings, PAGE_SETTINGS, { settingsRevision: SETTINGS_REVISION });
const settings = {
  ...DEFAULT_SETTINGS, ...VERB_DEFAULTS, ...ADJ_DEFAULTS, ...PAGE_SETTINGS, token: "", gistId: "", autoSync: true, geminiKey: "", ...storedSettings,
};
if (migrated) saveSettings(settings);
// The deck as exported, and the deck the rest of the page sees: the second
// is the first plus whatever the learner added from this screen. Kept apart
// so a new request entry only has to refold, never refetch.
let baseDeck = null;
let deck = null;
let reserveIndex = null;
let engine = createEngine({ retention: settings.retention });
let entries = [];
let state = null;
// How many cards beyond the day's target the learner has asked for. "Trotzdem
// weiter" used to set a flag that stayed set for the rest of the session, so
// after one press the target was never enforced again and the day ran on
// unbounded, which read as the limit not being respected (owner, 2026-10-07).
// Each press now buys settings.extraCards more and the panel returns.
let grantedExtra = 0;
// Whether the learner has said yes to new units after clearing the due
// queue. The second panel asks once, and only ever AFTER the target panel.
let newAllowed = false;
// Which stop panel is on screen ("target" or "new"), so its button does what
// the panel asked.
let limitPanel = null;
// "Heute fällige jetzt" (owner, 2026-11-16): until this time (ms), what falls
// due today counts as due now. One for the sentences, one for the drill;
// neither is saved, so a new day or a reload starts without it.
let aheadUntil = null;
let verbAheadUntil = null;
let adjAheadUntil = null;
// A new app version has taken over; the page reloads at the next card.
let reloadPending = false;

// The verb drill: its deck (null when the deck has no verbs.json) and the
// replay of its own entries. One log for both, two replays: replayed
// together, a verb review would spend the sentence deck's budget, count as
// one of its new units and space its cards.
let verbs = null;
let verbState = null;
// The adjective drill, the same way, with its own replay and allowance.
let adjectives = null;
let adjState = null;
let adjExtra = 0;

function refresh() {
  state = deriveState(entriesForMode(entries, "deck"), engine);
  verbState = deriveState(entriesForMode(entries, "verbs"), engine);
  adjState = deriveState(entriesForMode(entries, "adjectives"), engine);
  if (baseDeck) deck = withAdded(baseDeck, state);
}

async function record(entry) {
  entries.push(entry);
  await appendEntries([entry]);
  refresh();
  if (settings.token && unpushed()) setSyncStatus(`${unpushed()} ungesichert`, "busy");
  if (settings.autoSync && settings.token) scheduleSync();
}

function unitPayload(unit) {
  return { unit_id: unit.unit_id, kind: unit.kind, display: unit.display_de + (unit.case ? ` +${unit.case}` : ""), rank: unit.rank, cefr: unit.cefr, gloss: unit.gloss_en };
}

// -- theme --------------------------------------------------------------------

function applyTheme(theme) {
  if (theme) document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme;
  try { if (theme) localStorage.setItem("theme", theme); else localStorage.removeItem("theme"); } catch (e) { /* private mode */ }
}
try { const saved = localStorage.getItem("theme"); if (saved) applyTheme(saved); } catch (e) { /* ignore */ }
$("btn-theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme === "dark"
    || (!document.documentElement.dataset.theme && window.matchMedia("(prefers-color-scheme: dark)").matches);
  applyTheme(dark ? "light" : "dark");
});

// -- sync ---------------------------------------------------------------------

let syncTimer = null;
let syncing = false;

function setSyncStatus(text, cls = "") {
  $("sync-status").textContent = text;
  $("sync-status").className = `sync ${cls}`;
  const el = $("settings-sync-status");
  if (el) el.textContent = text;
}

//: The shortest gap between two syncs, whatever asks for one. GitHub allows
//: 5000 API calls an hour and a sync costs one or two, so a loop at the 1500
//: ms debounce exhausts that in about two hours. It did, on 2026-10-21.
const MIN_SYNC_INTERVAL_MS = 10000;
let lastSyncAt = 0;

function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync().catch(() => {}), 1500);
}

// How many entries have never reached the gist. Shown in the status line,
// because "gesichert 14:32" said nothing about the twelve answers given
// since, and a tab closed inside the debounce window pushed none of them:
// the owner reloaded the page repeatedly to force a sync he could not see
// the state of (2026-10-06). Nothing was ever lost locally; appendEntries
// awaits the IndexedDB write before record() returns.
// How many entries have never reached the gist, as a COUNT, which is what it
// was before 2026-10-20 and is again.
//
// It was briefly a Set of entryKey, to fix a status line that could say
// "gesichert" while an answer had not been pushed. That was a real but minor
// bug, and the cure was far worse: entryKey is `type|unit_id|ts` with no seq,
// so two entries written in the same millisecond for the same unit collapse
// into one key while staying two in the array, and unpushed() could then
// never reach zero. A branch that re-scheduled a sync whenever unpushed() was
// positive therefore fired every 1500 ms for ever, which cost the owner a
// GitHub 403 and an unusable app on 2026-10-21. A count cannot do that.
//
// If the "gesichert" lie is worth fixing again, give the log a genuinely
// unique key first (seq is right there) and prove the loop cannot restart.
let pushedCount = 0;

function unpushed() { return Math.max(0, entries.length - pushedCount); }

// A tab going away is the last chance to push. visibilitychange fires on
// mobile where pagehide and beforeunload do not, so both are wired; the
// debounce is skipped because there may be no next tick.
function flushBeforeUnload() {
  if (!settings.token || !unpushed()) return;
  clearTimeout(syncTimer);
  sync().catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushBeforeUnload();
});
window.addEventListener("pagehide", flushBeforeUnload);

async function sync() {
  if (!settings.token) { setSyncStatus("lokal", "off"); return; }
  if (syncing) { scheduleSync(); return; }
  // A floor no code path can get under. Every sync is a GitHub GET and
  // usually a PATCH, and the API allows 5000 an hour; at the 1500 ms debounce
  // alone a loop reaches that in two hours. Nothing in this app needs to sync
  // more than once every few seconds, so refuse to.
  const since = Date.now() - lastSyncAt;
  if (since < MIN_SYNC_INTERVAL_MS) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => sync().catch(() => {}), MIN_SYNC_INTERVAL_MS - since);
    return;
  }
  syncing = true;
  lastSyncAt = Date.now();
  setSyncStatus("sync…", "busy");
  try {
    const r = await syncLog(settings, entries);
    if (settings.gistId) saveSettings(settings);
    if (r.pulled > 0) { entries = r.merged; await replaceLog(entries); refresh(); }
    // Everything that was in the merge is now in the gist, pushed by this
    // call or already there.
    pushedCount = r.merged.length;
    const at = new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    setSyncStatus(`gesichert ${at}`, "ok");
    return r;
  } catch (err) {
    const pending = unpushed() ? ` (${unpushed()} ungesichert)` : "";
    // GitHub's own rate-limit text is three lines of terms of service, so
    // say the short version. This reads the message GitHub actually sent and
    // never decides for itself that the limit is reached: deciding that from
    // a header the browser had not exposed is what blocked an entire evening
    // of practice on 2026-10-21.
    const limited = /rate limit/i.test(err.message || "");
    setSyncStatus(
      (!navigator.onLine
        ? "offline, später"
        : limited
          ? "GitHub-Limit erreicht, später erneut"
          : `nicht gesichert: ${err.message}`) + pending,
      "bad",
    );
    throw err;
  } finally {
    syncing = false;
  }
}

// -- views --------------------------------------------------------------------

let currentView = "practice";

function show(view) {
  currentView = view;
  document.querySelectorAll(".view").forEach((v) => { v.hidden = v.id !== `view-${view}`; });
  document.querySelectorAll("nav button[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  if (view === "practice") loadCard();
  if (view === "verbs") loadVerb();
  if (view === "adjectives") loadAdjective();
  if (view === "triage") loadTriage();
  if (view === "units") loadUnits();
  if (view === "stats") loadStats();
  if (view === "settings") loadSettingsView();
  renderToday();
  paintQueueNote();
}
document.querySelectorAll("nav button[data-view]").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));

// The header line: the day's cards against the target, and what is due
// now, by tonight and tomorrow (owner, 2026-11-11). On the Verben screen
// the drill's own, in the same form. The count is what the target is
// charged for, the number the "Tagesziel erreicht" panel gives: counted
// with every repeat it said 147/100 beside a panel saying 130 (owner,
// 2026-11-17).
// The queue the screen works on: one of the two drills on its own screen,
// the sentence deck everywhere else. The target includes any blocks the
// learner has asked for, so the counter and the panel agree about what the
// day's allowance is.
function currentQueue() {
  if (currentView === "verbs" && verbs && verbState) {
    return { mode: "verbs", d: verbs, s: verbState, ahead: verbAheadUntil, target: settings.verbCardsPerDay + verbExtra, label: "Verben " };
  }
  if (currentView === "adjectives" && adjectives && adjState) {
    return { mode: "adjectives", d: adjectives, s: adjState, ahead: adjAheadUntil, target: settings.adjCardsPerDay + adjExtra, label: "Adjektive " };
  }
  return { mode: "deck", d: deck, s: state, ahead: aheadUntil, target: settings.cardsPerDay + grantedExtra, label: "" };
}

const MODE_NOUN = { deck: "Einheiten", verbs: "Verben", adjectives: "Adjektive" };

function renderToday() {
  const t = now();
  const q = currentQueue();
  if (!q.d || !q.s) return;
  const due = dueCounts(q.d, q.s, engine, t, q.ahead);
  $("today").textContent = `${q.label}heute ${budgetSpentToday(q.s, t)}/${q.target}`
    + ` · fällig: jetzt ${due.now} · heute ${due.today} · morgen ${due.tomorrow}`;
  // Offered whenever more falls due today than is due now (owner,
  // 2026-11-17). Pressed, "jetzt" counts the whole day and the two agree.
  $("btn-ahead").hidden = due.today <= due.now;
  noticeEmptyQueue(q.mode, due, q.ahead !== null && q.ahead > new Date(t).getTime());
}

// A line under the header saying what just changed in the queue: the due
// units are done, or "Heute fällige jetzt" brought the day's forward (owner,
// 2026-11-17: a press showed nothing, and nothing marked the end of the due
// units). It stays for the answer that caused it and the card after.
const lastDueNow = { deck: null, verbs: null, adjectives: null };
const noticed = new Set();
let queueNote = null;   // { mode, text, cards }

function setQueueNote(mode, text) {
  queueNote = { mode, text, cards: 0 };
  paintQueueNote();
}

function paintQueueNote() {
  const mode = { verbs: "verbs", adjectives: "adjectives", practice: "deck" }[currentView] ?? null;
  const shown = queueNote !== null && queueNote.mode === mode;
  $("queue-note").hidden = !shown;
  if (shown) $("queue-note").textContent = queueNote.text;
}

// A new card in this mode: the note has had its answer and one more card.
function ageQueueNote(mode) {
  if (queueNote && queueNote.mode === mode && ++queueNote.cards > 1) queueNote = null;
  paintQueueNote();
}

// "jetzt" just reached nought. Said once a day per mode, and once more for
// the whole day under "Heute fällige jetzt": a failed unit coming due again
// and answered takes the count to nought a second time.
function noticeEmptyQueue(mode, due, ahead) {
  const before = lastDueNow[mode];
  lastDueNow[mode] = due.now;
  if (!(before > 0) || due.now > 0) return;
  const whole = ahead || due.today === 0;
  const key = `${mode}|${new Date(now()).toDateString()}|${whole}`;
  if (noticed.has(key)) return;
  noticed.add(key);
  const noun = MODE_NOUN[mode];
  setQueueNote(mode, whole
    ? `✓ Alle heute fälligen ${noun} sind erledigt.`
    : `✓ Alle jetzt fälligen ${noun} sind erledigt. Bis heute Abend werden noch ${due.today} fällig; „Heute fällige jetzt“ holt sie vor.`);
}

// Everything due by the end of today is asked now, in this view.
$("btn-ahead").addEventListener("click", () => {
  const t = new Date(now());
  const endOfToday = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1).getTime() - 1;
  const q = currentQueue();
  const due = dueCounts(q.d, q.s, engine, now());
  if (q.mode === "verbs") verbAheadUntil = endOfToday;
  else if (q.mode === "adjectives") adjAheadUntil = endOfToday;
  else aheadUntil = endOfToday;
  setQueueNote(q.mode, `${due.today - due.now} später heute fällige ${MODE_NOUN[q.mode]} vorgezogen: jetzt sind ${due.today} fällig.`);
  // The header count jumps; a flash says it was this press that moved it.
  $("today").classList.remove("flash");
  void $("today").offsetWidth;
  $("today").classList.add("flash");
  if (q.mode === "verbs") loadVerb();
  else if (q.mode === "adjectives") loadAdjective();
  else if (currentView === "practice") loadCard(); else show("practice");
});

// -- practice -----------------------------------------------------------------

let current = null;   // {unit, card}
let startedAt = 0;
let answered = false;
// The review just written, when it was a near miss: the one review that
// "Als richtig werten" may amend. Cleared on the next card.
let lastReview = null;

function renderSentence(card) {
  const el = $("sentence");
  el.textContent = "";
  let last = 0;
  card.gaps.forEach((g, i) => {
    el.append(card.sentence_de.slice(last, g.start));
    const input = document.createElement("input");
    input.className = "gap";
    input.dataset.index = String(i);
    input.setAttribute("lang", "de");
    input.autocapitalize = "off";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.enterKeyHint = i === card.gaps.length - 1 ? "done" : "next";
    // The box grows with what the LEARNER has typed, never with the answer:
    // sizing it to the answer would print the word's length on the card,
    // which rule 3 forbids as surely as printing the word. Every gap
    // therefore starts the same width whatever it hides, and only widens
    // once the typing needs the room ("beeindruckender" did not fit at the
    // old fixed 7.5em; owner, 2026-10-11).
    fitGap(input);
    input.addEventListener("input", () => fitGap(input));
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const next = el.querySelector(`input[data-index="${i + 1}"]`);
        if (next && !answered) next.focus(); else if (!answered) check(); else nextCard();
      }
    });
    el.append(input);
    last = g.end;
  });
  el.append(card.sentence_de.slice(last));
}

//: Characters a gap is wide before anything is typed. Every gap on the card
//: is this wide, so the width says nothing about the answer.
const GAP_MIN_CHARS = 9;

function fitGap(input, text = null) {
  const content = text === null ? input.value : text;
  input.size = Math.max(GAP_MIN_CHARS, content.length + 1);
}

// Which units every word in the deck belongs to, for telling a typo from
// another word (2026-11-08). Built once per deck: the deck is refolded when
// the learner adds a word, so it is keyed on the object.
let wordsFor = null;
let wordsIndex = null;
function deckWordIndex() {
  if (wordsFor !== deck) { wordsIndex = deckWords(deck.units, deck.cardsByUnit); wordsFor = deck; }
  return wordsIndex;
}

function showPanel(which) {
  $("practice-card").hidden = which !== "card";
  $("practice-limit").hidden = which !== "limit";
  $("practice-empty").hidden = which !== "empty";
  $("history").hidden = which !== "history";
}

function loadCard() {
  if (reloadPending) { location.reload(); return; }
  ageQueueNote("deck");
  answered = false;
  $("feedback").hidden = true;
  $("retry-note").hidden = true;
  $("btn-next").hidden = true;
  // "Kannte ich schon" belongs after the answer, not before it: offered
  // beforehand it asks the learner to judge a unit they have not been shown
  // (owner, 2026-09-21).
  ["btn-known", "btn-never", "btn-issue", "btn-accept"].forEach((id) => { $(id).hidden = true; });
  lastReview = null;
  $("issue-form").hidden = true;
  $("issue-sent").hidden = true;
  // "Später" is offered BEFORE the answer too: the learner may simply not
  // want this unit now, and making him answer it first to say so is the
  // thing he was complaining about (owner, 2026-10-21).
  ["btn-check", "btn-reveal", "btn-defer"].forEach((id) => { $(id).hidden = false; });
  renderToday();
  const step = practiceStep(deck, state, engine, settings, now(), { grantedExtra, newAllowed, choose: pickAny, aheadUntil });
  limitPanel = step.panel;
  if (step.panel === "target") {
    const done = `${step.spent} Karten`;
    $("limit-text").textContent = step.due
      ? `Tagesziel erreicht (${done}). ${step.due} Einheit${step.due === 1 ? " ist" : "en sind"} noch fällig.`
      : `Tagesziel erreicht (${done}). Nichts ist mehr fällig; neue Einheiten kommen morgen.`;
    $("btn-more").textContent = `Weiter (${settings.extraCards} Karten)`;
    showPanel("limit");
    return;
  }
  if (step.panel === "new" || step.panel === "cap") {
    $("limit-text").textContent = step.panel === "new"
      ? "Alle fälligen Einheiten sind durch. Weiter mit neuen Einheiten?"
      : `Neue Einheiten für heute: ${step.started} von ${step.cap}. Nichts ist fällig. Trotzdem neue anfangen?`;
    $("btn-more").textContent = "Neue Einheiten";
    showPanel("limit");
    return;
  }
  const unit = step.unit || null;
  const card = unit ? pickCard(deck, unit, state) : null;
  if (!unit || !card) { showPanel("empty"); return; }
  current = { unit, card, triedRivals: new Set() };
  showPanel("card");
  $("context-de").textContent = card.context_de || "";
  $("context-de").hidden = !card.context_de;
  $("context-en").textContent = card.context_en || "";
  $("context-en").hidden = !card.context_en;
  $("gloss").textContent = card.gloss_en || "";
  // The phrase's own English is shown before the answer (owner's decision,
  // 2026-09-13): the sentence gloss alone did not always pin the phrase.
  $("hint").textContent = unit.gloss_en ? `Gesucht: ${unit.gloss_en}` : "";
  // Which form the gap asks, as small tags: Plural, Dativ, Partizip II ...
  // (owner, 2026-11-16). The grammar, never the word.
  const forms = formHints(card, unit);
  for (const form of forms) {
    const tag = document.createElement("span");
    tag.className = "form-tag";
    tag.textContent = form;
    $("hint").append(" ", tag);
  }
  $("hint").hidden = !unit.gloss_en && !forms.length;
  renderSentence(card);
  startedAt = performance.now();
  const first = $("sentence").querySelector("input");
  if (first) first.focus();
}

function typedValues(reveal) {
  return Array.from($("sentence").querySelectorAll("input.gap")).map((inp) => reveal ? null : inp.value);
}

// Every word a unit's cards and citation use, for "Anderes Wort gesucht".
// Built on first use per unit; the deck does not change under a session.
const formsCache = new Map();
function formsOf(unitId) {
  // A rival word the deck has no unit for (rivals.yaml) is its own only form.
  if (!deck.byId[unitId]) return new Set([unitId.toLowerCase()]);
  if (!formsCache.has(unitId)) formsCache.set(unitId, unitForms(deck.byId[unitId], deck.cardsByUnit[unitId]));
  return formsCache.get(unitId);
}

async function check(reveal = false) {
  if (!current || answered) return;
  const typed = typedValues(reveal);
  const { card, unit } = current;
  const result = gradeCard(card, typed, unit.also_accepted || [],
    unitWords(unit, deck.cardsByUnit[unit.unit_id] || [], deckWordIndex()));
  // A word that means the same as the asked one: the right idea, the wrong
  // word. Said so and tried again, nothing recorded, once per such word
  // (owner, 2026-10-24). The note names only what the learner typed, never
  // the answer, so it gives nothing away (rule 3).
  const rival = reveal ? null : rivalTyped(unit, result, formsOf);
  if (rival && !current.triedRivals.has(rival)) {
    current.triedRivals.add(rival);
    // Tolerant, as rivalTyped is: "bekannte" for the rival "bekannt" too.
    const gap = result.gaps.find((g) => g.outcome === "wrong" && closeTo(g.typed.trim().toLowerCase(), formsOf(rival)));
    $("retry-note").textContent = `„${gap ? gap.typed.trim() : ""}“ ist ein anderes Wort mit ähnlicher Bedeutung. Gesucht ist ein anderes, noch ein Versuch.`;
    $("retry-note").hidden = false;
    const inputs = $("sentence").querySelectorAll("input.gap");
    const at = gap ? result.gaps.indexOf(gap) : 0;
    if (inputs[at]) { inputs[at].focus(); inputs[at].select(); }
    return;
  }
  answered = true;
  $("retry-note").hidden = true;
  const review = makeReview(entries, {
    unit_id: unit.unit_id, card_id: card.card_id, rating: result.rating, outcome: result.outcome,
    answers: result.gaps.map((g) => g.typed), expected: result.gaps.map((g) => g.expected),
    elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)), deck_version: deck.manifest.deck_version,
  }, now());
  await record(review);
  lastReview = result.nearMiss ? review : null;
  const inputs = $("sentence").querySelectorAll("input.gap");
  result.gaps.forEach((g, i) => {
    const inp = inputs[i];
    inp.value = g.expected;
    fitGap(inp);
    inp.readOnly = true;
    // A wrong ending passes as "Richtig, mit Tippfehler" but is not an
    // accepted spelling, so it was drawn red like a wrong word (owner,
    // 2026-11-06, on many cards). Gray, like a typo.
    const near = g.outcome === "typo" || g.outcome === "inflection";
    inp.classList.add(near ? "typo" : g.accepted ? "ok" : "bad");
  });
  const fb = $("feedback");
  fb.className = `feedback ${result.rating}`;
  const verdict = { good: "Richtig", hard: "Richtig, mit Tippfehler", again: "Falsch" }[result.rating];
  // A near spelling is shown as one word marked letter by letter; another
  // word, or a revealed gap, as "typed → wanted" (owner, 2026-11-04).
  const wrong = result.gaps.filter((g) => !g.accepted || g.outcome === "typo")
    .map((g) => (isCloseEnough(g.typed, g.expected)
      ? `<span class="diff">${diffHtml(g.typed, g.expected)}</span>`
      : escapeHtml(`${g.typed || "(gezeigt)"} → ${g.expected}`)))
    .join(", ");
  // Another accepted word, not the one in the sentence. Compared trimmed:
  // a trailing space made "deswegen " a synonym of "deswegen" (2026-11-05);
  // an old spelling ("wißen") is not a synonym either.
  const synonym = result.gaps.filter((g) => g.outcome === "exact"
    && g.typed.trim().toLowerCase() !== g.expected.toLowerCase())
    .map((g) => `${g.typed.trim()} gilt auch; im Satz: ${g.expected}`).join(", ");
  const u = unitPayload(unit);
  // The rank goes here and nowhere earlier: it is how common the phrase is,
  // which before the answer would narrow down what the phrase can be
  // (owner, 2026-10-20: "after the answer is revealed so that no hint").
  const moved = (state.postponed || {})[unit.unit_id] || 0;
  const rank = `Rang ${u.rank.toLocaleString("de-DE")}` +
    (moved ? ` (${moved}× aufgeschoben)` : "") +
    (u.cefr ? ` · ${escapeHtml(u.cefr)}` : "");
  fb.innerHTML = `<div><span class="verdict">${verdict}</span>${wrong ? ": " + wrong : ""}${synonym ? " (" + escapeHtml(synonym) + ")" : ""}</div>` +
    `<div class="unit">${escapeHtml(u.display)}` +
    (u.gloss ? ` <span class="muted">= ${escapeHtml(u.gloss)}</span>` : "") + `</div>` +
    `<div class="rank muted">${rank}</div>`;
  fb.hidden = false;
  ["btn-check", "btn-reveal"].forEach((id) => { $(id).hidden = true; });
  // "Kannte ich schon" and "Nicht mehr lernen" belong after the answer: the
  // learner cannot judge a unit they have not been shown. "Später" is offered
  // before it too, and stays offered here.
  ["btn-known", "btn-never", "btn-defer", "btn-next", "btn-issue"].forEach((id) => { $(id).hidden = false; });
  // Offered only when the grader saw the right word in the wrong form.
  $("btn-accept").hidden = !lastReview;
  $("btn-next").focus();
  renderToday();
}

// "Als richtig werten": the learner had the right word in the wrong form and
// says so. The graded review stays in the log as it was; a correction is
// appended and replay rates that review "hard", a pass that is not a
// perfect answer, the same as a typo (owner, 2026-10-22).
async function acceptAsCorrect() {
  if (!lastReview) return;
  const review = lastReview;
  lastReview = null;
  await record(makeCorrection(entries, { unitId: review.unit_id, reviewTs: review.ts, rating: "hard" }, now()));
  $("btn-accept").hidden = true;
  const fb = $("feedback");
  fb.className = "feedback hard";
  // Only the verdict changes; the letter marks stay readable.
  const verdict = fb.querySelector(".verdict");
  if (verdict) verdict.textContent = "Als richtig gewertet";
  $("sentence").querySelectorAll("input.gap.bad").forEach((inp) => { inp.classList.remove("bad"); inp.classList.add("typo"); });
  renderToday();
}

async function markKnown() {
  if (!current) return;
  await record(makeMark(entries, current.unit.unit_id, true, "practice", now()));
  loadCard();
}

// Same effect on the scheduler as "Kannte ich schon", recorded apart: "I
// knew this already" and "do not teach me this" are different judgements
// and the owner wants to tell them apart later (2026-10-21).
async function markNever() {
  if (!current) return;
  await record(makeMark(entries, current.unit.unit_id, true, "never", now()));
  loadCard();
}

// "Später" takes the unit out of learning (the replay drops its record) and
// brings it back as a NEW unit after POSTPONE_STEP others have been started.
// See POSTPONE_STEP in src/contracts.py for the three versions that got it
// wrong before this one.
async function defer() {
  if (!current) return;
  await record(makeMark(entries, current.unit.unit_id, false, "postpone", now()));
  loadCard();
}

function openIssue() {
  $("issue-form").hidden = false;
  $("btn-issue").hidden = true;
  $("issue-note").value = "";
  $("issue-note").focus();
}

async function sendIssue() {
  if (!current) return;
  await record(makeIssue(entries, {
    unitId: current.unit.unit_id, cardId: current.card.card_id,
    note: $("issue-note").value.trim(), deckVersion: deck.manifest.deck_version,
  }, now()));
  $("issue-form").hidden = true;
  $("issue-sent").hidden = false;
  setTimeout(() => { $("issue-sent").hidden = true; }, 2500);
}

async function relearn(unitId) {
  await record(makeMark(entries, unitId, false, "practice", now()));
  loadUnits();
}

// A unit just failed for the LEECH_FAILS-th time is set aside before the
// next card, the way "Später" sets one aside (owner, 2026-11-22: units
// failed again and again took a third of his reviews). Asked here, not at
// the answer, so "Als richtig werten" can still turn the failure into a pass.
async function nextCard() {
  const unit = answered && current ? current.unit : null;
  if (unit && (state.ratings[unit.unit_id] || []).at(-1) === "again" && shouldSetAside(state, unit.unit_id)) {
    await record(makeMark(entries, unit.unit_id, false, "leech", now()));
    setQueueNote("deck", `„${unit.display_de}“ war ${LEECH_FAILS}-mal falsch und ist beiseitegelegt. `
      + `Die Einheit kommt nach ${POSTPONE_STEP} neuen Einheiten wieder; unter Einheiten → Schwierig auch früher.`);
  }
  loadCard();
}

function showHistory() {
  const reviews = entriesSinceReset(entriesForMode(entries, "deck")).filter((e) => e.type === "review").slice(-20).reverse();
  const list = $("history-list");
  list.innerHTML = reviews.map((e) => {
    const card = deck.cardById[e.card_id];
    const unit = deck.byId[e.unit_id];
    const u = unit ? unitPayload(unit) : { display: e.unit_id, gloss: null };
    return `<li><span class="tag ${e.rating}">${e.rating === "good" ? "richtig" : e.rating === "hard" ? "Tippfehler" : "falsch"}</span>` +
      `${escapeHtml(card ? renderMarked(card) : "")}` +
      (card && card.gloss_en ? `<br><span class="muted">${escapeHtml(card.gloss_en)}</span>` : "") +
      `<br><strong>${escapeHtml(u.display)}</strong>` +
      (u.gloss ? ` <span class="muted">= ${escapeHtml(u.gloss)}</span>` : "") +
      (e.rating !== "good" ? `<br><span class="muted">getippt: ${escapeHtml(e.answers.map((a) => a || "(gezeigt)").join(", "))}</span>` : "") +
      `</li>`;
  }).join("") || "<li>Noch keine Antworten.</li>";
  showPanel("history");
}

$("btn-check").addEventListener("click", () => check(false));
$("btn-reveal").addEventListener("click", () => check(true));
$("btn-known").addEventListener("click", markKnown);
$("btn-defer").addEventListener("click", defer);
$("btn-never").addEventListener("click", markNever);
$("btn-accept").addEventListener("click", acceptAsCorrect);
$("btn-issue").addEventListener("click", openIssue);
$("btn-issue-send").addEventListener("click", sendIssue);
$("btn-issue-cancel").addEventListener("click", () => {
  $("issue-form").hidden = true;
  $("btn-issue").hidden = false;
});
$("btn-next").addEventListener("click", nextCard);
$("btn-prev").addEventListener("click", showHistory);
$("btn-prev-2").addEventListener("click", showHistory);
$("btn-history-close").addEventListener("click", () => loadCard());
$("btn-more").addEventListener("click", () => {
  // Two meanings, one button, decided by the panel it was pressed on; see
  // pressMore in lib/session.js for why it is not recomputed here.
  ({ grantedExtra, newAllowed } = pressMore(limitPanel, { grantedExtra, newAllowed }, settings.extraCards,
    budgetSpentToday(state, now()) - settings.cardsPerDay));
  loadCard();
});
// Which gap an umlaut button types into. document.activeElement is useless
// here: pressing a button moves focus off the input before the handler runs,
// so the old code fell through to the FIRST gap and a card with two gaps
// always got the character in the wrong one (owner, 2026-10-06). Two guards,
// because one is not enough on every device: mousedown is prevented so focus
// never leaves the input at all, and the last focused gap is remembered for
// the touch case, where that does not hold.
let lastGap = null;
document.addEventListener("focusin", (ev) => {
  if (ev.target instanceof HTMLInputElement && ev.target.classList.contains("gap")) lastGap = ev.target;
});

document.querySelectorAll(".umlauts button").forEach((b) => {
  b.addEventListener("mousedown", (ev) => ev.preventDefault());
  b.addEventListener("click", () => {
  const active = document.activeElement;
  const focused = active instanceof HTMLInputElement && active.classList.contains("gap") ? active : null;
  const remembered = lastGap && lastGap.isConnected ? lastGap : null;
  const target = focused || remembered || $("sentence").querySelector("input.gap");
  if (!target || target.readOnly) return;
  const pos = target.selectionStart ?? target.value.length;
  target.value = target.value.slice(0, pos) + b.dataset.ch + target.value.slice(pos);
  target.focus();
  target.setSelectionRange(pos + 1, pos + 1);
  lastGap = target;
  });
});

// -- triage -------------------------------------------------------------------

let triageQueue = [];

function loadTriage() {
  triageQueue = untriagedUnits(deck, state).slice(0, 50);
  showTriage();
}

function showTriage() {
  const unit = triageQueue[0];
  $("triage-card").hidden = !unit;
  $("triage-empty").hidden = !!unit;
  if (!unit) return;
  const u = unitPayload(unit);
  $("triage-rank").textContent = `Rang ${u.rank} · ${u.kind} · ${u.cefr || "-"}`;
  $("triage-display").textContent = u.display + (u.gloss ? `  (${u.gloss})` : "");
}

// "Später" writes the practice screen's own mark (owner, 2026-11-11): the
// unit counts as sorted and comes back as a new unit after POSTPONE_STEP.
async function triageAnswer(known, source = "triage") {
  const unit = triageQueue.shift();
  if (!unit) return;
  await record(makeMark(entries, unit.unit_id, known, source, now()));
  if (triageQueue.length === 0) loadTriage(); else showTriage();
}
$("btn-tri-known").addEventListener("click", () => triageAnswer(true));
$("btn-tri-learn").addEventListener("click", () => triageAnswer(false));
$("btn-tri-later").addEventListener("click", () => triageAnswer(false, "postpone"));
document.addEventListener("keydown", (ev) => {
  if ($("view-triage").hidden || ev.target.tagName === "INPUT") return;
  if (ev.key === "1") triageAnswer(true);
  if (ev.key === "2") triageAnswer(false);
  if (ev.key === "3") triageAnswer(false, "postpone");
});

// -- verbs --------------------------------------------------------------------
// The Perfekt/Präteritum drill (owner, 2026-11-04): a verb and its English,
// and the learner types the Präteritum and the Perfekt for er/sie/es. The
// same scheduler as the sentence deck, over the drill's own deck and replay,
// with its own allowance; the same grader and the same letter marks.

const VERB_INPUTS = ["verb-praet", "verb-aux", "verb-part"];
let currentVerb = null;
let verbAnswered = false;
let verbStartedAt = 0;
let verbExtra = 0;
let verbNewAllowed = false;
let verbPanel = null;

function verbSettings() {
  return {
    ...settings, cardsPerDay: settings.verbCardsPerDay, newPerDay: settings.verbNewPerDay,
    newPool: 10, requestedPerDay: 0, newEvery: 0,
  };
}

function loadVerb() {
  if (reloadPending) { location.reload(); return; }
  ageQueueNote("verbs");
  ["verb-card", "verb-limit", "verb-empty"].forEach((id) => { $(id).hidden = true; });
  renderToday();
  if (!verbs || !verbs.units.length) {
    $("verb-empty").textContent = "Dieses Deck hat noch keine Verben.";
    $("verb-empty").hidden = false;
    return;
  }
  const step = practiceStep(verbs, verbState, engine, verbSettings(), now(),
    { grantedExtra: verbExtra, newAllowed: verbNewAllowed, choose: pickAny, aheadUntil: verbAheadUntil });
  verbPanel = step.panel;
  if (step.panel === "target" || step.panel === "new" || step.panel === "cap") {
    $("verb-limit-text").textContent = {
      target: `Tagesziel für Verben erreicht (${step.spent}). Fällig: ${step.due}.`,
      new: "Keine fälligen Verben mehr. Neue anfangen?",
      cap: `Neue Verben für heute: ${step.started} von ${step.cap}. Nichts ist fällig. Trotzdem neue anfangen?`,
    }[step.panel];
    $("btn-verb-more").textContent = step.panel === "target" ? "Trotzdem weiter" : "Neue Verben";
    $("verb-limit").hidden = false;
    return;
  }
  if (step.panel === "empty") {
    $("verb-empty").textContent = "Keine Verben fällig und keine neuen.";
    $("verb-empty").hidden = false;
    return;
  }
  currentVerb = step.unit;
  verbAnswered = false;
  verbStartedAt = performance.now();
  $("verb-inf").textContent = currentVerb.infinitive;
  $("verb-gloss").textContent = currentVerb.gloss_en;
  for (const id of VERB_INPUTS) {
    const inp = $(id);
    inp.value = "";
    inp.readOnly = false;
    inp.className = id === "verb-aux" ? "gap aux" : "gap";
  }
  $("verb-feedback").hidden = true;
  ["btn-verb-check", "btn-verb-reveal"].forEach((id) => { $(id).hidden = false; });
  ["btn-verb-known", "btn-verb-next"].forEach((id) => { $(id).hidden = true; });
  $("verb-card").hidden = false;
  $("verb-praet").focus();
}

async function checkVerb(reveal = false) {
  if (!currentVerb || verbAnswered) return;
  verbAnswered = true;
  const unit = currentVerb;
  const typed = reveal
    ? { praeteritum: null, auxiliary: null, partizip: null }
    : { praeteritum: $("verb-praet").value, auxiliary: $("verb-aux").value, partizip: $("verb-part").value };
  const result = gradeVerb(unit, typed);
  await record(makeReview(entries, {
    unit_id: unit.unit_id, card_id: unit.unit_id, rating: result.rating, outcome: result.outcome,
    answers: result.gaps.map((g) => g.typed), expected: result.gaps.map((g) => g.expected),
    elapsed_ms: Math.max(0, Math.round(performance.now() - verbStartedAt)), deck_version: verbs.manifest.deck_version,
  }, now()));
  result.gaps.forEach((g, i) => {
    const inp = $(VERB_INPUTS[i]);
    inp.value = g.expected;
    inp.readOnly = true;
    inp.classList.add(g.outcome === "exact" ? "ok" : g.outcome === "typo" ? "typo" : "bad");
  });
  // Each slip marked letter by letter where it is a near spelling, as on the
  // sentence cards; a wrong auxiliary is named, not diffed.
  const notes = result.gaps.filter((g) => g.outcome !== "exact" && g.outcome !== "revealed").map((g) => {
    if (g.field === "auxiliary") return `Hilfsverb: ${escapeHtml(g.expected)}`;
    const t = g.typed.trim().replace(/\s+/g, " ").toLowerCase();
    return isCloseEnough(t, g.expected)
      ? `<span class="diff">${diffHtml(t, g.expected)}</span>`
      : escapeHtml(`${g.typed.trim() || "(leer)"} → ${g.expected}`);
  }).join(", ");
  const verdict = { good: "Richtig", hard: "Richtig, mit Tippfehler", again: reveal ? "Gezeigt" : "Falsch" }[result.rating];
  const perfekt = `${unit.auxiliary.join("/")} ${unit.partizip.join(" / ")}`;
  const fb = $("verb-feedback");
  fb.className = `feedback ${result.rating}`;
  fb.innerHTML = `<div><span class="verdict">${verdict}</span>${notes ? ": " + notes : ""}</div>`
    + `<div class="unit">${escapeHtml(unit.infinitive)}: er ${escapeHtml(unit.praeteritum.join(" / "))}, er ${escapeHtml(perfekt)}</div>`
    + `<div class="rank muted">${unit.weak ? "regelmäßig" : "unregelmäßig"}</div>`;
  fb.hidden = false;
  renderToday();
  ["btn-verb-check", "btn-verb-reveal"].forEach((id) => { $(id).hidden = true; });
  ["btn-verb-known", "btn-verb-next"].forEach((id) => { $(id).hidden = false; });
  $("btn-verb-next").focus();
}

async function markVerbKnown() {
  if (!currentVerb) return;
  await record(makeMark(entries, currentVerb.unit_id, true, "practice", now()));
  loadVerb();
}

$("btn-verb-check").addEventListener("click", () => checkVerb(false));
$("btn-verb-reveal").addEventListener("click", () => checkVerb(true));
$("btn-verb-next").addEventListener("click", () => loadVerb());
$("btn-verb-known").addEventListener("click", () => markVerbKnown());
$("btn-verb-more").addEventListener("click", () => {
  ({ grantedExtra: verbExtra, newAllowed: verbNewAllowed } = pressMore(
    verbPanel, { grantedExtra: verbExtra, newAllowed: verbNewAllowed }, settings.extraCards,
    budgetSpentToday(verbState, now()) - settings.verbCardsPerDay));
  loadVerb();
});
// Enter moves to the next field and checks on the last; after the answer it
// goes on to the next verb.
VERB_INPUTS.forEach((id, i) => $(id).addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter") return;
  ev.preventDefault();
  if (verbAnswered) { loadVerb(); return; }
  if (i < VERB_INPUTS.length - 1) $(VERB_INPUTS[i + 1]).focus(); else checkVerb(false);
}));

// -- adjectives ---------------------------------------------------------------
// The Komparativ/Superlativ drill (owner, 2026-12-01): an adjective and its
// English, and the learner types the Komparativ and a Superlativ, after "am"
// or after "der" by turns. Built as the verb drill is: the same scheduler
// over its own deck and replay, its own allowance, the same grader.

const ADJ_INPUTS = ["adj-komp", "adj-sup"];
let currentAdj = null;
let currentAdjForm = "am";
let adjAnswered = false;
let adjStartedAt = 0;
let adjNewAllowed = false;
let adjPanel = null;

function adjSettings() {
  return {
    ...settings, cardsPerDay: settings.adjCardsPerDay, newPerDay: settings.adjNewPerDay,
    newPool: 1, requestedPerDay: 0, newEvery: 0,
  };
}

function loadAdjective() {
  if (reloadPending) { location.reload(); return; }
  ageQueueNote("adjectives");
  ["adj-card", "adj-limit", "adj-empty"].forEach((id) => { $(id).hidden = true; });
  renderToday();
  if (!adjectives || !adjectives.units.length) {
    $("adj-empty").textContent = "Dieses Deck hat noch keine Adjektive.";
    $("adj-empty").hidden = false;
    return;
  }
  // newPool 1: the irregular ones first and then by frequency is the order
  // the owner chose, so the next new adjective is never drawn at random.
  const step = practiceStep(adjectives, adjState, engine, adjSettings(), now(),
    { grantedExtra: adjExtra, newAllowed: adjNewAllowed, aheadUntil: adjAheadUntil });
  adjPanel = step.panel;
  if (step.panel === "target" || step.panel === "new" || step.panel === "cap") {
    $("adj-limit-text").textContent = {
      target: `Tagesziel für Adjektive erreicht (${step.spent}). Fällig: ${step.due}.`,
      new: "Keine fälligen Adjektive mehr. Neue anfangen?",
      cap: `Neue Adjektive für heute: ${step.started} von ${step.cap}. Nichts ist fällig. Trotzdem neue anfangen?`,
    }[step.panel];
    $("btn-adj-more").textContent = step.panel === "target" ? "Trotzdem weiter" : "Neue Adjektive";
    $("adj-limit").hidden = false;
    return;
  }
  if (step.panel === "empty") {
    $("adj-empty").textContent = "Keine Adjektive fällig und keine neuen.";
    $("adj-empty").hidden = false;
    return;
  }
  currentAdj = step.unit;
  currentAdjForm = superlativeForm(currentAdj, adjState);
  adjAnswered = false;
  adjStartedAt = performance.now();
  $("adj-word").textContent = currentAdj.adjective;
  $("adj-gloss").textContent = currentAdj.gloss_en;
  $("adj-sup-lead").textContent = currentAdjForm;
  for (const id of ADJ_INPUTS) {
    const inp = $(id);
    inp.value = "";
    inp.readOnly = false;
    inp.className = "gap";
  }
  $("adj-feedback").hidden = true;
  ["btn-adj-check", "btn-adj-reveal"].forEach((id) => { $(id).hidden = false; });
  ["btn-adj-known", "btn-adj-next"].forEach((id) => { $(id).hidden = true; });
  $("adj-card").hidden = false;
  $("adj-komp").focus();
}

async function checkAdjective(reveal = false) {
  if (!currentAdj || adjAnswered) return;
  adjAnswered = true;
  const unit = currentAdj;
  const form = currentAdjForm;
  const typed = reveal
    ? { komparativ: null, superlativ: null }
    : { komparativ: $("adj-komp").value, superlativ: $("adj-sup").value };
  const result = gradeAdjective(unit, typed, form);
  await record(makeReview(entries, {
    unit_id: unit.unit_id, card_id: unit.unit_id, rating: result.rating, outcome: result.outcome,
    answers: result.gaps.map((g) => g.typed),
    expected: [result.gaps[0].expected, `${form} ${result.gaps[1].expected}`],
    elapsed_ms: Math.max(0, Math.round(performance.now() - adjStartedAt)), deck_version: adjectives.manifest.deck_version,
  }, now()));
  result.gaps.forEach((g, i) => {
    const inp = $(ADJ_INPUTS[i]);
    inp.value = g.expected;
    inp.readOnly = true;
    inp.classList.add(g.outcome === "exact" ? "ok" : g.outcome === "typo" ? "typo" : "bad");
  });
  const notes = result.gaps.filter((g) => g.outcome !== "exact" && g.outcome !== "revealed").map((g) => {
    const t = g.typed.trim().replace(/\s+/g, " ").toLowerCase();
    return isCloseEnough(t, g.expected)
      ? `<span class="diff">${diffHtml(t, g.expected)}</span>`
      : escapeHtml(`${g.typed.trim() || "(leer)"} → ${g.expected}`);
  }).join(", ");
  const verdict = { good: "Richtig", hard: "Richtig, mit Tippfehler", again: reveal ? "Gezeigt" : "Falsch" }[result.rating];
  const sup = unit.superlativ[0];
  const forms = `${unit.adjective}, ${unit.komparativ.join(" / ")}, am ${sup}`
    + (unit.attributive === false ? "" : ` · der ${sup.slice(0, -1)}`);
  const fb = $("adj-feedback");
  fb.className = `feedback ${result.rating}`;
  fb.innerHTML = `<div><span class="verdict">${verdict}</span>${notes ? ": " + notes : ""}</div>`
    + `<div class="unit">${escapeHtml(forms)}</div>`
    + `<div class="rank muted">${PATTERN_LABEL[unit.pattern] || ""}</div>`;
  fb.hidden = false;
  renderToday();
  ["btn-adj-check", "btn-adj-reveal"].forEach((id) => { $(id).hidden = true; });
  ["btn-adj-known", "btn-adj-next"].forEach((id) => { $(id).hidden = false; });
  $("btn-adj-next").focus();
}

async function markAdjectiveKnown() {
  if (!currentAdj) return;
  await record(makeMark(entries, currentAdj.unit_id, true, "practice", now()));
  loadAdjective();
}

$("btn-adj-check").addEventListener("click", () => checkAdjective(false));
$("btn-adj-reveal").addEventListener("click", () => checkAdjective(true));
$("btn-adj-next").addEventListener("click", () => loadAdjective());
$("btn-adj-known").addEventListener("click", () => markAdjectiveKnown());
$("btn-adj-more").addEventListener("click", () => {
  ({ grantedExtra: adjExtra, newAllowed: adjNewAllowed } = pressMore(
    adjPanel, { grantedExtra: adjExtra, newAllowed: adjNewAllowed }, settings.extraCards,
    budgetSpentToday(adjState, now()) - settings.adjCardsPerDay));
  loadAdjective();
});
ADJ_INPUTS.forEach((id, i) => $(id).addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter") return;
  ev.preventDefault();
  if (adjAnswered) { loadAdjective(); return; }
  if (i < ADJ_INPUTS.length - 1) $(ADJ_INPUTS[i + 1]).focus(); else checkAdjective(false);
}));

// -- units --------------------------------------------------------------------

// How soon a unit is due, in the coarsest unit that is still true. Minutes
// and hours were shown until 2026-10-06 and the number moved while the
// learner watched it, which read as the schedule being unstable; nothing
// below a day is actionable, since the scheduler itself now works in
// sessions and days.
function fmtDue(due) {
  if (!due) return "";
  const days = Math.round((new Date(due) - now()) / 86400000);
  if (days <= 0) return new Date(due) <= now() ? "jetzt" : "heute";
  if (days === 1) return "morgen";
  if (days < 14) return `in ${days} Tagen`;
  if (days < 60) return `in ${Math.round(days / 7)} Wochen`;
  if (days < 365) return `in ${Math.round(days / 30)} Monaten`;
  return `in ${(days / 365).toFixed(1).replace(".", ",")} Jahren`;
}

function loadUnits() {
  const g = unitsByStage(deck, state, now().toISOString());
  const section = (title, items, withDue, relearnable = false) =>
    `<h3>${title} (${items.length})</h3>` + (items.length
      ? `<table>${items.map(([unit, due]) => { const u = unitPayload(unit); return `<tr><td>${escapeHtml(u.display)}${u.gloss ? ` <span class="muted">${escapeHtml(u.gloss)}</span>` : ""}</td>` +
        `<td class="num muted">${withDue ? fmtDue(due) : relearnable ? `<button class="small" data-relearn="${escapeHtml(u.unit_id)}">Wieder lernen</button>` : ""}</td></tr>`; }).join("")}</table>`
      : `<p class="muted">–</p>`);
  // Four stability bands, not one "Jung" spanning nought to 21 days: the
  // owner had 110 units in that bucket and 19 in "Reif", which said nothing
  // about what was settling (2026-10-06). The day ranges are in the heading
  // so the bands explain themselves.
  $("units").innerHTML =
    section("Lernend", g.learning, true) +
    section("Frisch (unter 7 Tagen)", g.fresh, true) +
    section("Jung (7 bis 21 Tage)", g.young, true) +
    section("Reif (21 bis 90 Tage)", g.mature, true) +
    section("Fest (über 90 Tage)", g.solid, true) +
    section(`Später (kommt nach ${POSTPONE_STEP} neuen Einheiten wieder)`, g.deferred, false, true) +
    section(`Schwierig (${LEECH_FAILS}-mal falsch, kommt nach ${POSTPONE_STEP} neuen Einheiten wieder)`, g.difficult, false, true) +
    section("Kannte ich schon", g.known, false, true) +
    section("Nicht mehr lernen", g.never, false, true);
  $("units").querySelectorAll("button[data-relearn]").forEach((b) => b.addEventListener("click", () => relearn(b.dataset.relearn)));
}

// -- adding a word by hand ----------------------------------------------------

// Three cases, in the order they are tried. The deck already teaches the
// word, so it only needs moving to the front. The reserve has it, with cards
// or without. Or nothing has it, and the learner says which kind of word it
// is so the unit id matches what a real build would later mine.
//
// The unit id is always unit_id_for(kind, lemma), which is why the kind is
// asked for rather than guessed: guess it wrong and the same word gets two
// ids and two histories (rule 5).
const KIND_PREFIX = { noun: "nn", verb: "vb", adjective: "aj", adverb: "av" };
const KIND_LABEL = { noun: "Nomen", verb: "Verb", adjective: "Adjektiv", adverb: "Adverb" };

function unitIdFor(kind, lemma) { return `${KIND_PREFIX[kind]}:${lemma}`; }

function addStatus(html) { $("add-result").innerHTML = html; }

// Why a word is not being taught, when a button set it aside; "" otherwise.
function setAside(unitId) {
  if (state.known.has(unitId)) {
    const source = state.knownSource[unitId];
    return source === "never" ? "nicht mehr lernen" : source === "defer" ? "zurückgestellt" : "als bekannt markiert";
  }
  if (!isPostponed(state, unitId)) return "";
  return state.leeches.has(unitId) ? `nach ${LEECH_FAILS} Fehlern beiseitegelegt` : "auf später verschoben";
}

// A request lifts the mark (deriveState), so asking again is the way back.
function backButton(unitId) {
  return `<button class="small" data-front="${escapeHtml(unitId)}">Wieder lernen</button>`;
}

async function addWord() {
  const typed = $("add-word").value.trim();
  const lemma = typed.toLowerCase();
  if (!lemma) return;
  addStatus(`<p class="muted">„${escapeHtml(typed)}“ wird gesucht…</p>`);

  const inDeck = deck.units.filter((u) => u.lemma_key === lemma);
  const already = new Set(state.requested);

  // Added before? Say where it stands rather than adding it again. Without
  // this the "not in deck or reserve" branch below offered the word kinds a
  // second time and wrote a second request entry for the same unit; harmless,
  // because deriveState keeps the list unique and the model answer comes from
  // the cache, but it told the learner nothing (owner, 2026-10-07).
  const seen = [...already].filter((id) => {
    const unit = deck.byId[id] || state.addedUnits[id];
    return unit && unit.lemma_key === lemma;
  });
  if (seen.length) {
    addStatus(seen.map((id) => {
      const unit = deck.byId[id] || state.addedUnits[id];
      const cards = (deck.cardsByUnit[id] || []).length;
      const aside = setAside(id);
      const where = aside || (id in state.records ? "wird schon gelernt"
        : cards ? "steht in der Warteschlange" : "wartet noch auf Sätze");
      return `<p>„${escapeHtml(unit.display_de)}“ hast du schon hinzugefügt `
        + `<span class="muted">(${where})</span>` + (aside && deck.byId[id] ? ` ${backButton(id)}` : "") + ".</p>";
    }).join(""));
    wireAddButtons();
    return;
  }
  if (inDeck.length) {
    addStatus(inDeck.map((u) => {
      // A word set aside by a button comes back on request; one being
      // learned is left exactly as it is (owner's question, 2026-10-24).
      const aside = setAside(u.unit_id);
      const learning = !aside && u.unit_id in state.records;
      return `<p>${escapeHtml(u.display_de)} <span class="muted">(${KIND_LABEL[u.kind] || u.kind}, schon im Deck)</span> ` +
        (aside ? `<span class="muted">${aside}</span> ${backButton(u.unit_id)}`
          : learning ? '<span class="muted">wird bereits gelernt</span>'
          : already.has(u.unit_id) ? '<span class="muted">steht in der Warteschlange</span>'
          : `<button class="small" data-front="${escapeHtml(u.unit_id)}">Als Nächstes lernen</button>`) + "</p>";
    }).join(""));
    wireAddButtons();
    return;
  }

  let readings = [];
  try {
    readings = await lookupReserve(lemma, { index: reserveIndex });
  } catch (err) {
    addStatus(`<p class="muted">Die Reserve konnte nicht geladen werden: ${escapeHtml(err.message)}</p>`);
    return;
  }

  if (readings.length) {
    // Every reading, because the corpus disagrees with itself: "stur" is an
    // adjective and also a surname the Tagger read as a noun. The learner
    // knows which one was meant.
    addStatus(
      `<p class="muted">${readings.length > 1 ? "Welches Wort meinst du?" : "Gefunden:"}</p>` +
      readings.map(({ unit, cards }, i) => {
        const sample = cards.find((c) => c.gloss_en);
        const done = already.has(unit.unit_id);
        return `<p><strong>${escapeHtml(unit.display_de)}</strong> <span class="muted">${KIND_LABEL[unit.kind] || unit.kind}, ` +
          `${unit.sentence_count} Belege</span><br>` +
          (sample ? `<span class="muted">${escapeHtml(sample.sentence_de)}</span><br>` :
            '<span class="muted">Kein übersetzter Satz im Korpus; die Sätze werden geschrieben.</span><br>') +
          (done ? '<span class="muted">bereits hinzugefügt</span>'
                : `<button class="small" data-add="${i}">${sample ? "Hinzufügen" : "Sätze schreiben lassen"}</button>`) +
          "</p>";
      }).join(""),
    );
    wireAddButtons(readings);
    return;
  }

  // Nothing has it. The corpus may not use the word at all, so the kind
  // cannot be read off anything and the learner picks.
  addStatus(
    `<p>„${escapeHtml(typed)}“ steht weder im Deck noch in der Reserve.</p>` +
    '<p class="muted">Welche Wortart ist es? Die Sätze werden dann geschrieben.</p><p>' +
    Object.keys(KIND_LABEL).map((k) => `<button class="small" data-kind="${k}">${KIND_LABEL[k]}</button>`).join(" ") +
    "</p>",
  );
  $("add-result").querySelectorAll("button[data-kind]").forEach((b) =>
    b.addEventListener("click", () => generateFor({
      unit_id: unitIdFor(b.dataset.kind, lemma), kind: b.dataset.kind, lemma_key: lemma,
      parts: [lemma], display_de: typed, sentence_count: 0, rank: 900000, source: "mined",
      card_count: 0, glossed_card_count: 0, also_accepted: [], count_by_source: {}, per_million: 0,
      trivial: false, trivial_reason: null, requested_order: null, case: null, cefr: null, gloss_en: null,
    }, null)));
}

function wireAddButtons(readings = []) {
  $("add-result").querySelectorAll("button[data-front]").forEach((b) =>
    b.addEventListener("click", () => activate(deck.byId[b.dataset.front], [], "deck")));
  $("add-result").querySelectorAll("button[data-add]").forEach((b) => b.addEventListener("click", () => {
    const { unit, cards } = readings[Number(b.dataset.add)];
    const usable = cards.filter((c) => c.gloss_en);
    if (usable.length) activate(unit, usable, "reserve");
    else generateFor(unit, "reserve");
  }));
}

// The one model call the page makes (CLAUDE.md rule 4 names the exception).
async function generateFor(unit, origin) {
  if (!settings.geminiKey) {
    addStatus('<p>Dafür fehlt der Gemini-Schlüssel. Trage ihn unter ⚙ ein.</p>');
    return;
  }
  addStatus(`<p class="muted">Sätze für „${escapeHtml(unit.display_de)}“ werden geschrieben…</p>`);
  try {
    const { cards, fromCache } = await writeCards(unit, {
      apiKey: settings.geminiKey,
      model: deck.manifest.model_generate,
      store: kv,
    });
    await activate(unit, cards, origin || "generated");
    if (fromCache) showGeminiUsage();
  } catch (err) {
    const hint = err instanceof QuotaExhaustedError ? "" : " Versuch es später noch einmal.";
    addStatus(`<p>${escapeHtml(err.message)}${hint}</p>`);
  }
}

async function activate(unit, cards, origin) {
  if (!unit) return;
  await record(makeRequest(entries, { unitId: unit.unit_id, origin, unit, cards }, now()));
  addStatus(`<p>„${escapeHtml(unit.display_de)}“ wird als Nächstes gelehrt` +
    `${cards.length ? ` (${cards.length} Karten)` : ""}.</p>`);
  $("add-word").value = "";
  loadUnits();
  showGeminiUsage();
  if (settings.autoSync && settings.token) scheduleSync();
}

async function showGeminiUsage() {
  try {
    const s = await callSummary(kv);
    $("set-gemini-usage").textContent = s.total
      ? `${s.today} von ${s.limit} Aufrufen heute · ${s.total} insgesamt · ${s.cacheHits} aus dem Zwischenspeicher`
      : "Noch keine Aufrufe.";
  } catch (e) { /* the store is not there yet */ }
}

$("btn-add-word").addEventListener("click", addWord);
$("add-word").addEventListener("keydown", (ev) => { if (ev.key === "Enter") addWord(); });

// -- stats --------------------------------------------------------------------

function loadStats() {
  const s = computeStats(deck, state, entriesForMode(entries, "deck"), engine, now());
  const rows = [
    ["bekannt", s.known], ["lernend", s.learning], ["jung", s.young], ["reif", s.mature],
    ["fällig jetzt", s.due_now], ["neu verfügbar", s.new_remaining],
    ["heute", s.reviews_today], ["gesamt", s.reviews_total], ["Serie (Tage)", s.streak_days],
    ["Behalten, 30 Tage", s.retention_30d === null ? "-" : `${Math.round(s.retention_30d * 100)} %`],
  ];
  let html = "<table>" + rows.map(([k, v]) => `<tr><td>${k}</td><td class="num">${v}</td></tr>`).join("") + "</table>";
  html += "<h3>Abdeckung nach Rang</h3><table>" + s.coverage.map((c) =>
    `<tr><td>${c.band}–${c.band + 499}</td><td class="num">${c.seen} / ${c.total}</td></tr>`).join("") + "</table>";
  $("stats").innerHTML = html;
}

// -- settings -----------------------------------------------------------------

function loadSettingsView() {
  $("set-token").value = settings.token || "";
  $("set-gemini").value = settings.geminiKey || "";
  showGeminiUsage();
  $("set-gist").value = settings.gistId || "";
  $("set-cards").value = settings.cardsPerDay;
  $("set-new").value = settings.newPerDay === null ? "" : settings.newPerDay;
  $("set-pool").value = settings.newPool;
  $("set-new-every").value = settings.newEvery;
  $("set-retention").value = settings.retention;
  $("set-verb-cards").value = settings.verbCardsPerDay;
  $("set-verb-new").value = settings.verbNewPerDay;
  $("set-adj-cards").value = settings.adjCardsPerDay;
  $("set-adj-new").value = settings.adjNewPerDay;
  $("set-autosync").checked = !!settings.autoSync;
  $("set-log-info").textContent = `${entries.length} Einträge im Log auf diesem Gerät.`;
}

$("btn-settings-save").addEventListener("click", () => {
  settings.token = $("set-token").value.trim();
  settings.gistId = $("set-gist").value.trim();
  settings.cardsPerDay = Math.max(1, parseInt($("set-cards").value, 10) || DEFAULT_SETTINGS.cardsPerDay);
  const n = $("set-new").value.trim();
  settings.newPerDay = n === "" ? null : Math.max(0, parseInt(n, 10) || 0);
  settings.newPool = Math.max(1, parseInt($("set-pool").value, 10) || DEFAULT_SETTINGS.newPool);
  settings.newEvery = Math.max(0, parseInt($("set-new-every").value, 10) || 0);
  settings.verbCardsPerDay = Math.max(1, parseInt($("set-verb-cards").value, 10) || VERB_DEFAULTS.verbCardsPerDay);
  settings.verbNewPerDay = Math.max(0, parseInt($("set-verb-new").value, 10) || 0);
  settings.adjCardsPerDay = Math.max(1, parseInt($("set-adj-cards").value, 10) || ADJ_DEFAULTS.adjCardsPerDay);
  settings.adjNewPerDay = Math.max(0, parseInt($("set-adj-new").value, 10) || 0);
  const ret = parseFloat($("set-retention").value);
  settings.retention = Number.isFinite(ret) ? Math.min(0.97, Math.max(0.8, ret)) : DEFAULT_SETTINGS.retention;
  engine = createEngine({ retention: settings.retention });
  refresh();
  settings.autoSync = $("set-autosync").checked;
  settings.geminiKey = $("set-gemini").value.trim();
  saveSettings(settings);
  $("settings-sync-status").textContent = "gespeichert";
  if (settings.token) sync().then(loadSettingsView).catch(() => {});
  else setSyncStatus("lokal", "off");
});

$("btn-sync-now").addEventListener("click", () => sync().then(loadSettingsView).catch(() => {}));

$("btn-reset").addEventListener("click", async () => {
  if (!confirm("Von vorne anfangen? Alle Einheiten gelten wieder als neu und die Zähler beginnen bei null. Das gilt auch auf deinen anderen Geräten.")) return;
  await record(makeReset(entries, "restart", now()));
  grantedExtra = 0;
  newAllowed = false;
  loadSettingsView();
  $("settings-sync-status").textContent = "Lernstand zurückgesetzt.";
  show("practice");
});
$("btn-sync").addEventListener("click", () => sync().catch(() => {}));

// The log goes out as a FILE. It used to go to the clipboard only, and a log
// of a few hundred kilobytes does not survive being pasted: the copy the
// owner sent on 2026-10-21 had lost every newline and stopped 54 KB in, in
// the middle of an entry, so it could not show whether anything was missing.
// A file is complete or it is not there. The clipboard copy is kept as well,
// for a quick look, and the entry count is printed so the file can be checked.
$("btn-export").addEventListener("click", async () => {
  const text = toJsonl(entries);
  const name = `review_log_${new Date().toISOString().slice(0, 10)}.jsonl`;
  const url = URL.createObjectURL(new Blob([text], { type: "application/x-ndjson" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  try { await navigator.clipboard.writeText(text); } catch (e) { /* the file is what matters */ }
  $("settings-sync-status").textContent = `${entries.length} Einträge gespeichert als ${name}.`;
});

$("set-import").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  const incoming = parseJsonl(await file.text());
  const before = entries.length;
  entries = mergeEntries(entries, incoming);
  await replaceLog(entries);
  refresh();
  $("settings-sync-status").textContent = `${entries.length - before} neue Einträge aus ${file.name} übernommen.`;
  loadSettingsView();
  if (settings.autoSync && settings.token) scheduleSync();
  ev.target.value = "";
});

// -- boot ---------------------------------------------------------------------

async function boot() {
  $("deck-info").textContent = "Deck wird geladen…";
  try {
    [baseDeck, entries] = await Promise.all([loadDeck("./data/deck"), readLog()]);
    deck = baseDeck;
    // Assume what is already on disk reached the gist; the boot sync below
    // corrects this within a second either way. Starting empty would greet
    // the learner with "1158 ungesichert" on every load.
    pushedCount = entries.length;
  } catch (err) {
    $("deck-info").textContent = `Deck konnte nicht geladen werden: ${err.message}`;
    return;
  }
  // The reserve is optional: a deck built before it existed simply has none,
  // and the add-word screen says so instead of the page failing to load.
  loadReserveIndex("./data/deck/reserve").then((index) => { reserveIndex = index; }).catch(() => {});
  // The verb drill is optional the same way: a deck without verbs.json says
  // so on the Verben screen.
  loadVerbs(baseDeck.manifest, "./data/deck")
    .then((index) => { verbs = index ? verbDeck(index, baseDeck.manifest.verbs_version || "") : null; })
    .catch(() => {});
  loadAdjectives(baseDeck.manifest, "./data/deck")
    .then((index) => {
      adjectives = index ? adjectiveDeck(index, baseDeck.manifest.adjectives_version || "") : null;
      if (currentView === "adjectives") loadAdjective();
    })
    .catch(() => {});
  try { localStorage.setItem("phrasen.deckVersion", deck.manifest.deck_version); } catch (e) { /* ignore */ }
  refresh();
  const m = deck.manifest;
  $("deck-info").textContent = `Deck ${m.deck_version} · ${m.unit_count} Einheiten · ${m.glossed_card_count} von ${m.card_count} Karten mit Übersetzung`;
  setSyncStatus(settings.token ? "…" : "lokal", settings.token ? "busy" : "off");
  show("practice");
  if (settings.token) sync().then((r) => { if (r && r.pulled > 0 && !answered) loadCard(); }).catch(() => {});
  if ("serviceWorker" in navigator) {
    // A new version takes over on the load that found it, not the one after:
    // the old worker serves the old shell until a reload, so "Heute fällige
    // jetzt" stayed missing until a manual refresh (owner, 2026-11-17). Only
    // when a worker was already in control, so the first install does not
    // reload, and never under an answer being typed: then at the next card.
    const updating = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!updating || reloadPending) return;
      reloadPending = true;
      const typing = Array.from(document.querySelectorAll("input.gap")).some((i) => !i.readOnly && i.value.trim());
      if (!typing) location.reload();
    });
    navigator.serviceWorker.register("./sw.js").then((reg) => {
      if (reg.active) reg.active.postMessage({ type: "deck", version: m.deck_version });
      navigator.serviceWorker.ready.then((r) => r.active && r.active.postMessage({ type: "deck", version: m.deck_version }));
    }).catch(() => {});
  }
  window.addEventListener("online", () => { if (settings.token && settings.autoSync) scheduleSync(); });
}

boot();

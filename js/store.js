// One store for the whole app: persisted data in `state`, screen state in `ui`.
// Data changes go through transact(), which records how to reverse them, so every action gets Undo for free.
// In the preview the data stays in this browser. In the apps the mail engine keeps it: see bootFrom() and live.js.
import { useEffect, useReducer } from '../vendor/preact-htm.js';
import { strays } from './select.js';

const KEY = 'aerogram-preview', VERSION = 1;
export const uid = (p = 'x') => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export let state = null;
export const ui = {
  view: 'mail',              // mail | calendar | people | todo
  loc: { account: 'all', folder: 'inbox' }, // what the message list shows; may also hold { category }
  thread: null,              // open conversation id
  picked: [],                // conversation ids ticked in the list
  kept: null,                // messages of the conversation opened in a filtered list or a search: it stays in that list (see select.js)
  tab: 'focused',            // focused | other, or a tab id when settings.inboxStyle is 'tabs'
  filter: 'all',             // all | unread | flagged | attachments | mentions
  sort: 'date',              // date | from | subject | size
  sortDir: -1,
  query: '',                 // search text; non-empty shows results in place of the folder
  before: null,              // where the search started, when it was pointed at another account
  reading: false,            // phone: the reading pane covers the list
  drawer: false,             // narrow screens: the side pane is open
  composers: [],             // [{ id, draft, mode: 'open'|'min'|'max'|'inline', thread? }]
  syncing: false,
  status: {},                // apps: account id -> { state, text, progress }, from the engine
  found: null,               // apps: what the engine found for the search on the screen (see live.js)
  older: {},                 // apps: 'account/folder' -> 'busy' | 'end' | { error }
  calDate: Date.now(), calMode: 'week', eventId: null,
  contactId: null, taskList: 'myday', taskId: null,
};

const subs = new Set();
let queued = false, changed = 0;
const notify = () => {
  changed++;
  if (queued) return;
  queued = true;
  queueMicrotask(() => { queued = false; subs.forEach((f) => f()); });
};
export const subscribe = (f) => { subs.add(f); return () => subs.delete(f); };

/** Re-render the calling component on any store or screen change. */
export function useApp() {
  const [, tick] = useReducer((n) => n + 1, 0), seen = changed;
  useEffect(() => { const off = subscribe(tick); if (changed !== seen) tick(); return off; }, []); // listening begins after the first drawing: what changed in between counts too
  return { state, ui };
}

export function setUI(patch) { Object.assign(ui, patch); notify(); }

let saveTimer;
const save = () => {
  if (carry) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
};
const isFull = (e) => /quota/i.test(e?.name || '') || e?.code === 22;
const pack = (skip) => JSON.stringify({ v: VERSION, state }, skip);
/** Leaves out files kept as text (attached and pasted pictures), so the words still fit when storage is full. */
const wordsOnly = (key, v) => (typeof v !== 'string' || v.length < 20000 ? v : key === 'dataUrl' ? undefined : v.replace(/data:[\w/+.;=-]+,[^"')\s]{20000,}/g, ''));
let lost = '';
/** Write everything to this browser's storage now. Says so, once, when it no longer fits. */
export function flush() {
  if (carry) return;
  clearTimeout(saveTimer);
  let now = '';
  try { localStorage.setItem(KEY, pack()); } catch (e) {
    if (!isFull(e)) return; // storage is switched off here: the preview works without it
    now = 'Attached pictures';
    try { localStorage.setItem(KEY, pack(wordsOnly)); } catch { now = 'Your latest changes'; }
  }
  if (now && now !== lost) onToast(`This browser has no room left. ${now} will be gone when you close the page.`, { icon: 'triangle-alert', ms: 20000 });
  const news = now !== lost;
  lost = now;
  if (news) notify(); // whoever shows "Saved" looks again
}
/** False while something in the mailbox is not in storage, because there was no room for it. */
export const isSaved = () => !lost;
export const setSaved = (yes) => { if (lost !== (yes ? '' : 'changes')) { lost = yes ? '' : 'changes'; notify(); } };

// What the views count on. A saved copy may be damaged or come from an older version: each item is completed, or left out when there is nothing to go by.
const text = (v, other = '') => (typeof v === 'string' ? v : other), list = (v) => (Array.isArray(v) ? v.filter((x) => x != null) : []);
const person = (p) => ({ ...p, name: text(p?.name), email: text(p?.email) }), persons = (v) => list(v).filter((p) => typeof p === 'object').map(person);
const moment = (v) => (Number.isFinite(v) ? v : 0);
const MEND = {
  accounts: (a) => text(a.email) && { ...a, label: text(a.label) || a.email, name: text(a.name) || a.email, folders: list(a.folders).filter((f) => f.id && text(f.name)) },
  messages: (m) => ({ ...m, account: text(m.account), folder: ['scheduled', 'outbox'].includes(m.folder) && !Number.isFinite(m.sendAt) ? 'drafts' : text(m.folder, 'inbox'), thread: text(m.thread) || m.id, from: person(m.from), to: persons(m.to), cc: persons(m.cc), bcc: persons(m.bcc), subject: text(m.subject), html: m.html == null ? undefined : text(m.html), date: moment(m.date), categories: list(m.categories), attachments: list(m.attachments).filter((a) => typeof a === 'object').map((a) => ({ ...a, name: text(a.name, 'File'), size: moment(a.size) })) }),
  categories: (c) => ({ ...c, name: text(c.name), color: text(c.color, '#475569') }),
  contacts: (c) => ({ ...c, name: text(c.name), email: text(c.email), emails: list(c.emails), phones: list(c.phones), groups: list(c.groups) }),
  calendars: (c) => ({ ...c, name: text(c.name), color: text(c.color, '#475569') }),
  events: (e) => Number.isFinite(e.start) && { ...e, title: text(e.title), end: Number.isFinite(e.end) ? e.end : e.start, location: text(e.location), notes: text(e.notes), guests: persons(e.guests) },
  taskLists: (l) => ({ ...l, name: text(l.name), color: text(l.color, '#475569') }),
  tasks: (t) => ({ ...t, title: text(t.title) }),
  rules: (r) => ({ ...r, name: text(r.name), when: list(r.when), then: list(r.then) }),
  templates: (x) => ({ ...x, name: text(x.name), subject: text(x.subject), html: text(x.html) }),
};
function mend(saved, fresh) {
  const out = { ...fresh, ...saved };
  for (const c of new Set([...Object.keys(fresh).filter((k) => Array.isArray(fresh[k])), ...Object.keys(MEND)])) {
    if (!Array.isArray(out[c])) { if (fresh[c]) out[c] = fresh[c]; else delete out[c]; continue; }
    if (c !== 'arrived') out[c] = out[c].filter((x) => x && typeof x === 'object' && x.id).map((x) => (MEND[c] ? MEND[c](x) : x)).filter(Boolean);
  }
  if (!out.accounts?.length) return null;
  const lostMail = new Set(strays(out));
  out.messages = out.messages.map((m) => (lostMail.has(m) ? { ...m, folder: 'inbox' } : m));
  out.settings = { ...fresh.settings };
  for (const [k, v] of Object.entries(saved.settings || {})) if (!(k in fresh.settings) || typeof v === typeof fresh.settings[k]) out.settings[k] = v;
  return out;
}

/** Load saved data, or start from the sample mailbox. `carried` is state handed over by a page reload. */
export function boot(sample, carried) {
  let saved = carried?.v === VERSION ? carried : null;
  if (!saved) try { saved = JSON.parse(localStorage.getItem(KEY)); } catch { /* no saved copy */ }
  const fresh = sample();
  state = (saved?.v === VERSION && saved.state && mend(saved.state, fresh)) || fresh;
  notify();
}
export const exportState = () => ({ v: VERSION, state });

// --- with an engine ------------------------------------------------------------------------------
let carry = null; // (ops) => number: takes changes to the engine, and says in which delivery they go
const wishes = new Map(); // 'messages m-1 unread' -> the last delivery that changed it
const ALL = '*'; // the whole item was added or removed
const wishKeys = (o) => (o.kind === 'set' ? Object.keys(o.patch).map((f) => `${o.c} ${o.id} ${f}`) : [`${o.c} ${o.id ?? o.item.id} ${ALL}`]);
function tell(ops) {
  if (!carry || !ops.length) return;
  const n = carry(ops);
  ops.flatMap(wishKeys).forEach((k) => wishes.set(k, n));
}
/** The engine has saved this delivery. */
export const settled = (n) => { for (const [k, v] of wishes) if (v <= n) wishes.delete(k); };
/** JSON leaves out undefined, and a field that was taken away has to arrive as such. */
const wire = (patch) => Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === undefined ? null : v]));
const whole = (c, x) => (c === 'messages' ? { ...MEND.messages(x), folder: text(x.folder, 'inbox') } : MEND[c] ? MEND[c](x) || x : x);

/** Start with what the engine has. `take` gets every change made here. */
export function bootFrom(data, take) {
  carry = take;
  undoStack.length = 0; wishes.clear();
  state = Object.fromEntries(Object.entries(data).map(([c, v]) => [c, Array.isArray(v) ? v.filter((x) => x?.id).map((x) => whole(c, x)) : v]));
  notify();
}
let drawn = 0, drawing = null;
/** News comes in heaps: the first is shown at once, the rest a few times a second. */
function notifySoon() {
  if (Date.now() - drawn > 150) { drawn = Date.now(); notify(); } else drawing ??= setTimeout(() => { drawing = null; drawn = Date.now(); notify(); }, 60);
}
/**
 * Changes made elsewhere: on the server, on another device, by the engine. Not for Undo. `seen` is the last delivery the
 * engine had saved when it wrote them: what was changed here after that is newer, and stays.
 * Returns { news: [{ op, before, after }], unknown: ids of messages that changed but are not loaded }.
 */
export function applyPatch(ops, seen = Infinity) {
  const lists = new Map(), news = [], unknown = [];
  const listOf = (c) => { if (!lists.has(c)) { const list = [...(state[c] || [])]; lists.set(c, { list, at: new Map(list.map((x, i) => [x.id, i])) }); } return lists.get(c); };
  for (const op of ops) {
    const { kind, c } = op, id = op.id ?? op.item?.id, newer = (f) => (wishes.get(`${c} ${id} ${f}`) ?? 0) > seen;
    if (c === 'settings') { state.settings = { ...state.settings, ...Object.fromEntries(Object.entries(op.patch).filter(([k]) => !newer(k))) }; continue; }
    if (newer(ALL)) continue;
    const { list, at } = listOf(c), i = at.get(id), before = list[i];
    if (kind === 'remove') { if (before) { list[i] = null; at.delete(id); news.push({ op, before, after: null }); } continue; }
    if (!before && kind === 'set') { if (c === 'messages') unknown.push(id); continue; }
    const given = Object.fromEntries(Object.entries(kind === 'add' ? op.item : op.patch).filter(([k]) => !newer(k)));
    const all = whole(c, { ...before, ...given, id }), after = before ? { ...before, ...Object.fromEntries(Object.keys(given).map((k) => [k, all[k]])), id } : all;
    if (before) list[i] = after; else { at.set(id, list.length); list.push(after); }
    news.push({ op, before: before || null, after });
  }
  for (const [c, { list }] of lists) state[c] = list.filter(Boolean);
  if (ops.length) notifySoon();
  return { news, unknown };
}
/** Something the app holds for a while and the engine already has, such as the text of a message. */
export function fill(c, id, patch) {
  const i = state[c].findIndex((x) => x.id === id);
  if (i < 0) return;
  state[c] = state[c].with(i, { ...state[c][i], ...patch });
  notify();
}
/** Undo for something the engine has already done. ops: [{ kind: 'set', c, id, patch, old }], also for mail that is not loaded. */
export function remember(label, ops) {
  if (ops.length) offer({ label, ops: ops.map(({ c, id, patch, old }) => ({ kind: 'set', c, id, old: { ...old }, made: { ...patch } })) });
}
export function reset(sample) {
  state = sample();
  undoStack.length = 0;
  Object.assign(ui, { loc: { account: 'all', folder: 'inbox' }, before: null, thread: null, kept: null, picked: [], query: '', composers: [], filter: 'all', tab: 'focused', reading: false, drawer: false });
  flush(); notify();
}

// --- changes -----------------------------------------------------------------------------------
const undoStack = [];
let onToast = () => {};
export const setToaster = (f) => { onToast = f; };
let onUndone = () => {};
/** Called after a change was taken back, to put right what that left behind. */
export const setUndone = (f) => { onUndone = f; };

/**
 * transact('Archived', t => { t.set('messages', id, { folder: 'archive' }) })
 *   t.set(collection, id, patch)   change fields of one item
 *   t.add(collection, item)        append an item (it needs an id)
 *   t.remove(collection, id)       delete an item
 * Collections: accounts messages categories contacts calendars events taskLists tasks rules templates blocked buckets.
 * With a label the change can be undone and shows a toast with Undo. Pass null for silent changes
 * (autosave, mark as read on open). { quiet: true } keeps Undo but shows no toast.
 * Returns what undo() takes, for an Undo that is offered elsewhere.
 */
const OPTIONAL = ['buckets']; // newer than some saved copies
export function transact(label, fn, { quiet = false } = {}) {
  const ops = [], made = [];
  const col = (c) => { if (!Array.isArray(state[c])) { if (!OPTIONAL.includes(c)) throw new Error(`No collection "${c}"`); state[c] = []; } return state[c]; };
  fn({
    set(c, id, patch) {
      const i = col(c).findIndex((x) => x.id === id);
      if (i < 0) return;
      const before = state[c][i], old = {};
      for (const k of Object.keys(patch)) old[k] = before[k];
      state[c] = state[c].with(i, { ...before, ...patch });
      ops.push({ kind: 'set', c, id, old, made: { ...patch } });
      made.push({ kind: 'set', c, id, patch: wire(patch) });
    },
    add(c, item) {
      state[c] = [...col(c), item];
      ops.push({ kind: 'add', c, id: item.id });
      made.push({ kind: 'add', c, item });
      return item;
    },
    remove(c, id) {
      const i = col(c).findIndex((x) => x.id === id);
      if (i < 0) return;
      const gone = state[c][i];
      state[c] = state[c].filter((x) => x.id !== id);
      ops.push({ kind: 'remove', c, id, gone, i });
      made.push({ kind: 'remove', c, id });
    },
  });
  if (!ops.length) return;
  save(); tell(made); notify();
  return label ? offer({ label, ops }, quiet) : undefined;
}
function offer(entry, quiet) {
  undoStack.push(entry);
  if (undoStack.length > 50) undoStack.shift();
  if (!quiet) entry.dismiss = onToast(entry.label, { action: 'Undo', onAction: () => undo(entry) });
  return entry;
}

const keyOf = (x) => (typeof x === 'object' ? x?.id : x), isSet = (v) => Array.isArray(v) && v.every((x) => keyOf(x) !== undefined);
/** Take one change to a list (folders, categories) back, `old` to `made`, and leave alone what happened to that list since. */
function takeBack(now, old, made) {
  const had = new Map(old.map((x) => [keyOf(x), x])), put = new Map(made.map((x) => [keyOf(x), x])), here = new Set(now.map(keyOf));
  const out = now.filter((x) => had.has(keyOf(x)) || !put.has(keyOf(x))).map((x) => (x === put.get(keyOf(x)) ? had.get(keyOf(x)) : x));
  old.forEach((x, i) => { if (!put.has(keyOf(x)) && !here.has(keyOf(x))) out.splice(Math.min(i, out.length), 0, x); });
  return out;
}

/**
 * Take one operation back. `same` holds the operations made to that item since, oldest first: when one of them changed
 * the same thing, the older value goes into its record, so changes can be undone in any order.
 */
function reverse(op, same) {
  const { c, id } = op;
  if (op.kind === 'add') {
    state[c] = state[c].filter((x) => x.id !== id);
    same.forEach((o) => { o.kind = 'done'; });
  } else if (op.kind === 'remove') {
    const again = same.find((o) => o.kind === 'add'); // the same id was added afresh: keep it, whatever is undone next
    if (again) again.kind = 'done';
    else if (!state[c].some((x) => x.id === id)) state[c] = state[c].toSpliced(Math.min(op.i, state[c].length), 0, op.gone);
  } else if (op.kind === 'set') {
    const now = {};
    for (const [k, v] of Object.entries(op.old)) {
      const next = same.find((o) => o.kind === 'remove' || (o.kind === 'set' && k in o.old));
      if (!next) now[k] = v;
      else if (next.kind === 'set' && isSet(op.made[k]) && (v === undefined || isSet(v))) {
        const fix = (x) => (isSet(x) ? takeBack(x, v || [], op.made[k]) : x), item = state[c].find((x) => x.id === id);
        if (item) now[k] = fix(item[k]);
        for (const o of same) if (o.kind === 'remove') o.gone = { ...o.gone, [k]: fix(o.gone[k]) }; else if (o.kind === 'set' && k in o.old) { o.old[k] = fix(o.old[k]); o.made[k] = fix(o.made[k]); }
      } else if (next.kind === 'set') next.old[k] = v;
      else next.gone = { ...next.gone, [k]: v };
    }
    const i = Object.keys(now).length ? state[c].findIndex((x) => x.id === id) : -1;
    if (i >= 0) state[c] = state[c].with(i, { ...state[c][i], ...now });
  }
}

/** Reverse the last change, or a given one. Returns its label. */
export function undo(entry = undoStack.at(-1)) {
  const i = undoStack.indexOf(entry);
  if (i < 0) return null;
  const newer = new Map(), key = (o) => `${o.c} ${o.id}`;
  for (const o of undoStack.slice(i + 1).flatMap((e) => e.ops)) newer.set(key(o), [...(newer.get(key(o)) || []), o]);
  undoStack.splice(i, 1);
  if (typeof entry.dismiss === 'function') entry.dismiss(); // its toast offers an Undo that no longer applies
  const was = carry && itemsOf(entry.ops);
  for (let j = entry.ops.length - 1; j >= 0; j--) reverse(entry.ops[j], newer.get(key(entry.ops[j])) || []);
  if (carry) tell(difference(entry.ops, was));
  onUndone();
  save(); notify();
  return entry.label;
}
/** The items these operations are about, as they are now. */
function itemsOf(ops) {
  const ids = new Map(), out = new Map();
  for (const o of ops) { if (!ids.has(o.c)) ids.set(o.c, new Set()); ids.get(o.c).add(o.id); }
  for (const [c, set] of ids) for (const x of state[c] || []) if (set.has(x.id)) out.set(`${c} ${x.id}`, x);
  return out;
}
/** What Undo changed, for the engine. Mail that is not loaded has no item here: the engine gets the old values. */
function difference(ops, was) {
  const now = itemsOf(ops), out = [], seen = new Set();
  for (const o of ops) {
    const { c, id } = o, k = `${c} ${id}`, a = was.get(k), b = now.get(k);
    if (!a && !b) { if (o.kind === 'set') out.push({ kind: 'set', c, id, patch: wire(o.old) }); continue; }
    if (seen.has(k)) continue;
    seen.add(k);
    if (!b) out.push({ kind: 'remove', c, id });
    else if (!a) out.push({ kind: 'add', c, item: b });
    else { const patch = {}; for (const f of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[f] !== b[f]) patch[f] = b[f]; if (Object.keys(patch).length) out.push({ kind: 'set', c, id, patch: wire(patch) }); }
  }
  return out;
}
/** A change that cannot be taken back any more, because other people were told about it. */
export function dropUndo(entry) {
  const i = undoStack.indexOf(entry);
  if (i < 0) return;
  undoStack.splice(i, 1);
  if (typeof entry.dismiss === 'function') entry.dismiss();
}
export const canUndo = () => undoStack.length > 0;

export function setSettings(patch) { state.settings = { ...state.settings, ...patch }; save(); tell([{ kind: 'set', c: 'settings', patch: wire(patch) }]); notify(); }

export const byId = (collection, id) => state[collection]?.find((x) => x.id === id);
export const accountOf = (id) => byId('accounts', id) || state.accounts[0];

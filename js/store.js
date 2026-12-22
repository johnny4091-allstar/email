// One store for the whole app: persisted data in `state`, screen state in `ui`.
// Data changes go through transact(), which records how to reverse them, so every action gets Undo for free.
import { useEffect, useReducer } from '../vendor/preact-htm.js';

const KEY = 'aerogram-preview', VERSION = 1;
export const uid = (p = 'x') => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export let state = null;
export const ui = {
  view: 'mail',              // mail | calendar | people | todo
  loc: { account: 'all', folder: 'inbox' }, // what the message list shows; may also hold { category }
  thread: null,              // open conversation id
  picked: [],                // conversation ids ticked in the list
  tab: 'focused',            // focused | other, or a tab id when settings.inboxStyle is 'tabs'
  filter: 'all',             // all | unread | flagged | attachments | mentions
  sort: 'date',              // date | from | subject | size
  sortDir: -1,
  query: '',                 // search text; non-empty shows results in place of the folder
  reading: false,            // phone: the reading pane covers the list
  drawer: false,             // narrow screens: the side pane is open
  composers: [],             // [{ id, draft, mode: 'open'|'min'|'max'|'inline', thread? }]
  syncing: false,
  calDate: Date.now(), calMode: 'week', eventId: null,
  contactId: null, taskList: 'myday', taskId: null,
};

const subs = new Set();
let queued = false;
const notify = () => {
  if (queued) return;
  queued = true;
  queueMicrotask(() => { queued = false; subs.forEach((f) => f()); });
};
export const subscribe = (f) => { subs.add(f); return () => subs.delete(f); };

/** Re-render the calling component on any store or screen change. */
export function useApp() {
  const [, tick] = useReducer((n) => n + 1, 0);
  useEffect(() => subscribe(tick), []);
  return { state, ui };
}

export function setUI(patch) { Object.assign(ui, patch); notify(); }

let saveTimer;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
};
export function flush() {
  clearTimeout(saveTimer);
  try { localStorage.setItem(KEY, JSON.stringify({ v: VERSION, state })); } catch { /* storage may be blocked or full */ }
}

/** Load saved data, or start from the sample mailbox. `carried` is state handed over by a page reload. */
export function boot(sample, carried) {
  let saved = carried?.v === VERSION ? carried : null;
  if (!saved) try { saved = JSON.parse(localStorage.getItem(KEY)); } catch { /* no saved copy */ }
  const fresh = sample();
  state = saved?.v === VERSION && saved.state?.accounts?.length ? { ...fresh, ...saved.state, settings: { ...fresh.settings, ...saved.state.settings } } : fresh;
  notify();
}
export const exportState = () => ({ v: VERSION, state });
export function reset(sample) {
  state = sample();
  undoStack.length = 0;
  Object.assign(ui, { loc: { account: 'all', folder: 'inbox' }, thread: null, picked: [], query: '', composers: [], filter: 'all', tab: 'focused' });
  flush(); notify();
}

// --- changes -----------------------------------------------------------------------------------
const undoStack = [];
let onToast = () => {};
export const setToaster = (f) => { onToast = f; };

/**
 * transact('Archived', t => { t.set('messages', id, { folder: 'archive' }) })
 *   t.set(collection, id, patch)   change fields of one item
 *   t.add(collection, item)        append an item (it needs an id)
 *   t.remove(collection, id)       delete an item
 * Collections: accounts messages categories contacts calendars events taskLists tasks rules templates.
 * With a label the change can be undone and shows a toast with Undo. Pass null for silent changes
 * (autosave, mark as read on open). { quiet: true } keeps Undo but shows no toast.
 */
export function transact(label, fn, { quiet = false } = {}) {
  const ops = [];
  const col = (c) => { if (!Array.isArray(state[c])) throw new Error(`No collection "${c}"`); return state[c]; };
  fn({
    set(c, id, patch) {
      const i = col(c).findIndex((x) => x.id === id);
      if (i < 0) return;
      const before = state[c][i], old = {};
      for (const k of Object.keys(patch)) old[k] = before[k];
      state[c] = state[c].with(i, { ...before, ...patch });
      ops.push({ kind: 'set', c, id, old });
    },
    add(c, item) {
      state[c] = [...col(c), item];
      ops.push({ kind: 'add', c, id: item.id });
      return item;
    },
    remove(c, id) {
      const i = col(c).findIndex((x) => x.id === id);
      if (i < 0) return;
      const gone = state[c][i];
      state[c] = state[c].filter((x) => x.id !== id);
      ops.push({ kind: 'remove', c, id, gone, i });
    },
  });
  if (!ops.length) return;
  save(); notify();
  if (!label) return;
  const entry = { label, ops };
  undoStack.push(entry);
  if (undoStack.length > 50) undoStack.shift();
  if (!quiet) entry.dismiss = onToast(label, { action: 'Undo', onAction: () => undo(entry) });
}

/**
 * Take one operation back. `later` holds the operations made since, oldest first: when one of them changed the
 * same thing, the older value goes into its record, so changes can be undone in any order.
 */
function reverse(op, later) {
  const { c, id } = op, same = later.filter((o) => o.c === c && o.id === id);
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
      else if (next.kind === 'set') next.old[k] = v;
      else next.gone = { ...next.gone, [k]: v };
    }
    if (Object.keys(now).length) state[c] = state[c].map((x) => (x.id === id ? { ...x, ...now } : x));
  }
}

/** Reverse the last change, or a given one. Returns its label. */
export function undo(entry = undoStack.at(-1)) {
  const i = undoStack.indexOf(entry);
  if (i < 0) return null;
  const newer = undoStack.slice(i + 1).flatMap((e) => e.ops);
  undoStack.splice(i, 1);
  if (typeof entry.dismiss === 'function') entry.dismiss(); // its toast offers an Undo that no longer applies
  for (let j = entry.ops.length - 1; j >= 0; j--) reverse(entry.ops[j], newer);
  save(); notify();
  return entry.label;
}
export const canUndo = () => undoStack.length > 0;

export function setSettings(patch) { state.settings = { ...state.settings, ...patch }; save(); notify(); }

export const byId = (collection, id) => state[collection].find((x) => x.id === id);
export const accountOf = (id) => byId('accounts', id) || state.accounts[0];

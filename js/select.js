// Read-only questions about the data: what is in a folder, how messages group into conversations, counts.
import { matches, parseQuery } from './search.js';

export const ROLES = [
  { id: 'inbox', name: 'Inbox', icon: 'inbox' },
  { id: 'flagged', name: 'Flagged', icon: 'flag', virtual: true },
  { id: 'snoozed', name: 'Snoozed', icon: 'alarm-clock', virtual: true },
  { id: 'drafts', name: 'Drafts', icon: 'file-pen' },
  { id: 'scheduled', name: 'Scheduled', icon: 'calendar-clock' },
  { id: 'sent', name: 'Sent', icon: 'send' },
  { id: 'archive', name: 'Archive', icon: 'archive' },
  { id: 'junk', name: 'Junk', icon: 'octagon-alert' },
  { id: 'trash', name: 'Deleted', icon: 'trash-2' },
];
export const TABS = [
  { id: 'primary', name: 'Primary', icon: 'inbox' },
  { id: 'social', name: 'Social', icon: 'users' },
  { id: 'promotions', name: 'Promotions', icon: 'tag' },
  { id: 'updates', name: 'Updates', icon: 'info' },
];
const HIDDEN = ['trash', 'junk', 'outbox'];

export const customFolders = (state, accountId) => state.accounts.filter((a) => !accountId || accountId === 'all' || a.id === accountId).flatMap((a) => (a.folders || []).map((f) => ({ ...f, account: a.id })));
export const folderAccount = (state, id) => state.accounts.find((a) => a.folders?.some((f) => f.id === id))?.id || null;
export const folderName = (state, id) => ROLES.find((r) => r.id === id)?.name || customFolders(state).find((f) => f.id === id)?.name || (id === 'outbox' ? 'Sending' : 'Folder');
export const folderExists = (state, id) => id === 'outbox' || ROLES.some((r) => r.id === id) || !!folderAccount(state, id);
/** Mail in a folder that its account does not have. No folder lists it, so it has to be put somewhere. */
export function strays(state) {
  const roles = new Set([...ROLES.map((r) => r.id), 'outbox']), owner = new Map(customFolders(state).map((f) => [f.id, f.account]));
  return state.messages.filter((m) => !roles.has(m.folder) && owner.get(m.folder) !== m.account);
}
export const isSnoozed = (m, now = Date.now()) => (m.snoozedUntil || 0) > now;

/** Is a message shown at this location? loc: { account, folder, category? } */
export function inLoc(m, loc, now = Date.now()) {
  if (loc.account !== 'all' && m.account !== loc.account) return false;
  if (loc.category) return !HIDDEN.includes(m.folder) && !!m.categories?.includes(loc.category);
  if (loc.folder === 'flagged') return !!m.flagged && !HIDDEN.includes(m.folder);
  if (loc.folder === 'snoozed') return isSnoozed(m, now) && !HIDDEN.includes(m.folder);
  return m.folder === loc.folder && (!isSnoozed(m, now) || HIDDEN.includes(m.folder));
}
const inTab = (m, state, tab) => {
  const style = state.settings.inboxStyle;
  if (style === 'focused') return (m.bucket || 'focused') === (tab === 'other' ? 'other' : 'focused');
  if (style === 'tabs') return (m.tab || 'primary') === (TABS.some((t) => t.id === tab) ? tab : 'primary');
  return true;
};
export const hasTabs = (state, ui) => ui.loc.folder === 'inbox' && !ui.loc.category && !ui.query.trim() && state.settings.inboxStyle !== 'plain';

const FILTERS = {
  all: () => true,
  unread: (m) => m.unread,
  flagged: (m) => m.flagged,
  attachments: (m) => m.attachments?.length > 0,
  mentions: (m) => m.mention,
};
export const searchCtx = (state) => ({
  folderName: (m) => folderName(state, m.folder),
  categoryName: (id) => state.categories.find((c) => c.id === id)?.name || '',
  accountName: (m) => { const a = state.accounts.find((x) => x.id === m.account); return a ? `${a.name} ${a.email} ${a.provider}` : ''; },
});

// What is open stays in the list it was opened from, although reading it, or taking its flag off, means the filter or the
// search no longer finds it. It leaves when it is moved, or when something else is opened.
const placeOf = (ui) => JSON.stringify([ui.loc, ui.tab, ui.filter, ui.query.trim()]);
const spotOf = (m) => [m.account, m.folder, m.snoozedUntil || '', m.bucket, m.tab].join('|');
/** What ui.kept holds for an open row. */
export const keepRow = (ui, id, messages) => ({ thread: id, place: placeOf(ui), spots: Object.fromEntries(messages.map((m) => [m.id, spotOf(m)])) });

/** Messages for the list pane, before grouping. */
export function listMessages(state, ui) {
  const now = Date.now(), q = ui.query.trim(), pass = FILTERS[ui.filter] || FILTERS.all;
  const spots = ui.thread && ui.kept?.thread === ui.thread && ui.kept.place === placeOf(ui) ? ui.kept.spots : null, kept = (m) => !!spots && spots[m.id] === spotOf(m);
  if (q) {
    const groups = parseQuery(q), ctx = { ...searchCtx(state), now };
    const found = ui.found?.ids; // apps: also mail whose text only the engine knows
    const wide = groups.flat().some((t) => !t.neg && (t.key === 'in' || t.key === 'folder'));
    return state.messages.filter((m) => (ui.loc.account === 'all' || m.account === ui.loc.account) && ((found?.has(m.id) && pass(m)) || ((wide || !HIDDEN.includes(m.folder)) && ((pass(m) && matches(m, groups, ctx)) || kept(m)))));
  }
  const tabs = hasTabs(state, ui);
  return state.messages.filter((m) => (inLoc(m, ui.loc, now) && (!tabs || inTab(m, state, ui.tab)) && pass(m)) || kept(m));
}

const byThread = new WeakMap(); // message list -> conversations; every change makes a new list
const threadsOf = (messages) => {
  let all = byThread.get(messages);
  if (!all) {
    byThread.set(messages, all = new Map());
    for (const m of messages) if (all.has(m.thread)) all.get(m.thread).push(m); else all.set(m.thread, [m]);
  }
  return all;
};

/** All messages of a conversation, oldest first. Deleted and junk ones only appear when they are what is being viewed. */
export function threadMessages(state, thread, loc) {
  const all = threadsOf(state.messages).get(thread) || [];
  const shown = all.filter((m) => !HIDDEN.includes(m.folder) || m.folder === loc?.folder);
  return (shown.length ? shown : [...all]).sort((a, b) => a.date - b.date);
}

/** Size in bytes. Mail from a server says how large it is; its text may not be here yet. */
export const sizeOf = (m) => m.size ?? (m.html?.length || 0) + (m.attachments || []).reduce((n, a) => n + a.size, 0);
const SORTS = {
  date: (c) => c.latest.date,
  from: (c) => (c.latest.from.name || c.latest.from.email).toLowerCase(),
  subject: (c) => c.subject.toLowerCase().replace(/^((re|fw|fwd):\s*)+/, ''),
  size: (c) => c.size,
};
let last = null;
/** Conversation rows for the list pane, sorted, pinned first. With conversations switched off each message is its own row. */
export function conversations(state, ui) {
  // The list, the command bar and the keyboard all ask for the same rows while the screen is drawn.
  const key = [state.messages, state.accounts, state.categories, state.settings, ui.loc, ui.tab, ui.filter, ui.sort, ui.sortDir, ui.query, ui.found, ui.thread, ui.kept], now = Date.now();
  if (!last || now - last.made > 1000 || now < last.made || last.key.some((x, i) => x !== key[i])) last = { key, made: now, rows: sorted(asRows(state, listMessages(state, ui)), ui) };
  return last.rows;
}
function sorted(list, ui) {
  const by = SORTS[ui.sort] || SORTS.date;
  return list.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const x = by(a), y = by(b);
    return (x < y ? -1 : x > y ? 1 : b.latest.date - a.latest.date) * (x === y ? 1 : ui.sortDir);
  });
}
/** Messages put together as rows. */
export function asRows(state, messages) {
  const rows = new Map(), grouped = state.settings.conversations;
  for (const m of messages) {
    const id = grouped ? m.thread : m.id;
    if (!rows.has(id)) rows.set(id, []);
    rows.get(id).push(m);
  }
  const all = grouped && threadsOf(state.messages);
  return [...rows].map(([id, ms]) => {
    ms.sort((a, b) => a.date - b.date);
    const latest = ms.at(-1);
    return {
      id, thread: latest.thread, account: latest.account, messages: ms, latest, subject: latest.subject || '(no subject)',
      count: grouped ? Math.max(all.get(id).filter((m) => !HIDDEN.includes(m.folder)).length, ms.length) : 1,
      unread: ms.some((m) => m.unread), flagged: ms.some((m) => m.flagged), pinned: ms.some((m) => m.pinned),
      categories: [...new Set(ms.flatMap((m) => m.categories || []))],
      attachments: ms.flatMap((m) => m.attachments || []),
      size: ms.reduce((n, m) => n + sizeOf(m), 0),
    };
  });
}

/** Number shown beside a folder: unread mail, or everything waiting in Drafts, Scheduled and Snoozed. */
export function badge(state, loc) {
  const all = ['drafts', 'scheduled', 'snoozed'].includes(loc.folder);
  if (['sent', 'trash', 'archive', 'flagged'].includes(loc.folder)) return 0;
  const here = state.messages.filter((m) => inLoc(m, loc) && (all || m.unread)).length;
  return state.counts && !loc.category && loc.folder !== 'snoozed' ? here + beyond(state, loc, all ? 'total' : 'unread') : here;
}
/**
 * Apps: how many more the engine counts than are loaded. An account that is loaded completely is counted here, so the
 * number follows at once; for the others the engine's own count arrives a moment later.
 */
function beyond(state, loc, what) {
  const loaded = new Map();
  for (const m of state.messages) if (m.folder === loc.folder) { const n = loaded.get(m.account) || { unread: 0, total: 0 }; n.total++; if (m.unread) n.unread++; loaded.set(m.account, n); }
  return state.accounts.filter((a) => loc.account === 'all' || a.id === loc.account).reduce((sum, a) => {
    const known = state.counts[a.id]?.[loc.folder], here = loaded.get(a.id) || { unread: 0, total: 0 };
    return known && known.total > here.total ? sum + Math.max(0, known[what] - here[what]) : sum;
  }, 0);
}
export const tabUnread = (state, ui, tab) => state.messages.filter((m) => m.unread && inLoc(m, ui.loc) && inTab(m, state, tab)).length;

/** Everyone you could write to: saved contacts first, then people seen in mail. */
export function knownPeople(state) {
  const seen = new Map();
  for (const c of state.contacts) if (c.email) seen.set(c.email.toLowerCase(), { name: c.name, email: c.email, contact: c.id });
  const mine = new Set(state.accounts.map((a) => a.email.toLowerCase()));
  for (const m of state.messages) if (m.folder !== 'junk') for (const p of [m.from, ...(m.to || []), ...(m.cc || [])]) {
    const k = p?.email?.toLowerCase();
    if (k && !seen.has(k) && !mine.has(k) && !/no-?reply/.test(k)) seen.set(k, { name: p.name, email: p.email });
  }
  return [...seen.values()];
}

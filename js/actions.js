// Everything the app can do to mail. Views call these; none of them touch the page.
import { state, ui, setUI, setSettings, setUndone, transact, remember, isSaved, uid, accountOf, byId } from './store.js';
import { backend } from './backend.js';
import { ask, checkMail, delivered, findMessage, loadThread, withBody } from './live.js';
import { ROLES, asRows, conversations, threadMessages, folderAccount, folderName, inLoc, isSnoozed, keepRow, strays } from './select.js';
import { applyRules, ruleMatches } from './rules.js';
import { plain } from './search.js';
import { fmtWhen, fmtFull } from './lib/dates.js';
import { toast, confirmDialog } from './lib/ui.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (k, one, many = `${one}s`) => (k === 1 ? one : `${k} ${many}`);
const low = (email) => String(email ?? '').toLowerCase();
const isMine = (email) => state.accounts.some((a) => low(a.email) === low(email));
const msg = (id) => byId('messages', id);

// --- choosing what an action applies to ---------------------------------------------------------
/** Conversations the toolbar acts on: the ticked ones, else the open one. */
export const targets = () => (ui.picked.length ? ui.picked : ui.thread ? [ui.thread] : []);
/** Is this row one of them? Answers quickly, also when thousands of rows are ticked. */
const among = (rowIds) => { const set = new Set(rowIds); return (c) => set.has(c.id) || set.has(c.thread); };
/** The rows with these ids. One that is open but not in the list is made from what the reading pane shows, without your own part. */
export function rowsFor(rowIds) {
  const rows = conversations(state, ui).filter(among(rowIds));
  if (rows.length) return rows;
  return asRows(state, rowIds.flatMap((id) => (msg(id) && !state.settings.conversations ? [msg(id)] : threadMessages(state, id, ui.loc))).filter((m) => m.folder !== 'sent' && m.folder !== 'drafts'));
}
/** Message ids for list rows. A row stands for its messages in the folder being viewed. */
export const messagesOf = (rowIds) => mailOf(rowIds).map((m) => m.id);
const mailOf = (rowIds) => rowsFor(rowIds).flatMap((c) => c.messages);
/** Written here and not sent yet. Moving such a message somewhere else would quietly keep it from being sent. */
export const unsent = (m) => ['drafts', 'scheduled', 'outbox'].includes(m.folder);
/** The messages of these rows that can be filed. */
export const fileable = (rowIds) => mailOf(rowIds).filter((m) => !unsent(m)).map((m) => m.id);
/** The messages of these rows that can be snoozed: mail that was deleted or is junk does not come back. */
export const snoozable = (rowIds) => mailOf(rowIds).filter((m) => !unsent(m) && !['trash', 'junk'].includes(m.folder)).map((m) => m.id);
const staysHere = () => toast('A message that has not been sent yet stays where it is');
/** When rows leave the list, open the next one or return to the list, as the setting says. */
function leaving(rowIds) {
  const rows = conversations(state, ui), open = rows.findIndex((c) => c.id === ui.thread || c.thread === ui.thread), going = among(rowIds), ids = new Set(rowIds);
  const patch = { picked: ui.picked.filter((x) => !ids.has(x)) };
  if (open >= 0 && going(rows[open])) {
    const rest = (c) => !going(c);
    const next = rows.slice(open + 1).find(rest) || rows.slice(0, open).findLast(rest);
    const stay = state.settings.afterMove === 'next' && next && !matchMedia('(max-width: 639px)').matches;
    patch.thread = stay ? next.id : null;
    if (!stay) patch.reading = false;
  } else if (open < 0 && rowIds.includes(ui.thread)) Object.assign(patch, { thread: null, reading: false });
  return patch;
}

/** Apply what leaving() decided. The conversation that opens next counts as read, like one opened by hand. */
function settle(patch) {
  setUI(patch);
  if (patch.thread && ui.view === 'mail' && state.settings.readingPane !== 'off') openThread(patch.thread);
}

/** For changes that may leave part of a row behind: `after` counts only for rows that are no longer in the list. */
function settleGone(rowIds, after) {
  const left = new Set(conversations(state, ui).flatMap((c) => [c.id, c.thread])), gone = new Set(rowIds.filter((id) => !left.has(id)));
  if (gone.has(ui.thread)) settle(after); else if (gone.size) setUI({ picked: ui.picked.filter((x) => !gone.has(x)) });
}
/** Rows of the list that hold any of these messages. */
const rowsWith = (ids) => { const set = new Set(ids); return conversations(state, ui).filter((c) => c.messages.some((m) => set.has(m.id))).map((c) => c.id); };
const toTrash = (id) => { const m = msg(id); return { folder: 'trash', snoozedUntil: null, trashedFrom: m.folder === 'trash' ? m.trashedFrom : m.folder }; };

// --- moving -------------------------------------------------------------------------------------
export function move(rowIds, folder, { account, verb } = {}) {
  const ids = folder === 'trash' ? messagesOf(rowIds) : fileable(rowIds);
  if (!ids.length) { if (messagesOf(rowIds).length) staysHere(); return; }
  const after = leaving(rowIds), owner = account || folderAccount(state, folder);
  const what = n(rowIds.length, 'Conversation', 'conversations');
  const label = verb || `${what} moved to ${folderName(state, folder)}`;
  transact(label, (t) => ids.forEach((id) => t.set('messages', id, (folder === 'trash' ? toTrash(id) : { folder, snoozedUntil: null, ...(owner && { account: owner }) }))));
  settle(after);
}
export const archive = (rows) => move(rows, 'archive', { verb: `${n(rows.length, 'Conversation', 'conversations')} archived` });
export function trash(rows) {
  const ids = messagesOf(rows);
  if (ids.length && ids.every((id) => msg(id).folder === 'trash')) return deleteForever(rows);
  move(rows, 'trash', { verb: `${n(rows.length, 'Conversation', 'conversations')} deleted` });
}
const forGood = (what) => confirmDialog({ title: 'Delete for good?', text: `${what} will be removed from Deleted. You can still use Undo right afterwards.`, ok: 'Delete', danger: true });
/** Ids whose message is still in this folder. Mail can move while a question is on the screen. */
const stillIn = (ids, folder) => { const asked = new Set(ids); return state.messages.filter((m) => m.folder === folder && asked.has(m.id)).map((m) => m.id); };
export async function deleteForever(rows) {
  const ids = messagesOf(rows);
  if (!ids.length || !(await forGood(n(rows.length, 'This conversation', 'conversations')))) return;
  const still = stillIn(ids, 'trash'), after = leaving(rows);
  if (!still.length) return;
  transact('Deleted for good', (t) => still.forEach((id) => t.remove('messages', id)));
  settle(after);
}
/** Delete one message of a conversation. */
export async function trashMessage(m) {
  const now = msg(m.id), rows = [state.settings.conversations ? m.thread : m.id], again = now?.folder === 'trash';
  if (!now) return toast('This message is no longer here'); // it went while its menu was open
  if (again && (!(await forGood('This message')) || !stillIn([m.id], 'trash').length)) return;
  const after = leaving(rows);
  transact(again ? 'Deleted for good' : 'Message deleted', (t) => (again ? t.remove('messages', m.id) : t.set('messages', m.id, toTrash(m.id))));
  settleGone(rows, after);
}
export async function emptyFolder(loc) {
  if (backend) return emptyEverywhere(loc);
  const name = folderName(state, loc.folder), ids = state.messages.filter((m) => m.folder === loc.folder && (loc.account === 'all' || m.account === loc.account)).map((m) => m.id);
  if (!ids.length) return toast(`${name} is already empty`);
  if (!(await confirmDialog({ title: `Empty ${name}?`, text: `${n(ids.length, 'One message', 'messages')} will be deleted for good.`, ok: 'Empty', danger: true }))) return;
  const rows = rowsWith(ids), after = leaving(rows);
  transact(`${name} emptied`, (t) => stillIn(ids, loc.folder).forEach((id) => t.remove('messages', id)));
  settleGone(rows, { ...after, ...(ui.thread && { thread: null, reading: false }) });
}
/** Apps: everything in the folder, also what only the server has. That cannot be undone, so the question says so. */
async function emptyEverywhere(loc) {
  const name = folderName(state, loc.folder), accounts = state.accounts.filter((a) => loc.account === 'all' || a.id === loc.account);
  const count = Math.max(state.messages.filter((m) => m.folder === loc.folder && accounts.some((a) => a.id === m.account)).length, accounts.reduce((k, a) => k + (state.counts?.[a.id]?.[loc.folder]?.total || 0), 0));
  if (!count) return toast(`${name} is already empty`);
  if (!(await confirmDialog({ title: `Empty ${name}?`, text: `${n(count, 'One message', 'messages')} will be deleted for good, here and at your mail provider${accounts.length > 1 ? 's' : ''}. This cannot be undone.`, ok: 'Empty', danger: true }))) return;
  if (ui.loc.folder === loc.folder) setUI({ thread: null, reading: false, picked: [] });
  if (await ask('emptyFolder', { accounts: accounts.map((a) => a.id), folder: loc.folder })) toast(`${name} emptied`, { icon: 'check' });
}
const isBlocked = (email) => state.blocked.some((b) => low(b.id) === low(email));
/**
 * To Junk. With `block`, whoever wrote last in each conversation is blocked too.
 * With `sender` only that person is meant: their messages go to Junk, the others in the conversation keep theirs.
 */
export function junk(rows, { block = false, sender = null } = {}) {
  const ids = fileable(rows).filter((id) => !sender || low(msg(id).from.email) === low(sender.email));
  if (!ids.length && !sender) return messagesOf(rows).length ? staysHere() : undefined;
  const latest = new Map(ids.map(msg).filter((m) => !isMine(m.from.email)).sort((a, b) => a.date - b.date).map((m) => [m.thread, m.from.email]));
  const who = sender ? [sender.email] : block ? [...new Set(latest.values())] : [], after = leaving(rows);
  const names = who.length === 1 ? who[0] : n(who.length, 'one sender', 'senders');
  transact(!who.length ? 'Moved to Junk' : ids.length ? `Moved to Junk and blocked ${names}` : `Blocked ${names}`, (t) => {
    ids.forEach((id) => t.set('messages', id, { folder: 'junk', snoozedUntil: null }));
    who.filter((email) => !isBlocked(email)).forEach((email) => t.add('blocked', { id: low(email) }));
  });
  settleGone(rows, after);
}
export function notJunk(rows) {
  const ids = fileable(rows), after = leaving(rows);
  if (!ids.length) return;
  const senders = new Set(ids.map((id) => low(msg(id).from.email)));
  transact('Moved to Inbox', (t) => {
    ids.forEach((id) => t.set('messages', id, { folder: 'inbox' }));
    state.blocked.filter((b) => senders.has(low(b.id))).forEach((b) => t.remove('blocked', b.id));
  });
  settle(after);
}
/** Apps: a change to all mail on the device, also what is not loaded. The engine makes it, and Undo takes it back. */
async function overAll(method, params, label, none) {
  let done = null;
  const slow = setTimeout(() => { done = toast('Working on it', { icon: 'refresh-cw', ms: 6e5, hold: true }); }, 300);
  const r = await ask(method, params), ids = new Set((r?.ops || []).filter((o) => o.c === 'messages').map((o) => o.id));
  clearTimeout(slow); done?.();
  if (!r) return null;
  if (r.ops.length) remember(label(ids.size), r.ops); else if (none) toast(none);
  if (ui.thread && !conversations(state, ui).some((c) => c.id === ui.thread || c.thread === ui.thread) && threadMessages(state, ui.thread, ui.loc).some((m) => ids.has(m.id))) setUI({ thread: null, reading: false });
  return r;
}
/** Apps: mark a whole folder as read, also what is not loaded. only: { bucket } or { tab }, for a part of the inbox. */
export const readAll = (loc, only = null) => overAll('readAll', { account: loc.account, folder: loc.folder, ...(only && { only }) }, (k) => `${n(k, 'One message', 'messages')} marked as read`, 'Everything here is read already');
/** Outlook's Sweep: tidy everything from one sender. mode: 'all' | 'keep' (latest only) | 'archive' */
export function sweep(sender, mode) {
  if (backend) return overAll('sweep', { email: low(sender.email), mode }, (k) => `${n(k, 'One message', 'messages')} from ${sender.name || sender.email} ${mode === 'archive' ? 'archived' : 'deleted'}`, `Nothing else from ${sender.name || sender.email} in the inbox`);
  const from = state.messages.filter((m) => inLoc(m, { account: 'all', folder: 'inbox' }) && low(m.from.email) === low(sender.email)).sort((a, b) => b.date - a.date);
  const ids = (mode === 'keep' ? from.slice(1) : from).map((m) => m.id);
  if (!ids.length) return toast(`Nothing else from ${sender.name || sender.email} in the inbox`);
  const rows = rowsWith(ids), after = leaving(rows);
  transact(`${n(ids.length, 'One message', 'messages')} from ${sender.name || sender.email} ${mode === 'archive' ? 'archived' : 'deleted'}`, (t) => ids.forEach((id) => t.set('messages', id, mode === 'archive' ? { folder: 'archive', snoozedUntil: null } : toTrash(id))));
  settleGone(rows, after);
}
export async function unsubscribe(m) {
  if (backend) {
    const who = m.from.name || m.from.email;
    if (!(await confirmDialog({ title: `Unsubscribe from ${who}?`, text: 'The app tells the sender to take you off this mailing list. They will learn that your address is in use.', ok: 'Unsubscribe' }))) return;
    const r = await ask('unsubscribe', { message: m.id });
    if (r?.done) return toast(`Unsubscribed from ${who}. It can take a few days until the last message.`, { icon: 'check' });
    if (r?.url && (await confirmDialog({ title: 'Finish on the web page', text: `${who} takes you off the list on this page: ${new URL(r.url).hostname}. It opens in your browser.`, ok: 'Open the page' }))) window.open(r.url, '_blank', 'noopener,noreferrer');
    return;
  }
  transact(`Unsubscribed from ${m.from.name}`, (t) => state.messages.filter((x) => x.from.email === m.from.email).forEach((x) => t.set('messages', x.id, { unsubscribed: true })));
}

// --- marking ------------------------------------------------------------------------------------
export function markRead(rows, read, { silent = false } = {}) {
  const ids = messagesOf(rows).filter((id) => !!msg(id).unread === read);
  if (ids.length) transact(silent ? null : `Marked as ${read ? 'read' : 'unread'}`, (t) => ids.forEach((id) => t.set('messages', id, { unread: !read })), { quiet: true });
}
export function toggleRead(rows) {
  const some = messagesOf(rows).some((id) => msg(id).unread);
  markRead(rows, some);
}
const flip = (key, on, off) => (rows) => {
  // The command is named after what it does: off when any of them has it, else on.
  const all = messagesOf(rows), set = !all.some((id) => msg(id)[key]);
  // Switching on marks only the newest message of each conversation; switching off clears them all.
  const ids = set ? rowsFor(rows).map((c) => c.latest.id) : all.filter((id) => msg(id)[key]);
  transact(set ? on : off, (t) => ids.forEach((id) => t.set('messages', id, { [key]: set })), { quiet: rows.length === 1 });
};
export const toggleFlag = flip('flagged', 'Flagged', 'Flag removed');
export const togglePin = flip('pinned', 'Pinned to top', 'Unpinned');
export function toggleCategory(rows, cat) {
  const ids = messagesOf(rows), has = ids.every((id) => msg(id).categories?.includes(cat));
  transact(has ? 'Category removed' : 'Category added', (t) => ids.forEach((id) => { const c = msg(id).categories || []; t.set('messages', id, { categories: has ? c.filter((x) => x !== cat) : [...new Set([...c, cat])] }); }), { quiet: true });
}
/** Focused or Other. With always, mail from the same senders follows from now on, also what arrives later. */
export async function moveBucket(rows, bucket, always = false) {
  const ids = messagesOf(rows), after = leaving(rows), senders = new Set(ids.map((id) => low(msg(id).from.email)).filter((email) => !isMine(email)));
  if (backend && always && senders.size) {
    const ops = [], name = bucket === 'other' ? 'Other' : 'Focused';
    for (const email of senders) { const r = await ask('alwaysTo', { email, bucket }); if (!r) break; ops.push(...r.ops); } // the engine takes one sender at a time
    if (ops.length) { remember(`Always moving to ${name}`, ops); settleGone(rows, after); }
    return;
  }
  const all = always ? [...new Set([...ids, ...state.messages.filter((m) => senders.has(low(m.from.email))).map((m) => m.id)])] : ids;
  transact(`${always ? 'Always moving' : 'Moved'} to ${bucket === 'other' ? 'Other' : 'Focused'}`, (t) => {
    all.forEach((id) => t.set('messages', id, { bucket }));
    if (always) senders.forEach((id) => (byId('buckets', id) ? t.set('buckets', id, { bucket }) : t.add('buckets', { id, bucket })));
  });
  settle(after);
}
/** Snoozed mail comes back in the inbox, so it goes there at once; what you sent yourself stays in Sent. No time: wake it now. */
export function snooze(rows, until) {
  const ids = until ? snoozable(rows) : messagesOf(rows), after = leaving(rows);
  if (!ids.length) return messagesOf(rows).length ? toast(messagesOf(rows).some((id) => unsent(msg(id))) ? 'A message that has not been sent yet cannot be snoozed' : 'Move it to the inbox before you snooze it') : undefined;
  transact(until ? `Snoozed until ${fmtWhen(until)}` : ids.every((id) => msg(id).folder === 'inbox') ? 'Back in the inbox' : 'No longer snoozed', (t) => ids.forEach((id) => t.set('messages', id, { snoozedUntil: until || null, ...(until && msg(id).folder !== 'sent' && { folder: 'inbox' }) })));
  if (until) settle(after); else settleGone(rows, after);
}

// --- opening ------------------------------------------------------------------------------------
export function openThread(id) {
  const row = conversations(state, ui).find((c) => c.id === id || c.thread === id);
  setUI({ thread: id, reading: true, view: 'mail', kept: row ? keepRow(ui, id, row.messages) : null });
  const ids = (row ? row.messages : threadMessages(state, id, ui.loc)).filter((m) => m.unread).map((m) => m.id);
  if (ids.length) transact(null, (t) => ids.forEach((x) => t.set('messages', x, { unread: false })));
  if (backend) loadThread(row?.thread || msg(id)?.thread || id);
}
/** Show one message from anywhere in the app: switches to its account and folder. */
export function revealMessage(messageId) {
  const m = msg(messageId);
  if (!m && backend) return findMessage(messageId).then((found) => (found ? revealMessage(messageId) : toast('That message is no longer here')));
  if (!m) return toast('That message is no longer here');
  setUI({ view: 'mail', query: '', before: null, filter: 'all', picked: [], loc: { account: ui.loc.account === 'all' ? 'all' : m.account, folder: isSnoozed(m) ? 'snoozed' : m.folder }, tab: state.settings.inboxStyle === 'tabs' ? m.tab || 'primary' : m.bucket || 'focused' });
  openThread(state.settings.conversations ? m.thread : m.id);
}
export function goTo(loc) {
  setUI({ view: 'mail', loc, before: null, thread: null, picked: [], query: '', filter: 'all', reading: false, drawer: false, tab: state.settings.inboxStyle === 'tabs' ? 'primary' : 'focused' });
}

/** Leave the search and go back to where it started. */
export const endSearch = () => setUI({ query: '', picked: [], loc: ui.before || ui.loc, before: null });

export const toggleSide = () => setSettings({ sideCollapsed: !state.settings.sideCollapsed });

// --- folders ------------------------------------------------------------------------------------
/** Create a folder, and move rows into it when given. Either way it is one step for Undo. Returns the id of the folder. */
export function addFolder(accountId, name, parent, rowIds = []) {
  const f = { id: uid('f'), name, ...(parent && { parent }) }, ids = fileable(rowIds), after = leaving(rowIds);
  transact(ids.length ? `${n(rowIds.length, 'Conversation', 'conversations')} moved to ${name}` : `Folder "${name}" created`, (t) => {
    t.set('accounts', accountId, { folders: [...(byId('accounts', accountId).folders || []), f] });
    ids.forEach((id) => t.set('messages', id, { folder: f.id, account: accountId, snoozedUntil: null }));
  });
  if (ids.length) settle(after);
  return f.id;
}
export function renameFolder(accountId, id, name) {
  transact('Folder renamed', (t) => t.set('accounts', accountId, { folders: byId('accounts', accountId).folders.map((f) => (f.id === id ? { ...f, name } : f)) }));
}
// Undo can take a folder away with mail in it, or put mail back into one that was deleted since. That mail goes to the inbox.
setUndone(() => { const lost = strays(state); if (lost.length) transact(null, (t) => lost.forEach((m) => t.set('messages', m.id, { folder: 'inbox', snoozedUntil: null }))); });
/** Leave out rule actions that no longer have a target. A rule left with nothing to do is switched off. Returns how many rules changed. */
export function pruneRules(t, gone) {
  let changed = 0;
  for (const r of state.rules) {
    const then = r.then.filter((a) => !gone(a));
    if (then.length !== r.then.length) { changed++; t.set('rules', r.id, { then, ...(!then.length && { on: false }) }); }
  }
  return changed;
}
export async function deleteFolder(accountId, id) {
  const find = () => {
    const all = byId('accounts', accountId)?.folders || [], gone = [id];
    for (const g of gone) gone.push(...all.filter((f) => f.parent === g && !gone.includes(f.id)).map((f) => f.id)); // all the way down
    return { gone, ids: state.messages.filter((m) => gone.includes(m.folder)).map((m) => m.id) };
  };
  const now = find(), first = Math.max(now.ids.length, now.gone.reduce((sum, g) => sum + (state.counts?.[accountId]?.[g]?.total || 0), 0)); // apps: also mail that is not loaded, which the engine moves
  if (first && !(await confirmDialog({ title: 'Delete this folder?', text: `${n(first, 'One message', 'messages')} in it will move to Deleted.`, ok: 'Delete folder', danger: true }))) return;
  const { gone, ids } = find(), acc = byId('accounts', accountId); // read again: mail may have arrived while the question was open
  if (!acc) return;
  const used = state.rules.filter((r) => r.then.some((a) => a.do === 'move' && gone.includes(a.value))).length;
  transact(used ? `Folder deleted, and ${n(used, 'one rule', 'rules')} no longer ${used === 1 ? 'uses' : 'use'} it` : 'Folder deleted', (t) => {
    ids.forEach((x) => t.set('messages', x, toTrash(x)));
    pruneRules(t, (a) => a.do === 'move' && gone.includes(a.value));
    t.set('accounts', accountId, { folders: acc.folders.filter((f) => !gone.includes(f.id)) });
  });
  if (gone.includes(ui.loc.folder)) goTo({ account: accountId, folder: 'inbox' });
}

// --- writing ------------------------------------------------------------------------------------
/** Plain words as paragraphs. */
export const textHtml = (text) => esc(text).split(/\r?\n/).map((line) => `<p>${line || '<br>'}</p>`).join('');
export const signatureHtml = (acc) => (acc?.signature ? `<div data-signature>${acc.signature}</div>` : '');
/** The style sheets of an earlier message, narrowed to it: they must not change how the new words above it look. */
function narrowed(source, id) {
  if (!globalThis.CSSStyleSheet || !/<style/i.test(source)) return source;
  const name = `was-${id.replace(/\W/g, '')}`;
  const own = (sel) => (sel.length > 5000 ? `.${name} .none` : sel.split(/,(?![^(]*\))/).map((x) => `.${name} ${x.trim().replace(/^(html|:root)\b[^\s>+~]*\s*>?\s*(?=body\b|$)|^(html|:root)\b[^\s>+~]*/, '').replace(/^body\b[^\s>+~]*/, '')}`.trimEnd()).join(','));
  const walk = (rules) => [...rules].map((r) => (r.selectorText ? `${own(r.selectorText)}{${r.style.cssText}}` : r.media ? `@media ${r.media.mediaText}{${walk(r.cssRules)}}` : '')).join('\n');
  const sheet = (css) => { try { const s = new CSSStyleSheet(); s.replaceSync(css); return walk(s.cssRules).replace(/</g, '\\3c '); } catch { return ''; } };
  return `<div class="${name}">${source.replace(/(<style[^>]*>)([\s\S]*?)<\/style\s*>/gi, (_, tag, css) => `${tag}${sheet(css)}</style>`)}</div>`;
}
export const quoteHtml = (m, forward = false) => {
  const text = m.html == null ? `<p>${esc(m.preview)}</p>` : narrowed(m.html, m.id); // the text may still be on its way
  const who = (p) => esc(p.name ? `${p.name} <${p.email}>` : p.email);
  return forward
    ? `<div data-quote><p>Forwarded message<br>From: ${who(m.from)}<br>Date: ${esc(fmtFull(m.date))}<br>Subject: ${esc(m.subject)}<br>To: ${(m.to || []).map(who).join(', ')}</p>${text}</div>`
    : `<div data-quote><p>On ${esc(fmtFull(m.date))}, ${who(m.from)} wrote:</p><blockquote>${text}</blockquote></div>`;
};
const blank = '<p><br></p>';

/**
 * Open a composer. init: { account, to, cc, bcc, subject, html, attachments, importance, thread, replyTo, kind, mode }
 * kind: 'new' | 'reply' | 'replyAll' | 'forward'. mode: 'open' (docked window) | 'max' | 'min' | 'inline' (under its conversation).
 * `body` is optional HTML placed above the signature. Returns the composer id.
 */
export function openCompose({ mode = 'open', body = blank, quote = '', ...init } = {}) {
  const acc = accountOf(init.account || (ui.loc.account !== 'all' && ui.loc.account) || state.settings.defaultAccount);
  const draft = { id: uid('m'), to: [], cc: [], bcc: [], subject: '', attachments: [], importance: 'normal', kind: 'new', thread: null, ...init, account: acc.id };
  draft.html ??= body + (signatureHtml(acc) && `${blank}${signatureHtml(acc)}`) + quote;
  const id = uid('c');
  // One inline composer per conversation: what was written in the one before goes to Drafts. Other windows make room by minimising.
  if (mode === 'inline') ui.composers.filter((c) => c.mode === 'inline' && c.draft.thread === draft.thread).forEach((c) => closeCompose(c.id));
  const others = ui.composers.map((c) => (mode === 'max' && c.mode === 'max' ? { ...c, mode: 'min' } : c));
  // An inline reply needs its conversation open, also when it was started from the list.
  const shown = mode !== 'inline' ? {} : { view: 'mail', reading: true, picked: [], thread: state.settings.conversations ? draft.thread : draft.replyTo };
  setUI({ ...shown, composers: [...others, { id, draft, mode, initial: draft.html, start: draft }], drawer: false });
  return id;
}
const strip = (s) => String(s || '').replace(/^((re|fw|fwd):\s*)+/i, '');
/** Who a reply goes to: { to, cc }. A forward goes to nobody yet. */
export function replyPeople(m, kind) {
  if (kind === 'forward') return { to: [], cc: [] };
  // Only what this account sent itself is answered to its recipients. Your other addresses are people like any other.
  const self = low(m.from.email) === low(accountOf(m.account).email), to = self ? m.to : [m.replyAddress || m.from];
  const skip = new Set([...to, { email: accountOf(m.account).email }].map((p) => p.email.toLowerCase()));
  return { to, cc: kind === 'replyAll' ? [...(self ? [] : m.to || []), ...(m.cc || [])].filter((p) => !skip.has(low(p.email)) && skip.add(low(p.email))) : [] };
}
/** The open reply to this message goes to other people now. What was written stays, and so do people the writer added. */
function redirect(c, m, kind) {
  const d = c.draft, was = replyPeople(m, d.kind), next = replyPeople(m, kind), has = (list, p) => list.some((x) => low(x.email) === low(p.email));
  const people = (k) => [...next[k].filter((p) => !has(d.bcc, p)), ...d[k].filter((p) => !has([...was.to, ...was.cc, ...next.to, ...next.cc], p))];
  const draft = { ...d, kind, to: people('to'), cc: people('cc') };
  setUI({ view: 'mail', reading: true, picked: [], drawer: false, thread: state.settings.conversations ? d.thread : d.replyTo, composers: ui.composers.map((x) => (x === c ? { ...x, draft, ...(untouched(x) && { start: draft }) } : x)) });
  if (!untouched(c)) saveDraft(c.id, draft);
  requestAnimationFrame(() => document.querySelector('.compose.inline [contenteditable="true"]')?.focus());
  return c.id;
}
/** Go on with the message and its text. In the apps the text may still be with the mail server. */
const having = (m, then) => (backend && m.html == null ? withBody(m).then((full) => full && then(full)) : then(m));
export const reply = (m, all = false) => having(m, (x) => startReply(x, all));
export const forward = (m) => having(m, startForward);
export const editDraft = (m) => having(m, openDraft);
function startReply(m, all) {
  const kind = all ? 'replyAll' : 'reply', open = ui.composers.find((c) => c.mode === 'inline' && c.draft.replyTo === m.id && ['reply', 'replyAll'].includes(c.draft.kind));
  if (open) return redirect(open, m, kind);
  return openCompose({ account: m.account, ...replyPeople(m, kind), subject: `Re: ${strip(m.subject)}`, thread: m.thread, replyTo: m.id, kind, mode: 'inline', inline: m.inline, quote: quoteHtml(m) });
}
function startForward(m) {
  return openCompose({ account: m.account, subject: `Fwd: ${strip(m.subject)}`, thread: m.thread, replyTo: m.id, kind: 'forward', mode: 'inline', attachments: m.attachments || [], inline: m.inline, quote: quoteHtml(m, true) });
}
function openDraft(m) {
  const open = ui.composers.find((c) => c.draft.id === m.id);
  if (open) return setUI({ composers: ui.composers.map((c) => (c === open && c.mode !== 'max' ? { ...c, mode: 'open' } : c)) });
  const draft = { cc: [], bcc: [], attachments: [], kind: 'new', importance: 'normal', ...m };
  setUI({ composers: [...ui.composers, { id: uid('c'), mode: 'open', initial: null, start: draft, draft }] });
}
/** Write to somebody a message did not reach: the same text and files, for an address that can be corrected. */
export const writeAgain = (m, to) => having(m, (x) => openCompose({ account: x.account, to, subject: x.subject, thread: x.thread, replyTo: x.id, kind: 'forward', attachments: x.attachments || [], inline: x.inline, importance: x.importance, html: x.html }));
export const patchComposer = (id, patch) => setUI({ composers: ui.composers.map((c) => (c.id === id ? { ...c, ...patch } : c)) });

// What the writer decides. The rest of a draft (flags, categories, what the server says about it) may be newer in the mailbox than in the editor.
const WRITTEN = ['account', 'to', 'cc', 'bcc', 'subject', 'html', 'attachments', 'inline', 'importance', 'readReceipt', 'kind', 'replyTo'];
const named = new Set(); // 'message/file' of the pictures in the text that the engine has tied to their message
/** Put a message that is being written into the mailbox. */
function put(d, extra) {
  const acc = accountOf(d.account), { sendStatus: _, msgid: __, parts: ___, ...rest } = d;
  const m = { ...Object.fromEntries(WRITTEN.map((k) => [k, d[k]])), id: d.id, from: { name: acc.name, email: acc.email }, thread: d.thread || `t-${d.id}`, date: Date.now(), unread: false, ...extra,
    ...(backend && { text: undefined, size: undefined, preview: plain(d.html.replace(/<div data-(quote|signature)[\s\S]*$/, '')).slice(0, 200) }) }; // the engine makes the plain text itself
  // The engine keeps a file for the message that has it among its attachments, so a picture in the text is named there for a moment.
  const fresh = backend ? (d.inline || []).filter((f) => !named.has(`${d.id}/${f.id}`)) : [];
  fresh.forEach((f) => named.add(`${d.id}/${f.id}`));
  transact(null, (t) => [...(fresh.length ? [{ ...m, attachments: [...(d.attachments || []), ...fresh] }] : []), m].forEach((x) => (msg(m.id) ? t.set('messages', m.id, x) : t.add('messages', { ...rest, categories: d.categories || [], ...x }))));
  return m;
}
/** Autosave. Silent and not undoable. */
export function saveDraft(composerId, draft) {
  if (draft.html == null) return; // its text never got here: saving it would empty the message
  patchComposer(composerId, { draft });
  put(draft, { folder: 'drafts' });
}
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
/** Has nobody changed anything yet? A reply starts with people, a subject and files, so it is compared with how it started. */
export const untouched = ({ draft: d, initial, mode, start }) => {
  const was = mode === 'inline' ? start || d : { to: [], cc: [], bcc: [], attachments: [], subject: '' };
  return initial !== null && d.html === initial && d.subject.trim() === was.subject.trim() && ['to', 'cc', 'bcc', 'attachments'].every((k) => same(d[k], was[k]));
};
/** Close a composer: an untouched message is dropped, anything else stays in Drafts. discard deletes it (with Undo). */
export function closeCompose(id, { discard = false } = {}) {
  const c = ui.composers.find((x) => x.id === id);
  if (!c) return;
  const saved = msg(c.draft.id);
  if (discard || (untouched(c) && (c.mode !== 'inline' || !saved))) {
    if (saved) transact(discard ? 'Draft discarded' : null, (t) => t.remove('messages', c.draft.id));
  } else if (c.initial === null && WRITTEN.every((k) => same((saved || c.start)?.[k] ?? null, c.draft[k] ?? null))) {
    // A draft that was opened and left as it was. It may be gone by now, sent or deleted on another device.
  } else {
    saveDraft(id, c.draft);
    const say = () => toast(isSaved() ? 'Saved to Drafts' : 'This draft is not saved yet');
    if (backend) delivered().then(say); else say();
  }
  setUI({ composers: ui.composers.filter((x) => x.id !== id) });
}
/** Send, or schedule when `at` is given. Sending waits for the undo delay chosen in settings. */
export function sendCompose(id, { at } = {}) {
  const c = ui.composers.find((x) => x.id === id);
  if (!c) return;
  const wait = at ? 0 : state.settings.undoSend * 1000, sendAt = at || Date.now() + wait;
  const out = put(c.draft, { folder: at ? 'scheduled' : 'outbox', sendAt, date: at || Date.now() });
  setUI({ composers: ui.composers.filter((x) => x.id !== id) });
  const back = () => takeBack(out), later = !at && isOffline(out.account);
  if (at) toast(`Will be sent ${fmtWhen(at)}`, { action: 'Undo', onAction: back, icon: 'calendar-clock' });
  else if (later) toast(OFFLINE, { action: 'Undo', onAction: back, icon: 'send', ms: Math.max(wait, 8000), hold: true });
  else if (wait) { toast('Sending', { action: 'Undo', onAction: back, icon: 'send', ms: wait, hold: true }); setTimeout(tick, wait + 30); }
  else tick();
}
const OFFLINE = 'You are offline. The message goes out by itself when you are online again.';
const isOffline = (account) => !!backend && (!navigator.onLine || ui.status[account]?.state === 'offline');
/** Stop a message that has not gone out, and open it again. */
export async function takeBack({ id }, label = null) {
  const m = msg(id);
  if (!m || m.folder === 'sent') return toast('Too late, it has already gone');
  transact(label, (t) => t.set('messages', id, { folder: 'drafts', sendAt: null }));
  if (backend) { await delivered(); if (msg(id)?.folder !== 'drafts') return; } // it was going out at that moment: the engine says so and puts it back
  return editDraft(msg(id));
}
export const cancelScheduled = (m) => takeBack(m, 'Moved back to Drafts');
export function sendNow(m) { if (isOffline(m.account)) toast(OFFLINE, { icon: 'send' }); transact(null, (t) => t.set('messages', m.id, { folder: 'outbox', sendAt: Date.now() })); tick(); }
/** Apps: the person's answer about a message that did not go out, or perhaps did. answer: 'sent' | 'again' | 'edit' */
export async function settleSend(m, answer) {
  if (answer === 'again' && isOffline(m.account)) toast(OFFLINE, { icon: 'send' });
  if (!(await ask('resolveSend', { id: m.id, answer }))) return;
  if (answer === 'edit' && msg(m.id)?.folder === 'drafts') editDraft(msg(m.id));
}

// --- time and arriving mail ---------------------------------------------------------------------
/** Called every few seconds by main.js: sends what is due and wakes snoozed mail. */
export function tick() {
  if (backend) return; // the engine sends, and wakes snoozed mail, also while no window is open
  const now = Date.now();
  const due = state.messages.filter((m) => (m.folder === 'outbox' || m.folder === 'scheduled') && m.sendAt <= now);
  if (due.length) {
    transact(null, (t) => due.forEach((m) => t.set('messages', m.id, { folder: 'sent', date: now, sendAt: null })));
    toast(due.length === 1 ? 'Message sent' : `${due.length} messages sent`, { icon: 'check', ms: 3000 });
    // Mail to one of your own accounts arrives there, also when you write to yourself. Nobody sees who was in Bcc.
    for (const m of due) {
      const everyone = new Set([...(m.to || []), ...(m.cc || []), ...(m.bcc || [])].map((p) => low(p.email)));
      for (const a of state.accounts) if (everyone.has(low(a.email))) receive({ ...m, bcc: [], account: a.id, thread: a.id === m.account ? m.thread : `${m.thread}-${a.id}` });
    }
  }
  const awake = state.messages.filter((m) => m.snoozedUntil && m.snoozedUntil <= now), seen = awake.filter((m) => !['trash', 'junk'].includes(m.folder));
  if (awake.length) transact(null, (t) => awake.forEach((m) => t.set('messages', m.id, { snoozedUntil: null, ...(seen.includes(m) && { unread: true, date: now }) })));
  if (seen.length) toast(seen.length > 1 ? `${seen.length} snoozed messages are back` : `Back in ${seen[0].folder === 'inbox' ? 'the inbox' : folderName(state, seen[0].folder)}: ${seen[0].subject || '(no subject)'}`, { icon: 'alarm-clock' });
}
const vacationOn = (a, now) => a.autoReply?.on && (!a.autoReply.start || now >= a.autoReply.start) && (!a.autoReply.end || now <= a.autoReply.end);
/** The changes the rules make. Moving to a folder that is gone does not count: the mail would be nowhere to be found. */
function byRules(m, rules) {
  const exists = (id) => ROLES.some((r) => r.id === id && !r.virtual) || !!folderAccount(state, id);
  return applyRules(m, rules.map((r) => ({ ...r, then: (r.then || []).filter((a) => a.do !== 'move' || exists(a.value)) })), (id) => folderAccount(state, id));
}
/** Deliver one message: blocked senders go to Junk, then the choice between Focused and Other, then rules, then the automatic reply. */
export function receive(mail) {
  const now = Date.now();
  let m = { cc: [], bcc: [], attachments: [], categories: [], importance: 'normal', bucket: 'focused', tab: 'primary', ...mail, id: uid('m'), folder: 'inbox', unread: true, flagged: false, pinned: false, snoozedUntil: null, sendAt: null, date: now };
  m.thread ||= `t-${m.id}`;
  if (isBlocked(m.from.email)) m.folder = 'junk';
  else { const always = byId('buckets', low(m.from.email)); if (always) m.bucket = always.bucket; m = { ...m, ...byRules(m, state.rules) }; }
  const acc = accountOf(m.account);
  transact(null, (t) => {
    t.add('messages', m);
    if (m.folder !== 'junk' && vacationOn(acc, now) && low(m.from.email) !== low(acc.email) && !/no-?reply/.test(m.from.email)) t.add('messages', { id: uid('m'), account: acc.id, folder: 'sent', thread: m.thread, from: { name: acc.name, email: acc.email }, to: [m.from], cc: [], bcc: [], subject: `Automatic reply: ${m.subject}`, html: acc.autoReply.message, date: now + 1, unread: false, attachments: [], categories: [], importance: 'normal', auto: true });
  });
  return m;
}
/** Run one rule over the mail already in the inbox. Returns how many messages it changed. */
export function runRule(rule) {
  if (backend) return runRuleEverywhere(rule);
  const found = state.messages.filter((m) => m.folder === 'inbox' && ruleMatches(m, rule));
  const hits = found.map((m) => [m, byRules(m, [{ ...rule, on: true }])]).filter(([m, p]) => p && Object.entries(p).some(([k, v]) => JSON.stringify(m[k] ?? (k === 'bucket' ? 'focused' : undefined)) !== JSON.stringify(v)));
  if (hits.length) transact(`Rule applied to ${n(hits.length, 'one message', 'messages')}`, (t) => hits.forEach(([m, p]) => t.set('messages', m.id, p)));
  else toast(!found.length ? 'No message in the inbox matches this rule' : found.length === 1 ? 'The message that matches is already sorted this way' : `The ${found.length} messages that match are already sorted this way`);
  return hits.length;
}
async function runRuleEverywhere(rule) {
  const busy = setTimeout(() => toast('Going through the inbox', { icon: 'filter', ms: 4000 }), 500);
  const r = await overAll('runRule', { rule }, (k) => `Rule applied to ${n(k, 'one message', 'messages')}`);
  clearTimeout(busy);
  if (!r) return 0;
  if (r.unknown) toast(`${n(r.unknown, 'One message', 'messages')} could not be read, so the rule left ${r.unknown === 1 ? 'it' : 'them'} alone`, { icon: 'info', ms: 9000 });
  else if (!r.ops.length) toast(!r.matched ? 'No message in the inbox matches this rule' : r.matched === 1 ? 'The message that matches is already sorted this way' : `The ${r.matched} messages that match are already sorted this way`);
  return r.ops.length;
}
let arrivals = () => [];
export const setArrivals = (f) => { arrivals = f; };
/** Check for mail. The preview has a few messages waiting so arriving mail, rules and notifications can be tried. */
export function sync({ quiet = false } = {}) {
  if (backend) return checkMail({ quiet });
  if (ui.syncing) return;
  setUI({ syncing: true });
  setTimeout(() => {
    setUI({ syncing: false });
    const next = arrivals().find((a) => !(state.arrived || []).includes(a.key) && byId('accounts', a.account));
    if (!next) { if (!quiet) toast('All mailboxes are up to date', { icon: 'check', ms: 3000 }); return; }
    state.arrived = [...(state.arrived || []), next.key];
    const { key, ...mail } = next, m = receive({ ...mail, thread: mail.thread || `t-${key}` });
    if (state.settings.notifications && byId('accounts', m.account)?.notifications !== false && m.folder !== 'junk') toast(`${m.from.name}: ${m.subject}`, { action: 'Open', onAction: () => revealMessage(m.id), icon: 'mail', ms: 8000 });
  }, 900);
}

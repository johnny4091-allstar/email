// Everything the app can do to mail. Views call these; none of them touch the page.
import { state, ui, setUI, setSettings, transact, uid, accountOf, byId } from './store.js';
import { conversations, threadMessages, folderAccount, folderName, isSnoozed } from './select.js';
import { applyRules } from './rules.js';
import { fmtWhen, fmtFull } from './lib/dates.js';
import { toast, confirmDialog } from './lib/ui.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (k, one, many = `${one}s`) => (k === 1 ? one : `${k} ${many}`);
const isMine = (email) => state.accounts.some((a) => a.email.toLowerCase() === String(email).toLowerCase());

// --- choosing what an action applies to ---------------------------------------------------------
/** Conversations the toolbar acts on: the ticked ones, else the open one. */
export const targets = () => (ui.picked.length ? ui.picked : ui.thread ? [ui.thread] : []);
/** Message ids for list rows. A row stands for its messages in the folder being viewed. */
export function messagesOf(rowIds) {
  const rows = conversations(state, ui).filter((c) => rowIds.includes(c.id) || rowIds.includes(c.thread));
  const ids = rows.flatMap((c) => c.messages.map((m) => m.id));
  if (ids.length) return ids;
  return state.messages.filter((m) => rowIds.includes(m.thread) || rowIds.includes(m.id)).filter((m) => m.folder !== 'sent' && m.folder !== 'drafts').map((m) => m.id);
}
/** When rows leave the list, open the next one or return to the list, as the setting says. */
function leaving(rowIds) {
  const rows = conversations(state, ui), open = rows.findIndex((c) => c.id === ui.thread || c.thread === ui.thread);
  const patch = { picked: ui.picked.filter((x) => !rowIds.includes(x)) };
  if (open >= 0 && rowIds.some((x) => x === rows[open].id || x === rows[open].thread)) {
    const rest = (c) => !rowIds.includes(c.id) && !rowIds.includes(c.thread);
    const next = rows.slice(open + 1).find(rest) || rows.slice(0, open).findLast(rest);
    const stay = state.settings.afterMove === 'next' && next && !matchMedia('(max-width: 639px)').matches;
    patch.thread = stay ? next.id : null;
    if (!stay) patch.reading = false;
  }
  return patch;
}

/** Apply what leaving() decided. The conversation that opens next counts as read, like one opened by hand. */
function settle(patch) {
  setUI(patch);
  if (patch.thread && ui.view === 'mail' && state.settings.readingPane !== 'off') openThread(patch.thread);
}

// --- moving -------------------------------------------------------------------------------------
export function move(rowIds, folder, { account, verb } = {}) {
  const ids = messagesOf(rowIds);
  if (!ids.length) return;
  const after = leaving(rowIds), owner = account || folderAccount(state, folder);
  const what = n(rowIds.length, 'Conversation', 'conversations');
  const label = verb || `${what} moved to ${folderName(state, folder)}`;
  transact(label, (t) => ids.forEach((id) => t.set('messages', id, { folder, snoozedUntil: null, ...(owner && { account: owner }), ...(folder === 'trash' && { trashedFrom: byId('messages', id).folder }) })));
  settle(after);
}
export const archive = (rows) => move(rows, 'archive', { verb: `${n(rows.length, 'Conversation', 'conversations')} archived` });
export function trash(rows) {
  if (ui.loc.folder === 'trash' && !ui.query) return deleteForever(rows);
  move(rows, 'trash', { verb: `${n(rows.length, 'Conversation', 'conversations')} deleted` });
}
export async function deleteForever(rows) {
  const ids = messagesOf(rows);
  if (!ids.length || !(await confirmDialog({ title: 'Delete for good?', text: `${n(rows.length, 'This conversation', 'conversations')} will be removed from Deleted. You can still use Undo right afterwards.`, ok: 'Delete', danger: true }))) return;
  const after = leaving(rows);
  transact('Deleted for good', (t) => ids.forEach((id) => t.remove('messages', id)));
  settle(after);
}
export async function emptyFolder(loc) {
  const ids = state.messages.filter((m) => m.folder === loc.folder && (loc.account === 'all' || m.account === loc.account)).map((m) => m.id);
  if (!ids.length) return toast(`${folderName(state, loc.folder)} is already empty`);
  if (!(await confirmDialog({ title: `Empty ${folderName(state, loc.folder)}?`, text: `${n(ids.length, 'One message', 'messages')} will be deleted for good.`, ok: 'Empty', danger: true }))) return;
  transact(`${folderName(state, loc.folder)} emptied`, (t) => ids.forEach((id) => t.remove('messages', id)));
  setUI({ thread: null, picked: [], reading: false });
}
export function junk(rows, { block = false } = {}) {
  const ids = messagesOf(rows), after = leaving(rows);
  if (!ids.length) return;
  const senders = [...new Set(ids.map((id) => byId('messages', id).from.email))].filter((e) => !isMine(e));
  transact(block ? `Moved to Junk and blocked ${senders.length === 1 ? senders[0] : n(senders.length, 'one sender', 'senders')}` : 'Moved to Junk', (t) => {
    ids.forEach((id) => t.set('messages', id, { folder: 'junk' }));
    if (block) senders.forEach((email) => { if (!state.blocked.some((b) => b.id === email)) t.add('blocked', { id: email }); });
  });
  settle(after);
}
export function notJunk(rows) {
  const ids = messagesOf(rows), after = leaving(rows);
  const senders = new Set(ids.map((id) => byId('messages', id).from.email));
  transact('Moved to Inbox', (t) => {
    ids.forEach((id) => t.set('messages', id, { folder: 'inbox' }));
    state.blocked.filter((b) => senders.has(b.id)).forEach((b) => t.remove('blocked', b.id));
  });
  settle(after);
}
/** Outlook's Sweep: tidy everything from one sender. mode: 'all' | 'keep' (latest only) | 'archive' */
export function sweep(sender, mode) {
  const from = state.messages.filter((m) => m.folder === 'inbox' && m.from.email === sender.email).sort((a, b) => b.date - a.date);
  const ids = (mode === 'keep' ? from.slice(1) : from).map((m) => m.id);
  if (!ids.length) return toast(`Nothing else from ${sender.name || sender.email} in the inbox`);
  const gone = ids.some((id) => byId('messages', id).thread === ui.thread);
  transact(`${n(ids.length, 'One message', 'messages')} from ${sender.name || sender.email} ${mode === 'archive' ? 'archived' : 'deleted'}`, (t) => ids.forEach((id) => t.set('messages', id, { folder: mode === 'archive' ? 'archive' : 'trash' })));
  if (gone) setUI({ thread: null, picked: [], reading: false });
}
export function unsubscribe(m) {
  transact(`Unsubscribed from ${m.from.name}`, (t) => state.messages.filter((x) => x.from.email === m.from.email).forEach((x) => t.set('messages', x.id, { unsubscribed: true })));
}

// --- marking ------------------------------------------------------------------------------------
export function markRead(rows, read, { silent = false } = {}) {
  const ids = messagesOf(rows).filter((id) => !!byId('messages', id).unread === read);
  if (ids.length) transact(silent ? null : `Marked as ${read ? 'read' : 'unread'}`, (t) => ids.forEach((id) => t.set('messages', id, { unread: !read })), { quiet: true });
}
export function toggleRead(rows) {
  const some = messagesOf(rows).some((id) => byId('messages', id).unread);
  markRead(rows, some);
}
const flip = (key, on, off) => (rows) => {
  const all = messagesOf(rows), set = !all.every((id) => byId('messages', id)[key]) && !all.some((id) => rows.length === 1 && byId('messages', id)[key]);
  // Switching on marks only the newest message of each conversation; switching off clears them all.
  const ids = set ? conversations(state, ui).filter((c) => rows.includes(c.id) || rows.includes(c.thread)).map((c) => c.latest.id) : all;
  transact(set ? on : off, (t) => (ids.length ? ids : all).forEach((id) => t.set('messages', id, { [key]: set })), { quiet: true });
};
export const toggleFlag = flip('flagged', 'Flagged', 'Flag removed');
export const togglePin = flip('pinned', 'Pinned to top', 'Unpinned');
export function toggleCategory(rows, cat) {
  const ids = messagesOf(rows), has = ids.every((id) => byId('messages', id).categories?.includes(cat));
  transact(has ? 'Category removed' : 'Category added', (t) => ids.forEach((id) => { const c = byId('messages', id).categories || []; t.set('messages', id, { categories: has ? c.filter((x) => x !== cat) : [...new Set([...c, cat])] }); }), { quiet: true });
}
/** Focused or Other. With always, mail from the same senders follows from now on. */
export function moveBucket(rows, bucket, always = false) {
  const ids = messagesOf(rows), after = leaving(rows), senders = new Set(ids.map((id) => byId('messages', id).from.email));
  const all = always ? state.messages.filter((m) => senders.has(m.from.email)).map((m) => m.id) : ids;
  transact(`${always ? 'Always moving' : 'Moved'} to ${bucket === 'other' ? 'Other' : 'Focused'}`, (t) => all.forEach((id) => t.set('messages', id, { bucket })));
  settle(after);
}
export function snooze(rows, until) {
  const ids = messagesOf(rows), after = until ? leaving(rows) : {};
  transact(until ? `Snoozed until ${fmtWhen(until)}` : 'Back in the inbox', (t) => ids.forEach((id) => t.set('messages', id, { snoozedUntil: until || null })));
  settle(after);
}

// --- opening ------------------------------------------------------------------------------------
export function openThread(id) {
  setUI({ thread: id, reading: true, view: 'mail' });
  const row = conversations(state, ui).find((c) => c.id === id || c.thread === id);
  const ids = (row ? row.messages : threadMessages(state, id, ui.loc)).filter((m) => m.unread).map((m) => m.id);
  if (ids.length) transact(null, (t) => ids.forEach((x) => t.set('messages', x, { unread: false })));
}
/** Show one message from anywhere in the app: switches to its account and folder. */
export function revealMessage(messageId) {
  const m = byId('messages', messageId);
  if (!m) return toast('That message is no longer here');
  setUI({ view: 'mail', query: '', filter: 'all', picked: [], loc: { account: ui.loc.account === 'all' ? 'all' : m.account, folder: isSnoozed(m) ? 'snoozed' : m.folder }, tab: state.settings.inboxStyle === 'tabs' ? m.tab || 'primary' : m.bucket || 'focused' });
  openThread(state.settings.conversations ? m.thread : m.id);
}
export function goTo(loc) {
  setUI({ view: 'mail', loc, thread: null, picked: [], query: '', filter: 'all', reading: false, drawer: false, tab: state.settings.inboxStyle === 'tabs' ? 'primary' : 'focused' });
}

export const toggleSide = () => setSettings({ sideCollapsed: !state.settings.sideCollapsed });

// --- folders ------------------------------------------------------------------------------------
export function addFolder(accountId, name, parent) {
  const f = { id: uid('f'), name, ...(parent && { parent }) };
  transact(`Folder "${name}" created`, (t) => t.set('accounts', accountId, { folders: [...(byId('accounts', accountId).folders || []), f] }));
  return f.id;
}
export function renameFolder(accountId, id, name) {
  transact('Folder renamed', (t) => t.set('accounts', accountId, { folders: byId('accounts', accountId).folders.map((f) => (f.id === id ? { ...f, name } : f)) }));
}
export async function deleteFolder(accountId, id) {
  const acc = byId('accounts', accountId), gone = [id, ...acc.folders.filter((f) => f.parent === id).map((f) => f.id)];
  const ids = state.messages.filter((m) => gone.includes(m.folder)).map((m) => m.id);
  if (ids.length && !(await confirmDialog({ title: 'Delete this folder?', text: `${n(ids.length, 'One message', 'messages')} in it will move to Deleted.`, ok: 'Delete folder', danger: true }))) return;
  transact('Folder deleted', (t) => { ids.forEach((x) => t.set('messages', x, { folder: 'trash' })); t.set('accounts', accountId, { folders: acc.folders.filter((f) => !gone.includes(f.id)) }); });
  if (gone.includes(ui.loc.folder)) goTo({ account: accountId, folder: 'inbox' });
}

// --- writing ------------------------------------------------------------------------------------
export const signatureHtml = (acc) => (acc?.signature ? `<div data-signature>${acc.signature}</div>` : '');
export const quoteHtml = (m, forward = false) => {
  const who = (p) => esc(p.name ? `${p.name} <${p.email}>` : p.email);
  return forward
    ? `<div data-quote><p>Forwarded message<br>From: ${who(m.from)}<br>Date: ${esc(fmtFull(m.date))}<br>Subject: ${esc(m.subject)}<br>To: ${m.to.map(who).join(', ')}</p>${m.html}</div>`
    : `<div data-quote><p>On ${esc(fmtFull(m.date))}, ${who(m.from)} wrote:</p><blockquote>${m.html}</blockquote></div>`;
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
  // One inline composer per conversation; other windows make room by minimising.
  const others = ui.composers.filter((c) => !(mode === 'inline' && c.mode === 'inline' && c.draft.thread === draft.thread)).map((c) => (mode === 'max' && c.mode === 'max' ? { ...c, mode: 'min' } : c));
  // An inline reply needs its conversation open, also when it was started from the list.
  const shown = mode !== 'inline' ? {} : { view: 'mail', reading: true, picked: [], thread: state.settings.conversations ? draft.thread : draft.replyTo };
  setUI({ ...shown, composers: [...others, { id, draft, mode, initial: draft.html }], drawer: false });
  return id;
}
const strip = (s) => String(s || '').replace(/^((re|fw|fwd):\s*)+/i, '');
/** Who a reply goes to: { to, cc }. A forward goes to nobody yet. */
export function replyPeople(m, kind) {
  if (kind === 'forward') return { to: [], cc: [] };
  const self = isMine(m.from.email), to = self ? m.to : [m.replyAddress || m.from];
  const skip = new Set([...to, { email: accountOf(m.account).email }].map((p) => p.email.toLowerCase()));
  return { to, cc: kind === 'replyAll' ? [...(self ? [] : m.to), ...(m.cc || [])].filter((p) => !skip.has(p.email.toLowerCase())) : [] };
}
export function reply(m, all = false) {
  const kind = all ? 'replyAll' : 'reply';
  return openCompose({ account: m.account, ...replyPeople(m, kind), subject: `Re: ${strip(m.subject)}`, thread: m.thread, replyTo: m.id, kind, mode: 'inline', quote: quoteHtml(m) });
}
export function forward(m) {
  return openCompose({ account: m.account, subject: `Fwd: ${strip(m.subject)}`, thread: m.thread, replyTo: m.id, kind: 'forward', mode: 'inline', attachments: m.attachments || [], quote: quoteHtml(m, true) });
}
export function editDraft(m) {
  const open = ui.composers.find((c) => c.draft.id === m.id);
  if (open) return setUI({ composers: ui.composers.map((c) => (c === open && c.mode === 'min' ? { ...c, mode: 'open' } : c)) });
  setUI({ composers: [...ui.composers, { id: uid('c'), mode: 'open', initial: null, draft: { cc: [], bcc: [], attachments: [], kind: 'new', importance: 'normal', ...m } }] });
}
export const patchComposer = (id, patch) => setUI({ composers: ui.composers.map((c) => (c.id === id ? { ...c, ...patch } : c)) });

const asMessage = (d, extra) => ({ ...d, from: { name: accountOf(d.account).name, email: accountOf(d.account).email }, thread: d.thread || `t-${d.id}`, date: Date.now(), unread: false, categories: d.categories || [], ...extra });
/** Autosave. Silent and not undoable. */
export function saveDraft(composerId, draft) {
  patchComposer(composerId, { draft });
  const msg = asMessage(draft, { folder: 'drafts' });
  transact(null, (t) => (byId('messages', draft.id) ? t.set('messages', draft.id, msg) : t.add('messages', msg)));
}
const isEmpty = (c) => { const d = c.draft; return !d.to.length && !d.cc.length && !d.bcc.length && !d.subject.trim() && !d.attachments.length && d.html === c.initial; };
/** Close a composer: an untouched message is dropped, anything else stays in Drafts. discard deletes it (with Undo). */
export function closeCompose(id, { discard = false } = {}) {
  const c = ui.composers.find((x) => x.id === id);
  if (!c) return;
  const saved = byId('messages', c.draft.id), untouched = c.initial !== null && (isEmpty(c) || (c.mode === 'inline' && c.draft.html === c.initial && !saved));
  if (discard || untouched) {
    if (saved) transact(discard ? 'Draft discarded' : null, (t) => t.remove('messages', c.draft.id));
  } else if (c.initial === null && saved && ['to', 'cc', 'bcc', 'subject', 'html', 'attachments', 'importance', 'account'].every((k) => JSON.stringify(saved[k]) === JSON.stringify(c.draft[k]))) {
    // A draft that was opened and left as it was.
  } else { saveDraft(id, c.draft); toast('Saved to Drafts'); }
  setUI({ composers: ui.composers.filter((x) => x.id !== id) });
}
/** Send, or schedule when `at` is given. Sending waits for the undo delay chosen in settings. */
export function sendCompose(id, { at } = {}) {
  const c = ui.composers.find((x) => x.id === id);
  if (!c) return;
  const wait = at ? 0 : state.settings.undoSend * 1000, sendAt = at || Date.now() + wait;
  const msg = asMessage(c.draft, { folder: at ? 'scheduled' : 'outbox', sendAt, date: at || Date.now() });
  transact(null, (t) => (byId('messages', msg.id) ? t.set('messages', msg.id, msg) : t.add('messages', msg)));
  setUI({ composers: ui.composers.filter((x) => x.id !== id) });
  const back = () => { const m = byId('messages', msg.id); if (!m || m.folder === 'sent') return toast('Too late, it has already gone'); transact(null, (t) => t.set('messages', m.id, { folder: 'drafts', sendAt: null })); editDraft(byId('messages', m.id)); };
  if (at) toast(`Will be sent ${fmtWhen(at)}`, { action: 'Undo', onAction: back, icon: 'calendar-clock' });
  else if (wait) { toast('Sending', { action: 'Undo', onAction: back, icon: 'send', ms: wait }); setTimeout(tick, wait + 30); }
  else tick();
}
export function cancelScheduled(m) {
  transact('Moved back to Drafts', (t) => t.set('messages', m.id, { folder: 'drafts', sendAt: null }));
  editDraft(byId('messages', m.id));
}
export function sendNow(m) { transact(null, (t) => t.set('messages', m.id, { folder: 'outbox', sendAt: Date.now() })); tick(); }

// --- time and arriving mail ---------------------------------------------------------------------
/** Called every few seconds by main.js: sends what is due and wakes snoozed mail. */
export function tick() {
  const now = Date.now();
  const due = state.messages.filter((m) => (m.folder === 'outbox' || m.folder === 'scheduled') && m.sendAt <= now);
  if (due.length) {
    transact(null, (t) => due.forEach((m) => t.set('messages', m.id, { folder: 'sent', date: now, sendAt: null })));
    toast(due.length === 1 ? 'Message sent' : `${due.length} messages sent`, { icon: 'check', ms: 3000 });
    // Mail to one of your own accounts arrives there.
    due.forEach((m) => state.accounts.filter((a) => a.id !== m.account && [...m.to, ...m.cc, ...m.bcc].some((p) => p.email.toLowerCase() === a.email.toLowerCase())).forEach((a) => receive({ ...m, account: a.id, thread: `${m.thread}-${a.id}` })));
  }
  const awake = state.messages.filter((m) => m.snoozedUntil && m.snoozedUntil <= now);
  if (awake.length) {
    transact(null, (t) => awake.forEach((m) => t.set('messages', m.id, { snoozedUntil: null, unread: true, date: now })));
    toast(awake.length === 1 ? `Back in the inbox: ${awake[0].subject}` : `${awake.length} snoozed messages are back`, { icon: 'alarm-clock' });
  }
}
const vacationOn = (a, now) => a.autoReply?.on && (!a.autoReply.start || now >= a.autoReply.start) && (!a.autoReply.end || now <= a.autoReply.end);
/** Deliver one message: blocked senders go to Junk, then rules run, then the automatic reply. */
export function receive(msg) {
  const now = Date.now();
  let m = { cc: [], bcc: [], attachments: [], categories: [], importance: 'normal', bucket: 'focused', tab: 'primary', ...msg, id: uid('m'), folder: 'inbox', unread: true, flagged: false, pinned: false, snoozedUntil: null, sendAt: null, date: now };
  if (state.blocked.some((b) => b.id === m.from.email)) m.folder = 'junk';
  else m = { ...m, ...applyRules(m, state.rules, (id) => folderAccount(state, id)) };
  const acc = accountOf(m.account);
  transact(null, (t) => {
    t.add('messages', m);
    if (m.folder !== 'junk' && vacationOn(acc, now) && !/no-?reply/.test(m.from.email)) t.add('messages', { id: uid('m'), account: acc.id, folder: 'sent', thread: m.thread, from: { name: acc.name, email: acc.email }, to: [m.from], cc: [], bcc: [], subject: `Automatic reply: ${m.subject}`, html: acc.autoReply.message, date: now + 1, unread: false, attachments: [], categories: [], importance: 'normal', auto: true });
  });
  return m;
}
/** Run one rule over the mail already in the inbox. Returns how many messages it changed. */
export function runRule(rule) {
  const hits = state.messages.filter((m) => m.folder === 'inbox').map((m) => [m, applyRules(m, [{ ...rule, on: true }], (id) => folderAccount(state, id))]).filter(([m, p]) => p && Object.entries(p).some(([k, v]) => JSON.stringify(m[k] ?? (k === 'bucket' ? 'focused' : undefined)) !== JSON.stringify(v)));
  if (hits.length) transact(`Rule applied to ${n(hits.length, 'one message', 'messages')}`, (t) => hits.forEach(([m, p]) => t.set('messages', m.id, p)));
  else toast('No message in the inbox matches this rule');
  return hits.length;
}
let arrivals = () => [];
export const setArrivals = (f) => { arrivals = f; };
/** Check for mail. The preview has a few messages waiting so arriving mail, rules and notifications can be tried. */
export function sync({ quiet = false } = {}) {
  if (ui.syncing) return;
  setUI({ syncing: true });
  setTimeout(() => {
    setUI({ syncing: false });
    const next = arrivals().find((a) => !(state.arrived || []).includes(a.key) && byId('accounts', a.account));
    if (!next) { if (!quiet) toast('All mailboxes are up to date', { icon: 'check', ms: 3000 }); return; }
    state.arrived = [...(state.arrived || []), next.key];
    const { key, ...msg } = next, m = receive({ ...msg, thread: msg.thread || `t-${key}` });
    if (state.settings.notifications && m.folder !== 'junk') toast(`${m.from.name}: ${m.subject}`, { action: 'Open', onAction: () => revealMessage(m.id), icon: 'mail', ms: 8000 });
  }, 900);
}

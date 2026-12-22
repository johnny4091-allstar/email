// The apps' side of the data: brings what the engine has to the screens, and what happens on the screens to the engine.
// Does nothing in the preview, where `backend` is null.
import { useEffect } from '../vendor/preact-htm.js';
import { backend } from './backend.js';
import { state, ui, setUI, subscribe, bootFrom, applyPatch, settled, setSaved, isSaved, fill, byId } from './store.js';
import { folderAccount } from './select.js';
import { toast } from './lib/ui.js';

const quietly = () => {};
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** What to tell the person. The engine's own sentences are fit to show. */
export const reasonOf = (e) => (e?.code && e.message) || 'Something went wrong. Please try again.';
/** Something the person asked for. When it fails they hear why. Resolves undefined then. */
export async function ask(method, params, { quiet = false } = {}) {
  try { return await backend.call(method, params); } catch (e) { if (!quiet && e.code !== 'cancelled') toast(reasonOf(e), { icon: 'triangle-alert', ms: 9000 }); }
}

// --- changes, on their way to the engine --------------------------------------------------------
// One delivery at a time, so that they arrive in order; what is changed meanwhile goes with the next one.
let deliveries = 0, next = null, running = null, rushed = null;
function carry(ops) {
  next ??= { n: ++deliveries, parts: [] };
  next.parts.push(ops);
  running ??= deliver().finally(() => { running = null; });
  return next.n;
}
async function deliver() {
  await null; // all of this moment goes together
  while (next) {
    const { n, parts } = next;
    next = null;
    const send = (ops) => backend.call('commit', { n, ops });
    let lost = false;
    for (let turn = 1; ; turn++) {
      try { await send(parts.flat()); break; } catch (e) {
        setSaved(false);
        if (turn === 1) toast(`Your latest change is not saved yet. ${reasonOf(e)}`, { icon: 'triangle-alert', ms: 12000 });
        if (turn < 4) { await wait(500 * 4 ** turn); continue; }
        // One of them cannot be saved. The others still can.
        for (const ops of parts) await send(ops).catch(() => { lost = true; });
        break;
      }
    }
    settled(n); setSaved(true);
    if (lost) { await open(); toast('A change could not be saved, so it was taken back.', { icon: 'triangle-alert', ms: 12000 }); }
  }
}
/** Everything changed so far is with the engine. */
export async function delivered() { while (running || rushed) await (running || rushed); }
/** The window is closing or out of sight: what is waiting for its turn goes now. It could be stopped before the answer to the one before. */
export function hurry() {
  if (!next || !isSaved()) return; // while something has to be sent again, the order counts more
  const { n, parts } = next;
  next = null;
  const mine = rushed = backend.call('commit', { n, ops: parts.flat() })
    .then(() => settled(n), () => { next = { n: next?.n ?? n, parts: [...parts, ...(next?.parts || [])] }; running ??= deliver().finally(() => { running = null; }); })
    .finally(() => { if (rushed === mine) rushed = null; });
}

// --- start --------------------------------------------------------------------------------------
const FIRST = 200; // messages per folder the engine hands over at the start
const reached = new Map(); // 'account/folder' -> date of the oldest message of the unbroken list
async function open() {
  const { status = [], ...data } = await backend.call('init');
  bootFrom(data, carry);
  reached.clear();
  const dates = new Map();
  for (const m of state.messages) { const k = `${m.account}/${m.folder}`; if (!dates.has(k)) dates.set(k, []); dates.get(k).push(m.date); }
  for (const [k, list] of dates) if (list.length >= FIRST) reached.set(k, list.sort((a, b) => b - a)[FIRST - 1]);
  setUI({ status: Object.fromEntries(status.map((s) => [s.account, s])), older: {}, found: null });
}
/** The engine was started again: what is on its way goes there first, then everything is asked for afresh. What is being written stays as it is. */
export async function resume() {
  let n;
  do { await delivered(); n = deliveries; whole.clear(); troubles.clear(); await open(); } while (n !== deliveries); // once more when something was changed meanwhile
  if (ui.thread) { await loadThread(ui.thread); await findMessage(ui.thread); }
  key = ''; look();
}
/** Resolves when the mailbox is on the screen's side. `on` hears about single events: { open, compose, search, … }. */
export async function start(on = {}) {
  let early = [];
  backend.on('patch', (p) => (early ? early.push(p) : take(p)));
  backend.on('counts', (counts) => { if (state) { state.counts = counts; setUI({}); } });
  backend.on('status', ({ account, ...s }) => {
    const was = ui.status[account]?.state;
    setUI({ status: { ...ui.status, [account]: s } });
    if (was === 'offline' && ['idle', 'syncing'].includes(s.state)) again();
  });
  backend.on('toast', ({ text, message }) => toast(text, { ms: 9000, ...(message && on.open && { action: 'Show', onAction: () => on.open({ message }) }) }));
  backend.on('search', heard);
  backend.on('update', (update) => setUI({ update }));
  for (const [event, fn] of Object.entries(on)) backend.on(event, fn);
  await open();
  backend.call('update').then((update) => setUI({ update }), quietly);
  early.forEach(take); early = null;
  subscribe(look);
  globalThis.addEventListener?.('online', again);
}

/** News from the engine. */
function take({ ops, seen }) {
  const { news, unknown } = applyPatch(ops, seen);
  if (unknown.length) need(unknown);
  const sent = news.filter(({ op, before, after }) => op.c === 'messages' && after?.folder === 'sent' && ['outbox', 'scheduled'].includes(before?.folder)).length;
  if (sent) { gone += sent; clearTimeout(goneTimer); goneTimer = setTimeout(() => { toast(gone === 1 ? 'Message sent' : `${gone} messages sent`, { icon: 'check', ms: 3000 }); gone = 0; }, 400); }
  // The account that was looked at is gone.
  if (ui.loc.account !== 'all' && !byId('accounts', ui.loc.account)) setUI({ loc: { account: 'all', folder: 'inbox' }, thread: null, reading: false, picked: [] });
}
let gone = 0, goneTimer;

// --- mail that is not loaded ----------------------------------------------------------------------
let wanted = new Set(), fetching = null;
/** Mail that changed and is not here, such as an old message that somebody moved back to the inbox. */
function need(ids) {
  ids.forEach((id) => wanted.add(id));
  fetching ??= wait(200).then(async () => { const list = [...wanted]; wanted = new Set(); fetching = null; await load({ ids: list }); }).catch(quietly);
}
/** Put messages of the engine beside those that are here. Those that are here already stay as they are. */
export function keep(messages) {
  const here = new Set(state.messages.map((m) => m.id)), fresh = messages.filter((m) => !here.has(m.id));
  if (fresh.length) applyPatch(fresh.map((item) => ({ kind: 'add', c: 'messages', item })), 0);
}
async function load(what) { keep((await backend.call('messages', what)).messages); }
const whole = new Set(); // conversations that were completed
/** The earlier messages of a conversation. */
export async function loadThread(thread) {
  if (!backend || !thread || whole.has(thread)) return;
  whole.add(thread);
  await load({ thread }).catch(() => whole.delete(thread));
}
/** A message by its id, from here or from the engine. Null when it is gone. */
export async function findMessage(id) {
  if (!byId('messages', id)) await load({ ids: [id], threads: true }).catch(quietly);
  return byId('messages', id) || null;
}

/** Folders the list at this location is made of: ['account/folder', …]. Empty where older mail cannot be asked for. */
function placesOf(loc) {
  if (loc.category || ['flagged', 'snoozed', 'scheduled', 'outbox'].includes(loc.folder)) return [];
  const owner = folderAccount(state, loc.folder);
  return state.accounts.filter((a) => (loc.account === 'all' || a.id === loc.account) && (!owner || a.id === owner)).map((a) => `${a.id}/${loc.folder}`);
}
/** Where the list stands: { places, busy, end, error }. */
export function olderAt(loc) {
  const places = backend ? placesOf(loc) : [], at = places.map((p) => ui.older[p]);
  return { places, busy: at.includes('busy'), end: at.every((x) => x === 'end'), error: at.find((x) => x?.error)?.error || null };
}
/** Fetch older mail for the list on the screen: from this device first, then from the server. */
export async function loadOlder(loc = ui.loc) {
  const { places, busy } = olderAt(loc);
  if (busy) return;
  await Promise.all(places.filter((p) => ui.older[p] !== 'end').map(async (p) => {
    const put = (v) => setUI({ older: { ...ui.older, [p]: v } }), [account, folder] = [p.slice(0, p.indexOf('/')), p.slice(p.indexOf('/') + 1)];
    put('busy');
    const before = reached.get(p);
    reached.delete(p); // from here on the engine remembers how far it went
    try { const { more } = await backend.call('older', { account, folder, ...(before && { before }) }); put(more ? null : 'end'); } catch (e) { if (before) reached.set(p, before); put({ error: reasonOf(e) }); }
  }));
}

// --- the text of a message --------------------------------------------------------------------------
const loading = new Map(), troubles = new Map(), recent = new Set();
const ROOM = 40e6; // characters of text kept in memory
/** Fetch the text and put it into the message. */
export function loadBody(id) {
  if (!loading.has(id)) loading.set(id, backend.call('body', { id }).then((b) => {
    troubles.delete(id);
    const m = byId('messages', id);
    // A draft may have been written in while its text was on the way.
    if (m) fill('messages', id, { ...b, html: m.html ?? b.html ?? '', inline: [...(m.inline || []), ...(b.inline || []).filter((f) => !m.inline?.some((x) => x.cid === f.cid))] });
    recent.delete(id); recent.add(id); makeRoom();
    return byId('messages', id);
  }, (e) => { troubles.set(id, e); setUI({}); throw e; }).finally(() => loading.delete(id)));
  return loading.get(id);
}
/** Texts that nobody looks at any more are forgotten, oldest first; the engine has them. */
function makeRoom() {
  let size = 0;
  const all = new Map(state.messages.filter((m) => recent.has(m.id)).map((m) => [m.id, m])), busy = new Set(ui.composers.flatMap((c) => [c.draft.id, c.draft.replyTo]));
  for (const id of [...recent].reverse()) {
    const m = all.get(id);
    if (!m) { recent.delete(id); continue; }
    size += (m.html?.length || 0) + (m.text?.length || 0);
    if (size > ROOM && m.thread !== ui.thread && id !== ui.thread && !busy.has(id)) { recent.delete(id); fill('messages', id, { html: undefined, text: undefined }); }
  }
}
/** For the reading pane: fetches the text when it is not here. Returns why it cannot be shown, or null while it is on its way or here. */
export function useBody(m, on = true) {
  const missing = !!backend && on && m.html == null;
  useEffect(() => { if (missing && !troubles.has(m.id)) loadBody(m.id).catch(quietly); }, [m.id, missing, missing && troubles.has(m.id)]);
  return missing ? troubles.get(m.id) || null : null;
}
export function retryBody(id) { troubles.delete(id); setUI({}); return loadBody(id).catch(quietly); }
/** The line is back: texts that could not be fetched are asked for again by whoever shows them. */
function again() { if (troubles.size) { troubles.clear(); setUI({}); } }
/** The message with its text, for answering, editing or printing it. Null when it cannot be had; the person has been told why. */
export async function withBody(m) {
  if (!backend || m.html != null) return m;
  let done = quietly;
  const slow = setTimeout(() => { done = toast('Loading the message', { icon: 'mail', ms: 60000 }); }, 400);
  try { return (await loadBody(m.id)) || null; } catch (e) { toast(reasonOf(e), { icon: 'triangle-alert', ms: 9000 }); return null; } finally { clearTimeout(slow); done(); }
}

// --- checking for mail ---------------------------------------------------------------------------
let checking = null;
export function checkMail({ quiet = false } = {}) {
  return checking ??= (async () => {
    setUI({ syncing: true });
    const r = await ask('sync', {}, { quiet });
    setUI({ syncing: false });
    if (!r || quiet) return;
    const bad = r.ok ? [] : state.accounts.filter((a) => ['signin', 'offline', 'error'].includes(ui.status[a.id]?.state));
    if (r.ok) toast('All mailboxes are up to date', { icon: 'check', ms: 3000 });
    else toast(bad.length === 1 ? `${bad[0].email}: ${ui.status[bad[0].id].text}` : bad.length ? `${bad.length} mailboxes could not be checked` : 'Mail could not be checked', { icon: 'triangle-alert', ms: 9000 });
  })().finally(() => { checking = null; });
}
export const isChecking = () => ui.syncing || Object.values(ui.status).some((s) => s.state === 'syncing');

// --- searching -------------------------------------------------------------------------------------
// While somebody types, the list shows what is loaded; the engine adds what else is on this device, then what the server finds.
let key = '', typing;
const keyNow = () => (ui.view === 'mail' && ui.query.trim() ? JSON.stringify([ui.query.trim(), ui.loc.account]) : '');
function look() {
  const now = keyNow();
  if (now === key) return;
  const was = key;
  key = now; clearTimeout(typing);
  if (!now) { ui.found = null; if (was) backend.call('search', { stop: true }).catch(quietly); return; }
  ui.found = { key: now, ids: new Set(), busy: true, more: false, failed: [] };
  typing = setTimeout(() => page(now), 120);
}
async function page(mine, after) {
  const [query, account] = JSON.parse(mine);
  try {
    const r = await backend.call('search', { query, account, ...(after && { after }) });
    if (key === mine) add(r, r.searching);
  } catch (e) { // cancelled by another search: this one can be taken up again with "more"
    if (key === mine && ui.found) setUI({ found: { ...ui.found, busy: false, ...(e.code === 'cancelled' ? { more: true } : { failed: [{ message: reasonOf(e) }] }) } });
  }
}
function add({ ids, messages, more, failed }, busy) {
  keep(messages);
  setUI({ found: { ...ui.found, ids: new Set([...ui.found.ids, ...ids]), last: ids.at(-1) || ui.found.last, more: !!more, busy: !!busy, failed: failed || [] } });
}
function heard(r) { if (ui.found && key === JSON.stringify([r.query, r.account || 'all'])) add(r, !r.done); }
/** More results of the search on the screen. */
export function moreFound() { if (ui.found?.more && !ui.found.busy) { setUI({ found: { ...ui.found, busy: true } }); page(key, ui.found.last); } }

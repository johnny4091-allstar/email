// The frame in the apps: the line about the mailboxes, Back and Ctrl+W, what survives when the page is thrown away,
// the edges of the phone, and what the shells tell. Nothing in here runs in the preview, except guardDrops().
import { state, ui, setUI, setSettings, byId } from './store.js';
import { folderExists } from './select.js';
import { delivered, findMessage, loadThread } from './live.js';
import { fmtStamp, sameDay } from './lib/dates.js';
import { html, Btn, DialogHead, DRAWER, backButton, layerBack, layersOpen, openDialog } from './lib/ui.js';
import * as act from './actions.js';
import { platform } from './backend.js';
import { updateLine } from './updates.js';
import { endSplash, splashOn } from './lib/splash.js';

const matches = (q) => matchMedia(q).matches;

// --- how the mailboxes are ------------------------------------------------------------------------
let seen = {}, last = {}, checked = 0;
/** Look at ui.status after it changed: keeps the last result of each mailbox, also while it is being checked again, and when that was. */
export function watchStatus(status = ui.status, now = Date.now()) {
  if (status === seen) return;
  for (const [id, s] of Object.entries(status)) {
    if (s === seen[id] || s.state === 'syncing') continue;
    last[id] = s;
    if (s.state === 'idle' && (s.at || seen[id]?.state === 'syncing')) checked = Math.max(checked, s.at || now);
  }
  for (const id of Object.keys(last)) if (!status[id]) delete last[id];
  seen = status;
}
export const lastStates = () => last;
export const checkedText = () => (checked ? `Check for mail. Last checked ${fmtStamp(checked)}` : 'Check for mail');

/** The one thing worth a line above the mail, or null: { key, text, button, does, account, soon }. `soon`: it often passes by itself, so it can wait a moment. */
export function troubleOf({ accounts, states, online = true, engine = true }) {
  if (!accounts.length) return null;
  if (!engine) return { key: 'engine', icon: 'refresh-cw', soon: true, text: 'Your mailboxes are being opened again. What you are writing is kept.' };
  if (!online) return { key: 'offline', icon: 'globe', soon: true, text: 'You are offline. Mail you write goes out later.' };
  const all = (s) => accounts.filter((a) => states[a.id]?.state === s), key = (kind, list) => `${kind} ${list.map((a) => a.id).join()}`;
  const out = all('signin'), bad = all('error'), away = all('offline'), some = [...bad, ...away];
  if (out.length) return { key: key('signin', out), icon: 'key', ...(out.length > 1 ? { text: `${out.length} mailboxes need you to sign in again.`, button: 'Show', does: 'accounts' } : { text: `${out[0].email} needs you to sign in again.`, button: 'Sign in', does: 'signin', account: out[0].id }) };
  if (away.length > 1 && away.length === accounts.length) return { key: 'away', icon: 'globe', soon: true, text: 'None of your mailboxes can be reached. Aerogram keeps trying.', button: 'Try again', does: 'check' };
  if (some.length > 1) return { key: key('trouble', some), icon: 'triangle-alert', soon: !bad.length, text: `${some.length} mailboxes could not be checked.`, button: 'Show', does: 'accounts' };
  if (some.length) return { key: `${key('trouble', some)} ${bad.length ? states[some[0].id].text : ''}`, icon: 'triangle-alert', soon: !bad.length, text: `${some[0].email}: ${states[some[0].id].text || 'This mailbox could not be checked.'}`, button: 'Try again', does: 'check' };
  return null;
}
let closed = null, since = { key: null, at: 0 }, waker;
/** The line to show now: not one that was closed, until something else is the matter, and not one that may be over in a moment. */
export function lineNow({ engine = true } = {}, now = Date.now()) {
  const t = troubleOf({ accounts: state.accounts, states: last, online: navigator.onLine !== false, engine }) || updateLine(ui.update, { android: platform === 'android' });
  if (t?.key !== since.key) since = { key: t?.key ?? null, at: now };
  if (!t || t.key !== closed) closed = null;
  if (!t || (t.key === closed && !t.stay)) return null;
  const left = t.soon ? since.at + 4000 - now : 0;
  if (left > 0) { clearTimeout(waker); waker = setTimeout(() => setUI({}), left + 20); return null; }
  return t;
}
export function closeLine(key) { closed = key; setUI({}); }

// --- Back on the phone, and Ctrl+W ------------------------------------------------------------------
/** An address that is still being typed belongs to the letter: the field takes it when it loses the focus. */
const shutLetter = (c) => { document.activeElement?.blur?.(); act.closeCompose(c.id); };
/** The message being written that is in front. */
const written = () => { const open = ui.composers.filter((c) => c.mode === 'max' || c.mode === 'open'); return open.find((c) => c.mode === 'max') || open.at(-1) || (ui.view === 'mail' && ui.composers.find((c) => c.mode === 'inline' && (c.draft.thread === ui.thread || c.draft.replyTo === ui.thread))); };
const everywhere = () => ({ account: 'all', folder: 'inbox' });
const atHome = () => ui.view === 'mail' && ui.loc.folder === 'inbox' && !ui.loc.category && (ui.loc.account === 'all' || state.accounts.length < 2);
/** What Back does now, the topmost thing first. Null: nothing, the app may be left. */
export function nextBack() {
  if (splashOn()) return endSplash;
  if (layersOpen()) return () => layerBack();
  if (!state?.accounts.length) return null;
  if (ui.drawer && matches(DRAWER)) return () => setUI({ drawer: false });
  const c = written();
  if (c) return () => shutLetter(c);
  if (ui.view === 'mail' && ui.picked.length) return () => setUI({ picked: [] });
  const arrow = backButton(document.querySelector('.stage'));
  if (arrow) return () => arrow.click();
  if (ui.view === 'mail' && ui.query) return () => act.endSearch();
  if (!atHome()) return () => act.goTo(everywhere());
  return null;
}
export function goBack() { const f = nextBack(); if (f) f(); return !!f; }
/** Ctrl+W: closes the dialog, else the message being written, else false: then it is about the window. */
export function closeFront() {
  if (layerBack({ whole: true })) return true;
  const c = written();
  if (c) shutLetter(c);
  return !!c;
}

// --- when the page is thrown away ----------------------------------------------------------------------
const KEPT = ['view', 'loc', 'before', 'thread', 'kept', 'reading', 'query', 'tab', 'filter', 'sort', 'sortDir', 'calDate', 'calMode', 'contactId', 'taskList', 'taskId'];
/** What was open, without anything that was read or written: only where one was, and the ids of the drafts. */
export const snapshot = () => JSON.stringify({ v: 1, ...Object.fromEntries(KEPT.map((k) => [k, ui[k]])), ...(sameDay(ui.calDate, Date.now()) && { calDate: null }), drafts: ui.composers.map((c) => ({ id: c.draft.id, mode: c.mode })) });
const here = (loc) => typeof loc?.folder === 'string' && (loc.account === 'all' || !!byId('accounts', loc.account)) && (loc.folder === 'category' ? !!byId('categories', loc.category) : folderExists(state, loc.folder));
/** Put it back. Whatever is gone by now is left out. Returns a function that opens the drafts: their text may have to be fetched, and the rest need not wait for that. */
export async function restore(text) {
  let was; try { was = JSON.parse(text); } catch { return null; }
  if (was?.v !== 1 || !state.accounts.length) return null;
  const like = (k) => was[k] !== undefined && was[k] !== null && typeof was[k] === typeof ui[k], put = {};
  for (const k of ['view', 'tab', 'filter', 'sort', 'sortDir', 'calDate', 'calMode', 'taskList']) if (like(k)) put[k] = was[k];
  if (byId('contacts', was.contactId)) put.contactId = was.contactId;
  if (byId('tasks', was.taskId)) put.taskId = was.taskId;
  if (here(was.loc)) {
    Object.assign(put, { loc: was.loc, ...(typeof was.query === 'string' && { query: was.query }), ...(here(was.before) && { before: was.before }) });
    if (typeof was.thread === 'string') {
      const there = () => state.messages.some((m) => m.thread === was.thread || m.id === was.thread);
      if (state.settings.conversations) await loadThread(was.thread);
      if (!there()) await findMessage(was.thread);
      if (there()) Object.assign(put, { thread: was.thread, reading: was.reading === true, kept: Array.isArray(was.kept) ? was.kept : null });
    }
  }
  setUI(put);
  return () => reopen(was);
}
async function reopen(was) {
  for (const d of Array.isArray(was.drafts) ? was.drafts.slice(0, 20) : []) {
    const m = await findMessage(d.id);
    if (m?.folder !== 'drafts') continue;
    await act.editDraft(m);
    const c = ui.composers.find((x) => x.draft.id === d.id);
    if (c && ['min', 'max', 'inline'].includes(d.mode)) act.patchComposer(c.id, { mode: d.mode });
  }
}

// --- the shell -------------------------------------------------------------------------------------------
/** Runs `f` once, a moment after the last of many calls. */
export const settle = (f, ms) => { let t; return () => { clearTimeout(t); t = setTimeout(f, ms); }; };

/** Is it light at this point of the screen? What is half see-through over it counts as the frame, which is always night. */
function lightAt(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    const c = getComputedStyle(el).backgroundColor, [r, g, b, a = 1] = (c.replace(/^color\(\S+/, '').match(/[\d.]+/g) || []).map(Number), k = c.startsWith('color(') ? 255 : 1;
    if (r === undefined || a < 0.4) continue;
    return a === 1 && (0.3 * r + 0.59 * g + 0.11 * b) * k > 150;
  }
  return false;
}
/** The phone: the page draws behind the system bars, and tells what lies there. */
function edges(phone) {
  let now = { top: 0, right: 0, bottom: 0, left: 0 }, told = '';
  const tone = (y) => (lightAt(innerWidth / 4, y) ? 'day' : 'night');
  const measure = () => {
    const bars = [now.top ? tone(now.top / 2) : 'night', now.bottom ? tone(innerHeight - now.bottom / 2) : 'night'];
    if (bars.join() !== told) { told = bars.join(); phone.bars(...bars); }
  };
  const first = settle(measure, 60), after = settle(measure, 400), look = () => { first(); after(); }; // once more when a sheet has arrived
  phone.on('insets', (d) => {
    now = { ...now, ...d };
    for (const [k, v] of Object.entries(now)) document.documentElement.style.setProperty(`--inset-${k}`, `${Number(v) || 0}px`);
    look();
  });
  phone.behindBars();
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', look);
  return look;
}

/** Ask for notifications: after the first mailbox works, when nothing else is going on, and only once. */
let asking = false;
async function permission(phone) {
  if (asking || state.settings.askedNotifications || !state.settings.notifications || !Object.values(last).some((s) => s.state === 'idle')) return;
  const free = () => !splashOn() && !layersOpen() && !ui.composers.length && !ui.drawer && document.visibilityState === 'visible';
  if (!free()) return;
  asking = true;
  try {
    if ((await phone.get())?.notifications !== 'ask') return;
    await new Promise((r) => { setTimeout(r, 1500); });
    if (!free()) { asking = false; return; } // busy after all: another time
    setSettings({ askedNotifications: true });
    const yes = await new Promise((done) => openDialog((close) => html`
      <${DialogHead} title="Hear about new mail" onClose=${() => close()} />
      <div class="dbody"><p>Aerogram can show a notification when mail arrives or an event is about to start. Android asks you to allow that.</p></div>
      <footer class="dfoot"><${Btn} onClick=${() => close()}>Not now<//><${Btn} kind="solid" data-autofocus onClick=${() => close(true)}>Allow notifications<//></footer>`, { label: 'Hear about new mail', width: 420, onClose: (v) => done(v === true) }));
    if (yes) await phone.askNotifications();
  } catch { asking = false; }
}

/** What is being written goes to the engine now: the composer saves on this event. */
async function saveAll() { dispatchEvent(new Event('pagehide')); await delivered(); }

/**
 * Join the page to the shell, after the start. `onSearch`: the app was opened to search.
 * Returns a function to call whenever something on the screen changed.
 */
export function joinShell(shell, { onSearch } = {}) {
  let kept = null, could = null;
  const keep = settle(() => { const now = snapshot(); if (now !== kept) { kept = now; shell.keep?.(now); } }, 400);
  const goes = settle(() => { const can = !!nextBack(); if (can !== could) { could = can; shell.canGoBack?.(can); } }, 50);
  shell.onBack?.(() => { const did = goBack(); if (did) goes(); return did; });
  shell.on?.('leaving', async () => { try { await saveAll(); if (snapshot() !== kept) shell.keep?.(kept = snapshot()); } finally { shell.left?.(); } });
  shell.on?.('settings', () => setUI({})); // Preferences ask the shell again when they are drawn
  shell.on?.('search', () => onSearch?.());
  const bars = shell.behindBars ? edges(shell) : null;
  return () => { if (shell.keep) keep(); if (shell.canGoBack) goes(); bars?.(); if (shell.askNotifications) permission(shell); };
}

/** A file dropped beside the composer would open in place of the page. Everybody who wants a drop has said so before the event comes here. */
export function guardDrops() {
  const stray = (e) => { if (e.defaultPrevented) return; const field = e.composedPath()[0]?.closest?.('input, textarea, [contenteditable="true"]'); if (field && !e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'; };
  addEventListener('dragover', stray); addEventListener('drop', stray);
}

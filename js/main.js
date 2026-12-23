// Boot, the shell around every view, and keyboard shortcuts. What only the apps have around the views is in frame.js.
import { html, render } from '../vendor/preact-htm.js';
import { boot, reset, state, ui, setUI, useApp, setToaster, exportState, flush, undo, subscribe } from './store.js';
import { Icon, IconBtn, Avatar, Layers, toast, openMenu, confirmDialog, layersOpen, onLayers, closeAll, useEffect, useRef } from './lib/ui.js';
import { backend, shell, platform } from './backend.js';
import * as live from './live.js';
import { startSky } from './lib/sky.js';
import { onSplashEnd } from './lib/splash.js';
import * as act from './actions.js';
import * as frame from './frame.js';
import { conversations, badge } from './select.js';
import { MailView, SearchBox } from './views/mail.js';
import { ComposeDock } from './views/compose.js';
import { CalendarView, checkReminders } from './views/calendar.js';
import { PeopleView } from './views/people.js';
import { TodoView } from './views/todo.js';
import { openSettings } from './views/settings.js';
import * as accounts from './views/accounts.js';
import { openUpdate, offerUpdate } from './views/update.js';
import { Welcome } from './views/welcome.js';
import { openShortcuts, openPalette, keyAction, appKeys } from './views/keys.js';

const VIEWS = [
  { id: 'mail', label: 'Mail', icon: 'mail', view: MailView },
  { id: 'calendar', label: 'Calendar', icon: 'calendar-days', view: CalendarView },
  { id: 'people', label: 'People', icon: 'users', view: PeopleView },
  { id: 'todo', label: 'To do', icon: 'circle-check', view: TodoView },
];
export const showView = (id) => setUI({ view: id, drawer: false });

async function startAgain() {
  const ok = await confirmDialog({ title: 'Start again with sample mail?', text: 'Your messages, drafts, accounts, rules and settings in this browser are replaced with the sample. This cannot be undone.', ok: 'Start again', danger: true });
  if (ok) { reset((await import('./data/sample.js')).sampleState); toast('Sample mail restored'); }
}
function accountMenu(e) {
  openMenu(e, [
    { heading: 'Accounts' },
    ...state.accounts.map((a) => ({ id: a.id, label: a.email, hint: a.label, dot: a.color, onClick: () => { act.goTo({ account: a.id, folder: 'inbox' }); } })),
    '-',
    { label: 'Add account', icon: 'plus', onClick: () => accounts.openAddAccount() },
    { label: 'Manage accounts', icon: 'settings-2', onClick: () => openSettings('accounts') },
    ...(platform === 'windows' && innerWidth < 520 ? ['-', { label: 'Preferences', icon: 'settings', onClick: () => openSettings() }] : []), // no room for the button beside those of the window
    ...(backend ? [] : ['-', { label: 'Start again with sample mail', icon: 'history', onClick: startAgain }]),
  ], { label: 'Accounts', alignEnd: true });
}

const Mark = () => html`<svg width="32" height="24" viewBox="0 0 32 24" aria-hidden="true"><defs><linearGradient id="mk" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#63f0b4"/><stop offset=".55" stop-color="#4fd3e3"/><stop offset="1" stop-color="#a79bff"/></linearGradient></defs><rect width="32" height="24" rx="5" fill="url(#mk)"/><path d="M5 7.5 16 15l11-7.5" fill="none" stroke="#051826" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
function Sky({ lit }) {
  const still = useRef(), bright = useRef();
  useEffect(() => startSky(still.current, bright.current), []);
  return html`<canvas class="sky" ref=${still} aria-hidden="true"></canvas><canvas class=${lit ? 'sky lit' : 'sky'} ref=${bright} aria-hidden="true"></canvas>`;
}

let engine = true; // false while the mail engine is being started again
function Line() {
  const t = frame.lineNow({ engine });
  if (!t) return null;
  const does = { signin: () => (accounts.openSignInAgain ? accounts.openSignInAgain(t.account) : openSettings('accounts')), accounts: () => openSettings('accounts'), check: () => act.sync(), update: openUpdate };
  return html`<div class="statusline" role="status"><${Icon} n=${t.icon} /><button type="button" class="clip" title=${t.text} onClick=${(e) => { if (e.currentTarget.scrollWidth > e.currentTarget.clientWidth) toast(t.text, { icon: t.icon, ms: 9000 }); }}>${t.text}</button>${t.button && html`<button type="button" class="do" onClick=${does[t.does]}>${t.button}</button>`}${!t.stay && html`<${IconBtn} n="x" size=${16} label="Hide this line" onClick=${() => frame.closeLine(t.key)} />`}</div>`;
}

function App() {
  const { ui, state } = useApp(), busy = backend ? live.isChecking() : ui.syncing;
  const View = (VIEWS.find((v) => v.id === ui.view) || VIEWS[0]).view;
  const unread = badge(state, { account: 'all', folder: 'inbox' });
  useEffect(() => {
    const look = state.settings.look;
    if (look === 'system') delete document.documentElement.dataset.look; else document.documentElement.dataset.look = look;
    shell?.shell?.look?.(look);
    if (backend) try { localStorage.setItem('aerogram-look', look); } catch { /* then the next start begins in the dark look */ }
  }, [state.settings.look]);
  useEffect(() => { document.title = unread ? `Aerogram mail (${unread})` : 'Aerogram mail'; }, [unread]);
  // The address follows the view, whichever part of the app changed it.
  useEffect(() => { if (location.hash.slice(1) !== ui.view && (location.hash || ui.view !== 'mail')) location.hash = ui.view; }, [ui.view]);
  if (!state.accounts.length) return html`<${Sky} lit=${busy} /><div class="app none"><${Welcome} /></div><${Layers} />`;
  const nav = matchMedia('(max-width: 1079px)').matches ? { drawer: !ui.drawer } : null;
  return html`<${Sky} lit=${busy} /><div class="app" data-view=${ui.view}>
    <header class="bar">
      <${IconBtn} n="menu" label="Show or hide folders" onClick=${() => (nav ? setUI(nav) : act.toggleSide())} />
      <div class="brand"><${Mark} /><b>Aerogram</b></div>
      <div class="find"><${SearchBox} /></div>
      <div class="tools">
        <${IconBtn} n="refresh-cw" label="Check for mail" title=${backend ? `${frame.checkedText()} (${platform === 'windows' ? 'F5' : 'F9'})` : undefined} kbd="F9" cls=${busy && 'spin'} onClick=${() => act.sync()} />
        <${IconBtn} n="settings" cls="prefs" label="Preferences" onClick=${() => openSettings()} />
        <button type="button" class="me" aria-label="Accounts" title="Accounts" onClick=${accountMenu}><${Avatar} person=${{ name: state.accounts[0].name, email: state.accounts[0].email, color: '#63f0b4' }} size=${32} /></button>
      </div>
    </header>
    ${backend && html`<${Line} />`}
    <nav class="rail" aria-label="Sections">
      ${VIEWS.map((v) => html`<button type="button" key=${v.id} class=${ui.view === v.id ? 'on' : ''} aria-current=${ui.view === v.id ? 'page' : undefined} title=${v.label} onClick=${() => showView(v.id)}><${Icon} n=${v.icon} size=${22} /><span>${v.label}</span></button>`)}
      <div class="gap"></div>
      <button type="button" class="wide" title="Commands (Ctrl K)" onClick=${() => openPalette()}><${Icon} n="command" size=${20} /><span>Commands</span></button>
      <button type="button" class="wide" title="Keyboard shortcuts (?)" onClick=${() => openShortcuts()}><${Icon} n="keyboard" size=${20} /><span>Shortcuts</span></button>
    </nav>
    <main class="stage"><${View} /></main>
    <${ComposeDock} />
  </div><${Layers} />`;
}

// --- start --------------------------------------------------------------------------------------
const names = VIEWS.map((v) => v.id), phone = () => matchMedia('(max-width: 639px)').matches;
const route = () => { const h = location.hash.slice(1); if (names.includes(h) && h !== ui.view) setUI({ view: h }); };
function draw() {
  // Open the first conversation so a wide window starts with something to read. In the apps it stays unread until the person chooses it.
  if (!backend && !phone() && state.settings.readingPane !== 'off') { const first = conversations(state, ui)[0]; if (first) { act.openThread(first.id); setUI({ view: names.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'mail' }); } }
  const root = document.getElementById('app');
  root.textContent = '';
  render(html`<${App} />`, root);
}
const undoLast = () => { const l = undo(); toast(l ? `Undone: ${l}` : 'Nothing to undo', { ms: 2500 }); };
function listen() {
  addEventListener('hashchange', route);
  addEventListener('keydown', (e) => { if (!layersOpen() && state.accounts.length) keyAction(e, { showView, openSettings, undo: undoLast }); });
}
/** The preview: sample mail, kept in this browser. */
async function preview() {
  const { sampleState, sampleArrivals } = await import('./data/sample.js');
  const start = (carried) => {
    boot(sampleState, carried);
    setToaster(toast);
    act.setArrivals(sampleArrivals);
    route();
    try { draw(); } catch (error) {
      // Data that cannot be drawn would leave an empty page on every visit, so begin again.
      console.error(error);
      reset(sampleState);
      const old = document.getElementById('app');
      old.replaceWith(old.cloneNode(false));
      draw();
      toast('The saved copy could not be read, so this is the sample mail again', { icon: 'triangle-alert', ms: 12000 });
    }
    listen();
    addEventListener('pagehide', flush);
    frame.guardDrops();
    setInterval(() => { act.tick(); checkReminders(); }, 5000);
    setTimeout(() => act.sync({ quiet: true }), 45000);
    // List drawn from data: hand every message to a Markdown export of the page.
    addEventListener('claude:export', (e) => e.detail?.setRows?.('#list', state.messages.map((m) => ({ From: m.from.name, Subject: m.subject, Folder: m.folder, Date: new Date(m.date).toLocaleString(), Unread: m.unread ? 'yes' : 'no' }))));
  };
  const hot = window.claude?.hot;
  hot?.snapshot?.(() => exportState());
  if (hot?.ready) hot.ready(start); else start(hot?.data);
}
/** A notification was pressed: what is on top makes room, unless somebody has typed something there. */
function clear() {
  if (![...document.querySelectorAll('.dialog, .pop')].some((d) => [...d.querySelectorAll('input:not([type="checkbox"], [type="radio"]), textarea')].some((f) => f.value))) closeAll();
  if (phone()) setUI({ composers: ui.composers.map((c) => (['open', 'max'].includes(c.mode) ? { ...c, mode: 'min' } : c)) });
}
const person = (p) => (typeof p === 'string' ? { name: '', email: p } : p);
let letter = null; // somebody wants to write before there is a mailbox to write from
function write(what) {
  if (!state.accounts.length) { if (!letter) toast('Add an account first. Your message opens after that.'); letter = what; return; }
  letter = null;
  const { to = [], cc = [], bcc = [], subject = '', body = '', attachments = [] } = what;
  act.openCompose({ to: to.map(person), cc: cc.map(person), bcc: bcc.map(person), subject, attachments, ...(body && { body: act.textHtml(body) }) });
}
const soon = (p, ms) => Promise.race([p, new Promise((r) => { setTimeout(r, ms, null); })]);
/** The Windows and Android apps: real accounts, kept by the engine. */
async function app() {
  setToaster(toast);
  frame.guardDrops();
  const os = shell.shell || {};
  let begun; // links, notifications and shared files may be faster than the mailbox
  const started = new Promise((r) => { begun = r; }), after = (fn) => (data) => { started.then(() => fn(data || {})); };
  let drafts = null;
  try {
    const kept = soon(os.kept?.(), 1500);
    await live.start({
      open: after(({ message, event, start }) => { clear(); if (message) act.revealMessage(message); else if (event) setUI({ view: 'calendar', eventId: event, ...(start && { calDate: start }) }); }),
      compose: after(write),
      engine: (what) => { engine = what === 'back'; setUI({}); if (engine) live.resume().catch((e) => { console.error(e); toast(`Your mailboxes could not be opened again. ${live.reasonOf(e)}`, { icon: 'triangle-alert', ms: 12000 }); }); },
    });
    frame.watchStatus();
    const was = await kept;
    if (was) drafts = await frame.restore(was);
  } catch (error) {
    console.error(error);
    const root = document.getElementById('app');
    root.innerHTML = '<div class="boot"><p></p><button type="button" class="btn line"><span>Try again</span></button></div>';
    root.querySelector('p').textContent = `Your mailboxes could not be opened. ${live.reasonOf(error)}`;
    root.querySelector('button').onclick = () => { location.reload(); };
    return;
  }
  route(); frame.watchStatus(); draw(); listen(); // a mailbox may have reported trouble while drafts were put back
  addEventListener('keydown', (e) => appKeys(e, { closeFront: frame.closeFront, closeWindow: os.close }), true);
  const changed = frame.joinShell(os, { onSearch: () => { clear(); setUI({ view: 'mail', reading: false, drawer: false }); setTimeout(() => document.getElementById('search')?.focus(), 80); } });
  os.on?.('zoom', (z) => toast(`Size: ${Math.round(z * 100)}%`, { ms: 1800 }));
  let settled = false; // a new version is offered when the mail is on the screen, not before
  const look = () => { frame.watchStatus(); changed(); if (letter && state.accounts.length && !layersOpen()) write(letter); else if (settled) offerUpdate(); };
  setTimeout(() => { settled = true; look(); }, 2500);
  subscribe(look); onLayers(look); onSplashEnd(look); look();
  begun(); // after what was open before: a notification that was pressed counts more
  addEventListener('online', () => setUI({})); addEventListener('offline', () => setUI({}));
  setInterval(() => setUI({}), 60000); // times such as "5 minutes ago", and snoozed mail that is due
  drafts?.().catch((e) => console.error(e));
}
if (backend) app(); else preview();

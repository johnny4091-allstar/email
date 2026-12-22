// Boot, the shell around every view, and keyboard shortcuts.
import { html, render } from '../vendor/preact-htm.js';
import { boot, reset, state, ui, setUI, useApp, setToaster, exportState, flush, undo } from './store.js';
import { Icon, IconBtn, Avatar, Layers, toast, openMenu, confirmDialog, layersOpen, useEffect, useRef } from './lib/ui.js';
import { sampleState, sampleArrivals } from './data/sample.js';
import { startSky } from './lib/sky.js';
import * as act from './actions.js';
import { conversations, badge } from './select.js';
import { MailView, SearchBox } from './views/mail.js';
import { ComposeDock } from './views/compose.js';
import { CalendarView, checkReminders } from './views/calendar.js';
import { PeopleView } from './views/people.js';
import { TodoView } from './views/todo.js';
import { openSettings } from './views/settings.js';
import { openAddAccount } from './views/accounts.js';
import { openShortcuts, openPalette, keyAction } from './views/keys.js';

const VIEWS = [
  { id: 'mail', label: 'Mail', icon: 'mail', view: MailView },
  { id: 'calendar', label: 'Calendar', icon: 'calendar-days', view: CalendarView },
  { id: 'people', label: 'People', icon: 'users', view: PeopleView },
  { id: 'todo', label: 'To do', icon: 'circle-check', view: TodoView },
];
export const showView = (id) => setUI({ view: id, drawer: false });

async function startAgain() {
  const ok = await confirmDialog({ title: 'Start again with sample mail?', text: 'Your messages, drafts, accounts, rules and settings in this browser are replaced with the sample. This cannot be undone.', ok: 'Start again', danger: true });
  if (ok) { reset(sampleState); toast('Sample mail restored'); }
}
function accountMenu(e) {
  openMenu(e, [
    { heading: 'Accounts' },
    ...state.accounts.map((a) => ({ id: a.id, label: a.email, hint: a.label, dot: a.color, onClick: () => { act.goTo({ account: a.id, folder: 'inbox' }); } })),
    '-',
    { label: 'Add account', icon: 'plus', onClick: () => openAddAccount() },
    { label: 'Manage accounts', icon: 'settings-2', onClick: () => openSettings('accounts') },
    '-',
    { label: 'Start again with sample mail', icon: 'history', onClick: startAgain },
  ], { label: 'Accounts', alignEnd: true });
}

const Mark = () => html`<svg width="32" height="24" viewBox="0 0 32 24" aria-hidden="true"><defs><linearGradient id="mk" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#63f0b4"/><stop offset=".55" stop-color="#4fd3e3"/><stop offset="1" stop-color="#a79bff"/></linearGradient></defs><rect width="32" height="24" rx="5" fill="url(#mk)"/><path d="M5 7.5 16 15l11-7.5" fill="none" stroke="#051826" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
function Sky({ lit }) {
  const still = useRef(), bright = useRef();
  useEffect(() => startSky(still.current, bright.current), []);
  return html`<canvas class="sky" ref=${still} aria-hidden="true"></canvas><canvas class=${lit ? 'sky lit' : 'sky'} ref=${bright} aria-hidden="true"></canvas>`;
}

function App() {
  const { ui, state } = useApp();
  const View = (VIEWS.find((v) => v.id === ui.view) || VIEWS[0]).view;
  const unread = badge(state, { account: 'all', folder: 'inbox' });
  useEffect(() => {
    const look = state.settings.look;
    if (look === 'system') delete document.documentElement.dataset.look; else document.documentElement.dataset.look = look;
  }, [state.settings.look]);
  useEffect(() => { document.title = unread ? `Aerogram mail (${unread})` : 'Aerogram mail'; }, [unread]);
  // The address follows the view, whichever part of the app changed it.
  useEffect(() => { if (location.hash.slice(1) !== ui.view && (location.hash || ui.view !== 'mail')) location.hash = ui.view; }, [ui.view]);
  const nav = matchMedia('(max-width: 1079px)').matches ? { drawer: !ui.drawer } : null;
  return html`<${Sky} lit=${ui.syncing} /><div class="app" data-view=${ui.view}>
    <header class="bar">
      <${IconBtn} n="menu" label="Show or hide folders" onClick=${() => (nav ? setUI(nav) : act.toggleSide())} />
      <div class="brand"><${Mark} /><b>Aerogram</b></div>
      <div class="find"><${SearchBox} /></div>
      <div class="tools">
        <${IconBtn} n="refresh-cw" label="Check for mail" kbd="F9" cls=${ui.syncing && 'spin'} onClick=${() => act.sync()} />
        <${IconBtn} n="settings" label="Preferences" onClick=${() => openSettings()} />
        <button type="button" class="me" aria-label="Accounts" title="Accounts" onClick=${accountMenu}><${Avatar} person=${{ name: state.accounts[0].name, email: state.accounts[0].email, color: '#63f0b4' }} size=${32} /></button>
      </div>
    </header>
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
{
  const names = VIEWS.map((v) => v.id);
  const route = () => { const h = location.hash.slice(1); if (names.includes(h) && h !== ui.view) setUI({ view: h }); };
  const draw = () => {
    // Open the first conversation so a wide window starts with something to read.
    if (!matchMedia('(max-width: 639px)').matches && state.settings.readingPane !== 'off') { const first = conversations(state, ui)[0]; if (first) { act.openThread(first.id); setUI({ view: names.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'mail' }); } }
    const root = document.getElementById('app');
    root.textContent = '';
    render(html`<${App} />`, root);
  };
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
    addEventListener('hashchange', route);
    addEventListener('keydown', (e) => { if (!layersOpen()) keyAction(e, { showView, openSettings, undo: () => { const l = undo(); toast(l ? `Undone: ${l}` : 'Nothing to undo', { ms: 2500 }); } }); });
    addEventListener('pagehide', flush);
    setInterval(() => { act.tick(); checkReminders(); }, 5000);
    setTimeout(() => act.sync({ quiet: true }), 45000);
    // List drawn from data: hand every message to a Markdown export of the page.
    addEventListener('claude:export', (e) => e.detail?.setRows?.('#list', state.messages.map((m) => ({ From: m.from.name, Subject: m.subject, Folder: m.folder, Date: new Date(m.date).toLocaleString(), Unread: m.unread ? 'yes' : 'no' }))));
  };
  const hot = window.claude?.hot;
  hot?.snapshot?.(() => exportState());
  if (hot?.ready) hot.ready(start); else start(hot?.data);
}

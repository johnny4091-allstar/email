// The admin page: the frame around it, and which section is shown.
import { render } from '../vendor/preact-htm.js';
import { app, changed, get, post, readRoute, useApp } from './api.js';
import { html, Btn, Icon, Layers, Mark, useEffect, useRef } from './ui.js';
import { running, upload } from './upload.js';
import { Join, Lost, SignIn, Second, Setup } from './views/enter.js';
import { Overview } from './views/overview.js';
import { Releases, NewRelease } from './views/releases.js';
import { Release } from './views/release.js';
import { People } from './views/people.js';
import { Activity } from './views/activity.js';
import { Settings } from './views/settings.js';

const SECTIONS = [
  { id: 'overview', name: 'Overview', icon: 'layout-dashboard', view: Overview },
  { id: 'releases', name: 'Releases', icon: 'package', view: Releases },
  { id: 'people', name: 'People', icon: 'users', view: People, owner: true },
  { id: 'activity', name: 'Activity', icon: 'history', view: Activity },
  { id: 'settings', name: 'Settings', icon: 'settings', view: Settings },
];

function Frame() {
  const { state, route } = useApp(), stage = useRef(), [name, id] = route, me = state.me;
  const at = SECTIONS.find((s) => s.id === name && (!s.owner || me.role === 'owner')) || (name === 'new' ? { id: 'releases', view: NewRelease } : SECTIONS[0]);
  const View = at.id === 'releases' && id ? Release : at.view, first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    stage.current.scrollTop = 0; stage.current.querySelector('h1')?.focus();
  }, [name, id]);
  const out = async () => { await post('/signout').catch(() => {}); app.state = null; await get('/state'); };
  return html`<div class="shell">
    <header class="bar frame"><a class="brand" href="#/overview"><${Mark} /><b>Aerogram updates</b></a>
      ${running() && name !== 'new' && html`<a class="going" href="#/new"><${Icon} n="upload" size=${16} />${upload.state === 'sending' ? html`<i>Uploading</i>${upload.version}, ${Math.round(upload.got / upload.size * 100)}%` : html`<i>Checking</i>${upload.version}`}</a>`}
      <span class="who"><span>${me.name}</span><${Btn} icon="log-out" kind="bare" onClick=${out}>Sign out<//></span></header>
    <nav class="side frame" aria-label="Sections">${SECTIONS.filter((s) => !s.owner || me.role === 'owner').map((s) => html`<a key=${s.id} href=${`#/${s.id}`} aria-current=${s.id === at.id ? 'page' : undefined}><${Icon} n=${s.icon} size=${20} /><span>${s.name}</span></a>`)}</nav>
    <main class="stage" ref=${stage}><${View} key=${`${name}/${id || ''}`} id=${id} /></main></div>`;
}

function Page() {
  const { state, lost, link } = useApp();
  if (lost) return html`<${Lost} error=${lost} again=${load} />`;
  if (!state) return null;
  if (link) return html`<${Join} link=${link} />`;
  if (state.setup) return html`<${Setup} />`;
  if (!state.me) return html`<${SignIn} />`;
  if (!state.me.second && (state.demanded || app.offer)) return html`<${Second} />`;
  return html`<${Frame} />`;
}
async function load() {
  try { await get('/state'); app.lost = null; } catch (error) { app.lost = error; }
  changed();
}
function where() {
  const join = /^#join=([\w-]+)$/.exec(location.hash);
  if (join) { app.link = join[1]; history.replaceState(null, '', '#/overview'); } // the link does not stay in the address or the history
  readRoute(); changed();
}
addEventListener('hashchange', where);
where();
render(html`<${Page} /><${Layers} />`, document.getElementById('app'));
load();

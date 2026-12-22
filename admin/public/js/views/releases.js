// All versions, and the first half of the way to a new one: choosing the folder.
import { app, go, useApp, useLoad } from '../api.js';
import { html, Btn, Choice, Empty, Field, Head, Icon, onDate, Password, Trouble, useEffect, useRef, useState, Waiting } from '../ui.js';
import { CHANNELS, PLATFORMS, reach, size } from '../said.js';
import { cancel, findReleases, running, start, startElsewhere, upload } from '../upload.js';
import { Meter, State } from './overview.js';

export function Releases() {
  const load = useLoad('/releases'), [only, show] = useState('all');
  if (!load.data) return html`<${Head} title="Releases" /><${Waiting} load=${load} />`;
  const all = load.data.releases, list = all.filter((r) => only === 'all' || r.platform === only);
  if (!all.length) return html`<${Head} title="Releases" /><${Empty} icon="package-open" title="No versions yet"><p>Choose the folder tools/release.mjs made. The server checks it, then you decide who gets it first.</p><${Btn} kind="send" icon="upload" href="#/new">Bring out a version<//><//>`;
  return html`<${Head} title="Releases"><${Btn} kind="send" icon="upload" href="#/new">Bring out a version<//><//>
    <div class="filter"><${Choice} name="only" label="System" value=${only} onChange=${show} options=${[{ v: 'all', label: 'All' }, ...Object.entries(PLATFORMS).map(([v, label]) => ({ v, label }))]} /></div>
    <table class="list releases"><thead><tr><th>Version</th><th>For</th><th>State</th><th>Who gets it</th><th>Out since</th></tr></thead>
      <tbody>${list.map((r) => html`<tr key=${r.id}><td class="what"><a href=${`#/releases/${r.id}`}><b class="num">${r.version}</b> ${PLATFORMS[r.platform]}</a></td><td class="for">${r.state === 'draft' ? '' : CHANNELS[r.channel]}</td><td class="st"><${State} r=${r} /></td>
        <td class="far">${r.state === 'live' && !r.replaced || r.state === 'paused' ? html`<${Meter} r=${r} /><span class="num">${reach(r.percent)}</span>` : ''}</td><td class="since num">${r.out ? onDate(r.out) : ''}</td></tr>`)}</tbody></table>
    ${!list.length && html`<p class="pad mute">No version for ${PLATFORMS[only]} yet.</p>`}`;
}

/** The four steps, so that a person sees from the start what comes. */
export const Steps = ({ at, to = at, children }) => html`<ol class="path new">${['Choose the folder', 'What the server checked', 'What is new', 'Who gets it first'].map((title, i) => html`<li key=${i} class=${i < at ? 'done' : i <= to ? 'now' : 'later'} aria-current=${i === at ? 'step' : undefined}><span class="n">${i < at ? html`<${Icon} n="check" size=${16} />` : i + 1}</span><div><h2>${title}${i < at && html`<span class="sr">, done</span>`}</h2>${children[i]}</div></li>`)}</ol>`;

/** Files that were dropped, with their place in the folder. */
async function dropped(items) {
  const out = [], walk = async (entry, path) => {
    if (entry.isFile) out.push({ path: path + entry.name, file: await new Promise((ok, no) => { entry.file(ok, no); }) });
    else { const reader = entry.createReader(); for (;;) { const some = await new Promise((ok, no) => { reader.readEntries(ok, no); }); if (!some.length) break; for (const e of some) await walk(e, `${path}${entry.name}/`); } }
  };
  for (const entry of [...items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean)) await walk(entry, '');
  return out;
}

export function NewRelease() {
  useApp();
  const folder = useRef(), files = useRef(), [error, fail] = useState(null), [many, choose] = useState(null), [over, hover] = useState(false), [far, setFar] = useState(false), [found, setFound] = useState(null);
  useEffect(() => { if (upload.state === 'done') { const id = upload.release; upload.state = 'none'; go(`releases/${id}`); } });
  useEffect(() => () => { if (upload.state === 'failed') cancel(); }, []); // what was refused does not wait here for the next visit
  const take = async (list) => {
    fail(null); choose(null);
    try {
      const all = await findReleases(list);
      if (far) setFound(all[0]); else if (all.length > 1) choose(all); else start(all[0]);
    } catch (e) { fail(e); }
  };
  const picked = (e) => { const list = [...e.target.files].map((f) => ({ path: f.webkitRelativePath || f.name, file: f })); e.target.value = ''; if (list.length) take(list); };
  const drop = async (e) => { e.preventDefault(); hover(false); const list = await dropped(e.dataTransfer.items); if (list.length) take(list); };
  const sendFar = (e) => { e.preventDefault(); const form = new FormData(e.target); startElsewhere(found, form.get('url').trim(), form.get('password')); };
  const pct = upload.size ? Math.round(upload.got / upload.size * 100) : 0;

  const first = running() ? html`<div class="moving"><p><b>${upload.name}</b></p>
      <progress max="100" value=${upload.state === 'checking' ? undefined : pct} aria-label=${upload.state === 'reading' ? 'Reading the file' : 'Uploading'}></progress>
      <p class="num" role="status">${upload.state === 'checking' ? 'All of it is there. The server checks it.' : upload.waiting ? html`<strong>The connection broke off.</strong> It goes on by itself from ${size(upload.got)}.` : `${upload.state === 'reading' ? 'The server reads it once: ' : ''}${size(upload.got)} of ${size(upload.size || 0)}`}</p>
      <div class="acts"><${Btn} onClick=${cancel}>Cancel<//></div></div>`
    : html`${upload.state === 'failed' && html`<${Trouble} error=${upload.error}>${upload.error.more?.release && html`<${Btn} href=${`#/releases/${upload.error.more.release}`} onClick=${cancel}>Open that version<//>`}${upload.again && /offline|undefined|full/.test(String(upload.error.code)) && html`<${Btn} icon="refresh-cw" onClick=${upload.again}>Go on<//>`}<//>`}<${Trouble} error=${error} />
      ${many ? html`<p>There are ${many.length} releases in this folder. Which one?</p><div class="acts">${many.map((m) => html`<${Btn} key=${m.name} onClick=${() => { choose(null); start(m); }}>${m.version} for ${PLATFORMS[m.platform] || m.platform}<//>`)}</div>`
      : far ? html`<form class="stack" onSubmit=${sendFar}><p class="mute">For a file that already lies on another website, for example a GitHub release. The server reads it, compares it with what you signed, and looks again every day. The apps then load it from there.</p>
          <div class="acts"><${Btn} icon="file" onClick=${() => files.current.click()}>${found ? 'Another release.json' : 'Choose release.json'}<//>${found && html`<span>${found.version} for ${PLATFORMS[found.platform]}</span>`}</div>
          <${Field} id="url" label="Address of the file" type="url" placeholder="https://" required pattern="https://.+" defaultValue=${upload.url || ''} />
          <${Password} id="password" label="Your password" hint="Asked because people who download it by hand trust that website." autocomplete="current-password" required />
          <div class="acts"><${Btn} kind="solid" type="submit" disabled=${!found}>Read and compare<//><${Btn} kind="quiet" onClick=${() => setFar(false)}>Upload the file instead<//></div></form>`
      : html`<div class=${`drop ${over ? 'over' : ''}`} onDragOver=${(e) => { e.preventDefault(); hover(true); }} onDragLeave=${() => hover(false)} onDrop=${drop}><${Icon} n="folder-up" size=${36} />
          <p>The folder tools/release.mjs made. It holds the program and release.json.</p>
          <div class="acts"><${Btn} kind="solid" icon="folder-open" onClick=${() => folder.current.click()}>Choose the folder<//><${Btn} onClick=${() => files.current.click()}>Choose the two files<//></div>
          <small class="wide">Or drop the folder here.</small></div>
        ${app.state.me.role === 'owner' && html`<button type="button" class="btn quiet" onClick=${() => { setFar(true); setFound(null); fail(null); }}>The file already lies on another website</button>`}`}
    <input ref=${folder} type="file" webkitdirectory hidden onChange=${picked} aria-label="Folder of the release" /><input ref=${files} type="file" multiple hidden onChange=${picked} aria-label="Files of the release" />`;
  return html`<${Head} title="Bring out a version" back=${{ to: '#/releases', label: 'Releases' }} />
    <div class="pad"><${Steps} at=${0}>${[first, html`<p class="mute">Signature, size, version and system, before anybody gets it.</p>`, html`<p class="mute">A few lines people read before they update.</p>`, html`<p class="mute">Start with a few devices and raise it when all is well.</p>`]}<//></div>`;
}

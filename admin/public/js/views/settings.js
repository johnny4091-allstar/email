// Your own account and look; for owners the signing keys and the second step for all.
import { app, get, post, useLoad } from '../api.js';
import { html, Btn, Choice, copy, Field, Head, Icon, onDate, openDialog, Password, step, Switch, toast, useState, Waiting } from '../ui.js';
import { Codes, SetUpSecond } from './enter.js';
import { size } from '../said.js';

const WHY = 'Asked again because the keys decide which programs people can be given.';
const PROXY = {
  missing: 'The header named in AEROGRAM_ADMIN_PROXY is not there. The server sees all visitors as one.',
  unset: 'A proxy stands in front of the server, but AEROGRAM_ADMIN_PROXY is not set. The server sees all visitors as one.',
  one: 'Nearly all devices come from one address. If that is a proxy, AEROGRAM_ADMIN_PROXY is not right yet.',
};

const Row = ({ title, text, children, id }) => html`<div class="row"><div>${id ? html`<label for=${id}>${title}</label>` : html`<b>${title}</b>`}${text && html`<small>${text}</small>`}</div>${children}</div>`;

function Look() {
  const [look, set] = useState(() => { try { return localStorage.getItem('look') || 'dark'; } catch { return 'dark'; } });
  const pick = (v) => { set(v); try { localStorage.setItem('look', v); } catch { /* only for this visit then */ } if (v === 'auto') delete document.documentElement.dataset.look; else document.documentElement.dataset.look = v; };
  return html`<${Choice} name="look" label="Look" value=${look} onChange=${pick} options=${[{ v: 'dark', label: 'Dark' }, { v: 'light', label: 'Light' }, { v: 'auto', label: 'Like the system' }]} />`;
}

function You({ me, demanded }) {
  const name = async () => { if (await step({ title: 'Your name', ok: 'Save', text: html`<${Field} id="name" label="Name" defaultValue=${me.name} required />`, run: (v) => post('/me/name', v) })) { await get('/state'); toast('Saved.'); } };
  const password = async () => { if (await step({ title: 'A new password', ok: 'Save', run: (v) => post('/me/password', v), text: html`<p>You stay signed in here and are signed out everywhere else.</p><${Password} id="password" label="Password until now" autocomplete="current-password" required data-first /><${Password} id="next" label="New password" hint="At least 12 characters. Four or five unrelated words work well." autocomplete="new-password" minlength="12" required />` })) toast('The new password counts from now on.'); };
  const turnOn = async () => {
    let password = '';
    if ((me.second || !app.state.fresh) && !await step({ title: me.second ? 'Another phone' : 'Turn on the second step', text: me.second && 'The codes of the old phone and the old recovery codes stop working as soon as the new one is set up.', ok: 'Continue', password: true, why: 'So that nobody else does it on a computer you left open.', run: async (v) => { await post('/me/second/start', v); password = v.password; } })) return;
    openDialog((close) => html`<${SetUpSecond} password=${password} done=${async () => { await get('/state'); close(); toast(me.second ? 'The new phone counts from now on.' : 'The second step is on.'); }} more=${html`<${Btn} kind="quiet" onClick=${() => close()}>Cancel<//>`} />`, { title: 'Protect it with your phone' });
  };
  const turnOff = async () => { if (await step({ title: 'Turn off the second step?', ok: 'Turn off', kind: 'danger', password: true, why: 'So that nobody else does it on a computer you left open.', text: 'After this your password alone is enough.', run: (v) => post('/me/second/off', v) })) { await get('/state'); toast('The second step is off.'); } };
  const codes = async () => { const box = await step({ title: 'New recovery codes', ok: 'Make new ones', password: true, why: 'So that nobody else does it on a computer you left open.', text: 'The old ones stop working.', run: (v) => post('/me/codes', v) }); if (box) openDialog((close) => html`<${Codes} codes=${box.codes} done=${async () => { await get('/state'); close(); }} />`, { title: 'Your recovery codes' }); };
  const others = async () => { await post('/me/others'); toast('You are signed out everywhere else.'); };
  return html`<section><h2>You</h2>
    <${Row} title=${me.name} text=${me.email}><${Btn} onClick=${name}>Change the name<//><//>
    <${Row} title="Password"><${Btn} onClick=${password}>Change<//><//>
    <${Row} title="Second step" text=${me.second ? `On. ${me.codes} of 10 recovery codes left.` : 'Off. With it, a code from your phone is needed too.'}>${me.second ? html`<span class="set"><${Btn} onClick=${turnOn}>New phone<//><${Btn} onClick=${codes}>New codes<//>${!demanded && html`<${Btn} onClick=${turnOff}>Turn off<//>`}</span>` : html`<${Btn} kind="solid" icon="smartphone" onClick=${turnOn}>Turn on<//>`}<//>
    <${Row} title="Signed in somewhere else?"><${Btn} onClick=${others}>Sign out everywhere else<//><//>
    <${Row} title="Look"><${Look} /><//></section>`;
}

export function Settings() {
  const load = useLoad('/settings'), { me } = app.state, owner = me.role === 'owner';
  if (!load.data) return html`<${Head} title="Settings" /><${Waiting} load=${load} />`;
  const { url, keys, demanded, space, you, proxy } = load.data, reload = async (text) => { load.reload(); await get('/state'); toast(text); };
  const addKey = async () => { if (await step({ title: 'Add a public key', ok: 'Add', password: true, why: WHY, run: (v) => post('/settings/keys', v), text: html`<p>tools/release.mjs shows it when it makes your key, and keeps it in config/updates.json. It is not secret. The private key must never be entered anywhere.</p>
    <${Field} id="key" label="Public key" hint="A line of 44 letters and digits. The whole text of config/updates.json works too."><textarea id="key" name="key" rows="3" required data-first spellcheck="false"></textarea><//><${Field} id="name" label="A name for it" placeholder="Main key" />` })) reload('The key is added.'); };
  const dropKey = async (k) => { if (await step({ title: `Remove “${k.name}”?`, ok: 'Remove', kind: 'danger', password: true, why: WHY, text: 'The server takes no new versions signed with it, and none that waits here can be brought out. What is already out stays out: the apps know their keys themselves.', run: (v) => post(`/settings/keys/${k.id}/remove`, v) })) reload('The key is removed.'); };
  const demand = async (on) => { if (await step({ title: on ? 'A second step for everybody?' : 'Leave the second step to each person?', ok: on ? 'Ask for it' : 'Save', password: true, why: 'Asked again before anything about people changes.', text: on ? 'Who has none sets it up at the next click and cannot do anything else before.' : 'Everybody can then turn their own off.', run: (v) => post('/settings/second', { ...v, on }) })) reload('Saved.'); };
  const config = JSON.stringify({ url, keys: keys.map((k) => k.raw), page: url }, null, 2);
  return html`<${Head} title="Settings" /><div class="pad settings">
    <${You} me=${me} demanded=${demanded} />
    <section><h2>Signing keys</h2><p class="mute">The server takes only versions signed with one of these. The apps check the signature again themselves.</p>
      ${keys.map((k) => html`<${Row} key=${k.id} title=${k.name} text=${`${k.raw.slice(0, 8)}…, added on ${onDate(k.added)} by ${k.by}. Its id begins with ${k.id.slice(0, 8)}.`}>${owner && html`<${Btn} onClick=${() => dropKey(k)}>Remove<//>`}<//>`)}
      ${!keys.length && html`<p class="warned"><${Icon} n="triangle-alert" />There is none yet, so no version can be uploaded.</p>`}
      ${owner ? html`<div class="acts"><${Btn} kind=${keys.length ? 'line' : 'solid'} icon="key-round" onClick=${addKey}>Add a public key<//></div>` : html`<small>An owner can change them.</small>`}</section>
    ${owner && html`<section><h2>Safety</h2><${Row} id="demand" title="Everybody needs the second step" text=${me.second ? 'A code from the phone at each sign-in, for all people here.' : 'Turn on your own first.'}><${Switch} id="demand" on=${demanded} disabled=${!me.second && !demanded} onChange=${demand} /><//></section>`}
    <section><h2>For the apps</h2><p class="mute">Save this as config/updates.json before you build the apps. Then they ask this server.</p><div class="give"><pre><code>${config}</code></pre></div><div class="acts"><${Btn} icon="copy" onClick=${() => copy(config)}>Copy<//><${Btn} kind="quiet" href="/" target="_blank" rel="noopener">Open the download page<//></div></section>
    <section><h2>The server</h2>${owner && html`<${Row} title="Your address, as the server sees it" text="It slows down whoever guesses passwords from one address. It is not stored. It must be that of your own connection."><span class="num">${you}</span><//>${proxy && html`<p class="warned"><${Icon} n="triangle-alert" /><span>${PROXY[proxy]} Then somebody who guesses passwords slows down everybody. See docs/ADMIN.md, All settings.</span></p>`}`}<p>The files take ${space.used ? size(space.used) : 'no room yet'}. ${size(space.free)} are free.</p>${space.low && html`<p class="warned"><${Icon} n="hard-drive" />That is little. Delete the files of versions that were replaced or taken back: open one under Releases.</p>`}</section></div>`;
}

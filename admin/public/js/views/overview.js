// What is on offer for each system, how far it is out, and which versions people use.
import { app, post, useLoad } from '../api.js';
import { html, Btn, copy, Head, Icon, number, onDate, step, toast, Waiting, when } from '../ui.js';
import { groups, lastDay, Share } from '../chart.js';
import { PLATFORMS, reach, stateOf } from '../said.js';
import { codeOf } from '../words.js';

export const State = ({ r }) => { const s = stateOf(r); return html`<span class=${`state ${s.tone}`}><${Icon} n=${s.icon} size=${16} />${s.word}</span>`; };
export const Meter = ({ r }) => html`<span class=${`meter ${r.state === 'live' ? '' : 'held'}`} aria-hidden="true"><i style=${{ width: `${r.percent}%` }}></i></span>`;

/** One group of people: the version meant for them, also while it is paused, and what they get until then. */
const Line = ({ r, name, days, until, then }) => {
  if (!r) return html`<li class="offer none"><b>${name}</b><span class="mute">Nothing on offer</span></li>`;
  const now = lastDay(days), have = now.versions[r.version] || 0;
  return html`<li class="offer"><b>${name}</b><a class="ver num" href=${`#/releases/${r.id}`}>${r.version}</a><${State} r=${r} />
    <span class="far"><${Meter} r=${r} /><span class="num">${reach(r.percent)}</span></span>
    <small>${r.state === 'live' && then.length > 0 && `Devices it is not for yet get ${then.map((x) => x.version).join(' or ')}. `}${r.state === 'paused' ? `Nobody new gets it.${until ? ` Until it goes on, ${until.version} is offered.` : ''}` : r.next ? `Goes up to ${Math.min(100, r.percent + r.plan)} ${when(r.next)}.` : ''} ${number(have)} of ${number(now.all)} devices ${now.word === 'today' ? 'use' : 'used'} it ${now.word}.</small></li>`;
};
function Platform({ p, all }) {
  const now = lastDay(p.days), held = (channel) => p.held.find((r) => r.channel === channel), above = (a, b) => a && codeOf(a.version) > codeOf(b?.version || '0.0.0');
  const line = (channel) => (above(held(channel), p[channel]) ? { r: held(channel), until: p[channel] } : { r: p[channel], then: p.then[channel] }), stable = line('stable'), beta = line('beta');
  return html`<section class="platform"><header><h2>${PLATFORMS[p.id]}</h2><span class="mute num">${now.all ? `${number(now.all)} ${now.all === 1 ? 'device' : 'devices'} ${now.word}` : ''}</span></header>
    <ul class="offers"><${Line} ...${stable} name="Everyone" days=${p.days} />
      ${beta.r && [stable.r?.id, p.stable?.id].includes(beta.r.id) ? html`<li class="offer none"><b>Testers</b><span class="mute">The same version${beta.r.tested ? `, for ${reach(beta.r.tested).toLowerCase()}` : ''}</span></li>` : html`<${Line} ...${beta} name="Testers" days=${p.days} />`}</ul>
    <${Share} days=${p.days} all=${all} name=${PLATFORMS[p.id]} /></section>`;
}

/** What lies ready, one card for each version: one press and one password bring it to everybody. */
function Ready({ drafts, reload }) {
  const versions = [...new Set(drafts.map((r) => r.version))].sort((a, b) => codeOf(b) - codeOf(a));
  return versions.map((version) => {
    const those = drafts.filter((r) => r.version === version), names = those.map((r) => PLATFORMS[r.platform]).sort().reverse().join(' and '), special = those.find((r) => r.testers || r.jump);
    const sendOut = async () => {
      const done = await step({ title: `Send Aerogram ${version} to everybody?`, text: html`<p>Everyone who has Aerogram for ${names} sees “Update available”. New people get this version from your link.</p>`, ok: 'Send update', kind: 'send', password: true, why: 'So that nobody else can send an update.',
        // One after the other. What is out already is left alone when this is pressed again.
        run: async ({ password }) => { for (const r of those) await post(`/releases/${r.id}/publish`, { channel: 'stable', percent: 100, password }).catch((e) => { if (e.code !== 'state') throw e; }); } });
      reload();
      if (done) toast(`Aerogram ${version} is out. The apps will show it within a few hours.`);
    };
    return html`<section class="ready" key=${version}><${Icon} n="package" size=${28} /><div><h2>Aerogram ${version} is ready to send</h2><p class="mute">For ${names}. Nobody gets it until you send it.</p>
      ${those[0].notes && html`<p class="pre">${those[0].notes}</p>`}
      <div class="acts">${special ? html`<${Btn} kind="send" href=${`#/releases/${special.id}`}>Look at it first<//>` : html`<${Btn} kind="send" icon="trending-up" onClick=${sendOut}>Send update<//>`}${!special && those.map((r) => html`<a key=${r.id} href=${`#/releases/${r.id}`}>Details for ${PLATFORMS[r.platform]}</a>`)}</div></div></section>`;
  });
}
/** Before the first version is out and while none lies ready. */
function First({ keys }) {
  if (!keys) return html`<div class="pad"><p class="lead">One thing is missing: the public key of your app. With it the server knows which versions are really yours.</p>${app.state.me.role === 'owner' ? html`<${Btn} kind="solid" href="#/settings">Open Settings<//>` : html`<small>An owner does this.</small>`}</div>`;
  return html`<div class="pad"><p class="lead">Everything is set up. When a new version is ready, it appears here, and you send it to everybody with one button.</p></div>`;
}
const Give = () => html`<section class="give"><div><h2>The link to give people</h2><p class="mute">They download Aerogram there. After that the app tells them about updates.</p><p class="num"><a href=${app.state.url} target="_blank" rel="noopener">${app.state.url.replace('https://', '')}</a></p></div><${Btn} icon="copy" onClick=${() => copy(app.state.url, 'The link is copied')}>Copy link<//></section>`;

const Strip = ({ icon = 'triangle-alert', children, to, link }) => html`<p class="strip"><${Icon} n=${icon} /><span>${children}</span>${to && html`<a href=${to}>${link}</a>`}</p>`;
/** What an owner or editor should know before anything else on this page. */
function Notes({ data, reload }) {
  const { platforms, keys, anyOut, space, proxy, restored } = data, name = (r) => `${r.version} for ${PLATFORMS[r.platform]}`;
  const troubled = [...new Map(platforms.flatMap((p) => [p.stable, p.beta, ...p.then.stable, ...p.then.beta, ...p.held]).filter((r) => r?.trouble).map((r) => [r.id, r])).values()];
  const goOn = async () => { if (await step({ title: 'Let all of them go on?', text: html`<p>${restored.releases.map(name).join(', ')}.</p><p>If one of them was taken back after the copy was made, open it first and take it back again.</p>`, ok: 'Let them go on', password: true, why: 'Asked again because this reaches many devices.', run: (v) => post('/restored', v) })) { reload(); toast('They go on.'); } };
  return html`${restored && html`<div class="strip"><${Icon} n="history" /><span>This server was brought back from a copy of ${onDate(restored.at)}. What was decided after that is not in it, so nothing is offered yet: ${restored.releases.map((r, i) => html`${i > 0 && ', '}<a href=${`#/releases/${r.id}`}>${name(r)}</a>`)}. Check each one.</span><${Btn} onClick=${goOn}>All are right<//></div>`}
    ${space.low && html`<${Strip} icon="hard-drive" to="#/releases" link="Open Releases">The disk of the server is nearly full. Delete the files of versions that were replaced or taken back.<//>`}
    ${proxy && html`<${Strip} to="#/settings" link="Open Settings">The server cannot tell visitors apart. Somebody who guesses passwords would slow down everybody.<//>`}
    ${anyOut && !keys && html`<${Strip} icon="key-round" to="#/settings" link="Open Settings">There is no signing key, so no version can be brought out.<//>`}
    ${troubled.map((r) => html`<${Strip} key=${r.id} to=${`#/releases/${r.id}`} link="Look at it">${r.trouble === 'changed' ? `The file of ${name(r)} at ${r.elsewhere} is no longer the one that was signed.` : `The file of ${name(r)} at ${r.elsewhere} could not be read.`}<//>`)}`;
}

export function Overview() {
  const load = useLoad('/overview');
  if (!load.data) return html`<${Head} title="Overview" /><${Waiting} load=${load} />`;
  const { platforms, drafts, keys, anyOut } = load.data, all = groups(platforms.flatMap((p) => p.days)), counted = platforms.some((p) => p.days.some((d) => d.all));
  return html`<${Head} title="Overview" />
    <${Notes} data=${load.data} reload=${load.reload} />
    ${keys > 0 && html`<${Ready} drafts=${drafts} reload=${load.reload} />`}
    ${!anyOut && !(keys && drafts.length) && html`<${First} keys=${keys} />`}
    ${anyOut && html`<${Give} />`}
    ${(anyOut || counted) && html`<div class="platforms">${platforms.map((p) => html`<${Platform} key=${p.id} p=${p} all=${all} />`)}</div>`}`;
}

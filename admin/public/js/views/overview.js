// What is on offer for each system, how far it is out, and which versions people use.
import { app, post, useLoad } from '../api.js';
import { html, Btn, Head, Icon, number, onDate, step, toast, Waiting, when } from '../ui.js';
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

/** The way to the first version, as long as none is out. */
function First({ keys, drafts }) {
  const owner = app.state.me.role === 'owner';
  const steps = [
    { done: keys > 0, title: 'Tell the server your public key', text: 'You make a key pair once with tools/release.mjs. The public half goes here, so the server can check what you upload. The private half stays with you.', act: owner ? html`<${Btn} kind=${keys ? 'line' : 'solid'} href="#/settings">Open Settings<//>` : html`<small>An owner does this.</small>` },
    { done: false, title: 'Bring out the first version', text: 'Choose the folder tools/release.mjs made. The server checks it, then you decide who gets it first.', act: keys > 0 && html`<${Btn} kind="send" icon="upload" href=${drafts.length ? `#/releases/${drafts[0].id}` : '#/new'}>${drafts.length ? `Go on with ${drafts[0].version}` : 'Bring out a version'}<//>` },
    { done: false, title: 'People get it', text: `The apps ask ${app.state.url} by themselves. New people download it from that address.` },
  ];
  return html`<div class="pad"><p class="lead">No version is out yet. Three steps lead to the first one.</p><ol class="path">${steps.map((s, i) => html`<li key=${i} class=${s.done ? 'done' : ''}><span class="n">${s.done ? html`<${Icon} n="check" size=${16} />` : i + 1}</span><div><h2>${s.title}${s.done && html`<span class="sr">, done</span>`}</h2><p class="mute">${s.text}</p>${!s.done && s.act}</div></li>`)}</ol></div>`;
}

const Strip = ({ icon = 'triangle-alert', children, to, link }) => html`<p class="strip"><${Icon} n=${icon} /><span>${children}</span>${to && html`<a href=${to}>${link}</a>`}</p>`;
/** What an owner or editor should know before anything else on this page. */
function Notes({ data, reload }) {
  const { platforms, drafts, keys, anyOut, space, proxy, restored } = data, name = (r) => `${r.version} for ${PLATFORMS[r.platform]}`;
  const troubled = [...new Map(platforms.flatMap((p) => [p.stable, p.beta, ...p.then.stable, ...p.then.beta, ...p.held]).filter((r) => r?.trouble).map((r) => [r.id, r])).values()];
  const goOn = async () => { if (await step({ title: 'Let all of them go on?', text: html`<p>${restored.releases.map(name).join(', ')}.</p><p>If one of them was taken back after the copy was made, open it first and take it back again.</p>`, ok: 'Let them go on', password: true, why: 'Asked again because this reaches many devices.', run: (v) => post('/restored', v) })) { reload(); toast('They go on.'); } };
  return html`${restored && html`<div class="strip"><${Icon} n="history" /><span>This server was brought back from a copy of ${onDate(restored.at)}. What was decided after that is not in it, so nothing is offered yet: ${restored.releases.map((r, i) => html`${i > 0 && ', '}<a href=${`#/releases/${r.id}`}>${name(r)}</a>`)}. Check each one.</span><${Btn} onClick=${goOn}>All are right<//></div>`}
    ${space.low && html`<${Strip} icon="hard-drive" to="#/releases" link="Open Releases">The disk of the server is nearly full. Delete the files of versions that were replaced or taken back.<//>`}
    ${proxy && html`<${Strip} to="#/settings" link="Open Settings">The server cannot tell visitors apart. Somebody who guesses passwords would slow down everybody.<//>`}
    ${anyOut && !keys && html`<${Strip} icon="key-round" to="#/settings" link="Open Settings">There is no signing key, so no version can be brought out.<//>`}
    ${troubled.map((r) => html`<${Strip} key=${r.id} to=${`#/releases/${r.id}`} link="Look at it">${r.trouble === 'changed' ? `The file of ${name(r)} at ${r.elsewhere} is no longer the one that was signed.` : `The file of ${name(r)} at ${r.elsewhere} could not be read.`}<//>`)}
    ${anyOut && drafts.map((r) => html`<${Strip} key=${r.id} icon="package" to=${`#/releases/${r.id}`} link="Go on with it">${name(r)} is checked and not out yet.<//>`)}`;
}

export function Overview() {
  const load = useLoad('/overview');
  if (!load.data) return html`<${Head} title="Overview" /><${Waiting} load=${load} />`;
  const { platforms, drafts, keys, anyOut } = load.data, all = groups(platforms.flatMap((p) => p.days)), counted = platforms.some((p) => p.days.some((d) => d.all));
  return html`<${Head} title="Overview">${anyOut && html`<${Btn} kind="send" icon="upload" href="#/new">Bring out a version<//>`}<//>
    <${Notes} data=${load.data} reload=${load.reload} />
    ${!anyOut && html`<${First} keys=${keys} drafts=${drafts} />`}
    ${(anyOut || counted) && html`<div class="platforms">${platforms.map((p) => html`<${Platform} key=${p.id} p=${p} all=${all} />`)}</div>`}`;
}

// One version: bringing it out for the first time, and afterwards everything that can be changed.
import { app, del, go, post, useLoad } from '../api.js';
import { html, atTime, Btn, Choice, copy, cx, Field, Head, Icon, number, onDate, onDay, step, Switch, toast, Trouble, useState, Waiting, when } from '../ui.js';
import { CHANNELS, PLATFORMS, reach, said, size } from '../said.js';
import { codeOf, MANY, systemName } from '../words.js';
import { State } from './overview.js';
import { Steps } from './releases.js';

const DAY = 864e5, FIRST = [5, 20, 50, 100];
const name = (r) => `${r.version} for ${PLATFORMS[r.platform]}`;
const PASS = { many: 'Asked again because this reaches many devices.', people: 'Asked again because new people can download it from now on.', old: 'Asked again because older versions will show a line that stays.', words: 'Asked again because everybody who uses this version reads it.' };
const wide = (x) => x.percent >= MANY || x.plan;
/** How many devices are below a version, as far as they were counted by name. */
const below = (used, version) => Object.entries(used.versions).reduce((n, [v, count]) => n + (codeOf(v) < codeOf(version) ? count : 0), 0);
const oldOnes = (used, version) => { const n = below(used, version); return `Devices below ${version}${n ? ` (${number(n)} ${used.word})` : ''} get it at once, whatever number you chose, and show a line until they have it.`; };
/** The day on which a plan reaches all devices. */
const ends = (percent, plan, next) => (next || Date.now() + DAY) + (Math.ceil((100 - percent) / plan) - 1) * DAY;

/** A hundred devices as dots: green have it on offer, ringed would get it with the new choice. */
const Dots = ({ now, next = now }) => html`<div class="dots" aria-hidden="true">${Array.from({ length: 100 }, (_, i) => html`<i key=${i} class=${cx(i < Math.min(now, next) && 'on', i >= now && i < next && 'more', i >= next && i < now && 'less')}></i>`)}</div>`;

/** Who gets it: a few steps, any number, and whether it goes up by itself. */
function Reach({ value, plan, now, next, all, word, onChange }) {
  const [other, own] = useState(!FIRST.includes(value));
  const pick = (v) => { own(v === 'other'); if (v !== 'other') onChange({ percent: v, plan: v === 100 ? null : plan }); };
  const typed = (e) => { const n = Math.round(Number(e.target.value)); if (n >= 1 && n <= 100) onChange({ percent: n, plan: n === 100 ? null : plan }); };
  return html`<div class="reach"><${Dots} now=${now} next=${value} />
    <p class="big"><strong class="num">${reach(value)}</strong>${all > 0 && value < 100 && html`<span class="mute num"> About ${number(Math.max(1, Math.round(all * value / 100)))} of the ${number(all)} seen ${word}.</span>`}</p>
    <div class="with"><${Choice} name="percent" label="How many of 100 devices" value=${other ? 'other' : value} onChange=${pick} options=${[...FIRST.map((v) => ({ v, label: v === 100 ? 'All' : v })), { v: 'other', label: 'Other' }]} />
      ${other && html`<label class="own"><input type="number" min="1" max="100" value=${value} onInput=${typed} aria-label="How many of 100 devices" /> of 100</label>`}</div>
    ${value < 100 && html`<div class="plan"><div class="turn"><${Switch} id="plan" on=${!!plan} onChange=${(on) => onChange({ percent: value, plan: on ? 20 : null })} /><label for="plan">Raise it by itself every day</label></div>
      ${plan && html`<div class="with"><${Choice} name="by" label="How many more each day" value=${plan} onChange=${(v) => onChange({ percent: value, plan: v })} options=${[10, 20, 30].concat([10, 20, 30].includes(plan) ? [] : plan).map((v) => ({ v, label: `${v} more` }))} /><span class="mute">All devices ${when(ends(value, plan, next))}. Pausing stops it.</span></div>`}</div>`}</div>`;
}

const list = (versions) => versions.slice(0, 5).join(', ') + (versions.length > 5 ? ` and ${versions.length - 5} more` : ''), were = (versions) => (versions.length === 1 ? 'was' : 'were');
const Checked = ({ r }) => html`<ul class="checked">${[
  [`Signed with your key “${r.signer || r.key}”`],
  [`Complete and unchanged since you signed it`, `${r.name}, ${size(r.size)}${r.elsewhere ? `, read from ${r.elsewhere}` : ''}`],
  [`Made for ${systemName(r.platform, r.system)}`],
  [r.previous ? `Higher than ${r.previous}, the last version` : `The first version for ${PLATFORMS[r.platform]}`, r.jump && 'Far higher. Every later version must be higher still: is the number right? If not, discard this one, correct the number and sign again.', r.jump],
  ...(r.untold.length ? [[`Does not say that ${list(r.untold)} ${were(r.untold)} taken back`, 'Somebody who breaks into this server could offer it again. Better: write the number into "withdrawn" in config/updates.json and sign again.', true]] : []),
  ...(r.wrongly.length ? [[`Calls ${list(r.wrongly)} taken back, but here ${r.wrongly.length === 1 ? 'it is' : 'they are'} not`, 'Devices that have seen this version refuse them from then on. Look at "withdrawn" in config/updates.json.', true]] : []),
].map(([text, more, odd]) => html`<li key=${text} class=${odd ? 'odd' : ''}><${Icon} n=${odd ? 'triangle-alert' : 'circle-check'} size=${20} /><span>${text}${more && html`<small>${more}</small>`}</span></li>`)}</ul>`;

/** The second half of the way to a new version: everything is checked, now the words and the first devices. */
function Draft({ r, used, front }) {
  const [v, set] = useState({ notes: r.notes, channel: r.channel, percent: 5, plan: null, important: false, minimum: r.minimum || '' }), put = (patch) => set({ ...v, ...patch });
  const everyone = v.channel === 'stable', old = codeOf(v.minimum) > 0;
  const bring = async () => {
    const done = await step({ title: `Bring out ${name(r)}?`, ok: 'Bring it out', kind: 'send', password: everyone || wide(v) || !!v.minimum, why: wide(v) ? PASS.many : v.minimum ? PASS.old : PASS.people,
      text: html`<p>${everyone ? '' : 'Among testers, '}<strong>${v.percent === 100 ? 'all devices' : reach(v.percent)}</strong> are offered it within the next hours.${v.plan ? ` Then ${v.plan} more every day, all ${when(ends(v.percent, v.plan))}.` : ''}</p>
        ${old && html`<p class="warned"><${Icon} n="triangle-alert" /><span>${oldOnes(used, v.minimum)}</span></p>`}${r.jump && html`<p class="warned"><${Icon} n="triangle-alert" /><span>The last version was ${r.previous}. After ${r.version} no lower number can ever come out.</span></p>`}
        ${everyone && html`<p class="mute">People who press “Check for updates” get it right away. ${v.percent < 100 && front ? `New people go on downloading ${front} until this one is for all devices.` : 'New people download it from now on.'}</p>`}${!v.notes.trim() && html`<p class="warned"><${Icon} n="triangle-alert" />You wrote nothing about what is new.</p>`}`,
      run: ({ password }) => post(`/releases/${r.id}/publish`, { ...v, minimum: v.minimum || null, jump: r.jump, password }) });
    if (done) { toast(`${name(r)} is out.`); document.querySelector('.stage').scrollTop = 0; r.reload(); }
  };
  const discard = async () => { if (await step({ title: `Discard ${name(r)}?`, text: 'Nobody has it yet. The file is deleted from the server, and you can upload this version again.', ok: 'Discard', kind: 'danger', run: () => del(`/releases/${r.id}`) })) go('releases'); };
  return html`<${Head} title=${`Bring out ${name(r)}`} back=${{ to: '#/releases', label: 'Releases' }} />
    <div class="pad"><${Steps} at=${2} to=${3}>${[html`<p class="mute">${r.name}</p>`, html`<${Checked} r=${r} />`,
      html`<${Field} id="notes" label=${html`<span class="sr">What is new</span>`} hint="Plain words, a few lines. People see them in the app and on the download page."><textarea id="notes" rows="5" maxlength="5000" aria-describedby="notes-hint" value=${v.notes} onInput=${(e) => put({ notes: e.target.value })}></textarea><//>`,
      html`<div class="stack wide">${!r.testers && html`<${Choice} name="channel" label="For" value=${v.channel} onChange=${(channel) => put({ channel })} options=${Object.entries(CHANNELS).map(([k, label]) => ({ v: k, label }))} />`}
        <p class="mute">${r.testers ? 'It is signed for testers only: people who switched on test versions in the app. The apps of all others refuse it.' : v.channel === 'stable' ? 'Everyone who uses Aerogram, a few devices first.' : 'Only people who switched on test versions in the app. You can move it to everyone later without uploading again.'}</p>
        <${Reach} value=${v.percent} plan=${v.plan} now=${0} all=${v.channel === 'stable' ? used.all : 0} word=${used.word} onChange=${put} />
        ${old && html`<p class="warned"><${Icon} n="triangle-alert" /><span>${oldOnes(used, v.minimum)}${v.minimum === r.minimum ? ' This comes from the version before.' : ''} <button type="button" class="link" onClick=${() => put({ minimum: '' })}>Leave it out</button></span></p>`}
        <details><summary>More choices</summary><${Late} v=${v} r=${r} put=${put} /></details>
        <div class="acts end"><${Btn} kind="send" onClick=${bring}>Bring out ${r.version}<//><${Btn} kind="quiet" onClick=${discard}>Discard<//></div></div>`]}<//></div>`;
}
const Late = ({ v, r, put }) => html`<div class="row"><div><label for="important">Important</label><small id="imp-hint">The app tells people right away instead of waiting for a quiet moment.</small></div><${Switch} id="important" describedby="imp-hint" on=${v.important} onChange=${(important) => put({ important })} /></div>
  <${Field} id="minimum" label="Oldest version that is still fine" hint=${`Older ones show a line that stays until they are updated. Empty: all are fine. At most ${r.version}.`} value=${v.minimum} placeholder="1.4.2" pattern="\\d+\\.\\d+\\.\\d+" autocomplete="off" onInput=${(e) => put({ minimum: e.target.value.trim() })} />`;

const Entries = ({ entries, own }) => html`<ul class="entries">${entries.map((e, i) => { const s = said(e, own), again = own && entries[i - 1]?.email === e.email; return html`<li key=${e.id}><time class="num" datetime=${new Date(e.at).toISOString()}>${atTime(e.at)}</time><div><p><b>${e.who}</b> ${s.text}${e.email && !again && html` <small>${e.email}</small>`}</p>
  ${s.changes.map((c) => (c.long ? html`<details key=${c.label} class="chg"><summary>${c.label}</summary>${c.from !== null && html`<p class="old"><span>Before</span>${c.from}</p>`}<p><span>${c.from === null ? '' : 'After'}</span>${c.to}</p></details>`
    : html`<p key=${c.label} class="chg">${c.label}: ${c.from !== null && html`<span class="old">${c.from}</span>`}${c.from !== null && c.to !== null && html`<${Icon} n="arrow-right" size=${14} /><span class="sr"> now </span>`}${c.to}</p>`))}</div></li>`; })}</ul>`;
/** Entries under the day they belong to. */
export function ByDay({ entries, own }) {
  const days = [];
  for (const e of entries) { const d = onDay(e.at); if (days.at(-1)?.d === d) days.at(-1).list.push(e); else days.push({ d, list: [e] }); }
  return days.map((x) => html`<section key=${x.d} class="day"><h3>${x.d}</h3><${Entries} entries=${x.list} own=${own} /></section>`);
}

function Live({ r, used, activity }) {
  const [want, choose] = useState({ percent: r.percent, plan: r.plan }), [notes, edit] = useState(null), [error, fail] = useState(null);
  const act = (what, body) => post(`/releases/${r.id}/${what}`, body), open = r.state === 'live' || r.state === 'paused', have = used.versions[r.version] || 0;
  const after = (text) => { toast(text); fail(null); r.reload(); };
  const plain = async (work, text) => { try { await work(); after(text); } catch (e) { fail(e); } };
  const other = want.percent !== r.percent || want.plan !== r.plan;

  const save = async () => {
    const run = ({ password } = {}) => act('change', { ...want, password }), text = r.state === 'paused' ? 'Saved. It counts when you let it go on.' : `Now ${reach(want.percent).toLowerCase()}.`;
    if (r.state !== 'live' || !wide(want) || (wide(r) && !(want.percent === 100 && r.percent < 100))) return plain(run, text);
    return await step({ title: want.plan ? 'Raise it every day until all have it?' : `${name(r)} for ${reach(want.percent).toLowerCase()}?`, ok: want.plan ? 'Start the plan' : want.percent === 100 ? 'Offer it to all' : 'Offer it to them', password: true, why: PASS.many, run,
      text: !want.plan ? `${r.percent} of 100 devices have been offered it so far.${have ? ` ${number(have)} used it ${used.word}.` : ''}` : `${want.plan} more every day from now on. All devices ${when(ends(want.percent, want.plan))}, unless you pause it.` }) && after(text);
  };
  const words = async () => { if (await step({ title: 'Change what is new?', ok: 'Save', password: true, why: PASS.words, text: 'People see the new words in the app and on the download page.', run: ({ password }) => act('change', { notes, password }) })) { edit(null); after('Saved.'); } };
  const important = async (on) => await step({ title: on ? 'Tell people right away?' : 'No longer important?', ok: 'Save', password: true, why: PASS.many, text: on ? 'The app tells them at once instead of waiting for a quiet moment.' : 'The app waits for a quiet moment again.', run: ({ password }) => act('change', { important: on, password }) }) && after('Saved.');
  const resume = async () => (wide(r) ? await step({ title: `Let ${name(r)} go on?`, text: r.plan ? 'It goes up by itself again, until all devices have it.' : `It is offered to ${reach(r.percent).toLowerCase()} again.`, ok: 'Go on', password: true, why: PASS.many, run: ({ password }) => act('resume', { password }) }) && after('It goes on.') : plain(() => act('resume'), 'It goes on.'));
  const withdraw = async () => await step({ title: `Take back ${name(r)}?`, ok: 'Take it back', kind: 'danger', run: () => act('withdraw'),
    text: html`<p>Nobody gets it any more, and its file can no longer be downloaded. This cannot be undone.</p><p>${have ? `${number(have)} ${have === 1 ? 'device has' : 'devices have'} it already and keep it. ` : 'Devices that have it keep it. They are counted from the day after they got it. '}Bring out a higher version to replace it there.</p>${r.under && html`<p>The newest on offer is then ${r.under.version}, for ${reach(r.under.percent).toLowerCase()}${r.under.plan ? ', and it goes on rising by itself' : ''}.</p>`}<p>Write ${r.version} into "withdrawn" in config/updates.json before you sign the next one. Then the apps never take it again, whoever offers it.</p>` }) && after(`${name(r)} was taken back.`);
  const move = async () => {
    const done = await step({ title: `Move ${r.version} to everyone?`, ok: 'Move it', password: true, why: PASS.people, text: html`<p>It is the same file, nothing is uploaded again. ${r.percent === 100 ? 'All testers' : `Among testers, ${reach(r.percent)}`} go on getting it. Who gets it first of all others?</p><${MoveReach} />`, run: ({ password, percent }) => act('change', { channel: 'stable', percent: Number(percent), plan: null, password }) });
    if (done) after(`${r.version} is now for everyone.`);
  };
  const minimum = async () => await step({ title: 'Oldest version that is still fine', ok: 'Save', password: true, why: PASS.old, run: ({ password, minimum: m }) => act('change', { minimum: m.trim() || null, password }),
    text: html`<p>Older versions show a line that stays until they are updated. Mail keeps working.${r.percent < 100 ? ' Their devices get this version right away, also those that were not chosen yet.' : ''}</p><${Field} id="minimum" label="Version" hint=${`Empty: all are fine. At most ${r.version}.`} defaultValue=${r.minimum || ''} placeholder="1.4.2" autocomplete="off" />` }) && after('Saved.');
  const free = async () => { if (await step({ title: `Free the number ${r.version}?`, ok: 'Free it', kind: 'danger', password: true, why: 'Asked again because it cannot be undone.', text: html`<p>For a number that was a mistake. This entry goes, and lower versions can be brought out again. The activity log remembers it.</p><p>${have ? html`<strong>${number(have)} ${have === 1 ? 'device' : 'devices'} used it ${used.word}.</strong> They` : 'Devices that have it'} get nothing new until a version above ${r.version} is out.</p>`, run: (v) => act('forget', v) })) { toast('The number is free again.'); go('releases'); } };
  const clear = async () => await step({ title: 'Delete the file from the server?', text: `This frees ${size(r.size)}. The entry and its history stay.`, ok: 'Delete the file', kind: 'danger', run: () => act('clear') }) && after('The file is deleted.');

  return html`<${Head} title=${name(r)} back=${{ to: '#/releases', label: 'Releases' }}><${State} r=${r} />${r.state === 'live' && html`<${Btn} icon="pause" onClick=${() => plain(() => act('pause'), 'Paused. Nobody new gets it.')}>Pause<//>`}${r.state === 'paused' && html`<${Btn} icon="play" kind="solid" onClick=${resume}>Let it go on<//>`}<//>
    <div class="pad two"><div class="main">
      <${Trouble} error=${error} />
      ${r.state === 'withdrawn' && html`<p class="said">Nobody gets this version any more. ${have ? `${number(have)} ${have === 1 ? 'device' : 'devices'} still used it ${used.word}. ` : ''}Devices that have it keep it until a higher version is out.</p>`}
      ${open && r.trouble && html`<p class="warned"><${Icon} n="triangle-alert" /><span>${r.trouble === 'changed' ? `The file at ${r.elsewhere} is no longer the one you signed. Put the signed file back there, or take this version back.` : `The server could not read the file at ${r.elsewhere}. People may not be able to load it. Look whether it is still there.`}</span></p>`}
      ${open && html`<section><h2>Who gets it</h2>${r.state === 'paused' && html`<p class="warned"><${Icon} n="pause" />Paused: nobody new gets it. Devices that have it keep it.</p>`}${r.replaced && html`<p class="mute">${r.replaced} is out, so the apps are offered that one.</p>`}
        ${r.over && html`<p class="mute"><a href="#/releases">${r.over}</a> is newer and out as well. Devices it is not for yet get this one.</p>`}${r.channel === 'beta' && html`<p class="mute">Testers only: people who switched on test versions in the app.</p>`}${r.tested && html`<p class="mute">Among testers: ${reach(r.tested).toLowerCase()}.</p>`}${r.state === 'live' && r.channel === 'stable' && html`<p class="mute">${r.download ? 'New people download this version.' : 'New people download the newest version that is for all devices.'}</p>`}
        <${Reach} value=${want.percent} plan=${want.plan} now=${r.percent} next=${want.percent === r.percent && want.plan === r.plan ? r.next : null} all=${r.channel === 'stable' ? used.all : 0} word=${used.word} onChange=${choose} />
        ${other && html`<div class="acts"><${Btn} kind="solid" onClick=${save}>Save<//><${Btn} kind="quiet" onClick=${() => choose({ percent: r.percent, plan: r.plan })}>Leave it as it was<//>${want.percent < r.percent && html`<span class="mute">Devices that have it keep it.</span>`}</div>`}
        ${r.channel === 'beta' && html`<div class="row"><div><b>Ready for everyone?</b><small>${r.testers ? 'It is signed for testers only. Build a higher version and sign it without --testers.' : 'The same file, without uploading again.'}</small></div>${!r.testers && html`<${Btn} onClick=${move}>Move to everyone<//>`}</div>`}</section>`}
      <section><h2>What is new</h2>${notes === null ? html`<p class="notes">${r.notes || html`<span class="mute">Nothing written.</span>`}</p>${open && html`<${Btn} icon="pencil" onClick=${() => edit(r.notes)}>Change the words<//>`}`
        : html`<div class="stack"><textarea rows="6" maxlength="5000" aria-label="What is new" value=${notes} onInput=${(e) => edit(e.target.value)}></textarea><div class="acts"><${Btn} kind="solid" onClick=${words}>Save<//><${Btn} kind="quiet" onClick=${() => edit(null)}>Cancel<//></div></div>`}</section>
      ${open && html`<section><h2>When it cannot wait</h2><div class="row"><div><label for="important">Important</label><small id="imp-hint">The app tells people right away instead of waiting for a quiet moment.</small></div><${Switch} id="important" describedby="imp-hint" on=${r.important} onChange=${important} /></div>
        <div class="row"><div><b>Oldest version that is still fine</b><small>Older ones show a line that stays until they are updated.</small></div><span class="set"><span class="num">${r.minimum || 'All are fine'}</span><${Btn} onClick=${minimum}>Change<//></span></div></section>
      <section class="last"><div class="row"><div><b>Something is wrong with it?</b><small>Pause it first, that is quick and can be undone. Taking it back is for good.</small></div><${Btn} onClick=${withdraw}>Take it back<//></div></section>`}
      ${r.state === 'withdrawn' && app.state.me.role === 'owner' && html`<section class="last"><div class="row"><div><b>Was the number a mistake?</b><small>Then free it, and lower versions can be brought out again.</small></div><${Btn} onClick=${free}>Free the number<//></div></section>`}
    </div><aside><section><h2>The file</h2><dl class="facts"><dt>Name</dt><dd>${r.file && r.state !== 'withdrawn' ? html`<a href=${r.file}>${r.name}</a>` : r.name}</dd><dt>Size</dt><dd class="num">${size(r.size)}</dd><dt>Runs on</dt><dd>${systemName(r.platform, r.system)}</dd><dt>Signed with</dt><dd>${r.signer || html`${r.key} <small>(no longer in Settings)</small>`}</dd><dt>Made</dt><dd class="num">${onDate(r.made)}</dd><dt>Added by</dt><dd>${r.by}</dd>${r.elsewhere && html`<dt>Lies at</dt><dd>${r.elsewhere}</dd><dt>Compared</dt><dd class="num">${onDay(r.checked)}, ${atTime(r.checked)}</dd>`}</dl>
        ${r.file && r.state !== 'withdrawn' && html`<${Btn} icon="copy" onClick=${() => copy(r.file, 'The address is copied.')}>Copy its address<//>`}${r.stored && (r.state === 'withdrawn' || (r.replaced && !r.download)) && html`<${Btn} icon="trash-2" onClick=${clear}>Delete the file<//>`}${!r.stored && !r.elsewhere && html`<p class="mute">The file was deleted from the server.</p>`}</section>
      <section><h2>History</h2><${ByDay} entries=${activity} own /></section></aside></div>`;
}
/** Inside the question about moving a version to everyone. */
function MoveReach() {
  const [v, set] = useState(5);
  return html`<div class="stack"><${Choice} name="percent-choice" label="How many of 100 devices" value=${v} onChange=${set} options=${FIRST.map((n) => ({ v: n, label: n === 100 ? 'All' : n }))} /><p class="mute">${reach(v)}</p><input type="hidden" name="percent" value=${v} /></div>`;
}

export function Release({ id }) {
  const load = useLoad(`/releases/${id}`);
  if (!load.data) return html`<${Head} title="Release" back=${{ to: '#/releases', label: 'Releases' }} /><${Waiting} load=${load} />`;
  const { release, used, activity, front } = load.data, r = { ...release, reload: load.reload }, days = lastDayOf(used[r.platform]);
  return r.state === 'draft' ? html`<${Draft} key="draft" r=${r} used=${days} front=${front} />` : html`<${Live} key=${`${r.state}${r.percent}${r.plan}${r.channel}`} r=${r} used=${days} activity=${activity} />`;
}
const lastDayOf = (d) => ({ ...d, word: d.day === new Date().toISOString().slice(0, 10) ? 'today' : 'yesterday' });

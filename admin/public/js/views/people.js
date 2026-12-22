// Who may use this page. Only owners see it.
import { app, del, post, useLoad } from '../api.js';
import { html, atTime, Btn, copy, Field, Head, Icon, onDay, openDialog, step, toast, useState, Waiting, when } from '../ui.js';

const ROLES = { editor: ['Editor', 'Brings out versions and changes who gets them.'], owner: ['Owner', 'Everything an editor does, and manages people and signing keys.'] };
const WHY = 'Asked again before anything about people changes.';
const seen = (at) => (at ? `${onDay(at)}, ${atTime(at)}` : 'Not yet');

function RoleField({ value }) {
  const [role, set] = useState(value);
  return html`<fieldset class="roles"><legend>What may this person do?</legend>${Object.entries(ROLES).map(([v, [title, text]]) => html`<label key=${v} class=${role === v ? 'on' : ''}><input type="radio" name="role" value=${v} checked=${role === v} onChange=${() => set(v)} /><span><b>${title}</b><small>${text}</small></span></label>`)}</fieldset>`;
}
const showLink = (email, { link, until }) => openDialog((close) => html`<p>Send this to ${email} yourself, best by a way you trust. It works once, until ${when(until).replace(/^on /, '')} at ${atTime(until)}.</p>
  <div class="give"><code>${link}</code></div><footer><${Btn} onClick=${() => close()}>Done<//><${Btn} kind="solid" icon="copy" data-first onClick=${() => copy(link, 'The link is copied.')}>Copy the link<//></footer>`, { title: 'The link' });

export function People() {
  const load = useLoad('/people'), me = app.state.me;
  if (!load.data) return html`<${Head} title="People" /><${Waiting} load=${load} />`;
  const { people, links, demanded } = load.data, owners = people.filter((p) => p.role === 'owner').length;
  const done = (text) => { load.reload(); toast(text); };
  const invite = async () => {
    let email = '';
    const box = await step({ title: 'Invite somebody', ok: 'Make the link', password: true, why: WHY, run: (v) => { email = v.email; return post('/people/invite', v); },
      text: html`<${Field} id="email" label="E-mail address" type="email" hint="They sign in with it." required autocomplete="off" /><${RoleField} value="editor" />` });
    if (box) { load.reload(); showLink(email, box); }
  };
  const change = (p) => openDialog((close) => {
    const made = links.filter((l) => l.maker === p.id).map((l) => l.email).join(', ');
    const pick = (work) => () => { close(); work(); }, item = (icon, title, text, work, danger) => html`<button type="button" class=${`item ${danger ? 'bad' : ''}`} onClick=${pick(work)}><${Icon} n=${icon} size=${20} /><span><b>${title}</b><small>${text}</small></span></button>`;
    const ask = async (options, text) => { const box = await step({ password: true, why: WHY, ...options }); if (box) { done(text); if (box.link) showLink(p.email, box); } };
    return html`<div class="items">
      ${item('users', 'Change the role', `Now ${ROLES[p.role][0].toLowerCase()}`, () => ask({ title: `The role of ${p.name}`, ok: 'Save', text: html`<${RoleField} value=${p.role} />${made && html`<p>As an editor, the links ${p.name} made stop working: ${made}.</p>`}`, run: (v) => post(`/people/${p.id}/role`, v) }, 'Saved.'))}
      ${item('key-round', 'Password lost', 'Makes a link with which a new one is set', () => ask({ title: `A new password for ${p.name}`, ok: 'Make the link', text: 'The old password works until the new one is set.', run: (v) => post(`/people/${p.id}/link`, v) }, 'The link is ready.'))}
      ${p.second && item('smartphone', 'Phone lost', 'Switches off the second step until it is set up again', () => ask({ title: `Switch off the second step of ${p.name}?`, ok: 'Switch off', kind: 'danger', text: 'Do this only when you have spoken to this person. They are signed out everywhere.', run: (v) => post(`/people/${p.id}/second-off`, v) }, 'The second step is off.'))}
      ${item('trash-2', 'Remove', 'Cannot sign in any more', () => ask({ title: `Remove ${p.name}?`, ok: 'Remove', kind: 'danger', text: html`<p>They are signed out at once. What they did stays in the activity log.</p>${made && html`<p>The links they made stop working too: ${made}.</p>`}`, run: (v) => post(`/people/${p.id}/remove`, v) }, `${p.name} was removed.`), true)}</div>
      <footer><${Btn} onClick=${() => close()}>Cancel<//></footer>`;
  }, { title: p.name });
  const takeBack = async (l) => { if (await step({ title: 'Take back this link?', text: `The link for ${l.email} stops working.`, ok: 'Take it back', kind: 'danger', run: () => del(`/people/links/${l.id}`) })) done('The link no longer works.'); };

  return html`<${Head} title="People"><${Btn} icon="user-plus" kind="solid" onClick=${invite}>Invite somebody<//><//>
    ${owners === 1 && html`<p class="strip"><${Icon} n="info" /><span>There is one owner. A second one can help when a password or a phone is lost.</span></p>`}
    <table class="list people"><thead><tr><th>Name</th><th>Role</th><th>Second step</th><th>Last here</th><th><span class="sr">Change</span></th></tr></thead><tbody>
      ${people.map((p) => html`<tr key=${p.id}><td class="what"><b>${p.name}</b>${p.id === me.id && html` <span class="mute">(you)</span>`}<small>${p.email}</small></td><td class="role">${ROLES[p.role][0]}</td>
        <td class="sec">${p.second ? html`<span class="state go"><${Icon} n="shield-check" size=${16} />On</span>` : html`<span class=${`state ${demanded ? 'warn' : 'rest'}`}><${Icon} n="shield" size=${16} />${demanded ? 'Not set up yet' : 'Off'}</span>`}</td><td class="since num">${seen(p.seen)}</td>
        <td class="do">${p.id === me.id ? html`<${Btn} href="#/settings">Settings<//>` : html`<${Btn} onClick=${() => change(p)} aria-label=${`Change ${p.name}`}>Change<//>`}</td></tr>`)}</tbody></table>
    ${links.length > 0 && html`<section class="pad"><h2>Links that wait</h2><table class="list people inner"><tbody>${links.map((l) => html`<tr key=${l.id}><td class="what"><b>${l.email}</b><small>${l.kind === 'invite' ? `Invited as ${l.role} by ${l.by}` : `New password, made by ${l.by}`}</small></td><td class="since num">Until ${onDay(l.until).toLowerCase() === 'tomorrow' ? 'tomorrow' : onDay(l.until)}, ${atTime(l.until)}</td><td class="do"><${Btn} onClick=${() => takeBack(l)}>Take back<//></td></tr>`)}</tbody></table></section>`}`;
}

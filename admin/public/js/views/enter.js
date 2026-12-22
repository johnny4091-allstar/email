// Everything before the page itself: first start, signing in, a link, the second step.
import { app, changed, get, post } from '../api.js';
import { html, Btn, copy, Field, Mark, Password, Trouble, useEffect, useState } from '../ui.js';
import { qr } from '../qr.js';

const Box = ({ title, children }) => { useEffect(() => { document.title = `${title} | Aerogram updates`; }, [title]); return html`<div class="gate"><div class="gate-brand frame"><${Mark} /><b>Aerogram updates</b></div><main class="card"><h1>${title}</h1>${children}</main></div>`; };
/** A form that sends its fields and shows what was refused. */
export function Form({ run, ok, kind = 'solid', children, more }) {
  const [error, fail] = useState(null), [busy, wait] = useState(false);
  const send = async (e) => {
    e.preventDefault();
    const form = e.target, values = Object.fromEntries(new FormData(form));
    wait(true); fail(null);
    try { await run(values, form); } catch (problem) { fail(problem); }
    wait(false);
  };
  return html`<form class="stack" onSubmit=${send}>${children}<${Trouble} error=${error} /><div class="acts"><${Btn} kind=${kind} type="submit" disabled=${busy}>${ok}<//>${more}</div></form>`;
}
const PASS = 'At least 12 characters. Four or five unrelated words work well.';

export const Lost = ({ error, again }) => html`<${Box} title="No connection"><${Trouble} error=${error} /><div class="acts"><${Btn} kind="solid" icon="refresh-cw" onClick=${again}>Try again<//></div><//>`;

export const Setup = () => html`<${Box} title="Welcome">
  <p class="mute">You are the first one here, so you become the owner. The setup code is in the output of the server, where you started it.</p>
  <${Form} ok="Continue" run=${async (v) => { app.offer = true; await post('/setup', v); }}>
    <${Field} id="code" label="Setup code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX" required autofocus />
    <${Field} id="name" label="Your name" autocomplete="name" hint="Shown to others here and in the activity log." required />
    <${Field} id="email" label="Your e-mail address" type="email" autocomplete="username" hint="You sign in with it. Nothing is sent to it." required />
    <${Password} id="password" label="Password" hint=${PASS} autocomplete="new-password" minlength="12" required /><//><//>`;

export function SignIn() {
  const [second, ask] = useState(null);
  const send = async (v) => {
    try {
      const r = await post('/signin', second ? { ...second, code: v.code } : v);
      if (r.left !== null && r.left !== undefined) app.left = r.left;
    } catch (error) {
      if (error.code !== 'second') throw error;
      ask(v);
    }
  };
  if (second) return html`<${Box} title="Second step"><p class="mute">Open the app with your codes on your phone and type the six digits for Aerogram updates.</p>
    <${Form} key="second" ok="Sign in" run=${send} more=${html`<${Btn} kind="quiet" onClick=${() => ask(null)}>Back<//>`}>
      <${Field} id="code" label="Code" autocomplete="one-time-code" inputmode="text" autofocus required hint="Phone not at hand? Type one of your recovery codes instead." class="wide-code" /><//><//>`;
  return html`<${Box} title="Sign in"><${Form} key="first" ok="Sign in" run=${send}>
    <${Field} id="email" label="E-mail address" type="email" autocomplete="username" required autofocus />
    <${Password} id="password" label="Password" autocomplete="current-password" required />
    <details class="hint"><summary>Password or phone lost?</summary><p>Ask an owner: they can make a link for a new password and switch off your second step. If you are the only owner, use the command <code>reset</code> on the server, as described in docs/ADMIN.md.</p></details><//><//>`;
}

export function Join({ link }) {
  const [box, set] = useState({}), done = () => { app.link = null; changed(); };
  useEffect(() => { post('/link', { link }).then((who) => set({ who }), (error) => set({ error })); }, []);
  if (box.error) return html`<${Box} title="This link"><${Trouble} error=${box.error} /><div class="acts"><${Btn} onClick=${done}>Go to the sign-in<//></div><//>`;
  if (!box.who) return null;
  const { kind, email, role } = box.who, fresh = kind === 'invite';
  const send = async (v) => { app.offer = kind !== 'password'; const r = await post('/join', { ...v, link }); done(); if (r.signin) app.offer = false; };
  return html`<${Box} title=${fresh ? 'You are invited' : 'A new password'}>
    <p class="mute">${fresh ? `You will bring out new versions of Aerogram here as ${role === 'owner' ? 'an owner' : 'an editor'}.` : 'With it, everything that is still signed in ends.'} You sign in with ${email}.</p>
    <${Form} ok=${fresh ? 'Join' : 'Save and sign in'} run=${send}>
      <input type="hidden" name="username" autocomplete="username" value=${email} />
      ${fresh && html`<${Field} id="name" label="Your name" autocomplete="name" hint="Shown to others here and in the activity log." required autofocus />`}
      <${Password} id="password" label="Password" hint=${PASS} autocomplete="new-password" minlength="12" required /><//><//>`;
}

/** The code to scan. When an address is too long for it, the letters below do. */
const Code = ({ text }) => {
  const rows = qr(text);
  if (!rows) return null;
  const n = rows.length + 8, path = rows.flatMap((r, y) => r.map((v, x) => (v ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('');
  return html`<svg class="qr" viewBox=${`0 0 ${n} ${n}`} role="img" aria-label="Code to scan with your phone" shape-rendering="crispEdges"><rect width=${n} height=${n} fill="#fff" /><path d=${path} fill="#051826" /></svg>`;
};
export const Codes = ({ codes, done, ok = 'I have kept them' }) => {
  const text = codes.join('\n');
  const save = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`Recovery codes for Aerogram updates\nEach works once.\n\n${text}\n`], { type: 'text/plain' })); a.download = 'aerogram-updates-recovery-codes.txt'; a.click(); URL.revokeObjectURL(a.href); };
  return html`<p>If your phone is lost, each of these codes lets you in once. Keep them away from this computer, for example printed. They are not shown again.</p>
    <ol class="codes num">${codes.map((c) => html`<li key=${c}><code>${c}</code></li>`)}</ol>
    <div class="acts"><${Btn} kind="solid" onClick=${done}>${ok}<//><${Btn} icon="download" onClick=${save}>Save as a file<//><${Btn} icon="copy" onClick=${() => copy(text)}>Copy<//></div>`;
};
/** Setting it up: scan, type a code, keep the recovery codes. Used here and under Settings. */
export function SetUpSecond({ done, more, password }) {
  const [box, set] = useState({});
  useEffect(() => { post('/me/second/start', { password }).then((b) => set(b), (error) => set({ error })); }, []);
  if (box.error) return html`<${Trouble} error=${box.error} />`;
  if (box.codes) return html`<${Codes} codes=${box.codes} done=${done} />`;
  if (!box.secret) return null;
  return html`<ol class="scan"><li>Open an app for sign-in codes on your phone, for example Google Authenticator, Microsoft Authenticator or 2FAS.</li><li>Scan this code with it.
      <div class="scan-code"><${Code} text=${box.uri} /><div><small>Cannot scan? Type these letters:</small><code>${box.secret.match(/.{4}/g).join(' ')}</code></div></div></li><li>Type the six digits the app shows.</li></ol>
    <${Form} ok="Turn on" more=${more} run=${async (v) => set(await post('/me/second/finish', v))}><${Field} id="code" label="Six digits" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" class="wide-code" required /><//>`;
}
export function Second() {
  const { state } = app, done = async () => { app.offer = false; await get('/state'); };
  const later = () => { app.offer = false; changed(); };
  return html`<${Box} title="Protect it with your phone"><p class="mute">${state.demanded ? 'Everybody who works here needs a second step.' : 'Whoever guesses your password still cannot get in.'} You will need a code from your phone each time you sign in.</p>
    <${SetUpSecond} done=${done} more=${!state.demanded && html`<${Btn} kind="quiet" onClick=${later}>Later<//>`} /><//>`;
}

// Shared parts of the page: icons, buttons, fields, dialogs, notices, dates.
import { html, useEffect, useLayoutEffect, useReducer, useRef, useState } from '../vendor/preact-htm.js';
import { ICONS } from './icons.js';
export { html, useEffect, useLayoutEffect, useRef, useState };

export const cx = (...a) => a.filter(Boolean).join(' ');
export const Icon = ({ n, size = 18, cls }) => html`<svg class=${cx('ico', cls)} width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: ICONS[n] || ICONS.circle }}></svg>`;
export const Mark = () => html`<svg width="32" height="24" viewBox="0 0 32 24" aria-hidden="true"><defs><linearGradient id="mk" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#63f0b4"/><stop offset=".55" stop-color="#4fd3e3"/><stop offset="1" stop-color="#a79bff"/></linearGradient></defs><rect width="32" height="24" rx="5" fill="url(#mk)"/><path d="M5 7.5 16 15l11-7.5" fill="none" stroke="#051826" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** kind: 'send' (one per page: bringing out a version), 'solid' (main action), 'line', 'quiet', 'danger' */
export const Btn = ({ icon, kind = 'line', children, type = 'button', href, ...rest }) => {
  const inside = html`${icon && html`<${Icon} n=${icon} />`}<span>${children}</span>`;
  return href ? html`<a class=${`btn ${kind}`} href=${href} ...${rest}>${inside}</a>` : html`<button type=${type} class=${`btn ${kind}`} ...${rest}>${inside}</button>`;
};
export const Field = ({ id, label, hint, error, children, ...input }) => html`<div class="field"><label for=${id}>${label}</label>
  ${children || html`<input id=${id} name=${id} aria-describedby=${hint ? `${id}-hint` : undefined} aria-invalid=${error ? 'true' : undefined} ...${input} />`}${hint && html`<small id=${`${id}-hint`}>${hint}</small>`}</div>`;

/** A password with an eye to check what was typed. */
export function Password({ id, label, hint, ...input }) {
  const [seen, see] = useState(false);
  return html`<${Field} id=${id} label=${label} hint=${hint}><span class="peek"><input id=${id} name=${id} type=${seen ? 'text' : 'password'} aria-describedby=${hint ? `${id}-hint` : undefined} spellcheck="false" autocapitalize="off" ...${input} />
    <button type="button" aria-label=${seen ? 'Hide the password' : 'Show the password'} onClick=${() => see(!seen)}><${Icon} n=${seen ? 'eye-off' : 'eye'} /></button></span><//>`;
}
export const Switch = ({ on, onChange, id, disabled, describedby }) => html`<button type="button" id=${id} role="switch" class="switch" aria-checked=${String(!!on)} aria-describedby=${describedby} disabled=${disabled} onClick=${() => onChange(!on)}><i></i></button>`;
/** A few choices side by side. options: [{ v, label }] */
export const Choice = ({ name, label, value, options, onChange }) => html`<fieldset class="choice"><legend class="sr">${label}</legend>${options.map((o) => html`<label key=${o.v} class=${o.v === value ? 'on' : ''}><input type="radio" class="sr" name=${name} checked=${o.v === value} onChange=${() => onChange(o.v)} /><span>${o.label}</span></label>`)}</fieldset>`;

/** What was refused, why, and what to do. */
export const Trouble = ({ error, children }) => error && html`<div class="trouble" role="alert"><${Icon} n="circle-alert" size=${20} /><div><strong>${error.message}</strong>${error.help && html`<p>${error.help}</p>`}${children}</div></div>`;
export const Empty = ({ icon, title, children }) => html`<div class="empty"><${Icon} n=${icon} size=${40} /><h2>${title}</h2>${children}</div>`;
/** A page while it loads for the first time, or when it cannot. */
export const Waiting = ({ load }) => (load.error ? html`<div class="pad"><${Trouble} error=${load.error}>${load.error.code !== 'gone' && html`<${Btn} icon="refresh-cw" onClick=${load.reload}>Try again<//>`}<//></div>` : html`<p class="pad mute late">Loading</p>`);
export const Head = ({ title, back, children }) => {
  useEffect(() => { document.title = `${title} | Aerogram updates`; }, [title]);
  return html`<header class="head">${back && html`<a class="back" href=${back.to}><${Icon} n="arrow-left" size=${16} />${back.label}</a>`}<h1 tabindex="-1">${title}</h1><div class="acts">${children}</div></header>`;
};

export async function copy(text, said = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(said); } catch { toast('Copying was not allowed. Select the text and copy it yourself.'); }
}

// --- dialogs and notices ---
let dialogs = [], notices = [], seq = 0, draw = () => {};
/** openDialog((close) => content): the browser's own modal dialog, so focus and Escape behave. */
export function openDialog(render, { title, onClose } = {}) {
  const id = ++seq, close = (value) => { if (!dialogs.some((d) => d.id === id)) return; dialogs = dialogs.filter((d) => d.id !== id); draw(); onClose?.(value); };
  dialogs = [...dialogs, { id, render, title, close }]; draw();
  return close;
}
addEventListener('hashchange', () => dialogs.forEach((d) => d.close())); // the Back button leaves a question behind
export function toast(text) {
  const id = ++seq;
  notices = [{ id, text }]; draw();
  setTimeout(() => { notices = notices.filter((n) => n.id !== id); draw(); }, 6000);
}
function Dialog({ d }) {
  const ref = useRef();
  useLayoutEffect(() => {
    const back = document.activeElement;
    ref.current.showModal();
    ref.current.querySelector('input:not([type="radio"], [type="hidden"]), textarea, [data-first]')?.focus();
    return () => back?.isConnected && back.focus();
  }, []);
  return html`<dialog ref=${ref} aria-labelledby=${`d${d.id}`} onCancel=${(e) => { e.preventDefault(); d.close(); }}><h2 id=${`d${d.id}`}>${d.title}</h2>${d.render(d.close)}</dialog>`;
}
export function Layers() {
  const [, tick] = useReducer((n) => n + 1, 0);
  draw = tick;
  return html`${dialogs.map((d) => html`<${Dialog} key=${d.id} d=${d} />`)}<div class="notices" role="status" aria-live="polite">${notices.map((n) => html`<p key=${n.id}>${n.text}</p>`)}</div>`;
}

/** The form inside a dialog: runs one step, shows what was refused, closes when it worked. `password` asks for it. */
export function StepForm({ close, run, ok, kind = 'solid', password, why, children, cancel = 'Cancel' }) {
  const [error, fail] = useState(null), [busy, wait] = useState(false), [asks, askNow] = useState(!!password), box = useRef();
  useEffect(() => { if (asks && !password) box.current.querySelector('[type="password"]').focus(); }, [asks]);
  const send = async (e) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.target));
    wait(true); fail(null);
    try { close(await run(form) ?? true); } catch (problem) {
      wait(false);
      if (problem.code === 'password' && !asks) { askNow(true); return; } // it turned out to be one of the steps that need it
      fail(problem); box.current?.querySelector('[type="password"]')?.select();
    }
  };
  return html`<form ref=${box} onSubmit=${send}>${children}
    ${asks && html`<${Password} id="password" label="Your password" hint=${why || 'Asked again because this step reaches everybody.'} autocomplete="current-password" required data-first />`}
    <${Trouble} error=${error} />
    <footer><${Btn} onClick=${() => close()}>${cancel}<//><${Btn} kind=${kind} type="submit" disabled=${busy} data-first=${!password || undefined}>${ok}<//></footer></form>`;
}
/** Asks, runs, and tells whether it was done. */
export const step = ({ title, text, ...form }) => new Promise((done) => { openDialog((close) => html`<${StepForm} close=${close} ...${form}>${typeof text === 'string' ? html`<p>${text}</p>` : text}<//>`, { title, onClose: (value) => done(value || null) }); });

// --- dates in the words of this browser's language settings, in English ---
const part = (options) => new Intl.DateTimeFormat('en-GB', options);
const dayFmt = part({ weekday: 'long', day: 'numeric', month: 'long' }), longFmt = part({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }), dateFmt = part({ day: 'numeric', month: 'short', year: 'numeric' }), shortFmt = part({ day: 'numeric', month: 'short', timeZone: 'UTC' }), timeFmt = part({ hour: '2-digit', minute: '2-digit' });
const dayStart = (ms) => new Date(ms).setHours(0, 0, 0, 0);
export const onDay = (ms) => ({ 0: 'Today', 1: 'Yesterday', '-1': 'Tomorrow' }[Math.round((dayStart(Date.now()) - dayStart(ms)) / 864e5)] || (new Date(ms).getFullYear() === new Date().getFullYear() ? dayFmt : longFmt).format(ms));
export const onDate = (ms) => dateFmt.format(ms), shortDay = (day) => shortFmt.format(Date.parse(day)), atTime = (ms) => timeFmt.format(ms);
/** In the middle of a sentence: "today", "yesterday", "on Sunday, 27 December". */
export const when = (ms) => { const d = onDay(ms); return /^(Today|Yesterday|Tomorrow)$/.test(d) ? d.toLowerCase() : `on ${d}`; };
export const number = (n) => n.toLocaleString('en-GB');

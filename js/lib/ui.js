// Shared interface parts: icons, buttons, menus, popovers, dialogs, toasts, the side pane.
import { html, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, useReducer } from '../../vendor/preact-htm.js';
import { ICONS } from './icons.js';
import { providerById } from '../data/providers.js';
import { useApp, setUI } from '../store.js';
export { html, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback };

export const cx = (...a) => a.filter(Boolean).join(' ');

/** <${Icon} n="archive" size=${18} fill /> */
export function Icon({ n, size = 18, fill = false, cls }) {
  return html`<svg class=${cx('ico', cls)} width=${size} height=${size} viewBox="0 0 24 24" fill=${fill ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: ICONS[n] || ICONS.circle }}></svg>`;
}

/** kind: 'solid' (blue, main action) | 'send' (red, only New message and Send) | 'line' (outlined, default) | 'quiet' (no border) | 'danger' */
export function Btn({ icon, kind = 'line', small, children, cls, type = 'button', ...rest }) {
  return html`<button type=${type} class=${cx('btn', kind, small && 'small', cls)} ...${rest}>${icon && html`<${Icon} n=${icon} size=${small ? 16 : 18} />`}${children && html`<span>${children}</span>`}</button>`;
}

/** Icon-only button. `label` is required: it is the accessible name and the tooltip. `on` makes it a toggle. The arrow to the left is what Back on the phone presses. */
export function IconBtn({ n, label, kbd, on, size = 18, fill, cls, ...rest }) {
  return html`<button type="button" class=${cx('ib', on && 'on', cls)} data-back=${n === 'arrow-left' ? '' : undefined} aria-label=${label} aria-pressed=${on === undefined ? undefined : String(!!on)} title=${kbd ? `${label} (${kbd})` : label} ...${rest}><${Icon} n=${n} size=${size} fill=${fill} /></button>`;
}

const HUES = ['#b3402f', '#a15c07', '#4d7c0f', '#0f766e', '#0369a1', '#4051b5', '#7c3aad', '#b02a6b', '#6b5b4d', '#3f6212'];
const hash = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
export const initials = (p) => {
  const w = (p?.name || p?.email || '?').replace(/[^\p{L}\p{N}\s@.-]/gu, '').split(/[\s.@-]+/).filter(Boolean);
  return ((w[0]?.[0] || '?') + (p?.name && w.length > 1 ? w.at(-1)[0] : '')).toUpperCase();
};
/** person: { name, email }. Company senders may carry { color, square }. */
export function Avatar({ person, size = 36 }) {
  const bg = person?.color || HUES[hash(person?.email || person?.name) % HUES.length];
  return html`<span class=${cx('avatar', person?.square && 'square')} style=${{ width: size, height: size, background: bg, fontSize: Math.round(size * 0.38) }} aria-hidden="true">${initials(person)}</span>`;
}
/** Small lettered tile for a mail service. Pass account or provider id. */
export function ProviderMark({ account, provider, size = 20 }) {
  const p = providerById(provider || account?.provider);
  return html`<span class="pmark" style=${{ width: size, height: size, background: account?.color || p.color, fontSize: Math.round(size * 0.6) }} title=${p.name} aria-hidden="true">${p.mark}</span>`;
}
/** Category label */
export const Tag = ({ category, onRemove }) => category && html`<span class="tag" style=${{ '--c': category.color }}>${category.name}${onRemove && html`<button type="button" aria-label=${`Remove ${category.name}`} onClick=${onRemove}><${Icon} n="x" size=${13} /></button>`}</span>`;

export function Switch({ on, onChange, label, id }) {
  return html`<button type="button" id=${id} role="switch" class="switch" aria-checked=${String(!!on)} aria-label=${label} onClick=${() => onChange(!on)}><i></i></button>`;
}
/**
 * Arrow keys for tabs and option groups: they go to the next choice and take it. Put this on the element around the buttons,
 * and give only the chosen button tabindex 0, so Tab passes the group in one step.
 */
export function arrows(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const all = [...e.currentTarget.querySelectorAll('button:not([disabled])')], i = all.indexOf(e.target.closest('button'));
  const to = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
  if (i < 0 || to === undefined) return;
  e.preventDefault(); e.stopPropagation();
  const next = all.at(to % all.length);
  next.focus(); next.click();
}
/** options: [{ v, label, icon? }] */
export function Segmented({ value, options, onChange, label }) {
  const at = Math.max(0, options.findIndex((o) => o.v === value));
  return html`<div class="seg" role="radiogroup" aria-label=${label} onKeyDown=${arrows}>${options.map((o, i) => html`<button type="button" key=${o.v} role="radio" tabindex=${i === at ? 0 : -1} aria-checked=${String(o.v === value)} class=${o.v === value ? 'on' : ''} onClick=${() => onChange(o.v)}>${o.icon && html`<${Icon} n=${o.icon} size=${16} />`}${o.label}</button>`)}</div>`;
}
/** options: [{ v, label }] */
export function Select({ value, options, onChange, label, id, ...rest }) {
  return html`<span class="select"><select id=${id} aria-label=${label} value=${value} onChange=${(e) => onChange(e.target.value)} ...${rest}>${options.map((o) => html`<option key=${o.v} value=${o.v} selected=${o.v === value}>${o.label}</option>`)}</select><${Icon} n="chevron-down" size=${16} /></span>`;
}
/** Labelled form row. Give the control the same id as `for`. */
export const Field = ({ label, hint, children, ...r }) => html`<div class="field"><label for=${r.for}>${label}</label>${children}${hint && html`<small>${hint}</small>`}</div>`;

/** Empty state: an open envelope with the aurora rising out of it. */
export function Empty({ title, text, children }) {
  return html`<div class="empty"><svg viewBox="0 0 200 150" width="200" height="150" aria-hidden="true">
    <defs><linearGradient id="ea" x1="0" y1="1" x2="0" y2="0"><stop stop-color="#4fe0a6"/><stop offset=".5" stop-color="#46bfd6" stop-opacity=".7"/><stop offset="1" stop-color="#9a86f5" stop-opacity="0"/></linearGradient>
      <linearGradient id="eb" x1="0" y1="1" x2="0" y2="0"><stop stop-color="#46bfd6"/><stop offset=".55" stop-color="#9a86f5" stop-opacity=".6"/><stop offset="1" stop-color="#e07bd8" stop-opacity="0"/></linearGradient></defs>
    <path d="M40 80 100 40l60 40v6H40z" fill="var(--tint)" stroke="var(--line-2)" stroke-width="2" stroke-linejoin="round"/>
    <path d="M58 100C50 72 70 58 62 26c14-8 20-18 34-16 6 28-8 44 2 90z" fill="url(#eb)"/><path d="M90 104c-8-30 12-46 6-84 16 6 26-6 44 2-4 30 12 44 2 80z" fill="url(#ea)"/>
    <path d="M40 80v54a6 6 0 0 0 6 6h108a6 6 0 0 0 6-6V80l-60 38z" fill="var(--paper)" stroke="var(--line-2)" stroke-width="2" stroke-linejoin="round"/><path d="m43 138 43-29M157 138l-43-29" fill="none" stroke="var(--line-2)" stroke-width="2" stroke-linecap="round"/></svg><h2>${title}</h2>${text && html`<p>${text}</p>`}${children}</div>`;
}

export function useMedia(q) {
  const [on, set] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q), f = () => set(m.matches); m.addEventListener('change', f); f(); return () => m.removeEventListener('change', f); }, [q]);
  return on;
}
export const PHONE = '(max-width: 639px)', DRAWER = '(max-width: 1079px)';

/** The left pane of a view. On narrow screens it becomes a drawer opened from the top bar. */
export function Side({ label, children, cls }) {
  const { ui, state } = useApp();
  const drawer = useMedia(DRAWER), open = drawer ? ui.drawer : !state.settings.sideCollapsed;
  const ref = useRef();
  useEffect(() => {
    if (!drawer || !ui.drawer) return;
    const back = document.activeElement;
    ref.current?.focus();
    const keys = (e) => {
      if (layers.length) return; // a menu or dialog opened from the drawer has its own keys
      if (e.key === 'Escape') { e.stopPropagation(); setUI({ drawer: false }); }
      if (e.key !== 'Tab') return;
      const all = stops(ref.current), now = document.activeElement, end = e.shiftKey ? all[0] : all.at(-1);
      if (now === end || now === ref.current || !ref.current.contains(now)) { e.preventDefault(); (e.shiftKey ? all.at(-1) : all[0])?.focus(); }
    };
    document.addEventListener('keydown', keys, true);
    return () => { document.removeEventListener('keydown', keys, true); back?.focus?.(); };
  }, [drawer, ui.drawer]);
  return html`${drawer && open && html`<div class="scrim" onClick=${() => setUI({ drawer: false })}></div>`}
    <aside ref=${ref} tabindex="-1" class=${cx('side', drawer && 'drawer', open && 'open', cls)} aria-label=${label} role=${drawer && open ? 'dialog' : undefined} aria-modal=${drawer && open ? 'true' : undefined} hidden=${!open}>${children}</aside>`;
}

// --- layers: menus, popovers, dialogs, toasts -----------------------------------------------------
let layers = [], toasts = [], seq = 0;
const heard = new Set();
/** Hear when a menu, dialog or notice opens or closes. */
export const onLayers = (f) => { heard.add(f); return () => heard.delete(f); };
const bump = () => heard.forEach((f) => f());
/** What Tab stops at inside an element. */
const FOCUSABLE = 'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[contenteditable="true"],[tabindex="0"]';
const stops = (el) => [...el.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent && x.tabIndex >= 0);
/** The keyboard belongs in the topmost layer. When what had the focus is gone, put it back there. */
const refocus = () => { const top = layers.at(-1); if (top?.el && document.activeElement === document.body) top.el.focus({ preventScroll: true }); };
const closeLayer = (id, value) => {
  const l = layers.find((x) => x.id === id);
  if (!l) return;
  layers = layers.filter((x) => x.id !== id);
  bump();
  if (l.back?.isConnected) l.back.focus({ preventScroll: true });
  l.onClose?.(value);
};
const rectOf = (a) => {
  if (a?.currentTarget?.getBoundingClientRect && a.type !== 'contextmenu') return a.currentTarget.getBoundingClientRect();
  if (a?.getBoundingClientRect) return a.getBoundingClientRect();
  const x = a?.clientX ?? a?.x ?? innerWidth / 2, y = a?.clientY ?? a?.y ?? innerHeight / 3;
  return { left: x, right: x, top: y, bottom: y, width: 0, height: 0 };
};
const push = (l) => { const id = ++seq; layers = [...layers, { id, back: document.activeElement, ...l }]; bump(); return (v) => closeLayer(id, v); };

/**
 * openMenu(eventOrElementOrPoint, items, { label, alignEnd })
 * item: { label, icon?, dot?, hint?, kbd?, checked?, danger?, disabled?, keep?, items?, onClick } | '-' | { heading: 'Text' }
 * `dot` is a colour swatch, `keep` leaves the menu open after a click, `items` opens a submenu in place.
 */
export const openMenu = (anchor, items, opts = {}) => push({ kind: 'menu', rect: rectOf(anchor), items, ...opts });
/** openPopover(anchor, (close) => vnode, { label, width }) */
export const openPopover = (anchor, render, opts = {}) => push({ kind: 'pop', rect: rectOf(anchor), render, ...opts });
/** openDialog((close) => vnode, { label, width, cls, onClose }): modal; returns close(value). Put a <${DialogHead}> first. */
export const openDialog = (render, opts = {}) => push({ kind: 'dialog', render, ...opts });
export const closeAll = () => { [...layers].reverse().forEach((l) => closeLayer(l.id)); };
export const layersOpen = () => layers.length > 0;
const inSight = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
/** The button that goes back one step inside an element, if it shows one: the last, because the innermost comes last. */
export const backButton = (el) => [...(el?.querySelectorAll('[data-back]:not([disabled])') || [])].filter(inSight).at(-1);
/** Back, or Ctrl+W: one step back inside the topmost menu or dialog, else it closes. False when none is open. */
export function layerBack({ whole = false } = {}) {
  const top = layers.at(-1);
  if (!top) return false;
  const step = !whole && backButton(top.el);
  if (step) step.click(); else closeLayer(top.id);
  return true;
}

export const DialogHead = ({ title, onClose, children }) => html`<header class="dhead"><h2>${title}</h2>${children}<${IconBtn} n="x" label="Close" onClick=${() => onClose()} /></header>`;

/** Resolves true when confirmed. */
export const confirmDialog = ({ title, text, ok = 'OK', danger }) => new Promise((res) => openDialog((close) => html`
  <${DialogHead} title=${title} onClose=${() => close(false)} />
  <div class="dbody"><p>${text}</p></div>
  <footer class="dfoot"><${Btn} onClick=${() => close(false)}>Cancel<//><${Btn} kind=${danger ? 'danger' : 'solid'} data-autofocus onClick=${() => close(true)}>${ok}<//></footer>`, { label: title, width: 420, onClose: (v) => res(v === true) }));
/** Resolves the typed text, or null when cancelled. */
export const promptDialog = ({ title, label, value = '', ok = 'Save', placeholder }) => new Promise((res) => openDialog((close) => {
  const send = (e) => { e.preventDefault(); const v = e.target.elements.answer.value.trim(); if (v) close(v); };
  return html`<${DialogHead} title=${title} onClose=${() => close(null)} />
  <form onSubmit=${send}><div class="dbody"><${Field} label=${label} for="answer"><input id="answer" name="answer" data-autofocus autocomplete="off" defaultValue=${value} placeholder=${placeholder} /><//></div>
  <footer class="dfoot"><${Btn} onClick=${() => close(null)}>Cancel<//><${Btn} kind="solid" type="submit">${ok}<//></footer></form>`;
}, { label: title, width: 420, onClose: (v) => res(typeof v === 'string' ? v : null) }));

/** How long a notice stays: a problem at least as long as it takes to read it calmly. */
export const toastTime = (text, { icon, ms = 6000 } = {}) => (icon === 'triangle-alert' ? Math.max(ms, 5000 + String(text).length * 70) : ms);
/**
 * toast('Archived', { action: 'Undo', onAction, icon, ms }); returns a function that closes it. `more` is a second action: { label, onClick }.
 * With `hold` it stays for its whole time, however many others follow. A problem (icon 'triangle-alert') has a button to close it.
 */
export function toast(text, { action, onAction, more, icon, ms, hold = false } = {}) {
  const id = ++seq, bad = icon === 'triangle-alert';
  if (bad && toasts.some((t) => t.bad && t.text === text)) toasts = toasts.filter((t) => t.text !== text); // the same trouble again: said once
  const gone = () => { toasts = toasts.filter((t) => t.id !== id); bump(); setTimeout(refocus); };
  // One at a time where they would cover what you are doing.
  const keep = layers.some((l) => l.kind === 'dialog') || matchMedia(PHONE).matches ? 0 : 2;
  const room = new Set([...toasts.filter((t) => t.hold), ...(keep ? toasts.filter((t) => !t.hold).slice(-keep) : [])]);
  toasts = [...toasts.filter((t) => room.has(t)), { id, text, action, icon, hold, bad, shut: gone, act: () => { gone(); onAction?.(); }, more: more && { label: more.label, act: () => { gone(); more.onClick(); } } }];
  bump();
  // It does not go while the pointer or the keyboard is on it.
  const end = () => { if (globalThis.document?.querySelector(`.toast[data-id="${id}"]:is(:hover, :focus-within)`)) setTimeout(end, 1500); else gone(); };
  setTimeout(end, toastTime(text, { icon, ms })).unref?.(); // Node, in the tests, does not wait for it
  return gone;
}

function Layer({ l }) {
  const ref = useRef(), close = useCallback((v) => closeLayer(l.id, v), [l.id]);
  const [trail, setTrail] = useState([]);
  const items = trail.length ? trail.at(-1).items : l.items;
  useLayoutEffect(() => {
    const el = ref.current;
    if (l.kind === 'dialog') return;
    const w = el.offsetWidth, h = el.offsetHeight, gap = 4, r = l.rect, page = getComputedStyle(document.documentElement), taken = (v) => parseFloat(page.getPropertyValue(v)) || 0;
    const top = 8 + taken('--over'), foot = innerHeight - 8 - taken('--inset-bottom');
    let x = l.alignEnd ? r.right - w : r.left, y = r.bottom + gap;
    if (y + h > foot) y = r.top - gap - h >= top ? r.top - gap - h : Math.max(top, foot - h);
    el.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
    el.style.top = `${y}px`;
  }, [l, trail]);
  useLayoutEffect(() => {
    l.el = ref.current;
    if (l.kind === 'menu') return;
    // A button often goes away with what it deleted. The focus then moves to its neighbour, or to the dialog itself.
    const el = ref.current, buttons = () => stops(el).filter((x) => x.localName === 'button');
    let was = null;
    const seen = (e) => { const b = e.target.closest('button'); was = b && { i: buttons().indexOf(b), home: (b.closest('li') || b).parentElement }; };
    const check = () => {
      if (document.activeElement !== document.body || layers.at(-1)?.id !== l.id) return;
      const near = was && was.home !== el && was.home.isConnected && buttons();
      (near && near[Math.min(was.i, near.length - 1)] || el).focus({ preventScroll: true });
    };
    const watch = new MutationObserver(() => { check(); requestAnimationFrame(check); }); // a button that is only switched off loses the focus a moment later
    el.addEventListener('focusin', seen);
    watch.observe(el, { childList: true, subtree: true, attributeFilter: ['disabled'] });
    return () => { el.removeEventListener('focusin', seen); watch.disconnect(); };
  }, [l]);
  useLayoutEffect(() => {
    const el = ref.current, first = el.querySelector('[data-autofocus]') || (l.kind === 'dialog' ? el : stops(el)[0]) || el;
    first.focus({ preventScroll: true });
    if (first.matches('input[data-autofocus]')) first.select();
  }, [l, trail]);
  const onKeyDown = (e) => {
    if (!ref.current) return; // a handler inside already closed this layer
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); trail.length ? setTrail(trail.slice(0, -1)) : close(); return; }
    const all = stops(ref.current), i = all.indexOf(document.activeElement);
    if (l.kind === 'menu' && !e.target.matches('input')) {
      const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
      if (go !== undefined) { e.preventDefault(); all.at(go % all.length)?.focus(); }
      if (e.key === 'ArrowLeft' && trail.length) setTrail(trail.slice(0, -1));
      if (e.key === 'ArrowRight' && document.activeElement?.dataset.sub) document.activeElement.click();
    }
    if (e.key === 'Tab') {
      if (l.kind === 'menu') { e.preventDefault(); close(); return; }
      const first = all[0], last = all.at(-1);
      if (e.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    }
    e.stopPropagation(); // app shortcuts stay off while a layer is open
  };
  const body = l.kind !== 'menu' ? l.render(close) : html`
    ${trail.length > 0 && html`<button type="button" class="mi back" role="menuitem" data-back="" onClick=${() => setTrail(trail.slice(0, -1))}><${Icon} n="chevron-left" size=${16} /><span>${trail.at(-1).label}</span></button><hr />`}
    ${items.filter(Boolean).map((it, i) => it === '-' ? html`<hr key=${`s${i}`} />` : it.heading ? html`<div class="mh" key=${`h${i}`}>${it.heading}</div>` : html`
      <button type="button" key=${it.id || it.label} class=${cx('mi', it.danger && 'danger')} role=${it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked=${it.checked === undefined ? undefined : String(!!it.checked)} disabled=${it.disabled} data-sub=${it.items ? 1 : undefined}
        onClick=${(e) => { if (it.items) { setTrail([...trail, it]); return; } if (!it.keep) close(); it.onClick?.(e); }}>
        ${it.dot ? html`<i class="dot" style=${{ background: it.dot }}></i>` : it.icon ? html`<${Icon} n=${it.icon} size=${16} />` : null}
        <span>${it.label}${it.hint && html`<small>${it.hint}</small>`}</span>
        ${it.checked ? html`<${Icon} n="check" size=${16} />` : it.items ? html`<${Icon} n="chevron-right" size=${16} />` : it.kbd ? html`<kbd>${it.kbd}</kbd>` : null}
      </button>`)}`;
  if (l.kind === 'dialog') return html`<div class="modal" onMouseDown=${(e) => { if (e.target !== e.currentTarget) return; e.preventDefault(); close(); }}><section ref=${ref} tabindex="-1" role="dialog" aria-modal="true" aria-label=${l.label} class=${cx('dialog', l.cls)} style=${{ maxWidth: l.width || 560 }} onKeyDown=${onKeyDown}>${body}</section></div>`;
  return html`<div class="catch" onMouseDown=${() => close()} onContextMenu=${(e) => { e.preventDefault(); close(); }}></div><div ref=${ref} tabindex="-1" class=${cx(l.kind === 'menu' ? 'menu' : 'pop', l.cls)} role=${l.kind === 'menu' ? 'menu' : 'dialog'} aria-label=${l.label} style=${{ width: l.width }} onKeyDown=${onKeyDown}>${body}</div>`;
}
/** Rendered once by main.js. */
export function Layers() {
  const [, tick] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    // Keys pressed inside a layer stay there. Escape from anywhere else, such as a notice, closes the topmost one.
    const esc = (e) => { if (e.key === 'Escape' && layers.length) { e.preventDefault(); e.stopPropagation(); closeLayer(layers.at(-1).id); } };
    heard.add(tick); document.addEventListener('keydown', esc);
    return () => { heard.delete(tick); document.removeEventListener('keydown', esc); };
  }, []);
  // Dialog content reads the store, so redraw it when the store changes.
  useApp();
  return html`${layers.map((l) => html`<${Layer} key=${l.id} l=${l} />`)}
    <div class="toasts" role="status" aria-live="polite">${toasts.map((t) => html`<div class="toast" key=${t.id} data-id=${t.id} role=${t.bad ? 'alert' : undefined}>${t.icon && html`<${Icon} n=${t.icon} />`}<span>${t.text}</span>${t.more && html`<button type="button" onClick=${t.more.act}>${t.more.label}</button>`}${t.action && html`<button type="button" onClick=${t.act}>${t.action}</button>`}${t.bad && html`<button type="button" class="shut" aria-label="Close" title="Close" onClick=${t.shut}><${Icon} n="x" size=${16} /></button>`}</div>`)}</div>`;
}
export const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
export const fileIcon = (name = '', type = '') => /image\//.test(type) || /\.(png|jpe?g|gif|webp|svg)$/i.test(name) ? 'file-image' : /\.(xlsx?|csv|ods)$/i.test(name) ? 'file-spreadsheet' : /\.(zip|rar|7z)$/i.test(name) ? 'file-archive' : /\.(pptx?|key)$/i.test(name) ? 'presentation' : /\.ics$/i.test(name) ? 'calendar' : 'file-text';

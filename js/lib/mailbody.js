// Shows a message's HTML safely: cleaned by DOMPurify, inside a shadow root so its styles cannot leak out,
// with remote pictures blocked until the reader allows them. In the apps the page itself has no network: pictures come
// from the engine, those inside the message by their cid: name and those from the web by their address in data-remote.
import DOMPurify from '../../vendor/purify.js';
import { html, useRef, useState, useEffect, useLayoutEffect } from '../../vendor/preact-htm.js';
import { pictureUrl } from '../data/pictures.js';
import { backend } from '../backend.js';
import { plain } from '../search.js';

const BASE = `
:host{display:block}
.m{font:15px/1.6 var(--font);color:var(--ink);overflow-wrap:anywhere}
.m.designed{color:#0e1a2b;font-family:var(--font)}
.m>:first-child{margin-top:0}.m>:last-child{margin-bottom:0}
p{margin:0 0 .85em}h1,h2,h3{line-height:1.2;margin:1.1em 0 .5em}ul,ol{padding-left:1.4em;margin:0 0 .85em}li{margin:.2em 0}
a{color:var(--link)}.designed a{color:#0a6952}
img{max-width:100%;height:auto;border-radius:4px}
table{border-collapse:collapse;max-width:100%}
blockquote{margin:0 0 .85em;padding-left:12px;border-left:2px solid var(--line-2);color:var(--mute)}
pre,code{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace}pre{overflow-x:auto;background:var(--tint);padding:10px 12px;border-radius:6px}
hr{border:0;border-top:1px solid var(--line);margin:1em 0}
[data-signature]{color:var(--mute);font-size:14px}
img[data-wait]{min-width:24px;min-height:24px;background:color-mix(in srgb,currentcolor 9%,transparent)}
img[data-wait=now]{animation:wait .9s .3s infinite alternate}@keyframes wait{to{opacity:.35}}@media(prefers-reduced-motion:reduce){img[data-wait]{animation:none}}
.part{content-visibility:auto;contain-intrinsic-height:auto 900px}
.ph{display:flex;align-items:center;justify-content:center;min-height:72px;padding:12px;border:1px dashed #9aa0ab;border-radius:4px;color:#5c6270;font-size:13px;text-align:center}
details>summary{list-style:none;display:inline-block;margin:.2em 0 .8em;padding:0 10px;border-radius:10px;background:var(--tint);color:var(--mute);cursor:pointer;font-size:13px;line-height:22px}
details>summary::-webkit-details-marker{display:none}
[data-ink=red]{color:var(--red)}[data-ink=orange]{color:light-dark(#b45309,#f5a65b)}[data-ink=green]{color:var(--ok)}[data-ink=blue]{color:light-dark(#1d56c4,#8db8ff)}[data-ink=purple]{color:light-dark(#7c3aad,#c79bf2)}[data-ink=grey]{color:var(--mute)}[data-ink=none]{color:var(--ink)}
mark{background:var(--mark);color:inherit;border-radius:2px}`;

const COMMON = { FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base', 'iframe', 'object', 'embed', 'audio', 'video', 'svg', 'math', 'map', 'area'], ALLOW_DATA_ATTR: true };
const rulesFor = (designed) => ({ ...COMMON, FORBID_TAGS: designed ? COMMON.FORBID_TAGS : [...COMMON.FORBID_TAGS, 'style'], FORBID_ATTR: designed ? [] : ['style', 'color', 'bgcolor', 'class'] });
/** Clean HTML to a fragment. Designed mail keeps its own styles, also those from its head; ordinary mail takes the app's colours. */
export const clean = (source, { designed = false } = {}) => DOMPurify.sanitize(source || '', { ...rulesFor(designed), RETURN_DOM_FRAGMENT: true, FORCE_BODY: designed });
/** Clean HTML to a string, for the editor and for pasted content. */
export const cleanHtml = (source) => DOMPurify.sanitize(source || '', { ...COMMON, FORBID_TAGS: [...COMMON.FORBID_TAGS, 'style'], FORBID_ATTR: ['class', 'id', 'bgcolor'] });
// What makes a style fetch something: any address that is not in the message itself.
const FETCHES = /@import|(?:image-set|src)\(|url\(\s*["']?(?!["']?\s*(?:data:|#))/i, HTML = 'http://www.w3.org/1999/xhtml';
/** A style sheet without its addresses. The browser reads it first, which undoes escapes, except in variables. */
function calmSheet(css) {
  let found = /@import/i.test(css);
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css); // reads without fetching, and ignores @import
    const rules = [...sheet.cssRules].map((r) => r.cssText.replace(/url\((?:"(?:[^"\\]|\\.)*"|[^)]*)\)/gi, (u) => { if (!FETCHES.test(u)) return u; found = true; return 'none'; }));
    return { found, css: rules.filter((r) => { const bad = FETCHES.test(r) || (r.includes('--') && r.includes('\\')); found ||= bad; return !bad; }).join('\n') };
  } catch { return { found: true, css: '' }; }
}
/**
 * Take out everything the browser would fetch: picture sources, backgrounds, addresses in styles. Returns true when there was any.
 * `root` must not be on the page yet, because a picture starts loading the moment it gets there.
 * With `keep` the address of a picture stays in data-remote, so that it can be filled in later.
 */
export function holdRemote(root, { keep = false } = {}) {
  let found = false;
  for (const el of root.querySelectorAll('*')) {
    const html = el.namespaceURI === HTML;
    if (el.hasAttribute('data-remote')) found = true;
    if (el.localName === 'style' && (FETCHES.test(el.textContent) || el.textContent.includes('\\'))) { const calm = calmSheet(el.textContent); el.textContent = calm.css; found ||= calm.found; }
    for (const { name, value } of [...el.attributes]) {
      const link = /^(xlink:)?href$/.test(name) && /^(a|area)$/i.test(el.localName);
      const goes = name === 'srcset' ? !!value.trim() : /^(src|background|poster)$/.test(name) || (/^(xlink:)?href$/.test(name) && !link) ? !!value.trim() && !/^\s*(data:|cid:|blob:|#)/i.test(value)
        : !html && !link && name !== 'style' && (FETCHES.test(value) || value.includes('\\'));
      if (goes) {
        el.removeAttribute(name); found = true;
        const to = keep && el.localName === 'img' && !el.dataset.remote && /^\s*(?:https?:)?\/\/[^\s,]+/i.exec(value);
        if (to) el.dataset.remote = to[0].trim().replace(/^\/\//, 'https://');
      }
    }
    if (el.hasAttribute('style')) for (const p of [...el.style]) { const v = el.style.getPropertyValue(p); if (FETCHES.test(v) || (p.startsWith('--') && v.includes('\\'))) { el.style.removeProperty(p); found = true; } }
  }
  return found;
}
const asked = [new Map(), new Map()];
/** Does this message want anything from the network? */
export function hasRemote(source, designed = false) {
  const known = asked[designed ? 1 : 0], key = source || '';
  if (!known.has(key)) { if (known.size > 100) known.clear(); known.set(key, holdRemote(clean(key, { designed }))); }
  return known.get(key);
}
/** What a mail link asks for: { to, cc, subject, body }. */
export function readMailto(href) {
  const read = (s) => { try { return decodeURIComponent(s || ''); } catch { return s || ''; } }, [list, query = ''] = href.replace(/^mailto:/i, '').split('?');
  const asks = Object.fromEntries(query.split('&').map((x) => { const i = x.indexOf('='); return [x.slice(0, i).toLowerCase(), read(x.slice(i + 1))]; }));
  const people = (s) => String(s || '').split(/[,;]/).map((x) => x.trim()).filter((x) => /^[^\s@]+@[^\s@]+$/.test(x));
  return { to: people(`${read(list)},${asks.to || ''}`), cc: people(asks.cc), bcc: people(asks.bcc), subject: asks.subject || '', body: asks.body || '' };
}

function highlight(root, terms) {
  const want = terms.map((w) => w.toLowerCase()).filter((w) => w.length > 1);
  if (!want.length) return;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes = [];
  while (walk.nextNode()) nodes.push(walk.currentNode);
  for (const node of nodes) {
    const low = node.data.toLowerCase();
    let i = 0, cut = null;
    const frag = document.createDocumentFragment();
    while (i < low.length) {
      let hit = -1, len = 0;
      for (const w of want) { const j = low.indexOf(w, i); if (j >= 0 && (hit < 0 || j < hit)) { hit = j; len = w.length; } }
      if (hit < 0) break;
      frag.append(node.data.slice(i, hit));
      const mk = document.createElement('mark'); mk.textContent = node.data.slice(hit, hit + len); frag.append(mk);
      i = hit + len; cut = true;
    }
    if (cut) { frag.append(node.data.slice(i)); node.replaceWith(frag); }
  }
}


// --- very large mail ----------------------------------------------------------------------------------
const SMALL = 1e5, PART = 1000, BEGIN = 3000; // letters that are quick in one go, then elements in a portion and in the beginning of a large message
const GONE = /^(script|style|template|iframe|object|embed|audio|video|svg|math|title|textarea|select|xmp|no(script|embed|frames))$/, INSIDE = /^(table|thead|tbody|tfoot|tr|ul|ol|dl|menu|colgroup|p|h[1-6]|pre|a|span|font|b|i|em|strong|center)$/;
/**
 * Clean a message and put it into `into`, in portions, so that the window can breathe in between: a generator that gives
 * the size of what it has just added. `treat` sees every portion before it is on the page.
 */
export function* portions(source, designed, into, treat) {
  if (source.length < SMALL) { const all = clean(source, { designed }); treat(all); into.append(all); return; }
  const doc = new DOMParser().parseFromString(`<i></i>${source}`, 'text/html'), rules = { ...rulesFor(designed), IN_PLACE: true }, heavy = new Map();
  doc.body.firstChild.remove(); // it kept styles from moving to the head
  const weigh = (node) => { let n = 1 + (node.nodeType === 3 ? node.data.length / 80 : 0); for (let c = node.firstChild; c; c = c.nextSibling) n += weigh(c); if (n > PART) heavy.set(node, n); return n; };
  weigh(doc.body);
  yield 0; // reading it is the longest single step
  /** Clean these nodes and add them. Answers the first element of them. */
  const add = (nodes, to, wrap) => {
    const box = doc.createElement('div');
    box.append(...nodes);
    DOMPurify.sanitize(box, rules);
    const first = box.firstElementChild;
    treat(box);
    if (wrap) { box.className = 'part'; to.append(box); } else to.append(...box.childNodes);
    return first;
  };
  /** `flow`: in here a portion may be a block of its own, which the browser lays out only when it comes near. */
  function* walk(from, to, flow) {
    let bag = [], size = 0;
    const empty = () => { const n = size; if (bag.length) add(bag, to, flow); bag = []; size = 0; return n; };
    for (const node of [...from.childNodes]) {
      const n = heavy.get(node);
      if (!n) { bag.push(node); size += 1 + (node.childNodes.length && node.getElementsByTagName('*').length); if (size > PART) yield empty(); continue; }
      yield empty();
      const name = node.localName;
      if (node.nodeType === 3) for (let text = node.data; text;) { // one endless text: cut it at the ends of lines, else between words
        const most = PART * 80, near = text.length <= most ? text.length : Math.max(text.lastIndexOf('\n', most), 0) || Math.max(text.lastIndexOf(' ', most), 0) || most, piece = doc.createElement('div');
        piece.append(text.slice(0, near)); text = text.slice(near + (/\s/.test(text[near] || '') ? 1 : 0));
        add([piece], to, true); yield PART;
      } else if (name === 'table' && flow && [...node.rows].every((r) => !heavy.has(r))) yield* rowsOf(node, to);
      else if (!GONE.test(name)) {
        const shell = add([node.cloneNode(false)], to);
        yield* walk(node, shell || to, flow && !INSIDE.test(name) && !/flex|grid/.test(node.style.display)); // a tag that is not allowed goes, what is in it stays
      } else if (name === 'style' && designed) { add([node], to); yield PART; }
    }
    yield empty();
  }
  /** A table with thousands of rows becomes several tables below each other, with the columns of the first one, wider only where a number needs it. */
  function* rowsOf(table, to) {
    let first = null, bag = [], size = 0;
    const empty = () => {
      if (!bag.length) return 0;
      const next = table.cloneNode(false), n = size, cells = [...(first?.rows[0]?.cells || [])], wide = cells.map((c) => c.offsetWidth);
      if (first && wide.every((w) => w > 0) && cells.every((c) => c.colSpan === 1)) {
        next.style.width = `${first.offsetWidth}px`;
        const cols = doc.createElement('colgroup'); wide.forEach((w) => { const c = doc.createElement('col'); c.setAttribute('width', w); cols.append(c); }); next.append(cols);
      }
      if (!first && table.caption) next.append(table.caption);
      let part = null;
      for (const [row, home] of bag) { if (part?.home !== home) { part = { home, el: home === table ? next : home.cloneNode(false) }; if (part.el !== next) next.append(part.el); } part.el.append(row); }
      const put = add([next], to, true);
      first ??= put; bag = []; size = 0;
      return n;
    };
    for (const row of [...table.rows]) { bag.push([row, row.parentNode]); size += 1 + row.getElementsByTagName('*').length; if (size > PART) yield empty(); }
    yield empty();
  }
  yield* walk(doc.body, into, true);
}

// --- pictures from the engine ---------------------------------------------------------------------------
const PICTURE = /^image\/(?!svg)[\w.+-]+$/i, BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
let moving = 0;
const queue = [];
/** At most six pictures are on their way at a time. `wanted` is asked when the turn comes. */
async function inTurn(job, wanted = () => true) {
  if (moving >= 6) await new Promise((go) => { queue.push(go); });
  moving++;
  try { if (!wanted()) throw new Error('No longer wanted'); return await job(); } finally { moving--; queue.shift()?.(); }
}
export const bytesOf = (base64) => { if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64); const s = atob(base64), out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };
/** A file of a message as { name, type, size, data, mail }. `file` is its id, or the cid of a picture in the text. */
export const fileOf = (message, file, wanted) => inTurn(() => backend.call('fileData', { message, attachment: file }), wanted);
/** An address on this page for what the engine gave. Give it back with URL.revokeObjectURL. */
export const addressOf = ({ type, data }) => URL.createObjectURL(new Blob([bytesOf(data)], { type }));
/** { type, data } of a picture. key: 'cid:…' for one inside the message, else its address on the web. */
async function fetchPicture(key, message, wanted) {
  const inside = key.startsWith('cid:');
  if (inside && !message) throw new Error('No message to look in');
  const got = await (inside ? fileOf(message, key.slice(4), wanted) : inTurn(() => backend.call('remotePicture', { url: key }), wanted));
  if (!PICTURE.test(got.type)) throw new Error('Not a picture');
  return got;
}
const sizeIn = (img, side) => { const v = img.style[side] || img.getAttribute(side) || ''; return /^\d+(\.\d+)?(px)?$/.test(v) ? parseFloat(v) : NaN; };
/** Only there to report that the message was opened. */
const isTracker = (img) => sizeIn(img, 'width') <= 2 || sizeIn(img, 'height') <= 2 || img.style.display === 'none' || img.style.visibility === 'hidden';
const altOf = (img) => { const ph = document.createElement('span'); ph.className = 'ph'; ph.textContent = img.alt || 'Picture not loaded'; return ph; };
/** What a picture shows, or null for one that came with the message. */
const sourceOf = (img) => { const src = img.getAttribute('src') || ''; return /^cid:/i.test(src) ? `cid:${src.slice(4)}` : img.dataset.remote || null; };

/** The pictures of one message on the screen: they are fetched when they come near, and given back with drop(). */
function gallery(host, message, onFail) {
  const known = new Map(), failed = new Map(), origin = new WeakMap();
  let live = true;
  const urlOf = (key) => { if (!known.has(key)) known.set(key, fetchPicture(key, message, () => live).then(addressOf, (e) => { known.delete(key); throw e; })); return known.get(key); };
  const restore = (img) => { const { style } = origin.get(img); if (style === null) img.removeAttribute('style'); else img.setAttribute('style', style); delete img.dataset.wait; };
  async function load(img) {
    const { key } = origin.get(img);
    img.dataset.wait = 'now';
    try {
      const url = await urlOf(key);
      if (!live) return;
      img.src = url; await img.decode(); restore(img);
    } catch (e) {
      if (!live) return;
      restore(img); img.removeAttribute('src');
      const ph = altOf(img); failed.set(ph, img); img.replaceWith(ph); onFail(failed.size, e);
    }
  }
  let near;
  const watch = (img) => { near ??= new IntersectionObserver((list) => { for (const x of list) if (x.isIntersecting) { near.unobserve(x.target); load(x.target); } }, { root: host.closest('.scroll-y, .vbody'), rootMargin: '700px 0px' }); near.observe(img); };
  const expect = (img, key) => {
    origin.set(img, { key, style: img.getAttribute('style') });
    const w = sizeIn(img, 'width'), h = sizeIn(img, 'height');
    img.removeAttribute('data-remote'); img.src = BLANK; img.dataset.wait = '';
    if (w && !h) img.style.aspectRatio = '3'; else if (w && h) img.style.aspectRatio = `${w} / ${h}`;
    watch(img);
  };
  return {
    expect,
    again() { const list = [...failed]; failed.clear(); onFail(0); for (const [ph, img] of list) if (ph.isConnected) { const { key } = origin.get(img); ph.replaceWith(img); expect(img, key); } },
    drop() { live = false; near?.disconnect(); for (const p of known.values()) p.then((url) => URL.revokeObjectURL(url), () => {}); },
  };
}

const outside = (a) => { const href = a.getAttribute('href'); if (/^\s*#/.test(href)) return; a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); if (backend && /^\s*https?:/i.test(href)) a.title = href.trim().slice(0, 300); };
/**
 * <${MailBody} html designed images=${bool} terms=${[]} message=${id} onMailto=${({ to, cc, subject, body }) => {}} />
 * `message` is where the pictures inside the message are; without it their description is shown.
 */
export function MailBody({ html: source, designed = false, images = false, terms = [], message, onMailto }) {
  const ref = useRef(), mailto = useRef(onMailto), now = useRef(null);
  const [rest, setRest] = useState(null), [bad, setBad] = useState({ n: 0 }); // rest: 'more' when only the beginning is shown, 'busy' while the rest follows
  mailto.current = onMailto;
  useLayoutEffect(() => {
    const host = ref.current, root = host.shadowRoot || host.attachShadow({ mode: 'open' }), style = document.createElement('style'), box = document.createElement('div');
    style.textContent = BASE;
    box.className = `m${designed ? ' designed' : ''}`;
    setRest(null); setBad((b) => (b.n ? { n: 0 } : b));
    const pictures = backend && gallery(host, message, (n, e) => setBad({ n, why: n ? e?.code === 'offline' && e.message : '' })), held = [];
    const me = now.current = { shown: images, pictures, held, alive: true };
    const show = (img, key) => { if (pictures) pictures.expect(img, key); else { img.src = pictureUrl(key) || ''; img.referrerPolicy = 'no-referrer'; } };
    /** Before it is on the page: nothing in it may fetch anything by itself. */
    const treat = (part) => {
      if (pictures) holdRemote(part, { keep: true }); else if (!me.shown) holdRemote(part);
      for (const img of part.querySelectorAll('img')) {
        const src = img.getAttribute('src') || '', key = sourceOf(img);
        if (/^cid:/i.test(src)) { const u = !pictures && pictureUrl(key.slice(4)); if (pictures) pictures.expect(img, key); else if (u) img.src = u; else img.remove(); continue; }
        if (pictures ? !key : me.shown ? !key : src && !key) { if (me.shown) img.referrerPolicy = 'no-referrer'; continue; } // it came with the message
        if (isTracker(img)) { img.remove(); continue; }
        if (me.shown) { show(img, key); continue; }
        const ph = altOf(img); held.push([ph, img, key]); img.replaceWith(ph);
      }
      part.querySelectorAll('a[href]').forEach(outside);
      for (const { firstChild: t, style: s } of part.querySelectorAll('td:not(:has(*)),th:not(:has(*))')) if (/^\s*[\d.,:%€$£+-]{2,20}\s*$/.test(t?.data)) s.whiteSpace = 'nowrap'; // a number stays in one piece
      for (const q of part.querySelectorAll('[data-quote]')) {
        if (q.closest('details')) continue;
        const d = document.createElement('details'), s = document.createElement('summary');
        s.textContent = 'Show earlier text'; d.append(s); q.replaceWith(d); d.append(q);
      }
      highlight(part, terms);
    };
    me.show = () => { me.shown = true; for (const [ph, img, key] of held.splice(0)) if (ph.isConnected) { ph.replaceWith(img); show(img, key); } };
    const work = portions(source || '', designed, box, treat);
    const begin = (step1) => {
      try {
        let size = 0;
        for (let step = work.next(); !step.done; step = work.next()) { size += step.value; if (step1) return; if (size > BEGIN) { me.part = true; setRest('more'); return; } }
      } catch { box.textContent = plain(source).slice(0, 1e6); } // whatever is wrong with one message, its words stay readable
    };
    root.replaceChildren(style, box);
    if ((source || '').length < 1e6) begin(); else { begin(true); setTimeout(() => { if (me.alive) begin(); }); } // the window breathes once in between
    /** The rest of a large message, a little in every frame. */
    me.all = async () => {
      me.part = false; setRest('busy');
      try { for (let done = false; !done && me.alive;) { const end = performance.now() + 25; while (!done && performance.now() < end) done = work.next().done; await new Promise((r) => { setTimeout(r, 16); }); } } catch { if (me.alive) box.append(document.createTextNode(plain(source).slice(box.textContent.length))); }
      if (me.alive) setRest(null);
    };
    // Links in a message: write to an address here, jump within the message, and everything else opens outside.
    box.addEventListener('click', (e) => {
      const a = e.target.closest?.('a[href]'), href = a?.getAttribute('href').trim() || '';
      if (/^mailto:/i.test(href)) { e.preventDefault(); mailto.current?.(readMailto(href)); }
      if (href[0] === '#') { e.preventDefault(); const id = CSS.escape(href.slice(1)), go = () => { const to = id && box.querySelector(`[id="${id}"], [name="${id}"]`); to?.scrollIntoView({ block: 'start' }); return to; }; if (!go() && me.part) me.all().then(go); }
    });
    return () => { me.alive = false; pictures?.drop(); };
  }, [source, designed, message, terms.join('|'), !backend && images]);
  useLayoutEffect(() => { if (backend && images && !now.current.shown) now.current.show(); }, [images]);
  useEffect(() => { if (!bad.n) return; const again = () => now.current.pictures?.again(); addEventListener('online', again); return () => removeEventListener('online', again); }, [bad.n > 0]);
  return html`<div class=${designed ? 'sheet designed' : 'sheet'}><div ref=${ref}></div></div>
    ${rest && html`<p class="ban rest" role="status"><span>${rest === 'more' ? 'This message is very long. You see its beginning.' : 'Loading the rest'}</span>${rest === 'more' && html`<button type="button" class="btn line small" onClick=${() => now.current.all()}>Show all</button>`}</p>`}
    ${bad.n > 0 && html`<p class="ban rest" role="status"><span>${bad.why || (bad.n === 1 ? 'One picture could not be loaded.' : `${bad.n} pictures could not be loaded.`)}</span><button type="button" class="btn line small" onClick=${() => now.current.pictures.again()}>Try again</button></p>`}`;
}

// --- on paper --------------------------------------------------------------------------------------------
const PAPER = 'body{font:11pt/1.5 "Segoe UI",Roboto,system-ui,sans-serif;color:#111;background:#fff;margin:0;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{border-collapse:collapse;max-width:100%}pre{white-space:pre-wrap}a{color:inherit}blockquote{margin:0 0 .85em;padding-left:12px;border-left:2px solid #bbb;color:#444}h1{font-size:15pt;margin:0 0 8px}.about{margin:0 0 14px;padding-bottom:10px;border-bottom:1px solid #999}.about td{padding:1px 14px 1px 0;vertical-align:top}.about td:first-child{color:#555;white-space:nowrap}.ph{color:#555}';
/**
 * A message as a page for the printer, as HTML: cleaned like on the screen, without addresses to fetch, its pictures inside it.
 * head: { title, lines: [[name, value], …] }. Resolves null when `wanted()` says no in between.
 */
export async function onPaper({ html: source, designed = false, images = false, message, head, wanted = () => true }) {
  const page = document.createElement('div'), title = document.createElement('h1'), about = document.createElement('table'), box = document.createElement('div'), waits = [];
  let room = 25e6; // letters of pictures: more than this is too much for some printer drivers and phones
  title.textContent = head.title; about.className = 'about';
  for (const [k, v] of head.lines) { const r = about.insertRow(); r.insertCell().textContent = k; r.insertCell().textContent = v; }
  const treat = (part) => {
    holdRemote(part, { keep: true });
    for (const img of part.querySelectorAll('img')) {
      const key = sourceOf(img);
      if (!key) continue;
      img.removeAttribute('src'); img.removeAttribute('data-remote');
      if (!key.startsWith('cid:') && isTracker(img)) { img.remove(); continue; }
      const without = () => img.replaceWith(altOf(img));
      if (!key.startsWith('cid:') && !images) { without(); continue; }
      waits.push(() => (room > 0 ? fetchPicture(key, message, wanted).then(({ type, data }) => { room -= data.length; img.src = `data:${type};base64,${data}`; }, without) : without()));
    }
  };
  const work = portions(source || '', designed, box, treat);
  for (let end = performance.now() + 40; !work.next().done;) if (performance.now() > end) { await new Promise((r) => { setTimeout(r); }); if (!wanted()) return null; end = performance.now() + 40; }
  await Promise.all(waits.map((f) => f()));
  if (!wanted()) return null;
  page.append(title, about, box);
  return `<style>${PAPER}</style>${page.innerHTML}`;
}

// Shows a message's HTML safely: cleaned by DOMPurify, inside a shadow root so its styles cannot leak out,
// with remote pictures blocked until the reader allows them.
import DOMPurify from '../../vendor/purify.js';
import { html, useRef, useLayoutEffect } from '../../vendor/preact-htm.js';
import { pictureUrl } from '../data/pictures.js';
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
.ph{display:flex;align-items:center;justify-content:center;min-height:72px;padding:12px;border:1px dashed #9aa0ab;border-radius:4px;color:#5c6270;font-size:13px;text-align:center}
details>summary{list-style:none;display:inline-block;margin:.2em 0 .8em;padding:0 10px;border-radius:10px;background:var(--tint);color:var(--mute);cursor:pointer;font-size:13px;line-height:22px}
details>summary::-webkit-details-marker{display:none}
[data-ink=red]{color:var(--red)}[data-ink=orange]{color:light-dark(#b45309,#f5a65b)}[data-ink=green]{color:var(--ok)}[data-ink=blue]{color:light-dark(#1d56c4,#8db8ff)}[data-ink=purple]{color:light-dark(#7c3aad,#c79bf2)}[data-ink=grey]{color:var(--mute)}[data-ink=none]{color:var(--ink)}
mark{background:var(--mark);color:inherit;border-radius:2px}`;

const COMMON = { FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base', 'iframe', 'object', 'embed', 'audio', 'video', 'svg', 'math', 'map', 'area'], ALLOW_DATA_ATTR: true };
/** Clean HTML to a fragment. Designed mail keeps its own styles, also those from its head; ordinary mail takes the app's colours. */
export function clean(source, { designed = false } = {}) {
  return DOMPurify.sanitize(source || '', { ...COMMON, RETURN_DOM_FRAGMENT: true, FORCE_BODY: designed, FORBID_TAGS: designed ? COMMON.FORBID_TAGS : [...COMMON.FORBID_TAGS, 'style'], FORBID_ATTR: designed ? [] : ['style', 'color', 'bgcolor', 'class'] });
}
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
 */
export function holdRemote(root) {
  let found = false;
  for (const el of root.querySelectorAll('*')) {
    const html = el.namespaceURI === HTML;
    if (el.hasAttribute('data-remote')) found = true;
    if (el.localName === 'style' && (FETCHES.test(el.textContent) || el.textContent.includes('\\'))) { const calm = calmSheet(el.textContent); el.textContent = calm.css; found ||= calm.found; }
    for (const { name, value } of [...el.attributes]) {
      const link = /^(xlink:)?href$/.test(name) && /^(a|area)$/i.test(el.localName);
      const goes = name === 'srcset' ? !!value.trim() : /^(src|background|poster)$/.test(name) || (/^(xlink:)?href$/.test(name) && !link) ? !!value.trim() && !/^\s*(data:|cid:|blob:|#)/i.test(value)
        : !html && !link && name !== 'style' && (FETCHES.test(value) || value.includes('\\'));
      if (goes) { el.removeAttribute(name); found = true; }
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
  return { to: people(`${read(list)},${asks.to || ''}`), cc: people(asks.cc), subject: asks.subject || '', body: asks.body || '' };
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

/** <${MailBody} html designed images=${bool} terms=${[]} onMailto=${({ to, cc, subject, body }) => {}} /> */
export function MailBody({ html: source, designed = false, images = false, terms = [], onMailto }) {
  const ref = useRef(), mailto = useRef(onMailto);
  mailto.current = onMailto;
  const fill = (box) => {
    const body = clean(source, { designed });
    if (!images) holdRemote(body); // before it is on the page
    for (const img of body.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '', remote = img.dataset.remote;
      if (src.startsWith('cid:')) { const u = pictureUrl(src.slice(4)); if (u) img.src = u; else img.remove(); continue; }
      if (images) { if (remote) img.src = pictureUrl(remote) || ''; img.referrerPolicy = 'no-referrer'; continue; }
      if (src && !remote) continue; // it came with the message
      if (['width', 'height'].some((k) => /^[012]$/.test(img.getAttribute(k) || ''))) { img.remove(); continue; } // only there to report back
      const ph = document.createElement('span'); ph.className = 'ph'; ph.textContent = img.alt || 'Picture not loaded'; img.replaceWith(ph);
    }
    for (const a of body.querySelectorAll('a[href]')) if (!/^\s*#/.test(a.getAttribute('href'))) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); }
    for (const q of body.querySelectorAll('[data-quote]')) {
      if (q.closest('details')) continue;
      const d = document.createElement('details'), s = document.createElement('summary');
      s.textContent = 'Show earlier text'; d.append(s); q.replaceWith(d); d.append(q);
    }
    highlight(body, terms);
    box.append(body);
  };
  useLayoutEffect(() => {
    const host = ref.current;
    const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
    const style = document.createElement('style'), box = document.createElement('div');
    style.textContent = BASE;
    box.className = `m${designed ? ' designed' : ''}`;
    try { fill(box); } catch { box.textContent = plain(source); } // whatever is wrong with one message, its words stay readable
    root.replaceChildren(style, box);
    // Links in a message: write to an address here, jump within the message, and everything else opens outside.
    box.addEventListener('click', (e) => {
      const a = e.target.closest?.('a[href]'), href = a?.getAttribute('href').trim() || '';
      if (/^mailto:/i.test(href)) { e.preventDefault(); mailto.current?.(readMailto(href)); }
      if (href[0] === '#') { e.preventDefault(); const id = CSS.escape(href.slice(1)); if (id) box.querySelector(`[id="${id}"], [name="${id}"]`)?.scrollIntoView({ block: 'start' }); }
    });
  }, [source, designed, images, terms.join('|')]);
  return html`<div class=${designed ? 'sheet designed' : 'sheet'}><div ref=${ref}></div></div>`;
}

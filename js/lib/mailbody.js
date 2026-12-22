// Shows a message's HTML safely: cleaned by DOMPurify, inside a shadow root so its styles cannot leak out,
// with remote pictures blocked until the reader allows them.
import DOMPurify from '../../vendor/purify.js';
import { html, useRef, useLayoutEffect } from '../../vendor/preact-htm.js';
import { pictureUrl } from '../data/pictures.js';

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

const COMMON = { FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base', 'iframe', 'object', 'embed', 'audio', 'video'], ALLOW_DATA_ATTR: true };
/** Clean HTML to a fragment. Designed mail keeps its own styles; ordinary mail takes the app's colours. */
export function clean(source, { designed = false } = {}) {
  return DOMPurify.sanitize(source || '', { ...COMMON, RETURN_DOM_FRAGMENT: true, FORBID_TAGS: designed ? COMMON.FORBID_TAGS : [...COMMON.FORBID_TAGS, 'style'], FORBID_ATTR: designed ? [] : ['style', 'color', 'bgcolor', 'class'] });
}
/** Clean HTML to a string, for the editor and for pasted content. */
export const cleanHtml = (source) => DOMPurify.sanitize(source || '', { ...COMMON, FORBID_TAGS: [...COMMON.FORBID_TAGS, 'style'], FORBID_ATTR: ['class', 'id', 'bgcolor'] });
/** Does this message want pictures from the network? */
export const hasRemote = (source) => /<img[^>]+(data-remote=|src=["']?https?:)/i.test(source || '');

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

/** <${MailBody} html designed images=${bool} terms=${[]} onMailto=${(address) => {}} /> */
export function MailBody({ html: source, designed = false, images = false, terms = [], onMailto }) {
  const ref = useRef(), mailto = useRef(onMailto);
  mailto.current = onMailto;
  useLayoutEffect(() => {
    const host = ref.current;
    const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
    const style = document.createElement('style'), box = document.createElement('div');
    style.textContent = BASE;
    box.className = `m${designed ? ' designed' : ''}`;
    box.append(clean(source, { designed }));
    for (const img of box.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '', remote = img.dataset.remote;
      if (src.startsWith('cid:')) { const u = pictureUrl(src.slice(4)); if (u) img.src = u; else img.remove(); continue; }
      if (!remote && !/^https?:/i.test(src)) continue;
      if (images) { if (remote) img.src = pictureUrl(remote) || ''; img.referrerPolicy = 'no-referrer'; continue; }
      const ph = document.createElement('span'); ph.className = 'ph'; ph.textContent = img.alt || 'Picture not loaded'; img.replaceWith(ph);
    }
    for (const a of box.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    for (const q of box.querySelectorAll('[data-quote]')) {
      if (q.closest('details')) continue;
      const d = document.createElement('details'), s = document.createElement('summary');
      s.textContent = 'Show earlier text'; d.append(s); q.replaceWith(d); d.append(q);
    }
    highlight(box, terms);
    root.replaceChildren(style, box);
    root.onclick = (e) => {
      const a = e.target.closest?.('a[href]');
      if (a && /^mailto:/i.test(a.getAttribute('href'))) { e.preventDefault(); mailto.current?.(decodeURIComponent(a.getAttribute('href').slice(7).split('?')[0])); }
    };
  }, [source, designed, images, terms.join('|')]);
  return html`<div class=${designed ? 'sheet designed' : 'sheet'}><div ref=${ref}></div></div>`;
}

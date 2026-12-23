// Message HTML on its way in and out.
//   incoming(html)  what a sender wrote -> what is stored: nothing in it can fetch, run or cover the app
//   outgoing(html)  what the editor wrote -> what other mail apps show
import { tokens, write, decode, VOID, toText } from './html.js';

const DROP = new Set(['script', 'title', 'iframe', 'object', 'embed', 'applet', 'noembed', 'noframes', 'frameset', 'template', 'svg', 'math', 'audio', 'video', 'textarea', 'select', 'xmp', 'plaintext']); // with their content
const GONE = new Set(['html', 'head', 'meta', 'link', 'base', 'frame', 'form', 'input', 'button', 'param', 'source', 'track', 'bgsound', 'basefont', 'keygen', 'dialog', 'slot', 'portal', 'noscript']); // only the tag itself
const ATTRS = new Set(['href', 'src', 'alt', 'title', 'width', 'height', 'align', 'valign', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'bgcolor', 'color', 'face', 'size', 'style', 'class', 'id', 'dir', 'lang', 'start', 'type', 'value', 'reversed', 'nowrap', 'noshade', 'hspace', 'vspace', 'role', 'name', 'summary', 'scope', 'headers', 'datetime', 'cite', 'open', 'data-quote', 'data-signature', 'data-ink', 'data-remote', 'hidden']);
const LOOSE = new Set(['p', 'li', 'dt', 'dd', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'colgroup', 'caption', 'body']); // often not closed
const PICTURE = /^data:image\/(png|jpe?g|gif|webp|bmp|avif)[;,]/i;
export const LIMIT = 6e6; // letters of HTML kept from one message

/** The address of a link or picture, without the characters that hide what it is. */
const address = (raw) => decode(raw || '').replace(/[\u0000-\u0020\u007f-\u00a0\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]+/g, (x) => (/^ +$/.test(x) ? ' ' : '')).trim();
const safeLink = (raw) => {
  const a = address(raw);
  if (/^\/\/[^/]/.test(a)) return `https:${a}`;
  return /^(https?:\/\/|mailto:|tel:|sms:|geo:|#)/i.test(a) ? a.replace(/ /g, '%20') : '';
};
const enc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Style rules without anything that fetches, runs or leaves the message's own place. */
export function css(source, { sheet = false } = {}) {
  let s = String(source).replace(/<!--|-->|[<\u0000]/g, '');
  if (/(?:\{[^{}]*){20}/.test(s)) return ''; // nobody nests rules this deep, and the window stops on thousands
  if (s.includes('/*')) { let out = '', i = 0; for (;;) { const a = s.indexOf('/*', i); if (a < 0) { out += s.slice(i); break; } out += s.slice(i, a); const b = s.indexOf('*/', a + 2); if (b < 0) break; i = b + 2; } s = out; }
  // Written as escapes, a harmful word would pass the checks below.
  if (s.includes('\\')) s = s.replace(/\\([0-9a-f]{1,6})\s?/gi, (all, h) => { const c = parseInt(h, 16); return c > 32 && c < 127 ? String.fromCharCode(c).replace(/[<"'\\{};]/, '') : all; }).replace(/\\([g-z(:@-])/gi, '$1');
  s = s.replace(/@import\b[^;]*(;|$)/gi, '').replace(/@(charset|namespace)\b[^;{]*;/gi, '').replace(/(-moz-binding|behavior|-ms-behavior)\s*:[^;}]*/gi, '')
    .replace(/expression\s*\(/gi, 'none(').replace(/(javascript|vbscript)\s*:/gi, '')
    .replace(/(?:url|image|image-set|src)\((?!\s*["']?data:image\/(?:png|jpe?g|gif|webp))[^)]{0,4000}\)?/gi, 'none')
    .replace(/position\s*:\s*(fixed|sticky|absolute)/gi, 'position:static');
  if (!sheet) return s;
  // The message is shown inside a box of the app, so rules for the page go to the box that takes its place.
  return s.replace(/@font-face\s{0,20}\{[^}]{0,3000}\}?/gi, '').replace(/(^|[},;\s>])(?:html\s{1,9})?body(?=\s{0,9}[,{.:#>[]|\s{1,9}[\w.#*[])/gi, '$1.mail-body').replace(/:host|::slotted|::part/gi, '.none');
}
const px = (v) => (/^\s*(\d+(?:\.\d+)?)\s*(px)?\s*(;|!|$)/i.exec(v || '') || [])[1];
/** A picture so small that it only reports that the message was opened. */
function isTracker(attrs) {
  const style = decode(attrs.get('style') || ''), side = (k) => px(new RegExp(`(?:^|[;\\s])${k}\\s*:([^;]*)`, 'i').exec(style)?.[1]) ?? px(attrs.get(k));
  const w = side('width'), h = side('height');
  return (w !== undefined && h !== undefined && +w <= 2 && +h <= 2) || (/display\s*:\s*none/i.test(style) && !attrs.get('alt'));
}
const skipper = () => { // leaves out an element with everything in it
  let name = null, depth = 0;
  return (tok) => {
    if (name) {
      if (tok.t === 'open' && tok.name === name && !VOID.has(name)) depth++;
      else if (tok.t === 'close' && tok.name === name && !--depth) name = null;
      return true;
    }
    if (tok.t !== 'open' || !DROP.has(tok.name)) return false;
    if (tok.name !== 'embed') { name = tok.name; depth = 1; }
    return true;
  };
};
/** One pass with the rules both ways share. `each(token)` may change an opening tag or return null to drop it. */
function rewrite(html, each) {
  const out = [], skip = skipper();
  let size = 0, deep = 0, over = 0; // elements in each other, and how many of them were left out
  for (const tok of tokens(html)) {
    if (size > LIMIT) break;
    if (skip(tok) || tok.t === 'close' && GONE.has(tok.name)) continue;
    if (tok.t !== 'text' && !VOID.has(tok.name) && !GONE.has(tok.name) && !LOOSE.has(tok.name)) {
      if (tok.t === 'open') { if (deep >= 300) { over++; continue; } deep++; } else if (over) { over--; continue; } else if (deep) deep--;
    }
    if (tok.t === 'open') {
      if (GONE.has(tok.name) || !/^[a-z][a-z0-9]{0,20}(:[a-z0-9]+)?$/.test(tok.name)) continue;
      for (const [k, v] of tok.attrs) {
        if (!ATTRS.has(k)) tok.attrs.delete(k);
        else if (k === 'href') { const a = tok.name === 'a' || tok.name === 'area' ? safeLink(v) : ''; if (a) tok.attrs.set(k, enc(a)); else tok.attrs.delete(k); } else if (k === 'style') tok.attrs.set(k, enc(css(decode(v))));
        else if ((k === 'src' || k === 'data-remote') && tok.name !== 'img') tok.attrs.delete(k);
        else if ((k === 'rowspan' || k === 'colspan') && !(parseInt(v, 10) <= 100)) tok.attrs.set(k, '100'); // thousands of cells of this size stop the window
      }
    }
    const done = each(tok, out);
    for (const x of Array.isArray(done) ? done : [done]) if (x) { out.push(x); size += (x.text || '').length + 8 + (x.attrs ? [...x.attrs.values()].reduce((n, v) => n + v.length + 8, 0) : 0); }
  }
  return out;
}
const open = (name, attrs = {}) => ({ t: 'open', name, attrs: new Map(Object.entries(attrs)) }), close = (name) => ({ t: 'close', name });

// --- in -----------------------------------------------------------------------------------------
/** -> { html, remote (does it want pictures from the network), designed } */
export function incoming(html, { forward = false } = {}) {
  let remote = 0, body = false, sheet = false;
  const list = rewrite(html, (tok) => {
    sheet ||= tok.name === 'style';
    if (tok.t === 'text') return tok.raw === 'style' ? { ...tok, text: css(tok.text, { sheet: true }) } : tok;
    if (tok.name === 'body') {
      if (body !== (tok.t === 'close')) return null; // only the first body, and its end
      const a = tok.attrs;
      if (tok.t === 'close') { body = null; return close('div'); }
      if (!sheet && !['bgcolor', 'style', 'class', 'dir'].some((k) => a.get(k))) { body = null; return null; }
      body = true;
      const style = [a.get('bgcolor') && `background-color:${a.get('bgcolor')}`, a.get('style')].filter(Boolean).join(';');
      return open('div', { class: `mail-body ${a.get('class') || ''}`.trim(), ...(style && { style }), ...(a.get('dir') && { dir: a.get('dir') }) });
    }
    if (tok.t !== 'open' || tok.name !== 'img') return tok;
    const a = tok.attrs, src = address(a.get('src') || a.get('data-remote'));
    a.delete('src'); a.delete('data-remote');
    if (/^(https?:)?\/\/[^/]/i.test(src)) {
      if (isTracker(a)) return null;
      remote++;
      a.set('data-remote', enc(src.startsWith('//') ? `https:${src}` : src));
    } else if (/^cid:/i.test(src)) a.set('src', enc(`cid:${contentId(src.slice(4))}`));
    else if (PICTURE.test(src)) a.set('src', enc(src));
    else if (!a.get('alt')) return null;
    return tok;
  });
  const quote = earlier(list, forward), own = quote ? [...list.slice(0, quote[0]), ...list.slice(quote[1])] : list;
  if (quote) list[quote[0]].attrs.set('data-quote', '');
  return { html: list.map(write).join('').trim(), remote: remote > 0, designed: isDesigned(own) };
}
/** A Content-ID as it is compared: without brackets and percent signs. */
export function contentId(s) {
  let v = String(s || '').trim().replace(/^<|>$/g, '');
  try { v = decodeURIComponent(v); } catch { /* a percent sign of its own */ }
  return v.replace(/[\s<>"'\u0000-\u001f]/g, '');
}

const QUOTES = /(^|\s)(gmail_quote|gmail_quote_container|yahoo_quoted|protonmail_quote|moz-cite|zmail_extra|tutanota_quote|gmail_extra)(\s|$)/i;
const looksQuoted = (tok) => tok.attrs.has('data-quote') || QUOTES.test(tok.attrs.get('class') || '') || (tok.name === 'blockquote' && /^cite$/i.test(tok.attrs.get('type') || ''));
const wordsOf = (list) => { let s = ''; for (const x of list) { if (x.t === 'text' && !x.raw) s += decode(x.text); else if (x.name === 'img') s += '*'; if (s.length > 4000) break; } return s.replace(/[\s\u00a0\u200b]+/g, ' ').trim(); };
/** Where the earlier message at the end begins and ends: [from, to] in the list. Not for forwarded mail, where it is the message. */
function earlier(list, forward) {
  if (forward) return null;
  const from = list.findIndex((x) => x.t === 'open' && !VOID.has(x.name) && looksQuoted(x));
  if (from < 0) return null;
  let depth = 0, to = from;
  for (; to < list.length; to++) { const x = list[to]; if (x.name !== list[from].name) continue; depth += x.t === 'open' ? 1 : -1; if (!depth) break; }
  const start = wordsOf(list.slice(from, to));
  if (/^[-_* ]*(forwarded message|begin forwarded|original message|weitergeleitete|message transféré|mensaje reenviado|messaggio inoltrato|mensagem encaminhada|doorgestuurd)/i.test(start) && !list[from].attrs.has('data-quote')) return null;
  // With an answer below or between the lines, the quote is part of the text.
  return wordsOf(list.slice(to)).length > 2 || !wordsOf(list.slice(0, from)) ? null : [from, Math.min(to + 1, list.length)];
}

// Rules every copy of Word, Outlook and Gmail adds to a plain letter.
const OFFICE = /mso|wordsection|emailstyle|ms-outlook|^(p|a|span|li|ol|ul|pre|code|tt|h[1-6]|blockquote|div|table|td|b|i|u|strong|em)?([:.][\w-]{1,40}){0,2}$/i;
const LAYOUT = /background|max-width|(^|[;\s])(padding|width|border|font-size|display)\s*:/i;
/** How much a style sheet looks like a layout of its own: 0 to 3. */
function sheetScore(sheet) {
  let score = 0;
  for (const rule of sheet.slice(0, 100000).split('}').slice(0, 500)) {
    const at = rule.lastIndexOf('{');
    if (at < 0) continue;
    const head = rule.slice(0, at).trim(), body = rule.slice(at + 1);
    if (/^@media/i.test(head)) return 3;
    if (head[0] === '@' || !body.trim() || head.length > 2000) continue;
    if (head.split(',').every((x) => OFFICE.test(x.trim()) && (!x.trim().startsWith('.') || /mso/i.test(x)))) continue;
    score += LAYOUT.test(body) ? 3 : 1;
    if (score >= 3) break;
  }
  return score;
}
const WHITE = /^(#?fff(fff)?|white|transparent|none|inherit|initial|unset|rgb\(255,?\s*255,?\s*255\)|rgba\(\d+,\s*\d+,\s*\d+,\s*0\)|window)\b/i;
/** Does the message bring its own layout (true), or is it a letter that can take the look of the app (false)? */
export function isDesigned(list) {
  let score = 0, tables = 0, pictures = 0;
  for (const tok of list) {
    if (score >= 3) return true;
    if (tok.t === 'text') { if (tok.raw === 'style') score += sheetScore(tok.text); continue; }
    if (tok.name === 'table') tables += tok.t === 'open' ? 1 : -1;
    if (tok.t !== 'open') continue;
    const a = tok.attrs, style = decode(a.get('style') || ''), block = /^(table|tr|td|th|tbody|div|section|center|p|h[1-6]|a)$/.test(tok.name);
    const back = /background(?:-color)?\s*:\s*([^;]+)/i.exec(style)?.[1].trim() || a.get('bgcolor');
    if (block && back && !WHITE.test(back)) score += tok.name === 'p' ? 1 : 2;
    if (tok.name === 'table') {
      if (tables > 2) score += 2; // tables in tables are layout
      if (a.get('role') === 'presentation') score += 2;
      const width = a.get('width') || /(?:^|[;\s])(?:max-)?width\s*:\s*([^;]+)/i.exec(style)?.[1] || '';
      if (/^\s*100%/.test(width) || parseInt(width, 10) >= 480) score += 1;
    }
    if (tok.name === 'center') score += 1;
    if (/max-width\s*:\s*[4-9]\d\dpx/i.test(style)) score += 2;
    if (tok.name === 'img' && a.has('data-remote') && ++pictures > 3) score += 1;
  }
  return score >= 3;
}

// --- out ----------------------------------------------------------------------------------------
const INK = { red: '#c8202f', orange: '#b45309', green: '#17693a', blue: '#1a43a8', purple: '#7c3aad', grey: '#6b7280' };
const SIZE = { 1: '11px', 2: '13px', 3: '15px', 4: '18px', 5: '24px', 6: '32px', 7: '48px' };
const FONT = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5";
const join = (...parts) => parts.filter(Boolean).map((s) => s.replace(/;\s*$/, '')).join(';');
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d., %]+\))$/i;

/**
 * What the editor holds as a complete HTML page. picture(address, attributes) says where a picture is now:
 * { cid } for one that is sent along, { url } for one on the web, null for one that is not there.
 * draft: keep the editor's own marks, so the draft opens as it was, here and on another device.
 */
export function outgoing(html, { picture = () => null, draft = false } = {}) {
  const fonts = [], marks = [], depth = [];
  let quoted = 0;
  const list = rewrite(html, (tok) => {
    if (tok.t === 'text') return tok.raw ? { ...tok, text: css(tok.text) } : tok;
    const { name, attrs } = tok, isOpen = tok.t === 'open';
    if (name === 'body') return null;
    if (isOpen && name === 'img') {
      const src = address(attrs.get('src')) || address(attrs.get('data-remote')), at = src && picture(src, attrs);
      attrs.delete('src'); attrs.delete('data-remote');
      if (at?.cid) attrs.set('src', enc(`cid:${at.cid}`)); else if (at?.url) attrs.set('src', enc(at.url));
      else return attrs.get('alt') ? { t: 'text', text: `[${attrs.get('alt')}]` } : null;
      if (!attrs.get('width') && !/width/i.test(attrs.get('style') || '')) attrs.set('style', join(attrs.get('style'), 'max-width:100%;height:auto'));
      return tok;
    }
    if (draft) return tok;
    if (isOpen) attrs.delete('id');
    if (name === 'font') {
      if (!isOpen) return fonts.pop() === undefined ? null : close('span');
      const color = INK[attrs.get('data-ink')] || (attrs.get('data-ink') !== 'none' && COLOR.test(attrs.get('color') || '') && attrs.get('color')), size = SIZE[attrs.get('size')];
      fonts.push(1);
      const style = join(attrs.get('style'), color && `color:${color}`, size && `font-size:${size}`);
      return open('span', style ? { style } : {});
    }
    if (name === 'mark') { if (isOpen) { marks.push(1); return open('span', { style: 'background-color:#ffe58a' }); } return marks.pop() ? close('span') : null; }
    if (name === 'div') { // the earlier message, the signature
      if (!isOpen) { if (!depth.length) return null; if (depth.pop()) quoted--; return tok; }
      const quote = attrs.has('data-quote'), sign = attrs.has('data-signature');
      depth.push(quote);
      if (quote) { quoted++; attrs.delete('data-quote'); attrs.set('class', 'gmail_quote'); }
      if (sign) { attrs.delete('data-signature'); attrs.set('class', 'signature'); attrs.set('style', join(attrs.get('style'), 'color:#5c6270;font-size:14px')); }
      return tok;
    }
    if (!isOpen) return tok;
    for (const k of ['data-ink', 'data-quote', 'data-signature']) attrs.delete(k);
    if (name === 'p' && !quoted) attrs.set('style', join('margin:0 0 .85em', attrs.get('style')));
    if (name === 'blockquote') { attrs.set('style', join('margin:0 0 .85em;padding-left:12px;border-left:2px solid #d5d9e0', attrs.get('style'))); if (quoted) { attrs.set('type', 'cite'); attrs.set('class', 'gmail_quote'); } }
    return tok;
  });
  const inner = list.map(write).join('');
  return `<!DOCTYPE html>\r\n<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><meta name="viewport" content="width=device-width"></head><body>${draft ? inner : `<div style="${FONT}">${inner}</div>`}</body></html>`;
}
/** The plain text that goes along with an HTML message. */
export const outgoingText = (html) => toText(html, { links: true });
/** The pictures an HTML text shows, in order, as addresses. */
export function pictures(html) {
  const out = [];
  for (const tok of tokens(html)) if (tok.t === 'open' && tok.name === 'img') { const a = address(tok.attrs.get('src')) || address(tok.attrs.get('data-remote')); if (a) out.push(a); }
  return out;
}

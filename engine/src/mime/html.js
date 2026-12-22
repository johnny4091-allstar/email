// Reads and rewrites message HTML without a browser. One pass from start to end, so hostile markup cannot make it slow.
// It never decides on its own that something is safe to run: the interface cleans everything once more before showing it.

// --- characters ---------------------------------------------------------------------------------
const LATIN = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
const GREEK = 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega';
const MORE = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", AMP: '&', LT: '<', GT: '>', QUOT: '"', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', fnof: 'ƒ', circ: 'ˆ', tilde: '˜', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e', rlm: '\u200f', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', dagger: '†', Dagger: '‡', bull: '•', hellip: '…', permil: '‰', prime: '′', Prime: '″', lsaquo: '‹', rsaquo: '›', oline: '‾', frasl: '⁄', euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔', crarr: '↵', lArr: '⇐', rArr: '⇒', hArr: '⇔', forall: '∀', part: '∂', exist: '∃', empty: '∅', isin: '∈', prod: '∏', sum: '∑', minus: '−', lowast: '∗', radic: '√', infin: '∞', cap: '∩', cup: '∪', int: '∫', asymp: '≈', ne: '≠', equiv: '≡', le: '≤', ge: '≥', loz: '◊', spades: '♠', clubs: '♣', hearts: '♥', diams: '♦', sigmaf: 'ς', check: '✓', star: '☆', starf: '★', phone: '☎', NewLine: '\n', Tab: '\t', comma: ',', period: '.', colon: ':', excl: '!', quest: '?', num: '#', dollar: '$', percnt: '%', lpar: '(', rpar: ')', ast: '*', plus: '+', sol: '/', equals: '=', commat: '@', lowbar: '_', nbhy: '\u2011', hyphen: '‐' };
const NAMED = new Map(Object.entries(MORE));
LATIN.split(' ').forEach((n, i) => NAMED.set(n, String.fromCharCode(160 + i)));
GREEK.split(' ').forEach((n, i) => { if (n !== '-') { NAMED.set(n, String.fromCharCode(913 + i)); NAMED.set(n.toLowerCase(), String.fromCharCode(945 + i)); } });
const OLD = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ'; // &#128; … &#159; mean the old Windows characters
function numeric(code) {
  if (code >= 128 && code < 160) return OLD[code - 128];
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code < 0xe000) ? '\ufffd' : String.fromCodePoint(code);
}
/** Character references to characters. Unknown ones stay as written. */
export const decode = (s) => (s.includes('&') ? s.replace(/&(?:#(\d{1,8});?|#x([0-9a-f]{1,7});?|([a-z][a-z0-9]{1,8})(;?))/gi, (all, dec, hex, name, semi) => {
  if (dec) return numeric(+dec);
  if (hex) return numeric(parseInt(hex, 16));
  return (semi || name.length > 3 || /^(amp|lt|gt|reg|not|yen|uml|eth|shy|deg)$/i.test(name) ? NAMED.get(name) : null) ?? all;
}) : s);
export const escape = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// --- reading tags -------------------------------------------------------------------------------
const RAW = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);
export const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'basefont', 'bgsound', 'keygen', 'frame']);
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12;

/** Attributes from `i` on, up to the end of the tag: [attributes, next position]. Values stay as written. */
function attributes(s, i) {
  const n = s.length, list = new Map();
  while (i < n) {
    let c = s.charCodeAt(i);
    if (isSpace(c) || c === 47) { i++; continue; }
    if (c === 62) return [list, i + 1];
    const from = i++;
    while (i < n && (c = s.charCodeAt(i)) !== 61 && c !== 62 && c !== 47 && !isSpace(c)) i++;
    const name = s.slice(from, i).toLowerCase();
    while (i < n && isSpace(s.charCodeAt(i))) i++;
    let value = '';
    if (s[i] === '=') {
      i++;
      while (i < n && isSpace(s.charCodeAt(i))) i++;
      const q = s[i];
      if (q === '"' || q === "'") {
        const end = s.indexOf(q, i + 1);
        if (end < 0) return [list, n]; // like a browser: an open quote swallows the rest
        value = s.slice(i + 1, end); i = end + 1;
      } else {
        const at = i;
        while (i < n && (c = s.charCodeAt(i)) !== 62 && !isSpace(c)) i++;
        value = s.slice(at, i);
      }
    }
    if (!list.has(name) && list.size < 200) list.set(name, value);
  }
  return [list, n];
}
/**
 * The pieces of an HTML text: { t: 'text', text } | { t: 'open', name, attrs } | { t: 'close', name }.
 * Comments and declarations are left out. The content of script, style and the like is one text piece with `raw`.
 */
export function* tokens(source) {
  const s = String(source ?? ''), n = s.length;
  let i = 0, text = 0;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) break;
    const c = s.charCodeAt(lt + 1), closing = c === 47 && isLetter(s.charCodeAt(lt + 2));
    if (!isLetter(c) && !closing && c !== 33 && c !== 63 && c !== 47) { i = lt + 1; continue; }
    if (lt > text) yield { t: 'text', text: s.slice(text, lt) };
    if (!isLetter(c) && !closing) {
      let end;
      if (s.startsWith('<!--', lt)) end = /^>|^->/.test(s.slice(lt + 4, lt + 6)) ? s.indexOf('>', lt + 4) + 1 : s.indexOf('-->', lt + 4) + 3;
      else end = s.indexOf('>', lt + 1) + 1;
      i = text = end < lt + 3 ? n : end;
      continue;
    }
    let j = lt + (closing ? 2 : 1);
    const from = j;
    while (j < n && !isSpace(s.charCodeAt(j)) && s.charCodeAt(j) !== 62 && s.charCodeAt(j) !== 47) j++;
    const name = s.slice(from, j).toLowerCase(), [attrs, next] = attributes(s, j);
    i = text = next;
    if (closing) { yield { t: 'close', name }; continue; }
    yield { t: 'open', name, attrs };
    if (!RAW.has(name)) continue;
    const re = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
    re.lastIndex = next;
    const end = re.exec(s)?.index ?? n;
    if (end > next) yield { t: 'text', text: s.slice(next, end), raw: name };
    i = text = end;
  }
  if (text < n) yield { t: 'text', text: s.slice(text) };
}
const attr = (tok, name) => decode(tok.attrs?.get(name) || '');
const quoteAttr = (v) => v.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function write(tok) {
  if (tok.t === 'text') return tok.raw ? tok.text : tok.text.replace(/</g, '&lt;');
  if (tok.t === 'close') return VOID.has(tok.name) ? '' : `</${tok.name}>`;
  let out = `<${tok.name}`;
  for (const [k, v] of tok.attrs) out += v === '' ? ` ${k}` : ` ${k}="${quoteAttr(v)}"`;
  return `${out}>`;
}

// --- to plain text ------------------------------------------------------------------------------
const PARA = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'dl', 'table', 'pre', 'figure']);
const LINE = new Set(['div', 'tr', 'li', 'dt', 'dd', 'section', 'article', 'header', 'footer', 'center', 'address', 'main', 'aside', 'nav', 'fieldset', 'form', 'caption', 'thead', 'tbody', 'tfoot', 'body', 'html', 'figcaption', 'details', 'summary', 'option']);
const SKIP = new Set(['script', 'style', 'title', 'head', 'template', 'noframes', 'noembed', 'iframe', 'object', 'svg', 'math', 'select', 'textarea']);
const isHidden = (tok) => tok.attrs?.has('hidden') || /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|(^|[;\s])max-height\s*:\s*0(px|pt|em|%)?\s*(;|!|$)/i.test(attr(tok, 'style'));

/**
 * Plain text of an HTML message. links: write addresses behind linked words. hidden: keep text a sender hid
 * (the preview line is often hidden). limit: stop after about so many letters.
 */
export function toText(html, { links = false, hidden = false, limit = 2e6 } = {}) {
  let breaks = 0, gap = false, quote = 0, before = 0, pre = 0, skip = null, skipDepth = 0, link = null, last = '', size = 0;
  const out = [], lists = []; // lists: the counters of open lists, 0 for bullets
  const put = (text) => {
    if (breaks && last) { out.push(`\n${'> '.repeat(Math.min(before, quote)).trimEnd()}`.repeat(breaks - 1), '\n'); gap = false; }
    if (breaks || !last) { out.push('> '.repeat(quote)); before = quote; last = ' '; }
    if (gap && !/\s/.test(last)) { out.push(' '); if (link) link.said += ' '; }
    breaks = 0; gap = false;
    out.push(text);
    if (link) link.said += text;
    if (text) last = text.at(-1);
    size += text.length;
  };
  const line = (k) => { breaks = Math.max(breaks, k); };
  for (const tok of tokens(html)) {
    if (size > limit) break;
    if (skip) {
      if (tok.t === 'open' && tok.name === skip) skipDepth++;
      else if (tok.t === 'close' && tok.name === skip && !--skipDepth) skip = null;
      else if (skip === 'p' && tok.t === 'open' && (PARA.has(tok.name) || LINE.has(tok.name))) skip = null; // a paragraph ends by itself
      if (skip || tok.t === 'close') continue;
    }
    if (tok.t === 'text') {
      if (tok.raw && SKIP.has(tok.raw)) continue;
      const text = decode(tok.text);
      if (pre) { text.split(/\r?\n/).forEach((l, i) => { if (i) { if (breaks) put(''); breaks = 1; } if (l) put(l); }); continue; }
      const words = text.replace(/[ \t\r\n\f]+/g, ' ');
      if (words === ' ' || !words) { gap ||= !!words; continue; }
      if (words[0] === ' ') gap = true;
      if (breaks) gap = false;
      put(words.trim().length ? words.replace(/^ | $/g, '') : words);
      if (words.endsWith(' ')) gap = true;
      continue;
    }
    const { name } = tok, open = tok.t === 'open';
    if (open && !VOID.has(name) && (SKIP.has(name) || (!hidden && isHidden(tok)))) { if (name !== 'body') { skip = name; skipDepth = 1; } continue; }
    if (name === 'br') { if (open) { if (breaks) put(''); breaks = 1; } continue; }
    if (name === 'hr') { line(1); put('-----'); line(1); continue; }
    if (name === 'img') { const alt = open && attr(tok, 'alt').trim(); if (alt && alt.length < 200 && !(!hidden && isHidden(tok))) put(links ? `[${alt}]` : alt); continue; }
    if (name === 'td' || name === 'th') { gap = true; continue; }
    if (name === 'a') {
      if (open) link = links ? { href: attr(tok, 'href').trim(), said: '' } : null;
      else if (link) {
        const said = link.said.trim(), href = link.href.replace(/^mailto:/i, '');
        if (/^(https?:|mailto:|tel:)/i.test(link.href) && said && !said.includes(href) && href.replace(/\/$/, '') !== said) put(` <${href.replace(/\s/g, '%20')}>`);
        link = null;
      }
      continue;
    }
    if (name === 'pre') pre = Math.max(0, pre + (open ? 1 : -1));
    if (name === 'ul' || name === 'ol') { line(lists.length > (open ? 0 : 1) ? 1 : 2); if (open) lists.push(name === 'ol' ? 1 : 0); else lists.pop(); continue; }
    if (name === 'blockquote') { line(2); quote = Math.max(0, Math.min(quote + (open ? 1 : -1), 20)); continue; }
    if (name === 'li' && open) { line(1); const k = lists.length - 1; put(`${'  '.repeat(Math.max(0, k))}${lists[k] > 0 ? `${lists[k]++}. ` : '- '}`); continue; }
    if (PARA.has(name)) line(2); else if (LINE.has(name)) line(1);
  }
  return out.join('').replace(/\u00a0/g, ' ').split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n{4,}/g, '\n\n\n').trimEnd();
}

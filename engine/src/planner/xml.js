// A small reader for the XML that calendar and contact servers send. No entities of their own, no external files.
const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => { if (e[0] !== '#') return NAMED[e] ?? all; const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : ''; });
export const escapeXml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/** Text to a tree of { name: 'local name', ns, attrs, children, text }. Returns null when it is not XML. */
export function parseXml(text) {
  const root = { name: '', ns: '', attrs: {}, children: [], text: '', scope: { xml: 'http://www.w3.org/XML/1998/namespace' } }, stack = [root], len = text.length;
  let i = 0;
  while (i < len) {
    const lt = text.indexOf('<', i), top = stack.at(-1);
    if (lt < 0) { top.text += decode(text.slice(i)); break; }
    if (lt > i) top.text += decode(text.slice(i, lt));
    const skipTo = (end) => { const e = text.indexOf(end, lt); return e < 0 ? len : e + end.length; };
    if (text.startsWith('<!--', lt)) { i = skipTo('-->'); continue; }
    if (text.startsWith('<![CDATA[', lt)) { const e = text.indexOf(']]>', lt); top.text += text.slice(lt + 9, e < 0 ? len : e); i = e < 0 ? len : e + 3; continue; }
    if (text[lt + 1] === '?') { i = skipTo('?>'); continue; }
    if (text[lt + 1] === '!') { i = skipTo('>'); continue; }
    if (text[lt + 1] === '/') { if (stack.length > 1) stack.pop(); i = skipTo('>'); continue; }
    let gt = lt + 1, quote = '';
    for (; gt < len; gt++) { const c = text[gt]; if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break; }
    const inner = text.slice(lt + 1, gt), closed = inner.endsWith('/'), m = /^[^\s/]+/.exec(inner);
    i = gt + 1;
    if (!m) return null;
    const attrs = {}, scope = Object.create(top.scope), re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    re.lastIndex = m[0].length;
    for (let a = re.exec(inner); a; a = re.exec(inner)) { const v = decode(a[3] ?? a[4] ?? ''); if (a[1] === 'xmlns') scope[''] = v; else if (a[1].startsWith('xmlns:')) scope[a[1].slice(6)] = v; else attrs[a[1].slice(a[1].indexOf(':') + 1)] = v; }
    const colon = m[0].indexOf(':'), node = { name: m[0].slice(colon + 1), ns: scope[colon > 0 ? m[0].slice(0, colon) : ''] || '', attrs, children: [], text: '', scope };
    top.children.push(node);
    if (!closed) { stack.push(node); if (stack.length > 200) return null; }
  }
  return root.children[0] ? root : null;
}
export const DAV = 'DAV:', CAL = 'urn:ietf:params:xml:ns:caldav', CARD = 'urn:ietf:params:xml:ns:carddav';
export const child = (n, name, ns) => n?.children.find((c) => c.name === name && (!ns || c.ns === ns));
export const childrenOf = (n, name, ns) => (n?.children || []).filter((c) => c.name === name && (!ns || c.ns === ns));
/** Follow a path of names. */
export const at = (n, ...names) => names.reduce((x, name) => child(x, name), n);
export const textAt = (n, ...names) => (at(n, ...names)?.text || '').trim();

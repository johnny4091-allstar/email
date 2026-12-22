// Content lines: the text format shared by iCalendar (RFC 5545) and vCard (RFC 2426, RFC 6350).
// What is read and not changed is written back exactly as it came, so nothing another program stored is lost.
//
// A block is { name, props: [prop], blocks: [block] }, a prop { group, name, params: [[NAME, [value, …]]], value, raw? }.
// Props are never changed in place: replacing one drops `raw`, the line as it was read.

const utf8 = new TextDecoder(), encoder = new TextEncoder();

/** Bytes to text. Lines may be folded in the middle of a character, so they are joined before decoding. */
export function textOf(bytes) {
  if (typeof bytes === 'string') return bytes;
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 13 && bytes[i + 1] === 10 && (bytes[i + 2] === 32 || bytes[i + 2] === 9)) { i += 2; continue; }
    if (b === 10 && (bytes[i + 1] === 32 || bytes[i + 1] === 9)) { i += 1; continue; }
    out[n++] = b;
  }
  return utf8.decode(out.subarray(0, n));
}

const uncaret = (s) => s.replace(/\^([n^'])/g, (_, c) => (c === 'n' ? '\n' : c === "'" ? '"' : '^')); // RFC 6868

function parseLine(line) {
  // The value starts at the first colon outside quotes.
  let i = 0, quoted = false;
  for (; i < line.length; i++) { const c = line[i]; if (c === '"') quoted = !quoted; else if (c === ':' && !quoted) break; }
  if (i === line.length) { i = line.indexOf(':'); if (i < 0) return null; }
  const head = line.slice(0, i), value = line.slice(i + 1), parts = [];
  let part = ''; quoted = false;
  for (const c of head) { if (c === '"') quoted = !quoted; if (c === ';' && !quoted) { parts.push(part); part = ''; } else part += c; }
  parts.push(part);
  const [first, ...rest] = parts, dot = first.indexOf('.');
  const name = first.slice(dot + 1).trim().toUpperCase();
  if (!name) return null;
  const params = rest.filter(Boolean).map((p) => {
    const eq = p.indexOf('=');
    if (eq < 0) return ['TYPE', [p]]; // vCard 2.1: TEL;HOME:…
    const list = [];
    let x = '', q = false;
    for (const c of p.slice(eq + 1)) { if (c === '"') q = !q; else if (c === ',' && !q) { list.push(x); x = ''; } else x += c; }
    return [p.slice(0, eq).trim().toUpperCase(), [...list, x].map(uncaret)];
  });
  return { group: dot > 0 ? first.slice(0, dot) : '', name, params, value, raw: line };
}

/** Text to a tree. Broken lines are skipped; a block that never ends is closed at the end of the text. */
export function parse(text) {
  const root = { name: '', props: [], blocks: [] }, stack = [root];
  for (const line of text.replace(/^\uFEFF/, '').replace(/\r?\n[ \t]/g, '').split(/\r\n|\n|\r/)) {
    const p = line && parseLine(line);
    if (!p) continue;
    if (p.name === 'BEGIN') { const b = { name: p.value.trim().toUpperCase(), props: [], blocks: [] }; stack.at(-1).blocks.push(b); stack.push(b); } else if (p.name === 'END') {
      const name = p.value.trim().toUpperCase(), at = stack.findLastIndex((b) => b.name === name);
      if (at > 0) stack.length = at;
    } else stack.at(-1).props.push(p);
  }
  return root;
}

const controls = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
/** One line can never become two, whatever the text holds. */
const oneLine = (s) => String(s).replace(/\r\n|\n|\r/g, '\\n').replace(controls, '');
const paramValue = (v) => { const s = String(v).replace(/"/g, "'").replace(/[\r\n\t]+/g, ' ').replace(controls, ''); return /[,;:]/.test(s) || !s ? `"${s}"` : s; };
const SPELL = { 'X-ABLABEL': 'X-ABLabel' }; // Apple is particular about this one
const lineOf = (p) => p.raw ?? `${p.group ? `${p.group}.` : ''}${SPELL[p.name] || p.name}${p.params.map(([k, list]) => `;${k}=${list.map(paramValue).join(',')}`).join('')}:${oneLine(p.value)}`;

/** Lines longer than 75 bytes are folded, never inside a character. */
function fold(line) {
  if (line.length <= 75 && encoder.encode(line).length <= 75) return line;
  const out = [];
  let part = '', size = 0;
  for (const c of line) {
    const code = c.codePointAt(0), n = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (size + n > 75) { out.push(part); part = ' '; size = 1; }
    part += c; size += n;
  }
  return [...out, part].join('\r\n');
}
export function write(block) {
  const lines = [];
  const walk = (b) => { lines.push(`BEGIN:${b.name}`); for (const p of b.props) lines.push(fold(lineOf(p))); b.blocks.forEach(walk); lines.push(`END:${b.name}`); };
  if (block.name) walk(block); else block.blocks.forEach(walk);
  return `${lines.join('\r\n')}\r\n`;
}

export const escape = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\n|\r/g, '\\n');
export const unescape = (s) => String(s ?? '').replace(/\\(.)/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
/** Split at a separator that is not escaped, and unescape the pieces. */
export function splitValue(value, by = ';') {
  const out = [];
  let x = '';
  for (let i = 0; i < value.length; i++) { const c = value[i]; if (c === '\\' && i + 1 < value.length) { x += c + value[++i]; } else if (c === by) { out.push(x); x = ''; } else x += c; }
  return [...out, x].map(unescape);
}

export const prop = (name, value, params = {}, group = '') => ({ group, name, params: Object.entries(params).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, Array.isArray(v) ? v : [v]]), value: String(value) });
export const block = (name, props = [], blocks = []) => ({ name, props, blocks });
export const first = (b, name) => b.props.find((p) => p.name === name);
export const every = (b, name) => b.props.filter((p) => p.name === name);
export const param = (p, name) => p?.params.find(([k]) => k === name)?.[1][0];
export const paramList = (p, name) => (p?.params || []).filter(([k]) => k === name).flatMap(([, v]) => v);
/** The same property with some parameters changed; null removes one. */
export const withParams = (p, changes) => {
  const params = p.params.filter(([k]) => !(k in changes));
  for (const [k, v] of Object.entries(changes)) if (v != null) params.push([k, Array.isArray(v) ? v : [v]]);
  return { group: p.group, name: p.name, params, value: p.value };
};
/** Replace every property of a name with the given ones, at the place of the first. No list removes them. */
export function put(b, name, ...list) {
  const at = b.props.findIndex((p) => p.name === name), rest = b.props.filter((p) => p.name !== name);
  b.props = at < 0 ? [...rest, ...list] : [...rest.slice(0, at), ...list, ...rest.slice(at)];
}
export const text = (b, name) => { const p = first(b, name); return p ? unescape(p.value) : ''; };
export const copy = (b) => ({ name: b.name, props: [...b.props], blocks: b.blocks.map(copy) });

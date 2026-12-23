// Bytes, base64, transfer encodings and character sets, with web standards only.
export const utf8 = (s) => new TextEncoder().encode(s);
export const fromUtf8 = (b) => new TextDecoder().decode(b);
/** One character per byte, for looking at structure whatever the charset is. */
export function latin1(bytes, from = 0, to = bytes.length) {
  let out = '';
  for (let i = from; i < to; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(to, i + 8192)));
  return out;
}
export function concat(list) {
  const out = new Uint8Array(list.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of list) { out.set(b, at); at += b.length; }
  return out;
}
/** A plain Uint8Array over whatever holds the bytes: a Buffer, an ArrayBuffer, another view, a list of numbers. */
export function toBytes(x) {
  if (x == null) return new Uint8Array(0);
  if (typeof x === 'string') return utf8(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  if (x instanceof ArrayBuffer || Object.prototype.toString.call(x) === '[object ArrayBuffer]') return new Uint8Array(x);
  return Uint8Array.from(Array.isArray(x) ? x : Object.values(x));
}
export function toBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 24573) out += btoa(latin1(bytes, i, Math.min(bytes.length, i + 24573))); // a multiple of 3, so the pieces join
  return out;
}
/** Decodes what it can: other characters are skipped and a cut-off end is dropped. */
export function fromBase64(text) {
  let s = String(text).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  if (s.length % 4 === 1) s = s.slice(0, -1);
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const HEX = /^[0-9a-f]{2}$/i;
export function fromQuotedPrintable(bytes) {
  const s = latin1(bytes).replace(/(?<![ \t])[ \t]+(?=\r?\n|$)/g, ''), out = new Uint8Array(s.length);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '=') { out[n++] = s.charCodeAt(i); continue; }
    const pair = s.slice(i + 1, i + 3);
    if (HEX.test(pair)) { out[n++] = parseInt(pair, 16); i += 2; } else if (s[i + 1] === '\n') i += 1; else if (pair === '\r\n') i += 2; else if (i + 2 < s.length) out[n++] = 61;
  }
  return out.subarray(0, n);
}
/** Undo a Content-Transfer-Encoding. The bytes may be the first piece of a longer part. */
export function decodeTransfer(bytes, encoding) {
  const e = String(encoding || '').trim().toLowerCase();
  if (e === 'base64') return fromBase64(latin1(bytes));
  if (e === 'quoted-printable') return fromQuotedPrintable(bytes);
  return bytes;
}
const ALIAS = { 'utf8': 'utf-8', 'cp1252': 'windows-1252', 'cp1251': 'windows-1251', 'cp1250': 'windows-1250', 'iso-8859-8-i': 'iso-8859-8', 'ks_c_5601-1987': 'euc-kr', 'cp949': 'euc-kr', 'cp932': 'shift_jis', 'cp936': 'gbk', 'ansi_x3.4-1968': 'windows-1252', 'us-ascii': 'windows-1252', 'x-unknown': '' };
function decoder(label) {
  const name = String(label || '').trim().replace(/^["']|["']$/g, '').toLowerCase();
  try { return new TextDecoder(ALIAS[name] ?? name); } catch { return null; }
}
/**
 * Text from bytes. Labels are often wrong, UTF-8 hardly ever looks valid by accident, so it wins unless there is too
 * little to tell and the label names another charset. `cut` allows a character cut off at the end.
 */
export function decodeCharset(bytes, label, { cut = false } = {}) {
  const name = String(label || '').trim().toLowerCase(), west = /^["']?(us-ascii|ascii|utf-?8|iso-8859-1|latin1|windows-1252|x-unknown|unknown-8bit|default)?["']?$/.test(name);
  // These are written with plain ASCII bytes, so they would pass for UTF-8.
  if (/^["']?(iso-2022|hz-|utf-16|utf-7)/.test(name)) { const d = decoder(name); if (d) return d.decode(bytes); }
  const named = west ? null : decoder(name); // null: a name nobody knows
  let high = 0;
  for (let i = 0; i < bytes.length && high < 12; i++) if (bytes[i] > 127) high++;
  if (!named || !high || high >= 12) try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut }); } catch { /* not UTF-8 */ }
  return (named || new TextDecoder('windows-1252')).decode(bytes, { stream: cut });
}
/** Joins the lines a sender broke for the wire (RFC 3676, format=flowed). */
export function unflow(text, delsp = false) {
  const out = [];
  let open = false, depth = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    let d = 0;
    while (raw[d] === '>') d++;
    let l = raw.slice(d);
    if (l[0] === ' ') l = l.slice(1);
    const sign = l === '-- ', soft = l.endsWith(' ') && !sign, piece = soft && delsp ? l.slice(0, -1) : l;
    if (open && d === depth && !sign) out[out.length - 1] += piece; else out.push((d ? `${'>'.repeat(d)} ` : '') + piece);
    open = soft; depth = d;
  }
  return out.join('\n');
}

/** A short, stable, safe name for something: hex of SHA-256. */
export async function digest(x, length = 32) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', toBytes(x)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, length);
}

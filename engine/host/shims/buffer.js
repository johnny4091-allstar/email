// node:buffer for the WebView: the `buffer` package, with the platform's own fast text and base64 code where it has it.
import { Buffer, SlowBuffer, kMaxLength } from 'buffer/index.js';

const UTF8 = /^(utf-?8)?$/i, BASE64 = /^base64(url)?$/i;
const native = typeof Uint8Array.prototype.toBase64 === 'function' && typeof Uint8Array.fromBase64 === 'function';
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const plain = Buffer.prototype.toString, from = Buffer.from, byteLength = Buffer.byteLength, isEncoding = Buffer.isEncoding;
const wrap = (bytes) => from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

Buffer.prototype.toString = function toString(encoding, start = 0, end = this.length) {
  start = Math.max(0, start | 0); end = Math.max(start, Math.min(end, this.length));
  if (encoding === undefined || UTF8.test(encoding)) return decoder.decode(this.subarray(start, end));
  if (BASE64.test(encoding)) {
    const url = /url/i.test(encoding);
    if (native) return Uint8Array.prototype.toBase64.call(this.subarray(start, end), url ? { alphabet: 'base64url', omitPadding: true } : {});
    const text = plain.call(this, 'base64', start, end);
    return url ? text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : text;
  }
  return plain.call(this, encoding, start, end);
};
Buffer.from = function (value, encoding, length) {
  if (typeof value === 'string') {
    if (encoding === undefined || UTF8.test(encoding)) return wrap(encoder.encode(value));
    if (BASE64.test(encoding)) {
      // The package reads the same input as Node (both alphabets, line breaks, no padding); the fast way takes only clean text.
      if (native && value.length > 1000 && !/[-_]/.test(value)) try { return wrap(Uint8Array.fromBase64(value, { lastChunkHandling: 'loose' })); } catch { /* the slow way */ }
      return from(value, 'base64');
    }
  }
  return from(value, encoding, length);
};
Buffer.byteLength = (value, encoding) => byteLength(value, typeof encoding === 'string' && /^base64url$/i.test(encoding) ? 'base64' : encoding);
Buffer.isEncoding = (name) => isEncoding(name) || /^base64url$/i.test(String(name));

export { Buffer, SlowBuffer, kMaxLength };
export const constants = { MAX_LENGTH: kMaxLength, MAX_STRING_LENGTH: 0x1fffffe8 };
export const { atob, btoa, Blob, File } = globalThis;
export default { Buffer, SlowBuffer, kMaxLength, constants, atob, btoa, Blob, File };

// node:crypto as far as mail needs it. Web Crypto only answers later, so the hashes come from @noble/hashes.
// MD5 and SHA-1 are here for old protocols (CRAM-MD5, message keys), never to protect anything of ours.
import { md5, sha1 } from '@noble/hashes/legacy.js';
import { sha224, sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { Buffer } from './buffer.js';

const HASHES = { md5, sha1, sha224, sha256, sha384, sha512 };
const hashFor = (name) => { const h = HASHES[String(name).toLowerCase().replace('-', '')]; if (!h) throw new Error(`Digest method not supported: ${name}`); return h; };
const bytes = (data, encoding) => (typeof data === 'string' ? Buffer.from(data, encoding) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
const wrap = (state) => ({
  update(data, encoding) { state.update(bytes(data, encoding)); return this; },
  digest(encoding) { const out = Buffer.from(state.digest()); return encoding && encoding !== 'buffer' ? out.toString(encoding) : out; },
});
export const createHash = (name) => wrap(hashFor(name).create());
export const createHmac = (name, key) => wrap(hmac.create(hashFor(name), bytes(key)));
export function randomBytes(size, done) {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, i + 65536));
  if (!done) return out;
  queueMicrotask(() => done(null, out));
}
export const randomInt = (min, max) => { if (max === undefined) [min, max] = [0, min]; return min + (randomBytes(6).readUIntBE(0, 6) % (max - min)); };
export const randomUUID = () => globalThis.crypto.randomUUID();
export const getHashes = () => Object.keys(HASHES);
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) throw new RangeError('Input buffers must have the same byte length');
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
export const createSign = () => { throw new Error('createSign is not available on Android'); };
export const webcrypto = globalThis.crypto, subtle = webcrypto.subtle, getRandomValues = (a) => webcrypto.getRandomValues(a);
export default { createHash, createHmac, randomBytes, randomInt, randomUUID, getHashes, timingSafeEqual, createSign, webcrypto, subtle, getRandomValues };

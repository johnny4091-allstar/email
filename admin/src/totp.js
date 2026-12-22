// The second step of signing in: six digits that change every 30 seconds (RFC 4226 and RFC 6238).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8 | b) & 0xffff; bits += 8;
    while (bits >= 5) { out += ABC[value >> (bits -= 5) & 31]; }
  }
  return bits ? out + ABC[value << (5 - bits) & 31] : out;
}
export function unbase32(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const c of text.toUpperCase().replace(/[\s=-]/g, '')) {
    const at = ABC.indexOf(c);
    if (at < 0) throw new Error('not base32');
    value = (value << 5 | at) & 0xffff; bits += 5;
    if (bits >= 8) out.push(value >> (bits -= 8) & 255);
  }
  return Buffer.from(out);
}

export function hotp(secret, counter, { digits = 6, algorithm = 'sha1' } = {}) {
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, secret).update(count).digest(), at = mac.at(-1) & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}
export const stepOf = (ms) => Math.floor(ms / 30000);
export const totp = (secret, ms, options) => hotp(secret, stepOf(ms), options);

export const newSecret = () => base32(randomBytes(20));
export const otpauth = (secret, email, issuer = 'Aerogram updates') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;

/** The time step a code belongs to, or 0. One step early or late is fine, a step that was used before is not. */
export function matches(secret, code, now, used = 0) {
  if (!/^\d{6}$/.test(code)) return 0;
  const key = unbase32(secret), at = stepOf(now);
  let found = 0;
  for (const step of [at - 1, at, at + 1]) if (timingSafeEqual(Buffer.from(hotp(key, step)), Buffer.from(code)) && step > used) found = step;
  return found;
}

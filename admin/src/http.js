// The small parts of a web server this needs: refusals, bodies, cookies, answers.
import { isIP } from 'node:net';

/** Something a person did that cannot be done. `message` says what happened, `help` what to do. */
export class Refusal extends Error {
  constructor(status, code, message, help, more) { super(message); Object.assign(this, { status, code, help, more }); }
}
export const refuse = (status, code, message, help, more) => { throw new Refusal(status, code, message, help, more); };

export const SAFE = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

/** The path and the question of a request, exactly as sent. Nothing is resolved or decoded: a proxy in front must see the same path as we do. */
export function pathOf(req) {
  const at = req.url.indexOf('?'), path = at < 0 ? req.url : req.url.slice(0, at);
  if (!/^\/[\w.~/-]*$/.test(path) || /\/\/|\/\.\.?(\/|$)/.test(path)) refuse(400, 'address', 'There is nothing at this address.');
  return { path, query: new URLSearchParams(at < 0 ? '' : req.url.slice(at)) };
}

/** ms: how long the sender may take. Nobody keeps a request open. */
export async function readJson(req, { most = 128 * 1024, ms = 20000 } = {}) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) refuse(415, 'type', 'This address expects JSON.');
  const parts = [], late = setTimeout(() => req.destroy(new Refusal(408, 'slow', 'The request took too long.')), ms);
  let size = 0;
  try {
    for await (const part of req) {
      if ((size += part.length) > most) refuse(413, 'size', 'That is too long.');
      parts.push(part);
    }
  } finally { clearTimeout(late); }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* answered below */ }
  return refuse(400, 'json', 'This address expects JSON.');
}

export function sendJson(res, status, value, headers = {}) {
  const body = value === undefined ? '' : JSON.stringify(value);
  res.writeHead(status, { ...SAFE, 'cache-control': 'no-store', ...(body && { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) }), ...headers });
  res.end(body);
}

export function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}
export const cookie = (name, value, seconds) => `__Host-${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;

/** The visitor's address, for limits. Behind a proxy it is the last entry of the header the proxy writes; without one no header means anything. */
export function addressOf(req, header) {
  const told = header && String(req.headers[header] || '').split(',').at(-1).trim();
  const ip = (told && isIP(told) ? told : req.socket.remoteAddress || '').replace(/^::ffff:(?=\d+\.)/i, '').split('%')[0];
  if (isIP(ip) !== 6) return ip;
  // One household or server owns a whole /64 of IPv6 addresses.
  const [head, tail = ''] = ip.split('::'), a = head.split(':').filter(Boolean), b = tail.split(':').filter(Boolean);
  const full = ip.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return `${full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':')}::`;
}

/** What a Range header asks for: { start, end }, null for the whole file, false when it lies outside. */
export function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null; // several ranges at once get the whole file, which the standard allows
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (m[1] && m[2] && Number(m[2]) < start) return null;
  return start < size && start <= end ? { start, end } : false;
}

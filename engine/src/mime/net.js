// Pictures from the web, for messages the person allowed them in. The address comes from a stranger, so it may not be
// used to look around in the person's own network, and the answer has to be a picture.
import { MailError, lower } from '../util.js';
import { sniff } from './names.js';

const LIMIT = 10e6, HOPS = 5;
const GENERIC = { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,image/*;q=0.5', 'User-Agent': 'Mozilla/5.0' };

const v4 = (s) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s); return m && m.slice(1).every((x) => +x < 256) ? m.slice(1).map(Number) : null; };
function private4([a, b, c]) {
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
function groups6(s) {
  let t = lower(s).replace(/%.*$/, '');
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(t), four = tail && v4(tail[2]);
  if (tail) { if (!four) return null; t = `${tail[1]}${(four[0] * 256 + four[1]).toString(16)}:${(four[2] * 256 + four[3]).toString(16)}`; }
  const halves = t.split('::');
  if (halves.length > 2) return null;
  const [a, b] = halves.map((h) => (h ? h.split(':') : [])), list = b ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return list.length === 8 && list.every((x) => /^[0-9a-f]{1,4}$/.test(x)) ? list.map((x) => parseInt(x, 16)) : null;
}
/** Is this address one of the person's own network, of this device, or of nobody? Unreadable counts as yes. */
export function isPrivate(address) {
  const s = String(address).replace(/^\[|\]$/g, ''), four = v4(s);
  if (four) return private4(four);
  const g = groups6(s);
  if (!g) return true;
  const inner = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
  if (g.slice(0, 5).every((x) => !x) && (g[5] === 0xffff || !g[5])) return private4(inner); // ::1, ::, ::ffff:10.0.0.1
  if (g[0] === 0x64 && g[1] === 0xff9b) return private4(inner);
  if (g[0] === 0x2002) return private4([g[1] >> 8, g[1] & 255, g[2] >> 8]);
  return (g[0] & 0xe000) !== 0x2000 || (g[0] === 0x2001 && (g[1] === 0xdb8 || g[1] < 0x200)); // only global addresses are left
}
/** A web address that may be asked for a picture, or null. */
export function pictureAddress(text) {
  let u;
  try { u = new URL(String(text)); } catch { return null; }
  if (u.protocol === 'http:') { if (u.port && u.port !== '80') return null; u.protocol = 'https:'; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  const host = u.hostname.replace(/\.$/, '');
  if (/^\[/.test(host) || v4(host)) return isPrivate(host) ? null : u;
  if (!host.includes('.') || /\.(local|localhost|internal|intranet|lan|home|corp|private|test|invalid|onion|arpa)$/.test(host)) return null;
  u.hash = '';
  return u;
}
const no = () => new MailError('notfound', 'This picture could not be loaded.', { retry: false });

/** -> { type, bytes }. No cookies, no referrer, a name that says nothing about the app. */
export async function fetchPicture(host, text, { limit = LIMIT } = {}) {
  let url = text;
  for (let hop = 0; hop <= HOPS; hop++) {
    const u = pictureAddress(url);
    if (!u) throw new MailError('refused', 'The app does not load pictures from this address.');
    const name = u.hostname;
    if (!v4(name) && name[0] !== '[') {
      const found = (await Promise.all(['A', 'AAAA'].map((t) => Promise.resolve(host.resolve?.(name, t)).catch(() => [])))).flat().map((r) => (typeof r === 'string' ? r : r?.address)).filter((r) => typeof r === 'string');
      // The host checks once more while it connects (publicOnly). This finds the plain cases on hosts that cannot.
      if (found.some(isPrivate)) throw new MailError('refused', 'The app does not load pictures from this address.');
    }
    const r = await host.http(u.href, { headers: GENERIC, redirect: 'manual', timeout: 20000, limit, publicOnly: true });
    if (r.status >= 300 && r.status < 400 && r.headers?.location) { try { url = new URL(r.headers.location, u).href; } catch { throw no(); } continue; }
    if (r.status !== 200 || !r.body?.length) throw no();
    if (r.body.length > limit) throw new MailError('toobig', 'This picture is too large to show.');
    const type = sniff(r.body);
    if (!type || !type.startsWith('image/') || type === 'image/svg+xml') throw no();
    return { type, bytes: r.body };
  }
  throw no();
}

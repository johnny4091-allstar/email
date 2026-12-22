// Stand-ins for servers, in memory, for the planner's tests. They follow the standards and the providers' documentation,
// and can be told to behave like the more difficult ones. There are no tests in this file.
import { parseXml, child, childrenOf, textAt, at as inside, escapeXml } from '../src/planner/xml.js';

const bytes = (s) => new TextEncoder().encode(s);
export const answer = (status, body = '', headers = {}) => ({ status, headers, body: typeof body === 'string' ? bytes(body) : bytes(JSON.stringify(body)) });
const HREF = (p) => escapeXml(p);

/**
 * A CalDAV and CardDAV server. options:
 *   sync        false: no sync-collection;  forget: older tokens are refused
 *   quiet       PUT gives no ETag back;     change(raw): the server rewrites what it stores
 *   auto        says calendar-auto-schedule;   page: answers sync-collection in pieces of this size
 */
export function fakeDav({ user = 'ann@home.test', pass = 'app-password-1', host = 'https://dav.home.test', ...options } = {}) {
  const homes = new Map(), history = [], log = [], o = { sync: true, ...options };
  let rev = 0, tag = 0;
  const server = {
    options: o, homes, history, log, host,
    add(path, kind, { name = path.split('/').at(-2), color, readOnly = false } = {}) { const h = { path, kind, name, color, readOnly, objects: new Map(), changes: [], since: 0 }; homes.set(path, h); return h; },
    put(path, raw) { const h = homeOf(path); rev++; const x = { raw: o.change ? o.change(raw) : raw, etag: `"${++tag}"` }; h.objects.set(path, x); h.changes.push({ rev, path }); history.push(raw); return x; },
    remove(path) { const h = homeOf(path); rev++; h.objects.delete(path); h.changes.push({ rev, path, gone: true }); },
    all: (path) => [...homes.get(path).objects.values()].map((x) => x.raw),
    /** Older tokens stop working. */
    forget() { for (const h of homes.values()) h.since = rev; rev++; },
    http,
  };
  const homeOf = (path) => [...homes.values()].find((h) => path.startsWith(h.path));
  const multi = (parts, token) => answer(207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/">${parts.join('')}${token ? `<d:sync-token>${token}</d:sync-token>` : ''}</d:multistatus>`);
  const found = (path, props) => `<d:response><d:href>${HREF(path)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const missing = (path, status = '404 Not Found') => `<d:response><d:href>${HREF(path)}</d:href><d:status>HTTP/1.1 ${status}</d:status></d:response>`;
  const token = (h, r = h.changes.at(-1)?.rev || h.since) => `http://dav.home.test/sync/${r}`;
  const dataOf = (h, x) => (h.kind === 'calendar' ? `<cal:calendar-data>${escapeXml(x.raw)}</cal:calendar-data>` : `<card:address-data>${escapeXml(x.raw)}</card:address-data>`);

  async function http(url, { method = 'GET', headers = {}, body } = {}) {
    const u = new URL(url), H = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), path = u.pathname.split('/').map(decodeURIComponent).join('/'), text = typeof body === 'string' ? body : body ? new TextDecoder().decode(body) : '';
    log.push(`${method} ${path}${H["if-match"] ? ` =${H["if-match"]}` : ""}${H["if-none-match"] ? " new" : ""}`);
    if (H.authorization !== `Basic ${btoa(`${user}:${pass}`)}`) return answer(401, '', { 'www-authenticate': 'Basic realm="dav"' });
    const dav = { dav: `1, 3, calendar-access, addressbook${o.auto ? ', calendar-auto-schedule' : ''}` };
    if (path.startsWith('/.well-known/')) return answer(301, '', { location: `${host}/` });
    if (method === 'OPTIONS') return answer(200, '', dav);
    const h = homes.get(path) || homeOf(path), xml = text && parseXml(text);
    if (method === 'PROPFIND') {
      if (path === '/') return multi([found('/', '<d:current-user-principal><d:href>/principals/ann/</d:href></d:current-user-principal>')]);
      if (path === '/principals/ann/') return multi([found(path, `<cal:calendar-home-set><d:href>/cal/</d:href></cal:calendar-home-set><card:addressbook-home-set><d:href>/card/</d:href></card:addressbook-home-set><cal:calendar-user-address-set><d:href>mailto:${user}</d:href><d:href>mailto:ann.alias@home.test</d:href></cal:calendar-user-address-set>`)]);
      const props = (x) => `<d:resourcetype><d:collection/>${x.kind === 'calendar' ? '<cal:calendar/>' : '<card:addressbook/>'}</d:resourcetype><d:displayname>${escapeXml(x.name)}</d:displayname>${x.color ? `<ic:calendar-color>${x.color}</ic:calendar-color>` : ''}<cs:getctag>${token(x)}</cs:getctag>${o.sync ? `<d:sync-token>${token(x)}</d:sync-token>` : ''}<d:supported-report-set>${o.sync ? '<d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report>' : ''}<d:supported-report><d:report><cal:calendar-multiget/></d:report></d:supported-report></d:supported-report-set><d:current-user-privilege-set><d:privilege><d:read/></d:privilege>${x.readOnly ? '' : '<d:privilege><d:write/></d:privilege>'}</d:current-user-privilege-set>`;
      if (path === '/cal/' || path === '/card/') return multi([found(path, '<d:resourcetype><d:collection/></d:resourcetype>'), ...[...homes.values()].filter((x) => x.path.startsWith(path)).map((x) => found(x.path, props(x)))]);
      if (homes.has(path)) return multi([found(path, props(h)), ...(H.depth === '1' ? [...h.objects].map(([p, x]) => found(p, `<d:getetag>${escapeXml(x.etag)}</d:getetag><d:resourcetype/>`)) : [])]);
      return answer(404);
    }
    if (!h) return answer(404);
    if (method === 'REPORT') {
      const top = xml.children[0];
      if (/multiget$/.test(top.name)) return multi(childrenOf(top, 'href').map((x) => { const p = x.text.split('/').map(decodeURIComponent).join('/'), y = h.objects.get(p); return y ? found(x.text, `<d:getetag>${escapeXml(y.etag)}</d:getetag>${dataOf(h, y)}`) : missing(x.text); }));
      if (top.name === 'calendar-query') return multi([...h.objects].map(([p, x]) => found(p, `<d:getetag>${escapeXml(x.etag)}</d:getetag>`)));
      if (top.name === 'sync-collection') {
        if (!o.sync) return answer(501);
        const from = Number(textAt(top, 'sync-token').split('/').at(-1)) || 0;
        if (from < h.since) return answer(403, '<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>');
        const last = new Map(h.changes.filter((c) => c.rev > from).map((c) => [c.path, c]));
        const list = [...last.values()].sort((a, b) => a.rev - b.rev), part = o.page ? list.slice(0, o.page) : list, parts = part.map((c) => (c.gone ? missing(c.path) : found(c.path, `<d:getetag>${escapeXml(h.objects.get(c.path).etag)}</d:getetag>`)));
        if (part.length < list.length) return multi([...parts, missing(h.path, '507 Insufficient Storage')], token(h, part.at(-1).rev));
        return multi(parts, token(h, Math.max(from, h.changes.at(-1)?.rev || h.since)));
      }
      return answer(501);
    }
    const now = h.objects.get(path);
    if (method === 'GET') return now ? answer(200, now.raw, { etag: now.etag }) : answer(404);
    if (h.readOnly) return answer(403);
    if (method === 'PUT') {
      if (H['if-none-match'] === '*' && now) return answer(412);
      if (H['if-match'] && H['if-match'] !== now?.etag) return answer(412);
      const uid = /^UID:(.*)$/m.exec(text)?.[1].trim(), twin = uid && [...h.objects].find(([p, x]) => p !== path && new RegExp(`^UID:${uid.replace(/[^\w-]/g, '.')}\\r?$`, 'm').test(x.raw));
      if (twin) return answer(403, `<d:error xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><c:no-uid-conflict><d:href>${HREF(twin[0])}</d:href></c:no-uid-conflict></d:error>`);
      const x = server.put(path, text);
      return answer(now ? 204 : 201, '', o.quiet ? {} : { etag: x.etag });
    }
    if (method === 'DELETE') { if (!now) return answer(404); if (H['if-match'] && H['if-match'] !== now.etag) return answer(412); server.remove(path); return answer(204); }
    if (method === 'MOVE') {
      if (o.move === false) return answer(405);
      const to = new URL(H.destination).pathname.split('/').map(decodeURIComponent).join('/');
      if (!now) return answer(404);
      if (homeOf(to)?.objects.has(to)) return answer(412);
      server.remove(path); server.put(to, now.raw);
      return answer(201);
    }
    return answer(405);
  }
  return server;
}
export { child, inside };

/** The way out through a bad line: some requests never leave, some answers never come back. */
export const badLine = (chance, random, error) => (next) => async (url, o) => {
  const x = random();
  if (x < chance / 2) throw error('before');
  const r = await next(url, o);
  if (x < chance) throw error('after');
  return r;
};
/** The same numbers for the same seed. */
export const dice = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

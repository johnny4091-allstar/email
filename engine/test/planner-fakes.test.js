// Stand-ins for servers, in memory, for the planner's tests. They follow the standards and the providers' documentation,
// and can be told to behave like the more difficult ones. There are no tests in this file.
import { parseXml, child, childrenOf, textAt, at as inside, escapeXml } from '../src/planner/xml.js';
import { parseRule, parseStamp, expand, timeStamp } from '../src/planner/rules.js';
import { zoneOf, zoneName, UTC, DAY } from '../src/planner/zones.js';
import { ruleOf } from '../src/graph/planner.js';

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

// --- Google ------------------------------------------------------------------------------------------
const day = (t) => t.date || t.dateTime?.slice(0, 10), moment = (t) => (t.date ? Date.parse(`${t.date}T00:00:00Z`) : Date.parse(t.dateTime));
/**
 * Google Calendar v3 and the People API as documented: ids, etags, 409 for a used id (also of a deleted event), 412, sync
 * tokens with 410, changed days of a series as events of their own, notifications by sendUpdates, slow lists of contacts.
 */
export function fakeGoogle({ user = 'ann@gmail.test', ...options } = {}) {
  const cals = new Map(), people = new Map(), groups = new Map([['contactGroups/myContacts', { resourceName: 'contactGroups/myContacts', groupType: 'SYSTEM_CONTACT_GROUP', name: 'myContacts' }], ['contactGroups/starred', { resourceName: 'contactGroups/starred', groupType: 'SYSTEM_CONTACT_GROUP', name: 'starred' }]]);
  const log = [], mails = [], o = { page: 250, lag: 0, ...options };
  let rev = 0, tag = 0, n = 0, oldest = 0;
  const fail = (status, reason) => answer(status, { error: { code: status, errors: [{ reason }], status: { 400: 'INVALID_ARGUMENT', 404: 'NOT_FOUND', 403: 'PERMISSION_DENIED' }[status] || reason } });
  const history = [], stamp = (e) => { history.push(e.summary); return Object.assign(e, { etag: `"${++tag}"`, updated: new Date().toISOString(), rev: ++rev }); };
  const out = ({ rev: _, ...e }) => structuredClone(e);
  const server = {
    cals, people, groups, log, mails, history, options: o,
    calendar(id, more = {}) { const c = { id, summary: id, accessRole: 'owner', backgroundColor: '#0A63C9', defaultReminders: [{ method: 'popup', minutes: 30 }], ...more, events: new Map() }; cals.set(id, c); return c; },
    /** Somebody else, or another device, changes an event. */
    put(cal, e) { const c = cals.get(cal), old = c.events.get(e.id); const next = stamp({ status: 'confirmed', sequence: 0, iCalUID: `${e.id}@google.com`, organizer: { email: user, self: true }, reminders: { useDefault: true }, ...old, ...e }); c.events.set(e.id, next); return next; },
    cancel(cal, id) { const e = cals.get(cal).events.get(id); stamp(Object.assign(e, { status: 'cancelled' })); for (const d of cals.get(cal).events.values()) if (d.recurringEventId === id) stamp(Object.assign(d, { status: 'cancelled' })); },
    person(p) { const name = p.resourceName || `people/c${++n}`, next = { ...people.get(name), ...p, resourceName: name, etag: `%${++tag}`, rev: ++rev, metadata: { sources: [{ type: 'CONTACT', id: name, updateTime: new Date().toISOString() }] } }; people.set(name, next); return next; },
    unperson(name) { people.set(name, { resourceName: name, etag: `%${++tag}`, rev: ++rev, metadata: { deleted: true } }); },
    group(name) { const id = `contactGroups/g${++n}`; groups.set(id, { resourceName: id, etag: `g${++tag}`, name, groupType: 'USER_CONTACT_GROUP' }); return id; },
    forget() { oldest = ++rev; },
    http,
  };
  const words = (e) => ({ start: moment(e.start), end: moment(e.end), rules: (e.recurrence || []).filter((l) => l.startsWith('RRULE')).map((l) => parseRule(l.slice(6))), off: (e.recurrence || []).filter((l) => l.startsWith('EXDATE')).flatMap((l) => l.slice(l.indexOf(':') + 1).split(',')) });
  /** The days of a series: wall time in the zone of the event, as Google counts. */
  function instances(c, e, from, to) {
    const w = words(e), zone = e.start.date ? UTC : zoneOf(e.start.timeZone) || UTC, first = w.start + zone.offset(w.start), out2 = [];
    for (const wall of expand(w.rules[0], first, { from: from - DAY, to: to + DAY, until: w.rules[0].until ? w.rules[0].until.wall : Infinity, max: 5000 })) {
      if (w.off.some((x) => parseStamp(x)?.wall === wall || (parseStamp(x)?.utc && zone.moment(wall) === parseStamp(x).wall))) continue;
      const t = zone.moment(wall), id = `${e.id}_${e.start.date ? timeStamp(wall).slice(0, 8) : `${timeStamp(t)}Z`}`, time = (x) => (e.start.date ? { date: new Date(x).toISOString().slice(0, 10) } : { dateTime: new Date(x).toISOString(), timeZone: e.start.timeZone });
      const { recurrence: _, ...plain } = e;
      out2.push(c.events.get(id) || { ...plain, id, recurringEventId: e.id, originalStartTime: time(t), start: time(t), end: time(t + w.end - w.start), etag: `"i${e.etag}"` });
    }
    return out2.filter((x) => moment(x.start) >= from - 400 * DAY && moment(x.start) <= to);
  }
  const mail = (q, e, what) => { if (q.get('sendUpdates') === 'all') mails.push({ what, id: e.id, title: e.summary, to: (e.attendees || []).filter((a) => !a.self).map((a) => a.email) }); };
  const tidy = (e) => { for (const k of Object.keys(e)) if (e[k] === null) delete e[k]; for (const t of ['start', 'end']) if (e[t]) for (const k of Object.keys(e[t])) if (e[t][k] === null) delete e[t][k]; for (const a of e.attendees || []) if (a.email === user) a.self = true; if (!e.recurrence?.length) delete e.recurrence; if (e.conferenceData?.createRequest) { e.hangoutLink = 'https://meet.google.com/abc-defg-hij'; e.conferenceData = { conferenceId: 'abc-defg-hij' }; } return e; };
  const bad = (e) => !e.start || !e.end || (e.start.date ? !!e.start.dateTime || !e.end.date : !Number.isFinite(moment(e.start)) || (e.recurrence?.length && !e.start.timeZone)) || moment(e.end) < moment(e.start);

  async function http(url, { method = 'GET', headers = {}, body } = {}) {
    const u = new URL(url), H = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), path = u.pathname.split('/').filter(Boolean).map(decodeURIComponent), q = u.searchParams, json = body ? JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body)) : null;
    log.push(`${method} ${path.join('/')}${q.get('sendUpdates') ? ` ${q.get('sendUpdates')}` : ''}${H['if-match'] ? ' =' : ''}`);
    if (!/^Bearer token-/.test(H.authorization || '')) return fail(401, 'authError');
    if (o.refuse?.(method, path)) return fail(403, o.refuse(method, path));
    return u.host.startsWith('people') ? contacts(method, path, q, json) : calendar(method, path, q, json, H);
  }
  function calendar(method, path, q, json, H) {
    if (path[0] === 'users') return answer(200, { items: [...cals.values()].map(({ events: _, ...c }) => c) });
    const c = cals.get(path[1]);
    if (!c) return fail(404, 'notFound');
    const write = method !== 'GET' && !['owner', 'writer'].includes(c.accessRole);
    if (write) return fail(403, 'forbidden');
    if (path.length === 3 && method === 'GET') {
      let list = [...c.events.values()], syncing = q.get('syncToken');
      if (q.get('iCalUID')) return answer(200, { items: list.filter((e) => e.iCalUID === q.get('iCalUID') && e.status !== 'cancelled').map(out) });
      if (syncing) { if (q.get('timeMin')) return fail(400, 'syncTokenWithNonDefaultParameters'); if (Number(syncing) < oldest) return fail(410, 'fullSyncRequired'); list = list.filter((e) => e.rev > Number(syncing)); } else {
        const from = Date.parse(q.get('timeMin') || 0), to = Date.parse(q.get('timeMax') || '2100-01-01');
        list = list.filter((e) => (e.status === 'cancelled' ? !!e.recurringEventId && c.events.get(e.recurringEventId)?.status !== 'cancelled' : e.recurrence ? instances(c, e, from, to).length : moment(e.end) > from && moment(e.start) < to));
      }
      list.sort((a, b) => a.rev - b.rev);
      const at2 = Number(q.get('pageToken') || 0), part = list.slice(at2, at2 + o.page);
      return answer(200, { items: part.map((e) => (e.status === 'cancelled' && !e.recurringEventId ? { id: e.id, status: 'cancelled', etag: e.etag } : out(e))), ...(at2 + o.page < list.length ? { nextPageToken: String(at2 + o.page) } : { nextSyncToken: String(rev) }) });
    }
    if (path[3] === 'import') {
      const same = [...c.events.values()].find((e) => e.iCalUID === json.iCalUID), e = stamp(tidy({ status: 'confirmed', reminders: { useDefault: true }, sequence: 0, ...same, ...json, id: same?.id || `imp${++n}` }));
      if (!json.iCalUID || bad(e)) return fail(400, 'invalid');
      c.events.set(e.id, e); return answer(200, out(e));
    }
    if (method === 'POST' && path.length === 3) {
      if (json.id && !/^[a-v0-9]{5,1024}$/.test(json.id)) return fail(400, 'invalid');
      if (json.id && c.events.has(json.id)) return fail(409, 'duplicate');
      const id = json.id || `own${++n}`, e = tidy({ status: 'confirmed', sequence: 0, iCalUID: `${id}@google.com`, reminders: { useDefault: true }, ...json, id, organizer: { email: user, self: true } });
      if (bad(e)) return fail(400, 'invalid');
      c.events.set(id, stamp(e)); mail(q, e, 'new'); return answer(200, out(e));
    }
    let e = c.events.get(path[3]);
    if (!e && /_/.test(path[3])) { const m = c.events.get(path[3].split('_')[0]); e = m && m.status !== 'cancelled' && instances(c, m, Date.now() - 800 * DAY, Date.now() + 800 * DAY).find((x) => x.id === path[3]); }
    if (!e) return fail(404, 'notFound');
    if (path[4] === 'instances') {
      let list = instances(c, e, Date.parse(q.get('timeMin') || new Date(Date.now() - 800 * DAY).toISOString()), Date.parse(q.get('timeMax') || new Date(Date.now() + 800 * DAY).toISOString()));
      if (q.get('originalStart')) list = list.filter((x) => (x.originalStartTime.date ? x.originalStartTime.date === q.get('originalStart') : moment(x.originalStartTime) === Date.parse(q.get('originalStart'))));
      if (q.get('showDeleted') !== 'true') list = list.filter((x) => x.status !== 'cancelled');
      return answer(200, { items: list.map(out) });
    }
    if (path[4] === 'move') {
      const to = cals.get(q.get('destination'));
      if (!to || e.recurringEventId) return fail(400, 'invalid');
      if (e.status === 'cancelled') return o.oddMoves ? fail(400, 'invalid') : fail(404, 'notFound');
      if (e.organizer && !e.organizer.self) return fail(403, 'forbiddenForNonOrganizer');
      for (const x of [...c.events.values()]) if (x.id === e.id || x.recurringEventId === e.id) { to.events.set(x.id, stamp({ ...x })); stamp(Object.assign(x, { status: 'cancelled' })); }
      return answer(200, out(to.events.get(e.id)));
    }
    if (method === 'GET') return answer(200, out(e));
    if (H['if-match'] && H['if-match'] !== e.etag) return fail(412, 'conditionNotMet');
    if (method === 'DELETE') {
      if (e.status === 'cancelled') return fail(410, 'deleted');
      mail(q, e, 'cancel');
      if (e.recurringEventId) c.events.set(e.id, stamp({ ...e, status: 'cancelled' })); else server.cancel(c.id, e.id);
      return answer(204);
    }
    if (method === 'PATCH') {
      const next = tidy({ ...structuredClone(e), ...json, start: json.start ? { ...e.start, ...json.start } : e.start, end: json.end ? { ...e.end, ...json.end } : e.end });
      if (bad(next)) return fail(400, 'invalid');
      if (e.organizer && !e.organizer.self && ['summary', 'start', 'location'].some((k) => k in json)) return fail(403, 'forbiddenForNonOrganizer');
      if (json.start || json.recurrence) { next.sequence = (e.sequence || 0) + 1; for (const x of [...c.events.values()]) if (x.recurringEventId === e.id && !instances({ events: new Map() }, next, 0, Date.now() + 800 * DAY).some((i) => i.id === x.id)) c.events.delete(x.id); }
      c.events.set(e.id, stamp(next)); mail(q, next, 'change'); return answer(200, out(next));
    }
    return fail(404, 'notFound');
  }
  function contacts(method, path, q, json) {
    const seen = (p) => (p.rev <= rev && Date.now() - (p.born || 0) >= o.lag);
    if (path[0] === 'contactGroups') {
      if (method === 'GET') return answer(200, { contactGroups: [...groups.values()] });
      if ([...groups.values()].some((g) => g.name === json.contactGroup.name)) return fail(409, 'ALREADY_EXISTS');
      return answer(200, groups.get(server.group(json.contactGroup.name)));
    }
    if (path[1] === 'me' && path[2] === 'connections') {
      const t = q.get('syncToken');
      if (t && Number(t) < oldest) return answer(400, { error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ reason: 'EXPIRED_SYNC_TOKEN' }] } });
      const list = [...people.values()].filter((p) => (t ? p.rev > Number(t) : !p.metadata.deleted) && seen(p));
      return answer(200, { connections: list.map(out), nextSyncToken: String(rev) });
    }
    if (path[0] === 'people:createContact') { const p = server.person({ ...json, resourceName: undefined, memberships: json.memberships }); p.born = Date.now(); full(p); return answer(200, out(p)); }
    const [name, verb] = path[1].split(':'), p = people.get(`people/${name}`);
    if (!p || p.metadata.deleted) return fail(404, 'NOT_FOUND');
    if (method === 'GET') return answer(200, out(p));
    if (verb === 'deleteContact') { server.unperson(p.resourceName); return answer(200, {}); }
    if (verb === 'updateContact') {
      if (json.etag !== p.etag) return answer(400, { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'etag' } });
      const fields = q.get('updatePersonFields').split(',');
      return answer(200, out(full(server.person({ ...p, ...Object.fromEntries(fields.map((f) => [f, json[f] || []])) }))));
    }
    return fail(404, 'NOT_FOUND');
  }
  const full = (p) => { for (const x of p.names || []) x.displayName = [x.givenName, x.familyName].filter(Boolean).join(' '); return p; };
  return server;
}
export { day };

// --- Microsoft Graph -------------------------------------------------------------------------------------
/**
 * Calendars and contacts of Graph v1.0 as documented: change lists for a span of days with 410 for old marks, days of a series
 * under ids of their own, a deleted day named without its series, versions by If-Match, and mail to guests with every change.
 */
export function fakeGraph({ user = 'ann@outlook.test', ...options } = {}) {
  const cals = new Map(), events = new Map(), folders = new Map([['main', { id: 'main', displayName: 'Contacts' }]]), people = new Map(), log = [], mails = [], history = [], o = { page: 100, ...options }, changes = [];
  let rev = 0, tag = 0, n = 0, oldest = 0;
  const fail = (status, code) => answer(status, { error: { code, message: 'x' } }), utc = (t) => ({ dateTime: `${new Date(t).toISOString().slice(0, 19)}.0000000`, timeZone: 'UTC' });
  const read = (t) => { const z = zoneOf(zoneName(t.timeZone)) || UTC; return z.moment(Date.parse(`${t.dateTime.slice(0, 19)}Z`)); };
  const touch = (e) => { Object.assign(e, { '@odata.etag': `W/"${++tag}"`, changeKey: String(tag) }); changes.push({ rev: ++rev, id: e.id, cal: e.cal }); history.push(e.subject); return e; };
  const wallAt = (e, t) => { const z = e.isAllDay ? UTC : zoneOf(zoneName(e.recurrence?.range?.recurrenceTimeZone || e.originalStartTimeZone)) || UTC; return t + z.offset(t); };
  function days(e, from, to) {
    const r = e.recurrence, z = e.isAllDay ? UTC : zoneOf(zoneName(r.range.recurrenceTimeZone || e.originalStartTimeZone)) || UTC, rule = parseRule(ruleOf(r)), first = wallAt(e, e.from), out = [];
    for (const w of expand(rule, first, { from: from - 2 * DAY, to: to + 2 * DAY, until: rule.until ? rule.until.wall : Infinity, max: 5000 })) {
      if (e.off.has(w)) continue;
      const t = z.moment(w), x = e.changed.get(w), one = x || { ...e, id: `${e.id}.${w}`, type: 'occurrence', seriesMasterId: e.id, recurrence: null, from: t, till: t + e.till - e.from };
      if (one.till >= from && one.from <= to) out.push(one);
    }
    return out;
  }
  const show = (e) => { const { cal: _, off: __, changed: ___, from, till, mark: ____, ...x } = e; return { ...structuredClone(x), start: utc(from), end: utc(till), iCalUId: x.uid, ...(x.type === 'exception' && { originalStart: new Date(x.original).toISOString() }) }; };
  function take(e, json) {
    for (const [k, v] of Object.entries(json)) {
      if (k === 'start') { e.from = read(v); e.originalStartTimeZone = v.timeZone; } else if (k === 'end') e.till = read(v); else if (k === 'singleValueExtendedProperties') e.mark = v[0].value; else if (k === 'recurrence') { e.recurrence = v; e.type = v ? 'seriesMaster' : 'singleInstance'; e.off = new Set(); e.changed = new Map(); if (v && !v.range.recurrenceTimeZone) v.range.recurrenceTimeZone = e.originalStartTimeZone; } else if (k === 'isOnlineMeeting') { e.isOnlineMeeting = v; e.onlineMeeting = v ? { joinUrl: 'https://teams.microsoft.com/l/meetup-join/1' } : null; } else if (k === 'attendees') e.attendees = v.map((a) => ({ status: { response: 'none' }, ...(e.attendees || []).find((b) => b.emailAddress.address === a.emailAddress.address), ...a })); else e[k] = v;
    }
    if (json.recurrence === undefined && json.start && e.recurrence) { e.off = new Set(); e.changed = new Map(); } // moving a series resets its days
    return e;
  }
  const server = {
    cals, events, folders, people, log, mails, history, options: o,
    calendar(id, more = {}) { cals.set(id, { id, name: id, canEdit: true, isDefaultCalendar: false, color: 'auto', hexColor: '', ...more }); },
    put(cal, json) {
      const id = json.id || `ev${++n}`, e = events.get(id) || { id, cal, type: 'singleInstance', subject: '', body: { contentType: 'text', content: '' }, location: { displayName: '' }, isAllDay: false, isOrganizer: true, organizer: { emailAddress: { name: 'Ann', address: user } }, attendees: [], responseStatus: { response: 'organizer' }, isReminderOn: true, reminderMinutesBeforeStart: 15, uid: `040000-${id}`, off: new Set(), changed: new Map(), originalStartTimeZone: 'W. Europe Standard Time' };
      events.set(id, e); return touch(take(e, json));
    },
    /** One day of a series, by the time it starts there. */
    day(id, t, json) { const e = events.get(id), w = wallAt(e, t); if (json === null) { e.off.add(w); e.changed.delete(w); changes.push({ rev: ++rev, id: `${id}.${w}`, cal: e.cal, gone: true }); return null; } const x = { ...e, id: `${id}.${w}`, type: 'exception', seriesMasterId: id, recurrence: null, original: t, from: t, till: t + e.till - e.from, ...e.changed.get(w) }; e.changed.set(w, x); touch(take(x, json)); changes.push({ rev: ++rev, id, cal: e.cal }); return x; },
    drop(id) { const e = events.get(id); events.delete(id); changes.push({ rev: ++rev, id, cal: e.cal, gone: true }); },
    contact(json, folder = 'main') { const id = json.id || `co${++n}`, x = { ...people.get(id), ...json, id, parentFolderId: folder, '@odata.etag': `W/"${++tag}"` }; for (const p of json.singleValueExtendedProperties || []) x.mark = p.value; delete x.singleValueExtendedProperties; people.set(id, x); changes.push({ rev: ++rev, id, cal: `f:${folder}` }); return x; },
    uncontact(id) { const x = people.get(id); people.delete(id); changes.push({ rev: ++rev, id, cal: `f:${x.parentFolderId}`, gone: true }); },
    forget() { oldest = ++rev; }, http,
  };
  const find = (id) => { if (events.has(id)) return events.get(id); const [m, w] = id.split('.'), e = events.get(m); if (!e || !w || e.off.has(+w)) return null; return e.changed.get(+w) || days(e, 0, Date.now() + 900 * DAY).find((x) => x.id === id) || null; };
  const tell = (e, what, was = []) => { const to = [...new Set([...(e.attendees || []), ...was].map((a) => a.emailAddress.address))]; if (e.isOrganizer && to.length) mails.push({ what, title: e.subject, to }); };
  const own = ({ mark: _, parentFolderId: __, ...x }) => structuredClone(x);

  async function http(url, { method = 'GET', headers = {}, body } = {}) {
    const u = new URL(url), H = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), p = u.pathname.split('/').filter(Boolean).map(decodeURIComponent).slice(1), q = u.searchParams;
    let json = null; try { json = body ? JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body)) : null; } catch { /* not JSON */ }
    log.push(`${method} ${p.join('/')}${H['if-match'] ? ' =' : ''}`);
    if (!/^Bearer token-/.test(H.authorization || '')) return fail(401, 'InvalidAuthenticationToken');
    const main = [...cals.values()].find((c) => c.isDefaultCalendar)?.id;
    if (p[1] === 'calendars' && p.length === 2) return answer(200, { value: [...cals.values()] });
    const cal = p[1] === 'calendar' ? main : p[1] === 'calendars' ? p[2] : null, rest = p[1] === 'calendar' ? p.slice(2) : p.slice(3);
    if (cal) {
      if (!cals.has(cal)) return fail(404, 'ErrorItemNotFound');
      if (rest[0] === 'calendarView') return delta(u, q, cal, (c, from, to) => { const e = c.id.includes('.') ? find(c.id) : events.get(c.id); if (!e || e.cal !== cal) return [{ id: c.id, '@removed': { reason: 'deleted' } }]; if (e.recurrence) { const l = days(e, from, to); return l.length ? [show(e), ...l.map((x) => ({ id: x.id, type: x.type, seriesMasterId: e.id, start: utc(x.from), end: utc(x.till) }))] : []; } return e.till >= from && e.from <= to ? [show(e)] : []; }, [...events.values()].filter((e) => e.cal === cal));
      if (rest[0] === 'events' && method === 'GET') { const mark = /value eq '((?:[^']|'')*)'\)$/.exec(q.get('$filter'))?.[1].replace(/''/g, "'"); return answer(200, { value: [...events.values()].filter((e) => e.cal === cal && e.mark === mark).map(show) }); }
      if (rest[0] === 'events' && method === 'POST') {
        if (!cals.get(cal).canEdit) return fail(403, 'ErrorAccessDenied');
        const twin = json.transactionId && [...events.values()].find((e) => e.transactionId === json.transactionId);
        if (twin) return answer(201, show(twin));
        if (!json.start || !json.end || read(json.end) < read(json.start) || (json.isAllDay && !/T00:00:00/.test(json.start.dateTime))) return fail(400, 'ErrorInvalidRequest');
        const e = server.put(cal, json); tell(e, 'new'); return answer(201, show(e));
      }
    }
    if (p[1] === 'events') {
      if (p.length === 2) { const uid = /iCalUId eq '(.*)'/.exec(q.get('$filter'))?.[1]; return answer(200, { value: [...events.values()].filter((e) => e.uid === uid).map(show) }); }
      const e = find(p[2]);
      if (!e) return fail(404, 'ErrorItemNotFound');
      if (p[3] === 'instances') return answer(200, { value: days(e, Date.parse(`${q.get('startDateTime')}Z`), Date.parse(`${q.get('endDateTime')}Z`)).map(show) });
      if (['accept', 'decline', 'tentativelyAccept'].includes(p[3])) {
        if (e.isOrganizer) return fail(400, 'ErrorInvalidRequest');
        const top = events.get(e.id) || server.day(e.seriesMasterId, wallToTime(e), {});
        top.responseStatus = { response: { accept: 'accepted', decline: 'declined', tentativelyAccept: 'tentativelyAccepted' }[p[3]] }; touch(top);
        if (json.sendResponse) mails.push({ what: p[3], title: e.subject, to: [e.organizer.emailAddress.address], comment: json.comment });
        return answer(202);
      }
      if (p[3] === 'cancel') { mails.push({ what: 'cancel', title: e.subject, to: e.attendees.map((a) => a.emailAddress.address), comment: json.comment }); server.drop(e.id); return answer(202); }
      if (method === 'GET') return answer(200, show(e));
      if (H['if-match'] && H['if-match'] !== e['@odata.etag'] && !e.type.startsWith('occ')) return fail(412, 'ErrorIrresolvableConflict');
      if (!cals.get(e.cal).canEdit) return fail(403, 'ErrorAccessDenied');
      if (method === 'DELETE') { if (e.seriesMasterId) server.day(e.seriesMasterId, wallToTime(e), null); else server.drop(e.id); tell(e, 'cancel'); return answer(204); }
      if (method === 'PATCH') { const was = e.attendees; const x = e.seriesMasterId ? server.day(e.seriesMasterId, wallToTime(e), json) : touch(take(e, json)); if (Object.keys(json).some((k) => !['isReminderOn', 'reminderMinutesBeforeStart'].includes(k))) tell(x, 'change', was); return answer(200, show(x)); }
    }
    if (p[1] === 'contactFolders' && p.length === 2) return answer(200, { value: [...folders.values()].filter((f) => f.id !== 'main') });
    if (p[1] === 'contacts' || p[1] === 'contactFolders') {
      const folder = p[1] === 'contacts' ? 'main' : p[2], tail = p[1] === 'contacts' ? p.slice(2) : p.slice(4);
      if (tail[0] === 'delta') return delta(u, q, `f:${folder}`, (c) => { const x = people.get(c.id); return [x ? own(x) : { id: c.id, '@removed': { reason: 'deleted' } }]; }, [...people.values()].filter((x) => x.parentFolderId === folder));
      if (!tail.length && method === 'GET') { const mark = /value eq '((?:[^']|'')*)'\)$/.exec(q.get('$filter'))?.[1]; return answer(200, { value: [...people.values()].filter((x) => x.mark === mark).map(own) }); }
      if (!tail.length) { if ((json.emailAddresses || []).length > 3) return fail(400, 'ErrorInvalidRequest'); return answer(201, own(server.contact(json, folder))); }
      const x = people.get(tail[0]);
      if (!x) return fail(404, 'ErrorItemNotFound');
      if (tail[1] === 'photo') return x.picture ? { status: 200, headers: { 'content-type': 'image/jpeg' }, body: x.picture } : fail(404, 'ErrorItemNotFound');
      if (method === 'GET') return answer(200, own(x));
      if (H['if-match'] && H['if-match'] !== x['@odata.etag']) return fail(412, 'ErrorIrresolvableConflict');
      if (method === 'DELETE') { server.uncontact(x.id); return answer(204); }
      return answer(200, own(server.contact({ ...json, id: x.id }, x.parentFolderId)));
    }
    return fail(400, 'BadRequest');
  }
  const wallToTime = (e) => { const [m, w] = e.id.split('.'), s = events.get(m), z = s.isAllDay ? UTC : zoneOf(zoneName(s.recurrence.range.recurrenceTimeZone || s.originalStartTimeZone)) || UTC; return z.moment(+w); };
  function delta(u, q, cal, items, all) {
    const t = q.get('$deltatoken'), from = t ? +q.get('f') : Date.parse(`${q.get('startDateTime')}Z`), to = t ? +q.get('t') : Date.parse(`${q.get('endDateTime')}Z`);
    if (t && Number(t) < oldest) return fail(410, 'syncStateNotFound');
    const list = t ? [...new Map(changes.filter((c) => c.rev > Number(t) && c.cal === cal).map((c) => [c.id, c])).values()] : all.map((e) => ({ id: e.id }));
    const value = list.flatMap((c) => items(c, from, to)), skip = Number(q.get('$skip') || 0), link = (x) => `${u.origin}${u.pathname}?${x}`;
    if (skip + o.page < value.length) { u.searchParams.set('$skip', String(skip + o.page)); return answer(200, { value: value.slice(skip, skip + o.page), '@odata.nextLink': u.href }); }
    return answer(200, { value: value.slice(skip), '@odata.deltaLink': link(`$deltatoken=${rev}${Number.isFinite(from) ? `&f=${from}&t=${to}` : ''}`) });
  }
  return server;
}

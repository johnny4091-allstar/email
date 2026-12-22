// CalDAV and CardDAV (RFC 4791, RFC 6352, RFC 6578, RFC 6764): iCloud, Yahoo, Fastmail, GMX, Zoho and any other server.
import { MailError, lower } from '../util.js';
import { chunks } from '../db.js';
import { toBase64, utf8 } from '../mime/bytes.js';
import { textOf, every, param } from './lines.js';
import { parseXml, escapeXml, child, childrenOf, at, textAt, CAL, CARD } from './xml.js';
import { timeStamp } from './rules.js';
import { parseIcs, writeIcs, readSeries, editIcs, newIcs, eventsOf, uidOf, storable, speakForMyself, newUid } from './ical.js';
import { cardOf, writeCard, readCard, editCard, newCard, isGroup, groupName, membersOf, uidOfCard, newGroup, editMembers, photoOf } from './vcard.js';
import { Stale, Exists } from './ledger.js';

const NS = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav" xmlns:S="http://calendarserver.org/ns/" xmlns:A="http://apple.com/ns/ical/"';
const XML = '<?xml version="1.0" encoding="utf-8"?>', BATCH = 40;
const KINDS = {
  events: { service: 'calendar', known: 'caldav', srv: '_caldavs._tcp', home: 'calendar-home-set', type: 'calendar', ns: CAL, data: 'calendar-data', multiget: 'C:calendar-multiget', want: 'C:calendar-data', mime: 'text/calendar; charset=utf-8', ext: '.ics', words: 'calendar' },
  contacts: { service: 'contacts', known: 'carddav', srv: '_carddavs._tcp', home: 'addressbook-home-set', type: 'addressbook', ns: CARD, data: 'address-data', multiget: 'R:addressbook-multiget', want: 'R:address-data', mime: 'text/vcard; charset=utf-8', ext: '.vcf', words: 'address book' },
};

/** The part of a host name that belongs to one owner: caldav.icloud.com -> icloud.com, dav.shop.co.uk -> shop.co.uk */
export function ownerOf(host) {
  const h = lower(host).replace(/\.$/, '');
  if (/^[\d.]+$|:/.test(h) || !h.includes('.')) return h;
  const p = h.split('.');
  return p.slice(p.length > 2 && p.at(-1).length === 2 && p.at(-2).length <= 3 ? -3 : -2).join('.');
}
/** Hosts of the same company under different names. */
const FAMILIES = [['icloud.com', 'me.com', 'mac.com', 'apple.com'], ['yahoo.com', 'aol.com', 'yahoodns.net'], ['gmx.net', 'gmx.com', 'web.de', 'mail.com', '1and1.com'], ['google.com', 'googleapis.com', 'googleusercontent.com', 'gmail.com'], ['fastmail.com', 'messagingengine.com'], ['zoho.com', 'zohomail.com', 'zohocalendar.com']];
const related = (a, b) => a === b || FAMILIES.some((f) => f.includes(a) && f.includes(b));

/** One spelling for the path of an object, whatever way the server writes it. */
export function pathOf(href, base) {
  const u = new URL(href, base);
  return u.pathname.split('/').map((s) => { let x = s; try { x = decodeURIComponent(s); } catch { return s; } return encodeURIComponent(x).replace(/%(40|3A|24|26|2B|2C|3B|3D)/gi, (e) => decodeURIComponent(e)); }).join('/');
}
const strong = (etag) => (etag && !/^W\//i.test(etag) ? etag : null);
const colour = (v) => { const m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(String(v || '').trim()); return m ? `#${m[1].toLowerCase()}` : null; };

export function createDav(ctx) {
  const { host } = ctx, accounts = () => ctx.parts.accounts;

  // --- requests -------------------------------------------------------------------------------------
  /** May the login of this account go to this host? Only where its mail login goes too, or where the person or the table said so. */
  function trusted(account, url) {
    const u = new URL(url), p = account.private || {};
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) return false;
    const own = [account.email?.split('@')[1], p.imap?.host, p.smtp?.host, ...['calendar', 'contacts'].map((k) => { try { return new URL(p.dav?.[k]).hostname; } catch { return null; } })].filter(Boolean).map(ownerOf);
    return own.some((x) => related(x, ownerOf(u.hostname)));
  }
  const header = (r, name) => { for (const [k, v] of Object.entries(r.headers || {})) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : String(v); return null; };

  /** One request, signed in. Redirects are followed to trusted places only. Returns { status, url, text(), xml(), etag, dav }. */
  async function ask(account, kind, method, url, { headers = {}, body, depth, user, safe = !['PUT', 'DELETE', 'MOVE'].includes(method), timeout = 60000 } = {}) {
    const { service, words } = KINDS[kind];
    let target = url;
    for (let hop = 0, retried = false; hop < 7; hop++) {
      if (!trusted(account, target)) throw new MailError('refused', `The ${words} of ${account.email} is at a server the app does not trust with this login.`, { retry: false });
      const login = await accounts().login(account.id, service), name = user || login.user;
      const auth = login.accessToken ? `Bearer ${login.accessToken}` : `Basic ${toBase64(utf8(`${name}:${login.pass}`))}`;
      const r = await host.http(target, { method, headers: { Authorization: auth, Accept: '*/*', ...(body !== undefined && { 'Content-Type': 'application/xml; charset=utf-8' }), ...(depth !== undefined && { Depth: String(depth) }), ...headers }, body, timeout, redirect: 'manual' });
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const to = header(r, 'location');
        if (!to) throw new MailError('server', `The ${words} server gave an answer the app could not follow.`);
        const next = new URL(to, target).href;
        if (!safe && new URL(next).host !== new URL(target).host) throw new MailError('server', `The ${words} server moved. It will be tried again.`);
        target = next;
        continue;
      }
      if (r.status === 401) {
        if (!retried && (await accounts().rejected?.(account.id, service, login))) { retried = true; continue; }
        throw Object.assign(new MailError('signin', `The ${words} server did not accept the login of ${account.email}.`), { status: 401 });
      }
      if (r.status === 429 || r.status === 503) throw new MailError('busy', `The ${words} server is busy. It will be tried again.`);
      let text;
      const read = () => (text ??= textOf(r.body || new Uint8Array(0)));
      return { status: r.status, body: r.body || new Uint8Array(0), type: (header(r, 'content-type') || '').split(';')[0].trim().toLowerCase(), url: target, text: read, xml: () => parseXml(read()), etag: header(r, 'etag'), dav: header(r, 'dav') || '' };
    }
    throw new MailError('server', `The ${words} server sent the app in circles.`);
  }
  const trouble = (r, kind, what = 'read') => {
    const { words } = KINDS[kind], s = r.status;
    if (s === 403) return new MailError('refused', `The server does not allow changes in this ${words}.`, { retry: false, detail: { status: s } });
    if (s === 404 || s === 410) return new MailError('notfound', `This ${words} is no longer on the server.`, { detail: { status: s } });
    if (s === 413) return new MailError('toobig', `This is too large for the ${words} server.`, { retry: false });
    if (s === 507) return new MailError('quota', `There is no room left on the ${words} server.`, { retry: false });
    if (s >= 500) return new MailError('server', `The ${words} server has a problem at the moment. It will be tried again.`);
    return new MailError('invalid', `The ${words} server did not accept this ${what === 'read' ? 'request' : 'change'}.`, { retry: false, detail: { status: s } });
  };

  const propfind = (names) => `${XML}<D:propfind ${NS}><D:prop>${names.map((n) => `<${n}/>`).join('')}</D:prop></D:propfind>`;
  /** The answers of a multistatus: [{ path, url, status, props }]. `props` holds what was found. */
  function answers(r) {
    const root = r.xml(), top = child(root, 'multistatus');
    if (!top) throw new MailError('server', 'The server gave an answer the app could not read.');
    return { token: textAt(top, 'sync-token'), list: childrenOf(top, 'response').map((x) => {
      const href = textAt(x, 'href'), good = childrenOf(x, 'propstat').filter((p) => / 2\d\d/.test(textAt(p, 'status')) || !child(p, 'status'));
      let url;
      try { url = new URL(href, r.url).href; } catch { return null; }
      return { url, path: pathOf(href, r.url), status: Number(/ (\d{3})/.exec(textAt(x, 'status'))?.[1]) || 200, props: { name: 'prop', children: good.flatMap((p) => child(p, 'prop')?.children || []), text: '' } };
    }).filter(Boolean) };
  }
  async function look(account, kind, url, names, { depth = 0, user } = {}) {
    const r = await ask(account, kind, 'PROPFIND', url, { depth, user, body: propfind(names) });
    return r.status === 207 ? { ...answers(r), url: r.url, dav: r.dav } : { status: r.status, url: r.url, list: [], dav: r.dav };
  }
  const hrefsAt = (props, name, base) => childrenOf(child(props, name), 'href').map((h) => { try { return new URL(h.text.trim(), base).href; } catch { return null; } }).filter(Boolean);

  // --- finding the calendars and address books (RFC 6764) ---------------------------------------------
  async function places(account, kind) {
    const k = KINDS[kind], own = account.private?.dav?.[k.service], out = [], add = (u) => { try { const x = new URL(u); if (!out.includes(x.href)) out.push(x.href); } catch { /* not an address */ } };
    const wellKnown = (u) => add(new URL(`/.well-known/${k.known}`, u).href);
    if (own) { const u = new URL(typeof own === 'string' ? own : own.url); if (u.pathname !== '/') add(u.href); if (!u.pathname.includes('/.well-known/')) wellKnown(u); add(u.href); }
    const domain = account.email.split('@')[1];
    if (domain) {
      const srv = (await host.resolve?.(`${k.srv}.${domain}`, 'SRV').catch(() => [])) || [];
      for (const s of [...srv].sort((a, b) => (a.priority || 0) - (b.priority || 0)).slice(0, 3)) {
        const name = String(s.name || s.target || '').replace(/\.$/, '');
        if (!name || name === '.') continue;
        const base = `https://${name}${s.port && s.port !== 443 ? `:${s.port}` : ''}/`;
        const txt = (await host.resolve(`${k.srv}.${domain}`, 'TXT').catch(() => [])) || [], path = txt.flat().map((t) => /^path=(\/.*)$/.exec(String(t))?.[1]).find(Boolean);
        if (path) add(new URL(path, base).href);
        wellKnown(base);
      }
      if (!own) wellKnown(`https://${domain}/`);
    }
    return out.filter((u) => trusted(account, u));
  }
  /** Where the calendars are: { user, homes: [url], single, addresses, inbox, schedules }. Remembered by the caller. */
  async function discover(account, kind) {
    const k = KINDS[kind], login = await accounts().login(account.id, k.service), home = kind === 'events' ? 'C:calendar-home-set' : 'R:addressbook-home-set';
    const names = [...new Set([login.user, account.email, account.email.split('@')[0]].filter(Boolean))], tries = login.accessToken ? [undefined] : names;
    let refused = null, last = null, reached = false;
    for (const place of await places(account, kind)) for (const user of tries) {
      if (user === tries[0] && refused) throw refused; // a place that refused every name: more attempts could lock the account
      try {
        const first = await look(account, kind, place, ['D:current-user-principal', 'D:principal-URL', 'D:resourcetype', home], { user });
        if (first.status) { last = trouble(first, kind); reached = true; break; } // no such place here; another name does not help
        const p = first.list[0]?.props, base = first.list[0]?.url || first.url;
        if (!p) break;
        if (child(child(p, 'resourcetype'), k.type, k.ns)) return { user, homes: [], single: base, addresses: [], inbox: null, schedules: false };
        const principal = hrefsAt(p, 'current-user-principal', base)[0] || hrefsAt(p, 'principal-URL', base)[0];
        let homes = hrefsAt(p, k.home, base), about = p, from = base;
        if (principal) {
          const me = await look(account, kind, principal, [home, 'C:calendar-user-address-set', 'C:schedule-inbox-URL'], { user });
          if (me.list[0]) { about = me.list[0].props; from = me.list[0].url; homes = hrefsAt(about, k.home, from).length ? hrefsAt(about, k.home, from) : homes; }
        }
        if (!homes.length) { reached = true; break; }
        const options = await ask(account, kind, 'OPTIONS', homes[0], { user }).catch(() => null);
        return {
          user, homes, single: null, inbox: hrefsAt(about, 'schedule-inbox-URL', from)[0] || null, schedules: /calendar-auto-schedule/i.test(`${options?.dav || ''},${first.dav}`),
          addresses: hrefsAt(about, 'calendar-user-address-set', from).filter((x) => /^mailto:/i.test(x)).map((x) => { try { return lower(decodeURIComponent(x.slice(7))); } catch { return lower(x.slice(7)); } }),
        };
      } catch (e) {
        if (e.status === 401) { refused = e; continue; }
        if (['offline', 'timeout', 'tls', 'busy', 'signin'].includes(e.code)) { last = e; break; }
        throw e;
      }
    }
    throw refused || (reached ? null : last) || new MailError('unsupported', `No ${k.words} was found for ${account.email}.`, { retry: false });
  }

  async function list(account, kind, place) {
    const k = KINDS[kind], names = ['D:resourcetype', 'D:displayname', 'D:current-user-privilege-set', 'D:sync-token', 'S:getctag', 'D:supported-report-set', ...(kind === 'events' ? ['A:calendar-color', 'A:calendar-order', 'C:supported-calendar-component-set'] : [])], out = [];
    let main = null;
    if (kind === 'events' && place.inbox) main = await look(account, kind, place.inbox, ['C:schedule-default-calendar-URL'], { user: place.user }).then((x) => x.list[0] && hrefsAt(x.list[0].props, 'schedule-default-calendar-URL', x.list[0].url)[0]).catch(() => null);
    for (const url of place.single ? [place.single] : place.homes) {
      const r = await look(account, kind, url, names, { depth: place.single ? 0 : 1, user: place.user });
      if (r.status) throw trouble(r, kind);
      for (const x of r.list) {
        const type = child(x.props, 'resourcetype');
        if (!child(type, k.type, k.ns)) continue;
        const parts = childrenOf(child(x.props, 'supported-calendar-component-set'), 'comp').map((c) => c.attrs.name?.toUpperCase());
        if (kind === 'events' && parts.length && !parts.includes('VEVENT')) continue; // a list of tasks
        const rights = childrenOf(child(x.props, 'current-user-privilege-set'), 'privilege').flatMap((p) => p.children.map((c) => c.name)), reports = childrenOf(child(x.props, 'supported-report-set'), 'supported-report').flatMap((s) => at(s, 'report')?.children.map((c) => c.name) || []);
        const path = pathOf(x.url), token = textAt(x.props, 'sync-token');
        out.push({
          key: path, url: x.url, name: textAt(x.props, 'displayname') || decodeURIComponent(path.split('/').filter(Boolean).at(-1) || k.words), color: colour(textAt(x.props, 'calendar-color')),
          readOnly: rights.length > 0 && !rights.some((n) => ['all', 'write', 'write-content', 'bind'].includes(n)), primary: !!main && pathOf(main) === path, order: Number(textAt(x.props, 'calendar-order')) || 0,
          token, mark: token || textAt(x.props, 'getctag') || null, syncs: reports.includes('sync-collection') || (!reports.length && !!token),
        });
      }
    }
    if (!out.some((c) => c.primary)) { const c = out.find((x) => !x.readOnly); if (c) c.primary = true; }
    return out;
  }

  // --- what changed -------------------------------------------------------------------------------------
  /** The objects at some paths: { items: [{ key, etag, raw }], gone: [key] }. A path the server says nothing about is asked for alone. */
  async function fetchMany(account, kind, home, keys) {
    const k = KINDS[kind], items = [], gone = [];
    for (const part of chunks(keys, BATCH)) {
      const left = new Set(part);
      const r = await ask(account, kind, 'REPORT', home.url, { depth: 1, user: home.user, timeout: 120000, body: `${XML}<${k.multiget} ${NS}><D:prop><D:getetag/><${k.want}/></D:prop>${part.map((p) => `<D:href>${escapeXml(p)}</D:href>`).join('')}</${k.multiget}>` });
      if (r.status === 207) for (const x of answers(r).list) {
        const raw = child(x.props, k.data)?.text;
        if (!left.has(x.path)) continue;
        if (raw?.trim()) { items.push({ key: x.path, etag: textAt(x.props, 'getetag') || null, raw }); left.delete(x.path); } else if (x.status === 404 || x.status === 410) { gone.push(x.path); left.delete(x.path); }
      } else if (![400, 403, 404, 405, 415, 501].includes(r.status)) throw trouble(r, kind);
      for (const key of left) { const one = await fetch(account, kind, home, key); if (one) items.push(one); else gone.push(key); }
    }
    return { items, gone };
  }
  async function fetch(account, kind, home, key) {
    const r = await ask(account, kind, 'GET', new URL(key, home.url).href, { user: home.user });
    if (r.status === 404 || r.status === 410) return null;
    if (r.status !== 200) throw trouble(r, kind);
    return { key, etag: r.etag, raw: r.text() };
  }
  const isObject = (x, home) => x.path !== home.key && !x.path.endsWith('/') && !child(child(x.props, 'resourcetype'), 'collection');

  /** Changes since a token, or null when the server no longer knows it. */
  async function since(account, kind, home, token) {
    const changed = new Map(), gone = new Set();
    let next = token;
    for (let page = 0; page < 200; page++) {
      const r = await ask(account, kind, 'REPORT', home.url, { depth: 0, user: home.user, timeout: 120000, body: `${XML}<D:sync-collection ${NS}><D:sync-token>${escapeXml(next)}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>` });
      if (r.status !== 207) { if (r.status >= 500 && r.status !== 501 && r.status !== 507) throw trouble(r, kind); return null; }
      const a = answers(r);
      let more = false;
      for (const x of a.list) {
        if (x.status === 507) { more = true; continue; }
        if (!isObject(x, home)) continue;
        if (x.status === 404 || x.status === 410) { gone.add(x.path); changed.delete(x.path); } else { changed.set(x.path, textAt(x.props, 'getetag') || null); gone.delete(x.path); }
      }
      if (!a.token) return null;
      if (!more || a.token === next) return { changed, gone, token: a.token };
      next = a.token;
    }
    return null;
  }
  /** Every object in the window with its version. */
  async function listing(account, kind, home, window) {
    const out = new Map(), take = (r) => { for (const x of answers(r).list) if (x.status < 300 && isObject(x, home)) out.set(x.path, textAt(x.props, 'getetag') || null); };
    if (kind === 'events') {
      const z = (t) => `${timeStamp(t)}Z`;
      const r = await ask(account, kind, 'REPORT', home.url, { depth: 1, user: home.user, timeout: 120000, body: `${XML}<C:calendar-query ${NS}><D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="${z(window.from)}" end="${z(window.to)}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>` });
      if (r.status === 207) { take(r); return out; }
      if (r.status === 404 || r.status >= 500) throw trouble(r, kind);
    }
    const r = await ask(account, kind, 'PROPFIND', home.url, { depth: 1, user: home.user, timeout: 120000, body: propfind(['D:getetag', 'D:resourcetype']) });
    if (r.status !== 207) throw trouble(r, kind);
    take(r);
    return out;
  }

  /**
   * Bring over what changed. `state` is what the last pass returned, `known` the versions on the device (key -> etag),
   * `take({ items, gone })` stores a part. Returns the new state.
   */
  async function changes(account, kind, home, state, { known, take, window, sure }) {
    if (!sure && state?.mark && state.mark === home.mark) return state;
    if (state?.token && home.syncs) {
      const s = await since(account, kind, home, state.token);
      if (s) {
        if (s.gone.size) await take({ items: [], gone: [...s.gone] });
        for (const part of chunks([...s.changed].filter(([k, etag]) => !etag || known.get(k) !== etag).map(([k]) => k), BATCH)) await take(await fetchMany(account, kind, home, part));
        return { token: s.token, mark: home.token === s.token ? home.mark : null };
      }
    }
    // The token was read before the listing, so a change in between is reported again next time and never missed.
    const now = await listing(account, kind, home, window), fresh = [...now].filter(([k, etag]) => !etag || known.get(k) !== etag).map(([k]) => k);
    for (const part of chunks(fresh, BATCH)) await take(await fetchMany(account, kind, home, part));
    // What the listing leaves out is asked for by name: an empty or cut-off answer must not empty the calendar.
    for (const part of chunks([...known.keys()].filter((k) => !now.has(k)), BATCH)) await take(await fetchMany(account, kind, home, part));
    return { token: home.syncs ? home.token || null : null, mark: home.mark };
  }

  // --- changing ------------------------------------------------------------------------------------------
  /** Save one object. `etag` null means it must be new. */
  async function save(account, kind, home, key, etag, raw) {
    const k = KINDS[kind], url = new URL(key, home.url).href, sure = strong(etag);
    if (etag && !sure) { const now = await fetch(account, kind, home, key); if (!now || now.etag !== etag) throw new Stale(now); }
    const r = await ask(account, kind, 'PUT', url, { user: home.user, body: raw, headers: { 'Content-Type': k.mime, ...(etag ? sure && { 'If-Match': sure } : { 'If-None-Match': '*' }) } });
    if ([200, 201, 204].includes(r.status)) return strong(r.etag) ? { key, etag: r.etag, raw } : (await fetch(account, kind, home, key)) || { key, etag: null, raw };
    const why = r.status === 403 || r.status === 409 ? r.xml() : null, twin = why && find(why, 'no-uid-conflict');
    if (twin) { const other = textAt(twin, 'href'); throw new Exists(other ? pathOf(other, url) : null); }
    if (r.status === 412) { if (etag) throw new Stale(); throw new Exists(key); }
    if ((r.status === 404 || r.status === 410) && etag) throw new Stale(null);
    if (r.status === 403 && why && ['valid-calendar-data', 'valid-address-data', 'supported-calendar-data', 'supported-address-data', 'valid-calendar-object-resource', 'max-resource-size'].some((n) => find(why, n))) throw trouble({ status: 422 }, kind, 'change');
    throw trouble(r, kind, 'change');
  }
  const find = (n, name) => { for (const c of n?.children || []) { if (c.name === name) return c; const x = find(c, name); if (x) return x; } return null; };
  async function drop(account, kind, home, { key, etag }) {
    const sure = strong(etag);
    if (etag && !sure) { const now = await fetch(account, kind, home, key); if (!now) return; if (now.etag !== etag) throw new Stale(now); }
    // Schedule-Reply: deleting an invitation here is not the same as declining it (RFC 6638, 8.1).
    const r = await ask(account, kind, 'DELETE', new URL(key, home.url).href, { user: home.user, headers: { ...(sure && { 'If-Match': sure }), ...(home.schedules && { 'Schedule-Reply': 'F' }) } });
    if ([200, 202, 204, 404, 410].includes(r.status)) return;
    if (r.status === 412) throw new Stale();
    throw trouble(r, kind, 'change');
  }
  const fileName = (uid, ext) => `${/^[\w.@+-]{1,120}$/.test(uid) && !uid.startsWith('.') ? encodeURIComponent(uid) : newUid()}${ext}`;
  const keyIn = (kind, home, uid) => pathOf(fileName(uid, KINDS[kind].ext), home.url.endsWith('/') ? home.url : `${home.url}/`);

  // --- what the ledger works with --------------------------------------------------------------------------
  const both = (kind) => ({
    discover: (account) => discover(account, kind),
    homes: (account, place) => list(account, kind, place),
    changes: (account, home, state, more) => changes(account, kind, home, state, more),
    fetch: (account, home, key) => fetch(account, kind, home, key),
    remove: (account, home, item) => drop(account, kind, home, item),
    newKey: (home, json) => keyIn(kind, home, json.uid),
    /** Where an object would be in another collection of the same server; null when it cannot go there in one step. */
    placeIn: (home, item, target) => (new URL(home.url).host === new URL(target.url).host ? pathOf(item.key.split('/').at(-1), target.url.endsWith('/') ? target.url : `${target.url}/`) : null),
    /** Move it. Null when it certainly did not move. */
    async move(account, home, item, target, key) {
      const sure = strong(item.etag), r = await ask(account, kind, 'MOVE', new URL(item.key, home.url).href, { user: home.user, headers: { Destination: new URL(key, target.url).href, Overwrite: 'F', ...(sure && { 'If-Match': sure }) } });
      if (r.status === 404 || r.status === 410) throw new Stale(null);
      if (r.status === 412) { const now = await fetch(account, kind, home, item.key); if (now?.etag !== item.etag) throw new Stale(now); }
      return [201, 204].includes(r.status) ? (await fetch(account, kind, target, key)) || null : null;
    },
  });

  /** Does the server write to these people by itself? For our own events we ask it not to, so guests are told only when the person wants it. */
  const served = (cal, name) => eventsOf(cal).some((c) => every(c, name).some((p) => !/^(CLIENT|NONE)$/i.test(param(p, 'SCHEDULE-AGENT') || '')));
  const events = {
    ...both('events'), kind: 'dav', tells: false,
    speaks: (home, raw, kind) => { const cal = home.schedules && raw && parseIcs(raw); return !!cal && served(cal, kind === 'reply' ? 'ORGANIZER' : 'ATTENDEE'); },
    toIcs: (raw) => parseIcs(raw),
    read: (raw, { who }) => { const cal = parseIcs(raw); return cal ? readSeries(cal, who).slice(0, 1) : []; },
    async create(account, home, key, json, { who, template }) {
      let cal = template && parseIcs(template);
      cal = cal && eventsOf(cal).some((c) => uidOf(c) === json.uid) ? storable(cal, json.uid) : null;
      if (cal) { const base = json.base; if (base.fields.length) cal = editIcs(cal, json.uid, [{ sub: base.fields.every((f) => ['response', 'guests'].includes(f)) ? '*' : '', set: Object.fromEntries(base.fields.map((f) => [f, json[f] ?? null])), base: base.json }], who) || cal; } else cal = newIcs(json, who);
      return save(account, 'events', home, key, null, writeIcs(home.schedules ? speakForMyself(cal, json.uid) : cal));
    },
    /** Returns null when nothing is left, and the object has to go. */
    async update(account, home, item, edits, { who }) {
      const cal = parseIcs(item.raw), uid = cal && uidOf(eventsOf(cal)[0]), next = cal && editIcs(cal, uid, edits, who);
      return next ? save(account, 'events', home, item.key, item.etag, writeIcs(home.schedules && !served(cal, 'ATTENDEE') ? speakForMyself(next, uid) : next)) : null;
    },
    /** Store a calendar object changed as a whole, such as by a newer invitation. */
    replace: (account, home, item, cal) => save(account, 'events', home, item.key, item.etag, writeIcs(cal)),
  };

  const contacts = {
    ...both('contacts'), kind: 'dav', local: ['favourite'],
    sort: (raw) => { const c = cardOf(raw); return c && isGroup(c) ? 'groups' : 'contacts'; },
    readGroup: (raw) => { const c = cardOf(raw); return { name: groupName(c), members: membersOf(c) }; },
    read(raw, { groups }) { const c = cardOf(raw); if (!c) return null; const uid = uidOfCard(c); return { uid, json: readCard(c, groups.of(uid)) }; },
    async create(account, home, key, json, { groups, template }) {
      const old = template && cardOf(template), uid = old ? uidOfCard(old) : json.uid, cards = groups.any;
      const card = old ? editCard(old, Object.fromEntries(json.base.fields.filter((f) => f !== 'groups').map((f) => [f, json[f]])), json.base.json) : newCard(cards ? { ...json, groups: [] } : json, uid);
      const made = await save(account, 'contacts', home, key, null, writeCard(card));
      return { ...made, also: cards && json.groups?.length ? await setGroups(account, home, uid, [], json.groups, groups) : [] };
    },
    async update(account, home, item, [{ set, base }], { groups }) {
      const card = cardOf(item.raw), uid = uidOfCard(card), own = readCard(card).groups, viaCards = 'groups' in set && (groups.any || (base.groups || []).some((g) => !own.includes(g)));
      const inCard = { ...set, ...(viaCards && { groups: own.filter((g) => set.groups.includes(g)) }) };
      if (viaCards && inCard.groups.length === own.length) delete inCard.groups;
      const saved = Object.keys(inCard).length ? await save(account, 'contacts', home, item.key, item.etag, writeCard(editCard(card, inCard, base))) : item;
      return { ...saved, also: viaCards ? await setGroups(account, home, uid, groups.of(uid), set.groups.filter((g) => !own.includes(g)), groups) : [] };
    },
    /** A picture in the card, or one that lies at the same server (iCloud). An address anywhere else in a card is not opened: it would tell a stranger who looks. */
    async photo(account, home, raw) {
      const card = cardOf(raw), p = card && photoOf(card);
      if (!p?.url) return p;
      if (!/^https:/i.test(p.url) || !trusted(account, p.url)) return null;
      const r = await ask(account, 'contacts', 'GET', p.url, { user: home.user });
      return r.status === 200 && r.body.length < 5e6 ? { type: r.type, data: toBase64(r.body) } : null;
    },
  };
  /** Membership lives in the group's own card. Returns the changed group cards. */
  async function setGroups(account, home, uid, was, want, groups) {
    const out = [];
    for (const name of new Set([...was, ...want])) {
      const inside = want.includes(name);
      if (inside === was.includes(name)) continue;
      let row = groups.row(name);
      if (!row) { if (inside) { const id = newUid(); out.push(await save(account, 'contacts', home, keyIn('contacts', home, id), null, writeCard(newGroup(name, id, [uid])))); } continue; }
      for (let i = 0; i < 4; i++) {
        try { out.push(await save(account, 'contacts', home, row.key, row.etag, writeCard(editMembers(cardOf(row.raw), uid, inside)))); break; } catch (e) {
          if (!(e instanceof Stale) || i === 3) throw e;
          row = await fetch(account, 'contacts', home, row.key);
          if (!row) break;
        }
      }
    }
    return out;
  }
  return { events, contacts, trusted };
}

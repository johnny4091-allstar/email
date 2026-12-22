// Google Calendar (v3) and Google Contacts (People API, v1) through their web addresses.
// Kept on the device per event: { master, days: { id: changed or cancelled day }, defaults }, as Google sends them.
import { MailError, lower, sleep } from '../util.js';
import { toText, decode } from '../mime/html.js';
import { toBase64, fromUtf8, utf8 } from '../mime/bytes.js';
import { parse, prop, block, escape, every, first, param, text as text1 } from './lines.js';
import { readSeries, editIcs, eventsOf, meetingLink, parseIcs } from './ical.js';
import { zoneOf, zoneName, deviceZone, localDate, UTC } from './zones.js';
import { timeStamp, ruleFor } from './rules.js';
import { ridOf } from './model.js';
import { splitName } from './vcard.js';
import { Stale, Exists } from './ledger.js';

const CALENDAR = 'https://www.googleapis.com/calendar/v3', PEOPLE = 'https://people.googleapis.com/v1';
/** Times in milliseconds; tests shorten them. `settle`: how long a new contact may take to show up in Google's lists. */
export const tuning = { backoff: [1000, 4000], settle: 240000 };
const ANSWER = { yes: 'accepted', no: 'declined', maybe: 'tentative', waiting: 'needsAction' }, PARTSTAT = { accepted: 'ACCEPTED', declined: 'DECLINED', tentative: 'TENTATIVE' };
const enc = encodeURIComponent, query = (o) => { const q = Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${enc(v)}`).join('&'); return q ? `?${q}` : ''; };
const hash = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function createGoogle(ctx) {
  const { host } = ctx, accounts = () => ctx.parts.accounts, places = () => host.services?.google?.endpoints || {};
  const bases = { calendar: () => places().calendar || CALENDAR, contacts: () => places().people || PEOPLE };

  /** One request: { status, data }. Throws a MailError for trouble, except for the statuses in `expect`. */
  async function ask(account, service, method, path, { json, headers, expect = [], sure = true } = {}) {
    const words = service === 'calendar' ? 'Google Calendar' : 'Google Contacts';
    for (let tries = 0, renewed = false; ;) {
      const token = await accounts().token(account.id, service);
      const r = await host.http(bases[service]() + path, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(json && { 'Content-Type': 'application/json' }), ...headers }, body: json && JSON.stringify(json), timeout: 60000, redirect: 'manual' });
      let data = null;
      try { data = r.body?.length ? JSON.parse(fromUtf8(r.body)) : null; } catch { /* an error page */ }
      if (r.status >= 200 && r.status < 300) { if (data === null && r.status !== 204 && method !== 'DELETE') throw new MailError('server', `${words} gave an answer the app could not read. It will be tried again.`); return { status: r.status, data }; }
      const reasons = [data?.error?.status, ...(data?.error?.errors || []).map((e) => e.reason), ...(data?.error?.details || []).map((d) => d.reason)].filter((x) => typeof x === 'string'), is = (...l) => l.some((x) => reasons.includes(x)), detail = { status: r.status, reasons: reasons.map((x) => x.replace(/[^\w.-]/g, '').slice(0, 60)) };
      if (r.status === 401 && !renewed && (await accounts().rejected?.(account.id, service, { accessToken: token }))) { renewed = true; continue; }
      if (r.status === 401) throw new MailError('signin', `Google asks you to sign in again for ${account.email}.`, { detail });
      const many = r.status === 429 || (r.status === 403 && is('rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED'));
      if ((many || (r.status >= 500 && sure)) && tries < tuning.backoff.length) { await sleep(tuning.backoff[tries++]); continue; }
      if (many) throw new MailError('busy', `${words} asks the app to wait a little. It will be tried again.`, { detail });
      if (r.status >= 500) throw new MailError('server', `${words} has a problem at the moment. It will be tried again.`, { detail });
      if (expect.includes(r.status)) return { status: r.status, data, is };
      if (is('ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'insufficientPermissions')) throw new MailError('signin', `Google did not get your permission to open ${service === 'calendar' ? 'the calendar' : 'the contacts'}. Sign in again and leave the box for ${service === 'calendar' ? 'the calendar' : 'contacts'} ticked.`, { detail });
      if (is('SERVICE_DISABLED', 'accessNotConfigured')) throw new MailError('unsupported', `${words} is not switched on for this app.`, { retry: false, detail });
      if (r.status === 403) throw new MailError('refused', `${words} does not allow this change.`, { retry: false, detail });
      if (r.status === 404 || r.status === 410) throw new MailError('notfound', 'This is no longer at Google.', { detail });
      throw new MailError('invalid', `${words} did not accept this change.`, { retry: false, detail });
    }
  }

  // --- calendar: reading ---------------------------------------------------------------------------------
  const ofEvent = (home, id = '', more = '') => `/calendars/${enc(home.key)}/events${id && `/${enc(id)}`}${more}`;
  const stampOf = (t) => (t?.date ? `${t.date.replace(/-/g, '')}` : null), zoneFor = (t, fallback) => zoneOf(zoneName(t?.timeZone)) || zoneOf(zoneName(fallback)) || UTC;
  function timeProp(name, t, fallback, zone = zoneFor(t, fallback)) {
    if (t?.date) return prop(name, stampOf(t), { VALUE: 'DATE' });
    const m = Date.parse(t?.dateTime || '');
    if (!Number.isFinite(m)) return null;
    return zone === UTC ? prop(name, `${timeStamp(m)}Z`) : prop(name, timeStamp(m + zone.offset(m)), { TZID: zone.id });
  }
  const notesOf = (s) => (/<\/?[a-z][^>]*>/i.test(s || '') ? toText(s) : decode(s || '')).trim();
  const linkOf = (e) => e.hangoutLink || e.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri || null;
  /** The same event as iCalendar, so repeats, changed days and answers are read by the same code as everywhere else. */
  function component(e, { who, defaults, master, uid }) {
    const c = block('VEVENT', [prop('UID', uid)]), add = (p) => { if (p) c.props.push(p); }, tz = master?.start?.timeZone || e.start?.timeZone;
    add(timeProp('DTSTART', e.start, tz)); if (e.end) add(timeProp('DTEND', e.end, tz));
    if (e.recurringEventId) add(timeProp('RECURRENCE-ID', e.originalStartTime, tz, zoneFor(master?.start, tz)));
    c.props.push(...parse((e.recurrence || []).map((l) => String(l).replace(/[\r\n]+/g, '')).join('\r\n')).props);
    const text = (name, v) => { if (v) add(prop(name, escape(v))); };
    if (e.sequence) add(prop('SEQUENCE', e.sequence));
    text('SUMMARY', e.summary || (e.visibility === 'private' || !('summary' in e) ? 'Busy' : '')); text('LOCATION', e.location); text('DESCRIPTION', notesOf(e.description));
    const link = linkOf(e);
    if (link) add(prop('X-GOOGLE-CONFERENCE', link)); else if (!meetingLink(e.location, e.description)) add(prop('X-ONLINE', 'FALSE'));
    const people = (e.attendees || []).filter((a) => !a.resource && a.email);
    if (people.length && e.organizer?.email) add(prop('ORGANIZER', `mailto:${e.organizer.self ? who.email : e.organizer.email}`, { CN: e.organizer.displayName }));
    for (const a of people) add(prop('ATTENDEE', `mailto:${a.self ? who.email : a.email}`, { CN: a.displayName, PARTSTAT: PARTSTAT[a.responseStatus] || 'NEEDS-ACTION' }));
    const minutes = e.reminders?.useDefault ? defaults || [] : (e.reminders?.overrides || []).filter((r) => r.method === 'popup').map((r) => r.minutes);
    for (const m of e.start?.date && e.reminders?.useDefault ? [] : minutes) c.blocks.push(block('VALARM', [prop('ACTION', 'DISPLAY'), prop('TRIGGER', `-PT${Math.max(0, Math.round(Number(m) || 0))}M`)]));
    return c;
  }
  const uidOf = (raw) => { const e = raw.master || Object.values(raw.days)[0]; return e?.iCalUID || e?.recurringEventId || e?.id; };
  const live = (raw) => Object.values(raw.days).filter((d) => d.status !== 'cancelled');
  function toIcs(raw, who) {
    const o = { who, defaults: raw.defaults, master: raw.master, uid: uidOf(raw) };
    return block('VCALENDAR', [prop('VERSION', '2.0')], [...(raw.master ? [component(raw.master, o)] : []), ...live(raw).map((d) => component(d, o))]);
  }
  function read(text, { who }) {
    const raw = JSON.parse(text), [series] = readSeries(toIcs(raw, who), who);
    if (!series) return [];
    if (raw.master) for (const d of Object.values(raw.days)) if (d.status === 'cancelled') { const rid = ridWall(raw, d); if (rid !== null) series.days.push({ rid, gone: true }); }
    return [series];
  }
  /** The wall time of the day an exception stands for, in the zone of its series. */
  function ridWall(raw, d) {
    const t = d.originalStartTime;
    if (t?.date) return Date.parse(`${t.date}T00:00:00Z`);
    const m = Date.parse(t?.dateTime || ''), zone = zoneFor(raw.master?.start, t?.timeZone);
    return Number.isFinite(m) ? m + zone.offset(m) : null;
  }
  const pack = (raw) => ({ key: raw.master?.id || Object.values(raw.days)[0]?.recurringEventId, etag: raw.master?.etag || Object.values(raw.days).map((d) => d.etag).join(), raw: JSON.stringify(raw) });

  /** Put a list of changed events together with what is stored: { items, gone } */
  async function gather(home, list, load) {
    const by = new Map(), gone = new Set(), again = new Set(), plan = (e) => JSON.stringify([e.start, e.recurrence]);
    const open = async (key) => { if (!by.has(key)) { const old = await load?.(key); by.set(key, old?.raw && old.state !== 3 ? JSON.parse(old.raw) : { master: null, days: {} }); } return by.get(key); };
    for (const e of list) {
      if (e.eventType === 'workingLocation') continue;
      if (e.recurringEventId) { const raw = await open(e.recurringEventId); raw.days[e.id] = e; gone.delete(e.recurringEventId); } else if (e.status === 'cancelled') { by.delete(e.id); gone.add(e.id); } else { const raw = await open(e.id); if (raw.master && plan(raw.master) !== plan(e)) again.add(e.id); raw.master = e; gone.delete(e.id); }
    }
    const items = [];
    for (const [key, raw] of by) {
      if (gone.has(key)) continue;
      raw.defaults = home.defaults;
      if (raw.master || live(raw).length) items.push(pack(raw)); else gone.add(key);
    }
    return { items, gone: [...gone], again };
  }
  async function pages(account, home, params, each) {
    let pageToken, data;
    do {
      const r = await ask(account, 'calendar', 'GET', ofEvent(home) + query({ maxResults: 250, singleEvents: false, ...params, pageToken }), { expect: [410, 400] });
      if (r.status !== 200) { if (params.syncToken) return null; throw new MailError('invalid', 'Google Calendar did not accept this request.', { retry: false }); }
      data = r.data; pageToken = data.nextPageToken;
      await each(data.items || []);
    } while (pageToken);
    return data.nextSyncToken || null;
  }
  async function changes(account, home, state, { known, take, load, window }) {
    if (state?.token) {
      const list = [], token = await pages(account, home, { syncToken: state.token }, async (part) => { list.push(...part); });
      if (token) {
        for (let i = 0; i < list.length; i += 200) {
          const { items, gone, again } = await gather(home, list.slice(i, i + 200), load);
          // A series that moved may have lost its changed days, and nobody says so: read it again as a whole.
          for (const x of items) if (again.has(x.key) && Object.keys(JSON.parse(x.raw).days).length) Object.assign(x, (await fetch(account, home, x.key)) || {});
          if (items.length || gone.length) await take({ items, gone });
        }
        return { token };
      }
    }
    // Everything, compared with what is here. Days of a repeating event may come pages after it, so all is read first.
    const list = [], token = await pages(account, home, { timeMin: new Date(window.from).toISOString(), timeMax: new Date(window.to).toISOString() }, async (part) => { list.push(...part); });
    const { items } = await gather(home, list, null), seen = new Set(items.map((x) => x.key));
    for (let i = 0; i < items.length; i += 100) await take({ items: items.slice(i, i + 100).filter((x) => known.get(x.key) !== x.etag || JSON.parse(x.raw).master?.recurrence), gone: [] });
    // An event the list leaves out may only lie outside the time span: ask before it leaves the device.
    for (const key of known.keys()) if (!seen.has(key)) { const now = await fetch(account, home, key); await take(now ? { items: [now], gone: [] } : { items: [], gone: [key] }); }
    return { token };
  }
  async function fetch(account, home, key) {
    const r = await ask(account, 'calendar', 'GET', ofEvent(home, key), { expect: [404, 410] });
    if (r.status !== 200 || (r.data.status === 'cancelled' && !r.data.recurringEventId)) return null;
    const raw = { master: r.data, days: {}, defaults: home.defaults };
    if (r.data.recurrence) { // its changed days, which the event itself does not name
      let pageToken;
      do {
        const l = (await ask(account, 'calendar', 'GET', ofEvent(home, key, '/instances') + query({ maxResults: 2500, showDeleted: true, pageToken, fields: 'nextPageToken,items', timeMin: new Date(Date.now() - 400 * 864e5).toISOString(), timeMax: new Date(Date.now() + 760 * 864e5).toISOString() }))).data;
        for (const d of l.items || []) if (d.status === 'cancelled' || differs(d, r.data)) raw.days[d.id] = d;
        pageToken = l.nextPageToken;
      } while (pageToken);
    }
    return pack(raw);
  }
  /** Is an instance more than a plain copy of its series? */
  function differs(d, m) {
    const start = d.originalStartTime, length = (e) => Date.parse(e.end?.dateTime || e.end?.date) - Date.parse(e.start?.dateTime || e.start?.date), text = (x) => JSON.stringify(x ?? null);
    if ((start?.date || Date.parse(start?.dateTime)) !== (d.start?.date || Date.parse(d.start?.dateTime)) || length(d) !== length(m)) return true;
    return ['summary', 'location', 'description', 'attendees', 'reminders'].some((k) => text(d[k]) !== text(m[k]));
  }

  // --- calendar: writing ---------------------------------------------------------------------------------
  const whenOf = (t, allDay, zone) => (allDay ? { date: localDate(t), dateTime: null, timeZone: null } : { dateTime: new Date(t).toISOString(), timeZone: zone, date: null });
  const mineIn = (list, who) => { const i = list.findIndex((a) => a.self); return i >= 0 ? i : list.findIndex((a) => who.own.has(lower(a.email))); };
  function attendees(old, set, base, who) {
    let list = [...(old || [])];
    const key = (a) => (a.self || who.own.has(lower(a.email)) ? lower(who.email) : lower(a.email));
    if ('guests' in set) {
      const want = new Map((set.guests || []).map((g) => [lower(g.email), g])), was = new Map((base.guests || []).map((g) => [lower(g.email), g]));
      list = list.filter((a) => a.resource || !was.has(key(a)) || want.has(key(a))).map((a) => { const g = want.get(key(a)), b = was.get(key(a)); return g && b && g.status !== b.status ? { ...a, responseStatus: ANSWER[g.status] || 'needsAction' } : a; });
      for (const [k, g] of want) if (!was.has(k) && !list.some((a) => key(a) === k)) list.push({ email: g.email.trim(), ...(g.name && { displayName: g.name }), responseStatus: ANSWER[g.status] || 'needsAction' });
    }
    if (set.response) { const i = mineIn(list, who), status = ANSWER[set.response] || 'needsAction'; if (i >= 0) list[i] = { ...list[i], responseStatus: status }; else list.push({ email: who.email, responseStatus: status }); }
    return list;
  }
  const writeNotes = (s) => (/<\w|<\/|&\w+;/.test(s || '') ? s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : s || '');
  /** The changed fields in Google's words. `old` is Google's event before the change. */
  function bodyOf(set, base, old, who, zone) {
    const b = {};
    if ('title' in set) b.summary = set.title || '';
    if ('location' in set) b.location = set.location || '';
    if ('notes' in set) b.description = writeNotes(set.notes);
    if ('start' in set) { b.start = whenOf(set.start, set.allDay, zone); b.end = whenOf(set.end, set.allDay, old?.end?.timeZone || zone); }
    if ('guests' in set || set.response) b.attendees = attendees(old?.attendees, set, base, who);
    if ('reminder' in set) b.reminders = { useDefault: false, overrides: [...(old?.reminders?.overrides || []).filter((r) => r.method !== 'popup'), ...(set.reminder == null ? [] : [{ method: 'popup', minutes: Math.min(40320, Math.max(0, set.reminder)) }])] };
    if ('online' in set) { if (set.online && !linkOf(old || {})) b.conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } }; else if (!set.online) b.conferenceData = null; }
    return b;
  }
  const send = (wish) => (wish ? 'all' : 'none'), withLink = (b) => ('conferenceData' in b ? 1 : undefined);
  const zoneHere = (e) => e?.start?.timeZone || (zoneOf(deviceZone()) ? deviceZone() : 'Etc/UTC');
  const recurrenceOf = (c) => ['RRULE', 'EXRULE', 'RDATE', 'EXDATE'].flatMap((n) => every(c, n)).map((p) => p.raw || `${p.name}${p.params.map(([k, v]) => `;${k}=${v.join(',')}`).join('')}:${p.value}`);
  const STALE = [412], GONE = [404, 410];
  async function patch(account, home, id, etag, body, wish) {
    const r = await ask(account, 'calendar', 'PATCH', ofEvent(home, id) + query({ sendUpdates: send(wish), conferenceDataVersion: withLink(body), supportsAttachments: true }), { json: body, headers: etag ? { 'If-Match': etag } : {}, expect: [...STALE, ...GONE], sure: !!etag || !wish }); // without a version a repeated request could write to the guests twice
    if (r.status === 412) throw new Stale();
    if (GONE.includes(r.status)) throw new Stale(null);
    return r.data;
  }
  /** One day of a repeating event, as Google counts them. */
  async function instance(account, home, raw, rid) {
    const have = Object.values(raw.days).find((d) => ridWall(raw, d) === rid);
    if (have) return have;
    const start = raw.master.start, zone = zoneFor(start), when = start.date ? new Date(rid).toISOString().slice(0, 10) : new Date(zone.moment(rid)).toISOString();
    const l = (await ask(account, 'calendar', 'GET', ofEvent(home, raw.master.id, '/instances') + query({ originalStart: when, showDeleted: true, maxResults: 5 }))).data;
    return (l.items || []).find((d) => ridWall(raw, d) === rid) || null;
  }
  /** A copy we made of an invitation to another address: Google does not follow it, and does not speak for us. */
  const COPY = 'appCopy', isCopy = (e) => e?.extendedProperties?.private?.[COPY] === '1';
  const foreign = (e) => !!e && e.organizer && !e.organizer.self && !e.guestsCanModify && (e.attendees || []).length > 0 && !isCopy(e);
  /** What a guest may change in somebody else's meeting. */
  const allowed = (set) => Object.fromEntries(Object.entries(set).filter(([k]) => ['response', 'reminder'].includes(k)));

  async function update(account, home, item, edits, { who, wish: asked }) {
    const raw = JSON.parse(item.raw), uid = uidOf(raw), wish = isCopy(raw.master) ? undefined : asked;
    let note;
    const only = (e, set) => { if (!foreign(e)) return set; const own = allowed(set); if (Object.keys(set).some((k) => !(k in own) && k !== 'guests')) note = 'Only the organiser can change this meeting. Your answer and your reminder were saved.'; return own; };
    for (const edit of [...edits].sort((a, b) => a.sub.length - b.sub.length)) {
      const { sub, remove, base = {} } = edit;
      if (sub && sub !== '*') {
        const d = raw.master ? await instance(account, home, raw, ridOf(sub)) : live(raw).find((x) => ridWall(raw, x) === ridOf(sub));
        if (!d) throw new Stale();
        if (remove) {
          const r = await ask(account, 'calendar', 'DELETE', ofEvent(home, d.id) + query({ sendUpdates: send(wish) }), { headers: d.etag && raw.days[d.id] ? { 'If-Match': d.etag } : {}, expect: [...STALE, ...GONE] });
          if (r.status === 412) throw new Stale();
          raw.days[d.id] = { ...d, status: 'cancelled' };
          continue;
        }
        const set = only(d, edit.set), body = bodyOf(set, base, d, who, zoneHere(raw.master || d));
        if (d.status === 'cancelled') body.status = 'confirmed';
        if (Object.keys(body).length) raw.days[d.id] = await patch(account, home, d.id, raw.days[d.id] ? d.etag : null, body, wish);
        continue;
      }
      if (!raw.master) throw new Stale();
      const set = only(raw.master, edit.set), body = bodyOf(set, base, raw.master, who, zoneHere(raw.master));
      if (['start', 'repeat', 'skip'].some((k) => k in set)) { // the rule and the days left out follow the start
        const cal = toIcs({ ...raw, days: {} }, who), before = recurrenceOf(eventsOf(cal)[0]), hidden = Object.values(raw.days).filter((d) => d.status === 'cancelled').map((d) => ridWall(raw, d));
        // Days that Google keeps as events of their own are not left out by the rule as well, or Google would drop them.
        const own = new Set(Object.values(raw.days).map((d) => dayHere(raw, d))), rest = (o) => (o.skip ? { ...o, skip: o.skip.filter((x) => !own.has(x)) } : o);
        const next = editIcs(cal, uid, [{ sub: '', set: rest(set), base: rest(base) }], who), top = next && eventsOf(next).find((c) => !first(c, 'RECURRENCE-ID')), after = top ? recurrenceOf(top) : [];
        if (JSON.stringify(before) !== JSON.stringify(after)) { body.recurrence = after; if (after.length && !('start' in set) && !raw.master.start.date && !raw.master.start.timeZone) { const t = Date.parse(raw.master.start.dateTime), e = Date.parse(raw.master.end.dateTime); body.start = whenOf(t, false, zoneHere()); body.end = whenOf(e, false, zoneHere()); } }
        if ('skip' in set) for (const d of Object.values(raw.days)) if (d.status === 'cancelled' && hidden.includes(ridWall(raw, d)) && (base.skip || []).includes(dayHere(raw, d)) && !(set.skip || []).includes(dayHere(raw, d))) raw.days[d.id] = await patch(account, home, d.id, null, { status: 'confirmed' }, wish);
      }
      if (sub === '*' && set.response) for (const d of live(raw)) raw.days[d.id] = await patch(account, home, d.id, d.etag, bodyOf(allowed(set), {}, d, who), wish);
      if (Object.keys(body).length) raw.master = await patch(account, home, raw.master.id, raw.master.etag, body, wish);
      if ('recurrence' in body || 'start' in body) return { ...((await fetch(account, home, raw.master.id)) || pack(raw)), note, told: !!wish }; // Google may have dropped changed days
    }
    return { ...pack(raw), note, told: !!wish };
  }
  const dayHere = (raw, d) => { const t = d.originalStartTime; return t?.date || localDate(Date.parse(t?.dateTime)); };

  async function create(account, home, key, json, { who, wish, template, invitation }) {
    const old = template ? JSON.parse(template) : null, uid = json.uid, away = json.organizer?.email && !who.all.has(lower(json.organizer.email)), zone = zoneHere(old?.master);
    if (old?.master?.id === key) { // Undo after it was deleted: Google still has it
      const now = await ask(account, 'calendar', 'GET', ofEvent(home, key), { expect: GONE });
      if (now.status === 200) {
        if (now.data.status !== 'cancelled') throw new Exists(key);
        const set = Object.fromEntries(json.base.fields.map((k) => [k, json[k] ?? null]));
        await patch(account, home, key, null, { status: 'confirmed', ...bodyOf(set, json.base.json, old.master, who, zone) }, wish);
        const back = await fetch(account, home, key);
        if (back) return { ...back, told: !!wish };
      }
    }
    if (uid && (away || old)) { // Google may have put the invitation into the calendar by itself
      const there = (await ask(account, 'calendar', 'GET', ofEvent(home) + query({ iCalUID: uid, maxResults: 10 }))).data.items?.find((e) => e.status !== 'cancelled' && !e.recurringEventId);
      if (there) throw new Exists(there.id);
    }
    const set = { title: json.title, location: json.location, notes: json.notes, start: json.start, end: json.end, allDay: json.allDay, reminder: json.reminder ?? null, ...(json.online && !away && { online: true }), ...(json.guests?.length && { guests: json.guests }), ...(away && json.response && { response: json.response }) };
    const body = bodyOf(set, {}, null, who, zone), clean = (t) => Object.fromEntries(Object.entries(t).filter(([, v]) => v !== null));
    body.start = clean(body.start); body.end = clean(body.end);
    if (json.repeat) {
      const wall = json.allDay ? Date.parse(`${localDate(json.start)}T00:00:00Z`) : json.start + (zoneOf(zone) || UTC).offset(json.start);
      body.recurrence = [`RRULE:${ruleFor(json.repeat, wall)}`, ...skipLines(json, zone, wall)];
    }
    if (json.allDay) body.transparency = 'transparent';
    if (away) {
      const cal = invitation && parseIcs(invitation), top = cal && eventsOf(cal).find((c) => c && !first(c, 'RECURRENCE-ID') && text1(c, 'UID') === uid), rules = top ? recurrenceOf(top) : [];
      if (rules.length) { // the organiser's own rule and time zone
        const tz = zoneName(param(first(top, 'DTSTART'), 'TZID')), id = zoneOf(tz) ? tz : null;
        if (id && !json.allDay) { body.start.timeZone = id; body.end.timeZone = id; }
        body.recurrence = rules.map((l) => l.replace(/TZID=[^:;]+/, () => `TZID=${id || 'Etc/UTC'}`));
      }
      const r = (await ask(account, 'calendar', 'POST', `${ofEvent(home, 'import')}${query({ conferenceDataVersion: withLink(body) })}`, { json: { ...body, iCalUID: uid, extendedProperties: { private: { [COPY]: '1' } }, organizer: { email: json.organizer.email, ...(json.organizer.name && { displayName: json.organizer.name }) } }, sure: false })).data;
      return { ...pack({ master: r, days: {}, defaults: home.defaults }), told: false };
    }
    const r = await ask(account, 'calendar', 'POST', ofEvent(home) + query({ sendUpdates: send(wish), conferenceDataVersion: withLink(body) }), { json: { ...body, id: key }, expect: [409] });
    if (r.status === 409) {
      const now = await ask(account, 'calendar', 'GET', ofEvent(home, key), { expect: GONE });
      if (now.status === 200 && now.data.status !== 'cancelled') throw new Exists(key);
      const back = await patch(account, home, key, null, { ...body, status: 'confirmed' }, wish);
      return { ...pack({ master: back, days: {}, defaults: home.defaults }), told: !!wish };
    }
    return { ...pack({ master: r.data, days: {}, defaults: home.defaults }), told: !!wish };
  }
  function skipLines(json, zone, wall) {
    if (!json.skip?.length) return [];
    const at = json.skip.map((d) => Date.parse(`${d}T00:00:00Z`)).filter(Number.isFinite).map((d) => d + (((wall % 864e5) + 864e5) % 864e5));
    return at.length ? [json.allDay ? `EXDATE;VALUE=DATE:${at.map((w) => timeStamp(w).slice(0, 8)).join(',')}` : zoneOf(zone) === UTC ? `EXDATE:${at.map((w) => `${timeStamp(w)}Z`).join(',')}` : `EXDATE;TZID=${zone}:${at.map(timeStamp).join(',')}`] : [];
  }

  const events = {
    kind: 'google', tells: true, keeps: true,
    discover: async () => ({ addresses: [], at: Date.now() }),
    async homes(account) {
      const out = [];
      let pageToken;
      do {
        const { data } = await ask(account, 'calendar', 'GET', `/users/me/calendarList${query({ maxResults: 250, pageToken })}`);
        for (const c of data.items || []) if (!c.deleted) out.push({ key: c.id, name: c.summaryOverride || c.summary || c.id, color: /^#[0-9a-f]{6}$/i.test(c.backgroundColor || '') ? lower(c.backgroundColor) : null, readOnly: !['owner', 'writer'].includes(c.accessRole), primary: !!c.primary, hidden: !c.primary && c.selected === false, defaults: (c.defaultReminders || []).filter((r) => r.method === 'popup').map((r) => r.minutes) });
        pageToken = data.nextPageToken;
      } while (pageToken);
      return out;
    },
    changes, fetch, read, create, update,
    copied: (raw) => isCopy(JSON.parse(raw).master),
    toIcs: (raw, who) => { const r = JSON.parse(raw), cal = toIcs(r, who), top = r.master && eventsOf(cal)[0]; if (top) for (const d of Object.values(r.days)) if (d.status === 'cancelled') { const p = timeProp('EXDATE', d.originalStartTime, null, zoneFor(r.master.start)); if (p) top.props.push(p); } return cal; },
    reads: (raw) => typeof raw === 'string' && raw.startsWith('{') && /"master":/.test(raw.slice(0, 20)),
    /** The id is worked out from the entry here, so a second attempt meets the first one instead of making another. */
    newKey: async (home, json, id, raw) => (raw && JSON.parse(raw).master?.id) || (await hash(`${id}\n${home.key}`)).slice(0, 40),
    async remove(account, home, item, { wish } = {}) {
      const raw = JSON.parse(item.raw), ids = raw.master ? [raw.master] : live(raw);
      for (const e of ids) {
        const r = await ask(account, 'calendar', 'DELETE', ofEvent(home, e.id) + query({ sendUpdates: send(wish) }), { headers: e.etag ? { 'If-Match': e.etag } : {}, expect: [...STALE, ...GONE] });
        if (r.status === 412) throw new Stale();
      }
    },
    stays: (json) => (json.response ? 'An invitation stays in the calendar it came to.' : null),
    placeIn: (home, item) => item.key,
    async move(account, home, item, target) {
      const r = await ask(account, 'calendar', 'POST', ofEvent(home, item.key, '/move') + query({ destination: target.key, sendUpdates: 'none' }), { expect: [400, 403, ...GONE], sure: false });
      if (GONE.includes(r.status)) throw new Stale(null);
      const there = await fetch(account, target, item.key); // also when it was refused: another device may have moved it already
      if (!there && !(await fetch(account, home, item.key))) throw new Stale(null);
      return there;
    },
  };

  // --- contacts ----------------------------------------------------------------------------------------------
  const FIELDS = 'names,emailAddresses,phoneNumbers,organizations,birthdays,addresses,biographies,memberships,photos,clientData,metadata';
  const MARK = 'app-entry', primary = (l) => (l || []).find((x) => x.metadata?.primary) || (l || [])[0];
  const TYPES = { mobile: 'Mobile', home: 'Home', work: 'Work', main: 'Main', homeFax: 'Home fax', workFax: 'Work fax', otherFax: 'Fax', pager: 'Pager', other: 'Other' }, typeOf = (label) => Object.entries(TYPES).find(([, v]) => lower(v) === lower(label))?.[0] || (['email', 'phone'].includes(lower(label)) ? undefined : label || undefined);
  const own = (l) => (l || []).filter((x) => !x.metadata?.source || x.metadata.source.type === 'CONTACT'); // a person's own profile is shown, not ours to change
  const updated = (p) => Math.max(0, ...(p.metadata?.sources || []).map((s) => Date.parse(s.updateTime) || 0));
  const packPerson = (p) => ({ key: p.resourceName, etag: p.etag, raw: JSON.stringify(p), was: p.metadata?.previousResourceNames });
  const p2 = (n) => String(n).padStart(2, '0');
  function readPerson(text, { groups }) {
    const p = JSON.parse(text), rows = (l, fallback) => (l || []).filter((x) => x.value).map((x) => ({ label: TYPES[x.type] || x.formattedType || x.type || fallback, value: x.value }));
    const emails = rows(p.emailAddresses, 'Email'), phones = rows(p.phoneNumbers, 'Phone'), org = primary(p.organizations), b = (p.birthdays || []).map((x) => x.date).find((d) => d?.month && d.day), photo = (p.photos || []).find((x) => !x.default && x.url)?.url;
    const member = (p.memberships || []).map((m) => m.contactGroupMembership?.contactGroupResourceName).filter(Boolean), title = primary(p.names)?.displayName || org?.name || emails[0]?.value || phones[0]?.value || '';
    return { uid: p.resourceName, json: {
      name: title, email: emails[0]?.value || '', emails, phones, company: [org?.name, org?.department].filter(Boolean).join(', '), title: org?.title || '', birthday: b ? `${b.year ? `${String(b.year).padStart(4, '0')}-` : ''}${p2(b.month)}-${p2(b.day)}` : '',
      address: primary(p.addresses)?.formattedValue || '', notes: (p.biographies || []).map((x) => x.value).filter(Boolean).join('\n'), favourite: member.includes('contactGroups/starred'), groups: member.map((m) => groups?.nameOf(m)).filter(Boolean), ...(photo && { photo: photo.split('/').at(-1).slice(-24) }),
    } };
  }
  const groupItem = (g) => ({ key: g.resourceName, etag: g.etag || null, raw: JSON.stringify({ group: true, resourceName: g.resourceName, name: g.name }) });
  /** The changed fields as People wants them, and the list of their names. */
  function personOf(set, base, old = {}, memberships) {
    const b = {}, rows = (now, was, list) => (now || []).filter((x) => x.value).map((x) => { const same = (list || []).find((o) => o.value === x.value), before = (was || []).find((o) => o.value === x.value); return same && before?.label === x.label ? { value: same.value, ...(same.type && { type: same.type }) } : { value: x.value, ...(typeOf(x.label) && { type: typeOf(x.label) }) }; });
    if ('name' in set) { const { given, family } = splitName(set.name || ''); b.names = set.name ? [{ givenName: given, familyName: family }] : []; }
    if ('emails' in set) b.emailAddresses = rows(set.emails, base.emails, old.emailAddresses);
    if ('phones' in set) b.phoneNumbers = rows(set.phones, base.phones, old.phoneNumbers);
    if ('company' in set || 'title' in set) { const [first1, ...rest] = own(old.organizations), next = { ...first1, ...('company' in set && { name: set.company || '', department: '' }), ...('title' in set && { title: set.title || '' }) }; delete next.metadata; b.organizations = [...(next.name || next.title ? [next] : []), ...rest]; }
    if ('birthday' in set) { const m = /^(?:(\d{4})-)?(\d\d)-(\d\d)$/.exec(set.birthday || ''); b.birthdays = m ? [{ date: { ...(m[1] && { year: +m[1] }), month: +m[2], day: +m[3] } }] : []; }
    if ('address' in set) { const list = own(old.addresses), at = Math.max(0, list.indexOf(primary(list))); b.addresses = set.address ? (list.length ? list.with(at, { type: list[at].type, formattedValue: set.address, streetAddress: set.address }) : [{ type: 'home', formattedValue: set.address, streetAddress: set.address }]) : list.filter((_, i) => i !== at); }
    if ('notes' in set) b.biographies = set.notes ? [{ value: set.notes, contentType: 'TEXT_PLAIN' }] : [];
    if (memberships) b.memberships = memberships;
    return b;
  }
  /** Memberships after a change of groups or of the star. Groups that do not exist yet are made. */
  async function membersFor(account, set, old, groups) {
    if (!('groups' in set) && !('favourite' in set)) return { also: [] };
    const also = [], names = 'groups' in set ? set.groups || [] : null, now = new Set((old?.memberships || []).map((m) => m.contactGroupMembership?.contactGroupResourceName).filter(Boolean));
    if (names) {
      for (const key of [...now]) { const name = groups.nameOf(key); if (name && !names.includes(name)) now.delete(key); }
      for (const name of names) {
        let key = groups.row(name)?.key;
        if (!key) {
          const r = await ask(account, 'contacts', 'POST', '/contactGroups', { json: { contactGroup: { name } }, expect: [409] });
          const g = r.status === 200 ? r.data : (await groupList(account)).find((x) => x.name === name);
          if (!g) continue;
          also.push(groupItem(g)); key = g.resourceName;
        }
        now.add(key);
      }
    }
    if ('favourite' in set) { if (set.favourite) now.add('contactGroups/starred'); else now.delete('contactGroups/starred'); }
    if (![...now].some((k) => k === 'contactGroups/myContacts')) now.add('contactGroups/myContacts'); // a contact must be in a group
    return { also, memberships: [...now].map((k) => ({ contactGroupMembership: { contactGroupResourceName: k } })) };
  }
  async function groupList(account) {
    const out = [];
    let pageToken;
    do { const { data } = await ask(account, 'contacts', 'GET', `/contactGroups${query({ pageSize: 1000, pageToken })}`); out.push(...(data.contactGroups || [])); pageToken = data.nextPageToken; } while (pageToken);
    return out.filter((g) => g.groupType === 'USER_CONTACT_GROUP' && !g.metadata?.deleted);
  }
  async function people(account, params, each) {
    let pageToken, data;
    do {
      const r = await ask(account, 'contacts', 'GET', `/people/me/connections${query({ personFields: FIELDS, pageSize: 1000, requestSyncToken: true, ...params, pageToken })}`, { expect: params.syncToken ? [400, 410] : [] });
      if (r.status !== 200) return null;
      data = r.data; pageToken = data.nextPageToken;
      await each(data.connections || []);
    } while (pageToken);
    return data.nextSyncToken || null;
  }
  const getPerson = async (account, key) => { const r = await ask(account, 'contacts', 'GET', `/${key.split('/').map(enc).join('/')}${query({ personFields: FIELDS })}`, { expect: [404, 410] }); return r.status === 200 && !r.data.metadata?.deleted ? packPerson(r.data) : null; };
  const contacts = {
    kind: 'google', local: [],
    discover: async () => ({ addresses: [], at: Date.now() }),
    homes: async () => [{ key: 'people/me', name: 'Google Contacts', readOnly: false, primary: true, cards: true }],
    sort: (raw) => (raw.startsWith('{"group":true') ? 'groups' : 'contacts'),
    readGroup: (raw) => ({ name: JSON.parse(raw).name, members: null }), read: readPerson, markOf: (raw) => (raw.startsWith('{"group":true') ? null : JSON.parse(raw).clientData?.find((x) => x.key === MARK)?.value || null),
    async changes(account, home, state, { known, knownGroups, take, load }) {
      const groups = (await groupList(account)).map(groupItem), names = new Set(groups.map((g) => g.key)), old = new Map(knownGroups || []);
      const differ = groups.filter((g) => old.get(g.key) !== g.raw), left = [...old.keys()].filter((k) => !names.has(k));
      if (differ.length || left.length) await take({ items: differ, gone: left });
      // Google's lists may lag minutes behind a change made here. An older version must not come back over it.
      const newer = async (p) => { const have = await load(p.resourceName); return !have?.raw || have.state === 3 || updated(JSON.parse(have.raw)) <= updated(p); };
      const part = async (list) => { const items = [], gone = []; for (const p of list) if (p.metadata?.deleted) gone.push(p.resourceName); else if (known.get(p.resourceName) !== p.etag && (await newer(p))) items.push(packPerson(p)); if (items.length || gone.length) await take({ items, gone }); };
      if (state?.token) { const token = await people(account, { syncToken: state.token }, part); if (token) return { token }; }
      const seen = new Set(), token = await people(account, {}, async (list) => { list.forEach((p) => seen.add(p.resourceName)); await part(list); });
      for (const key of known.keys()) if (!seen.has(key)) { const now = await getPerson(account, key); await take(now ? { items: [now], gone: [] } : { items: [], gone: [key] }); }
      return { token };
    },
    /** `mark`: a contact whose creation was cut off has no name yet; it carries the entry's id instead. */
    async fetch(account, home, key, { mark } = {}) {
      if (!key.startsWith('new/')) return getPerson(account, key);
      let found = null;
      await people(account, { requestSyncToken: undefined }, async (list) => { found ??= list.find((p) => p.clientData?.some((x) => x.key === MARK && x.value === mark)) || null; });
      return found && packPerson(found);
    },
    newKey: (home, json, id) => `new/${id}`,
    async create(account, home, key, json, { groups, mark, again, tried }) {
      if (again) { // nobody knows whether the first attempt went through, and Google shows new contacts late
        const left = tried + tuning.settle - Date.now();
        if (left > 0) throw Object.assign(new MailError('busy', 'Google Contacts is still busy with this contact.'), { wait: left });
        if (await this.fetch(account, home, key, { mark })) throw new Exists(key);
      }
      const { also, memberships } = await membersFor(account, { groups: json.groups || [], ...(json.favourite && { favourite: true }) }, null, groups);
      const set = Object.fromEntries(['name', 'emails', 'phones', 'company', 'title', 'birthday', 'address', 'notes'].filter((k) => json[k]?.length).map((k) => [k, json[k]]));
      const r = await ask(account, 'contacts', 'POST', `/people:createContact${query({ personFields: FIELDS })}`, { json: { ...personOf(set, {}, {}, memberships), clientData: [{ key: MARK, value: mark }] }, sure: false });
      return { ...packPerson(r.data), also };
    },
    async update(account, home, item, [{ set, base }], { groups }) {
      const old = JSON.parse(item.raw), { also, memberships } = await membersFor(account, set, old, groups), body = personOf(set, base, old, memberships), fields = Object.keys(body);
      if (!fields.length) return { ...item, also };
      const r = await ask(account, 'contacts', 'PATCH', `/${old.resourceName.split('/').map(enc).join('/')}:updateContact${query({ updatePersonFields: fields.join(','), personFields: FIELDS })}`, { json: { ...body, etag: old.etag, metadata: { sources: old.metadata?.sources } }, expect: [400, 404, 410] });
      if (r.status === 400) { if (r.is('FAILED_PRECONDITION', 'failedPrecondition')) throw new Stale(); throw new MailError('invalid', 'Google Contacts did not accept this change.', { retry: false }); }
      if (r.status !== 200) throw new Stale(null);
      return { ...packPerson(r.data), also };
    },
    async remove(account, home, item) { await ask(account, 'contacts', 'DELETE', `/${JSON.parse(item.raw).resourceName.split('/').map(enc).join('/')}:deleteContact`, { expect: [404, 410] }); },
    async photo(account, home, raw) {
      const url = (JSON.parse(raw).photos || []).find((x) => !x.default && x.url)?.url;
      if (!url || !/^https:\/\/([\w-]+\.)*(googleusercontent|google)\.com\//.test(url)) return null;
      const r = await host.http(url.replace(/=s\d+(-[\w-]+)?$/, '=s256'), { redirect: 'follow' });
      return r.status === 200 && r.body.length < 5e6 ? { type: String(r.headers['content-type'] || 'image/jpeg').split(';')[0], data: toBase64(r.body) } : null;
    },
  };
  return { events, contacts };
}

// Calendars and contacts of Microsoft accounts through Microsoft Graph (v1.0).
// Kept on the device per event: { master, days: { id: changed day }, gone: [wall], extra: [wall], ids: [short id] }.
//
// Graph names changes for a span of time only, and says little about the days of a series. So a change to a series is
// taken as a hint: the series and its days are read again, and the days really there decide what the calendar shows.
import { lower } from '../util.js';
import { toBase64 } from '../mime/bytes.js';
import { graphFor } from './client.js';
import { prop, block, escape, first } from '../planner/lines.js';
import { readSeries, editIcs, eventsOf, meetingLink } from '../planner/ical.js';
import { zoneOf, zoneName, deviceZone, localDate, UTC, DAY } from '../planner/zones.js';
import { timeStamp, dateStamp } from '../planner/rules.js';
import { ridOf, wallsOf } from '../planner/model.js';
import { splitName } from '../planner/vcard.js';
import { Stale, Exists } from '../planner/ledger.js';

const TEXT = { Prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"' }, enc = encodeURIComponent;
/** Our own mark on what is created here, so a creation whose answer got lost is found again. */
const MARK = 'String {6f0e1d5a-93b7-4c1e-8a55-2b7c9d1e4f60} Name app-entry', quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const COLOURS = { lightBlue: '#0a63c9', lightGreen: '#3f7d20', lightOrange: '#a15c07', lightGray: '#596070', lightYellow: '#a15c07', lightTeal: '#0f766e', lightPink: '#b02a6b', lightBrown: '#a15c07', lightRed: '#d33b2c' };
const WEEK = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'], BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'], NTH = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };
const PARTSTAT = { accepted: 'ACCEPTED', declined: 'DECLINED', tentativelyAccepted: 'TENTATIVE' }, ACTION = { yes: 'accept', maybe: 'tentativelyAccept', no: 'decline' };
const short = (id) => { let a = 5381; for (let i = 0; i < id.length; i++) a = (Math.imul(a, 33) ^ id.charCodeAt(i)) >>> 0; return a.toString(36); };
const isGone = (e) => e?.code === 'notfound' || e?.detail?.status === 404 || e?.detail?.status === 410, isStale = (e) => e?.detail?.status === 412 || /IrresolvableConflict/i.test(e?.detail?.code || '');
const tokenLost = (e) => e?.detail?.status === 410 || (e?.detail?.codes || []).some((c) => /syncState|resync|InvalidDelta|DeltaToken/i.test(c)) || e?.detail?.status === 400;

// --- repeats ------------------------------------------------------------------------------------------
/** Microsoft's pattern as a rule. Where a month is too short, Outlook uses its last day. */
export function ruleOf({ pattern: p = {}, range: r = {} } = {}) {
  const days = (p.daysOfWeek || []).map((d) => BYDAY[WEEK.indexOf(lower(d))]).filter(Boolean).join(','), day = (d) => (d > 28 ? `BYMONTHDAY=${Array.from({ length: d - 27 }, (_, i) => 28 + i).join(',')};BYSETPOS=-1` : `BYMONTHDAY=${d}`), nth = `BYDAY=${days};BYSETPOS=${NTH[p.index] || 1}`;
  const every = {
    daily: 'FREQ=DAILY', weekly: `FREQ=WEEKLY${days && `;BYDAY=${days}`};WKST=${BYDAY[WEEK.indexOf(lower(p.firstDayOfWeek))] || 'SU'}`, absoluteMonthly: `FREQ=MONTHLY;${day(p.dayOfMonth)}`, relativeMonthly: `FREQ=MONTHLY;${nth}`,
    absoluteYearly: `FREQ=YEARLY;BYMONTH=${p.month};${day(p.dayOfMonth)}`, relativeYearly: `FREQ=YEARLY;BYMONTH=${p.month};${nth}`,
  }[p.type];
  if (!every) return null;
  const end = r.type === 'endDate' && /^\d{4}-\d\d-\d\d/.test(r.endDate || '') ? `;UNTIL=${r.endDate.slice(0, 10).replace(/-/g, '')}T235959` : r.type === 'numbered' && r.numberOfOccurrences > 0 ? `;COUNT=${r.numberOfOccurrences}` : '';
  return `${every}${p.interval > 1 ? `;INTERVAL=${p.interval}` : ''}${end}`;
}
/** One of the interface's repeats as Microsoft's pattern. */
export function patternOf(repeat, wall, zone) {
  const d = new Date(wall), day = d.getUTCDate(), pattern = {
    daily: { type: 'daily', interval: 1 }, weekdays: { type: 'weekly', interval: 1, daysOfWeek: WEEK.slice(1, 6), firstDayOfWeek: 'monday' }, weekly: { type: 'weekly', interval: 1, daysOfWeek: [WEEK[d.getUTCDay()]], firstDayOfWeek: 'monday' },
    monthly: { type: 'absoluteMonthly', interval: 1, dayOfMonth: day }, yearly: { type: 'absoluteYearly', interval: 1, dayOfMonth: day, month: d.getUTCMonth() + 1 },
  }[repeat];
  return pattern ? { pattern, range: { type: 'noEnd', startDate: d.toISOString().slice(0, 10), ...(zone && { recurrenceTimeZone: zone }) } } : null;
}

export function createGraphPlanner(ctx) {
  const line = (account) => graphFor(ctx, account.id);
  async function all(account, path, options) { const out = []; for (let next = path; next;) { const r = await line(account).get(next, options); out.push(...(r?.value || [])); next = r?.['@odata.nextLink']; } return out; }
  const homeOf = (home) => (home.main ? '/me/calendar' : `/me/calendars/${enc(home.key)}`);

  // --- reading --------------------------------------------------------------------------------------------
  const momentOf = (t) => { const s = String(t?.dateTime || t || ''); return Date.parse(/Z$|[+-]\d\d:\d\d$/.test(s) ? s : `${s.slice(0, 23)}Z`); };
  /** Whole days may come as midnight in the zone they were made in. */
  const midnight = (m) => Math.round(m / DAY) * DAY;
  const zoneFor = (e) => zoneOf(zoneName(e?.recurrence?.range?.recurrenceTimeZone)) || zoneOf(zoneName(e?.originalStartTimeZone)) || UTC;
  const wallOf = (t, allDay, zone) => { const m = momentOf(t); return allDay ? midnight(m) : m + zone.offset(m); };
  function timeProp(name, m, allDay, zone) { return allDay ? prop(name, dateStamp(midnight(m)), { VALUE: 'DATE' }) : zone === UTC ? prop(name, `${timeStamp(m)}Z`) : prop(name, timeStamp(m + zone.offset(m)), { TZID: zone.id }); }
  const linkOf = (e) => e.onlineMeeting?.joinUrl || e.onlineMeetingUrl || null;
  /** The same event as iCalendar, so repeats, changed days and answers are read by the same code as everywhere else. */
  function component(e, { who, master, uid }) {
    const c = block('VEVENT', [prop('UID', uid)]), add = (p) => c.props.push(p), text = (n, v) => { if (v) add(prop(n, escape(v))); }, zone = zoneFor(master || e);
    add(timeProp('DTSTART', momentOf(e.start), e.isAllDay, zone)); add(timeProp('DTEND', momentOf(e.end), e.isAllDay, zone));
    if (master && e !== master) add(timeProp('RECURRENCE-ID', momentOf(e.originalStart || e.start), master.isAllDay, zone));
    const rule = e.recurrence && ruleOf(e.recurrence);
    if (rule) add(prop('RRULE', rule));
    text('SUMMARY', e.isCancelled ? String(e.subject || '').replace(/^cancell?ed:\s*/i, '') : e.subject); text('LOCATION', e.location?.displayName); text('DESCRIPTION', String(e.body?.content || '').replace(/\r\n/g, '\n').trim());
    if (e.isCancelled) add(prop('STATUS', 'CANCELLED'));
    const link = linkOf(e), people = (e.attendees || []).filter((a) => lower(a.type) !== 'resource' && a.emailAddress?.address), from = e.organizer?.emailAddress;
    if (link) add(prop('X-GOOGLE-CONFERENCE', link)); else if (!e.isOnlineMeeting && !meetingLink(e.location?.displayName, e.body?.content)) add(prop('X-ONLINE', 'FALSE'));
    if (people.length && from?.address) {
      add(prop('ORGANIZER', `mailto:${e.isOrganizer ? who.email : from.address}`, { CN: from.name }));
      for (const a of people) add(prop('ATTENDEE', `mailto:${a.emailAddress.address}`, { CN: a.emailAddress.name, PARTSTAT: PARTSTAT[a.status?.response] || 'NEEDS-ACTION' }));
      if (!e.isOrganizer) { // our own answer is a field of its own
        const mine = { CN: who.name || who.email, PARTSTAT: PARTSTAT[e.responseStatus?.response] || 'NEEDS-ACTION' };
        c.props = c.props.filter((p) => p.name !== 'ATTENDEE' || !who.own.has(lower(p.value.slice(7))));
        add(prop('ATTENDEE', `mailto:${who.email}`, mine));
      }
    }
    if (e.isReminderOn && Number.isFinite(e.reminderMinutesBeforeStart)) c.blocks.push(block('VALARM', [prop('ACTION', 'DISPLAY'), prop('TRIGGER', `${e.reminderMinutesBeforeStart < 0 ? '' : '-'}PT${Math.abs(e.reminderMinutesBeforeStart)}M`)]));
    return c;
  }
  const uidOf = (raw) => { const e = raw.master || Object.values(raw.days)[0]; return e?.iCalUId || e?.uid || e?.id; };
  const toIcs = (raw, who) => { const o = { who, master: raw.master, uid: uidOf(raw) }; return block('VCALENDAR', [prop('VERSION', '2.0')], [...(raw.master ? [component(raw.master, o)] : []), ...Object.values(raw.days).map((d) => component(d, o))]); };
  const NOBODY = { email: '', name: '', own: new Set(), all: new Set() };
  function read(text, { who }) {
    const raw = JSON.parse(text), [series] = readSeries(toIcs(raw, who), who);
    if (series?.master) { series.master.gone.push(...(raw.gone || [])); series.master.extra.push(...(raw.extra || [])); }
    return series ? [series] : [];
  }
  const pack = (raw) => ({ key: raw.master?.id || Object.values(raw.days)[0]?.id, etag: raw.master?.['@odata.etag'] || null, raw: JSON.stringify(raw) });

  const SPAN = () => ({ from: Date.now() - 366 * DAY, to: Date.now() + 731 * DAY }), iso = (t) => new Date(t).toISOString().slice(0, 19);
  const span = ({ from, to }) => `startDateTime=${iso(from)}&endDateTime=${iso(to)}`;
  /** A series with everything about its days: which were changed, which are missing, which Microsoft counts and our rule does not. */
  async function whole(account, master) {
    const raw = { master, days: {} };
    if (master.type !== 'seriesMaster' || !master.recurrence) return pack(raw);
    const window = SPAN(), list = await all(account, `/me/events/${enc(master.id)}/instances?${span(window)}&$top=250&$select=id,type,start,end,originalStart,isCancelled`, { headers: TEXT }), zone = zoneFor(master), there = new Set();
    for (const d of list) { there.add(wallOf(d.type === 'exception' && d.originalStart ? d.originalStart : d.start, master.isAllDay, zone)); if (d.type === 'exception') raw.days[d.id] = null; }
    for (const id of Object.keys(raw.days)) { const d = await get(account, id); if (d) raw.days[id] = d; else delete raw.days[id]; }
    const [series] = readSeries(toIcs({ master, days: {} }, NOBODY), NOBODY), inside = { from: window.from + 2 * DAY, to: window.to - 2 * DAY }, due = wallsOf(series.master, inside).filter((w) => w >= inside.from && w <= inside.to), set = new Set(due);
    raw.gone = due.filter((w) => !there.has(w)); raw.extra = [...there].filter((w) => !set.has(w) && w >= inside.from && w <= inside.to); raw.ids = list.map((d) => short(d.id));
    return pack(raw);
  }
  const get = async (account, id) => { try { return await line(account).get(`/me/events/${enc(id)}`, { headers: TEXT }); } catch (e) { if (isGone(e)) return null; throw e; } };
  async function fetch(account, home, key, { mark } = {}) {
    if (key.startsWith('new/')) {
      const [e] = (await line(account).get(`${homeOf(home)}/events?$filter=${enc(`singleValueExtendedProperties/Any(ep: ep/id eq ${quote(MARK)} and ep/value eq ${quote(mark)})`)}`, { headers: TEXT }))?.value || [];
      return e ? whole(account, e) : null;
    }
    const e = await get(account, key);
    return e ? whole(account, e) : null;
  }
  /** One round of the change list: { list, link }, or null when Microsoft no longer knows the mark. */
  async function delta(account, start, resume) {
    const list = [];
    for (let next = start; ;) {
      let r;
      try { r = await line(account).get(next, { headers: { Prefer: `${TEXT.Prefer}, odata.maxpagesize=100` } }); } catch (e) { if (resume && tokenLost(e)) return null; throw e; }
      list.push(...(r?.value || []));
      if (!r?.['@odata.nextLink']) return { list, link: r?.['@odata.deltaLink'] || null };
      next = r['@odata.nextLink'];
    }
  }
  async function changes(account, home, state, { known, take, load, window }) {
    let got = state?.link ? await delta(account, state.link, true) : null;
    const full = !got;
    got ||= await delta(account, `${homeOf(home)}/calendarView/delta?${span(window)}`, false);
    const series = new Set(), single = new Map(), gone = new Set(), lost = [];
    for (const e of got.list) {
      if (e['@removed']) { if (known.has(e.id)) gone.add(e.id); else lost.push(short(e.id)); single.delete(e.id); continue; }
      if (e.seriesMasterId) series.add(e.seriesMasterId); else if (e.type === 'seriesMaster') series.add(e.id); else { single.set(e.id, e); gone.delete(e.id); }
    }
    // A single day that was deleted is named by its own id, without a word about the series it belonged to.
    if (lost.length) for (const key of known.keys()) { const ids = !series.has(key) && JSON.parse((await load(key))?.raw || '{}').ids; if (ids && lost.some((x) => ids.includes(x))) series.add(key); }
    const items = [];
    const flush = async (min) => { while (items.length > min) await take({ items: items.splice(0, 50), gone: [] }); };
    for (const e of single.values()) { items.push(pack({ master: e.subject === undefined && e.body === undefined ? (await get(account, e.id)) || e : e, days: {} })); await flush(100); }
    for (const id of series) { if (gone.has(id)) continue; const now = await fetch(account, home, id); if (now) items.push(now); else if (known.has(id)) gone.add(id); await flush(100); }
    await flush(0);
    if (gone.size) { const sure = []; for (const id of gone) if (!(await get(account, id))) sure.push(id); if (sure.length) await take({ items: [], gone: sure }); }
    if (full) for (const key of known.keys()) if (!single.has(key) && !series.has(key) && !gone.has(key)) { const now = await fetch(account, home, key); await take(now ? { items: [now], gone: [] } : { items: [], gone: [key] }); }
    return { link: got.link };
  }

  // --- writing ----------------------------------------------------------------------------------------------
  const zoneHere = (e) => { const own = zoneName(e?.originalStartTimeZone); return own && zoneOf(own) ? own : zoneOf(deviceZone()) ? deviceZone() : 'UTC'; };
  const when = (t, allDay, zone) => { if (allDay) return { dateTime: `${localDate(t)}T00:00:00`, timeZone: zone }; const z = zoneOf(zone) || UTC; return { dateTime: new Date(t + z.offset(t)).toISOString().slice(0, 19), timeZone: zone }; };
  function guestsOf(old, set, base, who) {
    const key = (a) => lower(a.emailAddress?.address), want = new Map((set.guests || []).map((g) => [lower(g.email), g])), was = new Map((base.guests || []).map((g) => [lower(g.email), g]));
    const list = (old || []).filter((a) => lower(a.type) === 'resource' || !was.has(key(a)) || want.has(key(a)));
    for (const [k, g] of want) if (!was.has(k) && !who.own.has(k) && !list.some((a) => key(a) === k)) list.push({ type: 'required', emailAddress: { address: g.email.trim(), ...(g.name && { name: g.name }) } });
    return list.map(({ type, emailAddress }) => ({ type, emailAddress }));
  }
  function bodyOf(set, base, old, who) {
    const b = {}, zone = zoneHere(old);
    if ('title' in set) b.subject = set.title || '';
    if ('location' in set) b.location = { displayName: set.location || '' };
    if ('notes' in set) b.body = { contentType: 'text', content: set.notes || '' };
    if ('start' in set) { b.isAllDay = !!set.allDay; b.start = when(set.start, set.allDay, zone); b.end = when(set.end, set.allDay, zone); }
    if ('guests' in set) b.attendees = guestsOf(old?.attendees, set, base, who);
    if ('reminder' in set) { b.isReminderOn = set.reminder != null; if (set.reminder != null) b.reminderMinutesBeforeStart = set.reminder; }
    if ('online' in set && set.online && !linkOf(old || {})) b.isOnlineMeeting = true; // the calendar's own provider makes the link
    if ('online' in set && !set.online && old?.isOnlineMeeting) b.isOnlineMeeting = false;
    return b;
  }
  const wrap = async (job) => { try { return await job(); } catch (e) { if (isStale(e)) throw new Stale(); if (isGone(e)) throw new Stale(null); throw e; } };
  const patch = (account, e, body) => wrap(() => line(account).patch(`/me/events/${enc(e.id)}`, body, { headers: { ...TEXT, ...(e['@odata.etag'] && { 'If-Match': e['@odata.etag'] }) } }));
  /** One day of a series. */
  async function instance(account, raw, rid) {
    const m = raw.master, zone = zoneFor(m), have = Object.values(raw.days).find((d) => wallOf(d.originalStart || d.start, m.isAllDay, zone) === rid);
    if (have) return have;
    const t = m.isAllDay ? rid : zone.moment(rid), list = await wrap(() => all(account, `/me/events/${enc(m.id)}/instances?${span({ from: t - DAY, to: t + 2 * DAY })}&$top=50`, { headers: TEXT }));
    return list.find((d) => wallOf(d.type === 'exception' && d.originalStart ? d.originalStart : d.start, m.isAllDay, zone) === rid) || null;
  }
  async function answer(account, id, status, wish) {
    const sendResponse = wish?.kind === 'reply';
    try { await wrap(() => line(account).post(`/me/events/${enc(id)}/${ACTION[status]}`, { sendResponse, ...(sendResponse && wish.comment && { comment: wish.comment }) }, { once: true })); } catch (e) {
      if (!e?.maybe) throw e;
      const now = await get(account, id); // the connection broke: when the answer is there, the organiser was told with it
      if (now && ACTION[status] !== { accepted: 'accept', declined: 'decline', tentativelyAccepted: 'tentativelyAccept' }[now.responseStatus?.response]) throw e;
    }
  }
  const NOTE = 'Only the organiser can change this meeting. Your answer and your reminder were saved.';
  async function update(account, home, item, edits, { who, wish }) {
    const raw = JSON.parse(item.raw), uid = uidOf(raw), hold = [];
    let note, told = false, days = false;
    for (const { sub, set: full = {}, base = {}, remove } of [...edits].sort((a, b) => a.sub.length - b.sub.length)) {
      const one = sub && sub !== '*', e = one ? (raw.master?.recurrence ? await instance(account, raw, ridOf(sub)) : raw.master) : raw.master;
      if (!e) throw new Stale();
      if (remove) { await wrap(() => line(account).remove(`/me/events/${enc(e.id)}`)).catch((x) => { if (!(x instanceof Stale && x.now === null)) throw x; }); days = true; continue; }
      const theirs = e.isOrganizer === false && (e.attendees || []).length > 0, set = { ...full };
      if (theirs) { for (const k of Object.keys(set)) if (!['response', 'reminder', 'guests'].includes(k)) { delete set[k]; note = NOTE; } delete set.guests; }
      // Microsoft writes to new guests at once, so they stay on the device until the person has said that they should be told.
      if ('guests' in set && !wish) { const now = (e.attendees || []).length; if (now || set.guests?.length) { delete set.guests; hold.push('guests'); } }
      const body = bodyOf(set, base, e, who);
      if (!one && ['start', 'repeat'].some((k) => k in set) && (e.recurrence || set.repeat)) {
        const zone = zoneHere(e), t = set.start ?? momentOf(e.start), allDay = 'allDay' in set ? set.allDay : e.isAllDay, wall = allDay ? Date.parse(`${'start' in set ? localDate(t) : iso(t).slice(0, 10)}T00:00:00Z`) : t + (zoneOf(zone) || UTC).offset(t);
        if ('repeat' in set) body.recurrence = set.repeat ? patternOf(set.repeat, wall, zone) : null;
        else { const next = moved(raw, uid, set, base, who, wall); if (next) body.recurrence = next; }
        if (body.recurrence && !body.start) { body.start = when(t, allDay, zone); body.end = when(momentOf(e.end), allDay, zone); if (allDay) { body.start.dateTime = `${iso(t).slice(0, 10)}T00:00:00`; body.end.dateTime = `${iso(momentOf(e.end)).slice(0, 10)}T00:00:00`; } }
      }
      if (Object.keys(body).length) { const next = await patch(account, e, body); if (one) days = true; else raw.master = next; if ('attendees' in body) told = true; }
      if ('skip' in set) {
        const [series] = readSeries(toIcs({ master: raw.master, days: {} }, who), who), zone = zoneFor(raw.master), dateOf = (w) => (raw.master.isAllDay ? new Date(w).toISOString().slice(0, 10) : localDate(zone.moment(w)));
        for (const day of set.skip || []) if (!(base.skip || []).includes(day)) {
          const at = Date.parse(`${day}T00:00:00Z`), w = wallsOf(series.master, { from: at - 2 * DAY, to: at + 3 * DAY }).find((x) => dateOf(x) === day), d = w !== undefined && (await instance(account, raw, w));
          if (d) await wrap(() => line(account).remove(`/me/events/${enc(d.id)}`)).catch((x) => { if (!(x instanceof Stale && x.now === null)) throw x; });
        }
        if ((base.skip || []).some((day) => !(set.skip || []).includes(day))) note = 'Microsoft cannot bring back a single deleted day of a repeating event. Add it as an event of its own.';
        days = true;
      }
      if (set.response && theirs && ACTION[set.response]) { await answer(account, e.id, set.response, wish); told = wish?.kind === 'reply'; days = true; }
    }
    const now = days || raw.master?.recurrence ? await fetch(account, home, item.key) : pack(raw);
    return now && { ...now, note, told, ...(hold.length && { kept: hold }) };
  }
  /** The pattern after the first day moved to another weekday or date. */
  function moved(raw, uid, set, base, who, wall) {
    const p = raw.master.recurrence?.pattern, r = raw.master.recurrence?.range;
    if (!p) return null;
    const cal = toIcs({ master: raw.master, days: {} }, who), before = eventsOf(cal)[0], was = first(before, 'RRULE')?.value, next = editIcs(cal, uid, [{ sub: '', set, base }], who), now = next && first(eventsOf(next)[0], 'RRULE')?.value, word = base.repeat;
    return now !== was && word ? { ...patternOf(word, wall, null), range: { ...r, startDate: new Date(wall).toISOString().slice(0, 10) } } : { pattern: p, range: { ...r, startDate: new Date(wall).toISOString().slice(0, 10) } };
  }
  const COPY = ['subject', 'body', 'location', 'locations', 'isAllDay', 'start', 'end', 'recurrence', 'sensitivity', 'showAs', 'importance', 'categories', 'isReminderOn', 'reminderMinutesBeforeStart', 'responseRequested', 'allowNewTimeProposals'];
  async function create(account, home, key, json, { who, wish, template, mark, again }) {
    const away = !!json.organizer?.email && !who.all.has(lower(json.organizer.email)), old = template ? JSON.parse(template) : null;
    if (again) { const there = await fetch(account, home, key, { mark }); if (there) throw new Exists(there.key); }
    if (away && json.uid) { // Microsoft puts invitations into the calendar by itself
      const [e] = (await line(account).get(`/me/events?$filter=${enc(`iCalUId eq ${quote(json.uid)}`)}`, { headers: TEXT }))?.value || [];
      if (e) throw new Exists(e.seriesMasterId || e.id);
    }
    const hold = away ? ['guests', 'organizer', 'response'] : json.guests?.length && !wish ? ['guests'] : [];
    const set = { title: json.title, location: json.location, notes: json.notes, start: json.start, end: json.end, allDay: json.allDay, reminder: json.reminder ?? null, ...(json.online && !away && { online: true }), ...(json.guests?.length && !hold.length && { guests: json.guests }) }, zone = zoneHere(old?.master);
    const copy = old?.master ? Object.fromEntries(COPY.filter((k) => old.master[k] != null).map((k) => [k, old.master[k]])) : {}, body = { ...copy, ...bodyOf(set, {}, old?.master && { originalStartTimeZone: old.master.originalStartTimeZone }, who) };
    const wall = json.allDay ? Date.parse(`${localDate(json.start)}T00:00:00Z`) : json.start + (zoneOf(zone) || UTC).offset(json.start);
    if (json.repeat && !(copy.recurrence && !json.base.fields.includes('repeat'))) body.recurrence = patternOf(json.repeat, wall, zone);
    if (!json.repeat && json.base.fields.includes('repeat')) delete body.recurrence;
    if (json.allDay && !old) body.showAs = 'free';
    const id = `${mark}/${home.key}`;
    const made = await line(account).post(`${homeOf(home)}/events`, { ...body, transactionId: id.length > 120 ? short(id) + id.slice(0, 80) : id, singleValueExtendedProperties: [{ id: MARK, value: mark }] }, { headers: TEXT, once: true });
    const raw = { master: made, days: {} }, zoneNow = zoneFor(made), dates = (json.skip || []).map((d) => Date.parse(`${d}T00:00:00Z`));
    if (made.recurrence) for (const at of dates) { // days that were left out before
      const [series] = readSeries(toIcs(raw, who), who), w = wallsOf(series.master, { from: at - 2 * DAY, to: at + 3 * DAY }).find((x) => (made.isAllDay ? new Date(x).toISOString().slice(0, 10) : localDate(zoneNow.moment(x))) === new Date(at).toISOString().slice(0, 10)), d = w !== undefined && (await instance(account, raw, w));
      if (d) await line(account).remove(`/me/events/${enc(d.id)}`).catch((e) => { if (!isGone(e)) throw e; });
    }
    return { ...(made.recurrence ? await whole(account, made) : pack(raw)), told: !!wish && !away, ...(hold.length && { kept: hold }) };
  }
  const events = {
    kind: 'graph', tells: 'always', names: true,
    discover: async () => ({ addresses: [], at: Date.now() }),
    homes: async (account) => (await all(account, '/me/calendars?$top=100')).map((c) => ({ key: c.id, name: c.name, color: /^#[0-9a-f]{6}$/i.test(c.hexColor || '') ? lower(c.hexColor) : COLOURS[c.color] || null, readOnly: c.canEdit === false, primary: !!c.isDefaultCalendar, main: !!c.isDefaultCalendar })),
    changes, fetch, read, update, create,
    reads: (raw) => typeof raw === 'string' && raw.startsWith('{"master":'),
    toIcs: (raw, who) => toIcs(JSON.parse(raw), who),
    /** An invitation to another address that was put here: for Microsoft it is an event of our own. */
    copied: (raw) => { const m = JSON.parse(raw).master; return m?.isOrganizer !== false && !(m?.attendees || []).length; },
    /** The answer is in the calendar already; now its organiser hears of it. */
    answer: (account, home, row, wish) => answer(account, JSON.parse(row.raw).master.id, wish.status, wish),
    newKey: (home, json, id) => `new/${id}`,
    stays: (json, days) => (json.guests?.length ? 'A meeting with guests cannot move to another calendar, because Microsoft would cancel it for everyone.' : days ? 'This repeating event has changed days, so it cannot move to another Microsoft calendar.' : null),
    async remove(account, home, item, { wish } = {}) {
      const m = JSON.parse(item.raw).master;
      await wrap(async () => {
        const now = await line(account).get(`/me/events/${enc(item.key)}?$select=id,changeKey,isOrganizer`); // deleting has no version check of its own
        if (m?.['@odata.etag'] && now['@odata.etag'] && now['@odata.etag'] !== m['@odata.etag']) throw new Stale();
        if (wish?.kind === 'cancel' && wish.comment && m.isOrganizer) await line(account).post(`/me/events/${enc(item.key)}/cancel`, { comment: wish.comment });
        else await line(account).remove(`/me/events/${enc(item.key)}`);
      }).catch((e) => { if (!(e instanceof Stale && e.now === null)) throw e; });
    },
  };

  // --- contacts ------------------------------------------------------------------------------------------------
  const folder = (home) => (home.main ? '/me/contacts' : `/me/contactFolders/${enc(home.key)}/contacts`), packContact = (x) => ({ key: x.id, etag: x['@odata.etag'] || null, raw: JSON.stringify(x) });
  const addressText = (a) => [a?.street, [a?.postalCode, a?.city].filter(Boolean).join(' '), a?.state, a?.countryOrRegion].filter(Boolean).join('\n');
  function readContact(text) {
    const x = JSON.parse(text), emails = (x.emailAddresses || []).filter((e) => e.address).map((e) => ({ label: 'Email', value: e.address })), b = /^(\d{4})-(\d\d)-(\d\d)/.exec(x.birthday || '');
    const phones = [...(x.mobilePhone ? [{ label: 'Mobile', value: x.mobilePhone }] : []), ...(x.businessPhones || []).map((value) => ({ label: 'Work', value })), ...(x.homePhones || []).map((value) => ({ label: 'Home', value }))].filter((p) => p.value);
    return { uid: x.id, json: {
      name: x.displayName || [x.givenName, x.surname].filter(Boolean).join(' ') || x.companyName || emails[0]?.value || '', email: emails[0]?.value || '', emails, phones, company: x.companyName || '', title: x.jobTitle || '', birthday: b ? (b[1] === '1604' ? `${b[2]}-${b[3]}` : `${b[1]}-${b[2]}-${b[3]}`) : '',
      address: addressText([x.homeAddress, x.businessAddress, x.otherAddress].find((a) => addressText(a))), notes: String(x.personalNotes || '').trim(), groups: x.categories || [], photo: 'ask',
    } };
  }
  /** Labels Microsoft has no place for: every address is an address, and numbers are for home, work or the pocket. */
  const place = (label) => (/mobile|cell|handy/i.test(label) ? 'Mobile' : /home|private/i.test(label) ? 'Home' : 'Work');
  function phonesFor(list) { const out = { Mobile: [], Work: [], Home: [] }; for (const p of (list || []).filter((x) => x.value)) out[place(p.label) === 'Mobile' && out.Mobile.length ? 'Work' : place(p.label)].push(p.value); return out; }
  function contactOf(set, old = {}) {
    const b = {};
    if ('name' in set) { const { given, family } = splitName(set.name || ''); Object.assign(b, { displayName: set.name || '', givenName: given, surname: family }); }
    if ('emails' in set) b.emailAddresses = (set.emails || []).filter((e) => e.value).slice(0, 3).map((e) => ({ address: e.value, name: (old.emailAddresses || []).find((o) => o.address === e.value)?.name || set.name || old.displayName || e.value }));
    if ('phones' in set) { const p = phonesFor(set.phones); Object.assign(b, { mobilePhone: p.Mobile[0] || null, businessPhones: p.Work, homePhones: p.Home }); }
    if ('company' in set) b.companyName = set.company || null;
    if ('title' in set) b.jobTitle = set.title || null;
    if ('birthday' in set) { const m = /^(?:(\d{4})-)?(\d\d-\d\d)$/.exec(set.birthday || ''); b.birthday = m ? `${m[1] || '1604'}-${m[2]}T11:59:00Z` : null; }
    if ('address' in set) b[['homeAddress', 'businessAddress', 'otherAddress'].find((k) => addressText(old[k])) || 'homeAddress'] = { street: set.address || '', city: '', state: '', postalCode: '', countryOrRegion: '' };
    if ('notes' in set) b.personalNotes = set.notes || '';
    if ('groups' in set) b.categories = set.groups || [];
    return b;
  }
  /** What Microsoft did not take stays on the device, and the person hears about it. */
  function short3(want, made) {
    const has = readContact(JSON.stringify(made)).json, lacks = (k) => (want[k] || []).some((x) => x.value && !has[k].some((y) => y.value === x.value)), kept = ['emails', 'phones'].filter((k) => k in want && lacks(k));
    return kept.length ? { kept, note: `Microsoft keeps three email addresses and a few phone numbers for a contact. The others of “${String(made.displayName || '').slice(0, 80)}” stay on this device.` } : {};
  }
  const contacts = {
    kind: 'graph', names: true, local: ['favourite'],
    discover: async () => ({ addresses: [], at: Date.now() }),
    homes: async (account) => [{ key: 'contacts', name: 'Contacts', main: true, primary: true, readOnly: false }, ...(await all(account, '/me/contactFolders?$top=100')).filter((f) => f.displayName !== 'Contacts' || f.parentFolderId).map((f) => ({ key: f.id, name: f.displayName, readOnly: false }))],
    read: readContact, newKey: (home, json, id) => `new/${id}`,
    async changes(account, home, state, { known, take }) {
      let got = state?.link ? await delta(account, state.link, true) : null;
      const full = !got;
      got ||= await delta(account, `${folder(home)}/delta`, false);
      const items = new Map(), gone = new Set();
      for (const x of got.list) if (x['@removed']) { gone.add(x.id); items.delete(x.id); } else { gone.delete(x.id); items.set(x.id, packContact(x)); }
      const list = [...items.values()];
      for (let i = 0; i < list.length; i += 100) await take({ items: list.slice(i, i + 100), gone: [] });
      if (gone.size) await take({ items: [], gone: [...gone] });
      if (full) for (const key of known.keys()) if (!items.has(key) && !gone.has(key)) { const now = await this.fetch(account, home, key); await take(now ? { items: [now], gone: [] } : { items: [], gone: [key] }); }
      return { link: got.link };
    },
    async fetch(account, home, key, { mark } = {}) {
      try {
        if (!key.startsWith('new/')) return packContact(await line(account).get(`/me/contacts/${enc(key)}`));
        const [x] = (await line(account).get(`${folder(home)}?$filter=${enc(`singleValueExtendedProperties/Any(ep: ep/id eq ${quote(MARK)} and ep/value eq ${quote(mark)})`)}`))?.value || [];
        return x ? packContact(x) : null;
      } catch (e) { if (isGone(e)) return null; throw e; }
    },
    async create(account, home, key, json, { mark, again }) {
      if (again && (await this.fetch(account, home, key, { mark }))) throw new Exists(key);
      const set = Object.fromEntries(['name', 'emails', 'phones', 'company', 'title', 'birthday', 'address', 'notes', 'groups'].filter((k) => json[k]?.length).map((k) => [k, json[k]]));
      const made = await line(account).post(folder(home), { ...contactOf(set), singleValueExtendedProperties: [{ id: MARK, value: mark }] }, { once: true });
      return { ...packContact(made), ...short3(set, made) };
    },
    async update(account, home, item, [{ set }]) {
      const old = JSON.parse(item.raw), made = await wrap(() => line(account).patch(`/me/contacts/${enc(item.key)}`, contactOf(set, old), { headers: item.etag ? { 'If-Match': item.etag } : {} }));
      return { ...packContact(made), ...short3(set, made) };
    },
    remove: (account, home, item) => wrap(() => line(account).remove(`/me/contacts/${enc(item.key)}`, { headers: item.etag ? { 'If-Match': item.etag } : {} })).catch((e) => { if (!(e instanceof Stale && e.now === null)) throw e; }),
    async photo(account, home, raw) {
      try { const r = await line(account).call('GET', `/me/contacts/${enc(JSON.parse(raw).id)}/photo/$value`, { bytes: true, urgent: true }); return r.data?.length ? { type: String(r.headers?.['content-type'] || 'image/jpeg').split(';')[0], data: toBase64(r.data) } : null; } catch (e) { if (isGone(e)) return null; throw e; }
    },
  };
  return { events, contacts };
}

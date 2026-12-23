// iCalendar (RFC 5545): one calendar object to `series` (see model.js), changes back into the same object, and new objects.
// Everything the app does not know stays as it was.
import { parse, textOf, write, escape, prop, block, first, every, param, withParams, put, text, copy } from './lines.js';
import { parseRule, parseStamp, dateStamp, timeStamp, ruleFor } from './rules.js';
import { zonesIn, zoneOf, UTC, DAY, deviceZone, localZone, describeZone, dayWall, localDate } from './zones.js';
import { ridOf, wallsOf } from './model.js';
import { lower } from '../util.js';

const PRODID = '-//Aerogram//Mail//EN';
const STATUS = { ACCEPTED: 'yes', DECLINED: 'no', TENTATIVE: 'maybe' }, PARTSTAT = { yes: 'ACCEPTED', no: 'DECLINED', maybe: 'TENTATIVE', waiting: 'NEEDS-ACTION' };
const COMPONENT = 'VEVENT';

// --- people ---------------------------------------------------------------------------------------
/** The address of an ORGANIZER or ATTENDEE. iCloud writes an id there and keeps the address in EMAIL. */
export const addressOf = (p) => { const v = String(p?.value || '').trim(), m = /^mailto:(.*)$/i.exec(v); let a = param(p, 'EMAIL') || (m ? m[1] : /^[^\s:/@]+@[^\s/]+$/.test(v) ? v : ''); try { a = decodeURIComponent(a); } catch { /* not encoded after all */ } return a.trim().replace(/[\s<>\r\n]/g, ''); };
const personOf = (p) => { const email = addressOf(p), name = (param(p, 'CN') || '').trim(); return { name: name && lower(name) !== lower(email) ? name : '', email }; };
export const isMe = (who, email) => !!email && (who.all.has(lower(email)));
/** `who` says which addresses are the person's own: { email, name, own: Set, all: Set }. `own` belongs to this account. */
export const whoIs = (email, name, own = [], all = []) => ({ email, name, own: new Set([email, ...own].map(lower)), all: new Set([email, ...own, ...all].map(lower)) });

/** Organiser, guests and own answer in the interface's terms. */
export function peopleFacts(organizer, guests, who) {
  const mine = guests.findIndex((g) => who.own.has(lower(g.email))), me = mine >= 0 ? mine : guests.findIndex((g) => isMe(who, g.email));
  const list = guests.map((g, i) => (i === me && who.own.has(lower(g.email)) ? { ...g, email: who.email, name: g.name || who.name } : g)); // the account may be invited under another of its addresses
  if (!organizer?.email) return { organizer: null, guests: list, response: null };
  if (isMe(who, organizer.email)) return { organizer: { ...organizer, email: who.own.has(lower(organizer.email)) ? who.email : organizer.email, name: organizer.name || who.name }, guests: list, response: null };
  // Somebody else's meeting without us on the list is not a question to answer; its organiser is shown as one of the people.
  if (me < 0) return { organizer: null, guests: [...(list.some((g) => lower(g.email) === lower(organizer.email)) ? [] : [{ ...organizer, status: 'yes' }]), ...list], response: null };
  return { organizer, guests: list, response: list[me].status };
}

// --- online meetings --------------------------------------------------------------------------------
const MEETING = /https:\/\/(?:[\w-]+\.)*(?:zoom\.us\/(?:j|my|w|s)\/|zoomgov\.com\/j\/|teams\.microsoft\.com\/(?:l\/meetup-join|meet)\/|teams\.live\.com\/meet\/|meet\.google\.com\/[a-z]|webex\.com\/|whereby\.com\/|meet\.jit\.si\/|gotomeet\.me\/|meet\.goto\.com\/|bluejeans\.com\/|facetime\.apple\.com\/join)[^\s<>"')\]]*/i;
export const meetingLink = (...texts) => { for (const t of texts) { const m = MEETING.exec(String(t || '')); if (m) return m[0].replace(/[.,;]+$/, ''); } return null; };
const safeLink = (v) => (/^https:\/\/[^\s<>"]+$/i.test(v || '') ? v : null);

// --- reading ---------------------------------------------------------------------------------------
/** "-PT15M", "P1DT2H", "P2W" in milliseconds, or null */
export function duration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(String(v || '').trim());
  return m ? (m[1] === '-' ? -1 : 1) * ((((+(m[2] || 0) * 7 + +(m[3] || 0)) * 24 + +(m[4] || 0)) * 60 + +(m[5] || 0)) * 60 + +(m[6] || 0)) * 1000 : null;
}
const minutesText = (m) => { const a = Math.abs(m), t = a % 10080 === 0 && a ? `P${a / 10080}W` : a % 1440 === 0 && a ? `P${a / 1440}D` : a % 60 === 0 && a ? `PT${a / 60}H` : `PT${a}M`; return `${m > 0 ? '-' : ''}${t}`; };

/** DTSTART and friends: { wall, allDay, zone }. No zone means the clock wherever the person is. */
function readTime(p, zones, value = p?.value) {
  const s = parseStamp(value);
  if (!s) return null;
  if (s.date) return { wall: s.wall, allDay: true, zone: null };
  const tzid = param(p, 'TZID');
  return { wall: s.wall, allDay: false, zone: s.utc ? UTC : (tzid && zones(tzid)) || null };
}
const instant = (t) => (t.allDay ? t.wall : (t.zone || localZone()).moment(t.wall));
/** A time from another property as wall time of the event's own zone. */
const wallIn = (t, like) => { if (t.allDay || like.allDay) return like.allDay ? Math.floor(t.wall / DAY) * DAY : t.wall + (((like.wall % DAY) + DAY) % DAY); const z = like.zone || localZone(), m = instant(t); return m + z.offset(m); };
const lists = (c, name, zones, like) => every(c, name).flatMap((p) => p.value.split(',').map((v) => readTime(p, zones, v.split('/')[0]))).filter(Boolean).map((t) => wallIn(t, like));

function readAlarms(c, length, startMoment) {
  const out = [];
  for (const a of c.blocks) {
    if (a.name !== 'VALARM' || !['DISPLAY', 'AUDIO'].includes(text(a, 'ACTION').toUpperCase() || 'DISPLAY')) continue;
    const t = first(a, 'TRIGGER'), relative = duration(t?.value), stamp = relative === null && parseStamp(t?.value);
    if (relative === null && !stamp) continue;
    const minutes = Math.round((relative === null ? startMoment - stamp.wall : -(relative + (param(t, 'RELATED')?.toUpperCase() === 'END' ? length : 0))) / 6e4);
    if (Math.abs(minutes) < 60 * 24 * 400) out.push({ minutes, seen: parseStamp(text(a, 'ACKNOWLEDGED'))?.wall || null });
  }
  return out;
}
/** Reminders in minutes before the start; the interface has room for one of them. */
export function reminderFacts(list) {
  const minutes = [...new Set(list.map((x) => x.minutes))], shown = minutes.find((m) => m >= 0) ?? (minutes.length ? 0 : null), seen = Math.max(0, ...list.map((x) => x.seen || 0));
  return { reminder: shown, ...((minutes.length > 1 || minutes.some((m) => m < 0)) && { reminders: minutes }), ...(seen && { seenAt: seen }) };
}

function readEvent(c, zones, who) {
  const start = first(c, 'DTSTART') && readTime(first(c, 'DTSTART'), zones);
  if (!start) return null;
  const endTime = first(c, 'DTEND') && readTime(first(c, 'DTEND'), zones), dur = duration(first(c, 'DURATION')?.value);
  const length = Math.max(0, endTime && endTime.allDay === start.allDay ? instant(endTime) - instant(start) : dur ?? (start.allDay ? DAY : 0));
  const guests = every(c, 'ATTENDEE').map((p) => ({ ...personOf(p), status: STATUS[(param(p, 'PARTSTAT') || '').toUpperCase()] || 'waiting' })).filter((g) => g.email);
  const location = text(c, 'LOCATION').trim(), notes = text(c, 'DESCRIPTION').trim(), own = text(c, 'X-ONLINE').toUpperCase();
  const link = safeLink(text(c, 'X-GOOGLE-CONFERENCE')) || safeLink(text(c, 'CONFERENCE')) || safeLink(text(c, 'X-MICROSOFT-SKYPETEAMSMEETINGURL')) || meetingLink(text(c, 'URL'), location, notes);
  const cancelled = text(c, 'STATUS').toUpperCase() === 'CANCELLED', title = text(c, 'SUMMARY').slice(0, 5000).replace(/\s*\n\s*/g, ' ').trim();
  return {
    start, length, cancelled,
    facts: {
      title: cancelled ? cancelledTitle(title) : title, location, notes, online: own ? own === 'TRUE' : !!link, ...(link && { link }), ...peopleFacts(first(c, 'ORGANIZER') && personOf(first(c, 'ORGANIZER')), guests, who),
      ...(cancelled ? { cancelled: true, reminder: null } : reminderFacts(readAlarms(c, length, instant(start)))),
    },
  };
}
const CANCELLED = 'Cancelled: ';
export const cancelledTitle = (t) => (t.startsWith(CANCELLED) ? t : CANCELLED + t);
const plainTitle = (t) => (t.startsWith(CANCELLED) ? t.slice(CANCELLED.length) : t);

export const calendarOf = (root) => root.blocks.find((b) => b.name === 'VCALENDAR') || null;
export const eventsOf = (cal) => cal.blocks.filter((b) => b.name === COMPONENT);
export const parseIcs = (raw) => calendarOf(parse(textOf(raw)));
export const uidOf = (c) => text(c, 'UID').trim();

/** The events of a calendar object, one `series` per UID. Usually there is one. */
export function readSeries(cal, who) {
  const zones = zonesIn(cal), byUid = new Map();
  for (const c of eventsOf(cal)) { const uid = uidOf(c); if (!byUid.has(uid)) byUid.set(uid, []); byUid.get(uid).push(c); }
  return [...byUid].map(([uid, comps]) => {
    const top = comps.find((c) => !first(c, 'RECURRENCE-ID')), m = top && readEvent(top, zones, who), days = [];
    const master = m && {
      start: m.start, length: m.length, facts: m.facts, rules: every(top, 'RRULE').map((p) => parseRule(p.value)).filter(Boolean),
      extra: lists(top, 'RDATE', zones, m.start), gone: lists(top, 'EXDATE', zones, m.start),
    };
    for (const c of comps) {
      const p = first(c, 'RECURRENCE-ID'), t = p && readTime(p, zones), e = t && readEvent(c, zones, who);
      if (e) days.push({ rid: wallIn(t, m ? m.start : t), start: e.start, length: e.length, facts: e.facts });
    }
    return master || days.length ? { uid, master, days } : null;
  }).filter(Boolean);
}
export const sequenceOf = (c) => parseInt(text(c, 'SEQUENCE'), 10) || 0;
export const stampOf = (c) => parseStamp(text(c, 'DTSTAMP'))?.wall || 0;

// --- writing ---------------------------------------------------------------------------------------
/** A time in the form another one had: same zone name, UTC or floating. */
function timeProp(name, { wall, allDay }, tzid, utc) { return allDay ? prop(name, dateStamp(wall), { VALUE: 'DATE' }) : prop(name, `${timeStamp(wall)}${utc ? 'Z' : ''}`, utc || !tzid ? {} : { TZID: tzid }); }
/** The way a component writes its times, or the zone of this device for new times. */
function clockOf(c, zones) {
  const p = first(c, 'DTSTART'), t = p && readTime(p, zones);
  if (t && !t.allDay) return { tzid: param(p, 'TZID') || null, utc: /Z\s*$/i.test(p.value), zone: t.zone || localZone(), allDay: false, wall: t.wall };
  const id = zoneOf(deviceZone()) ? deviceZone() : 'UTC';
  return { tzid: id === 'UTC' || id === 'Etc/UTC' ? null : id, utc: id === 'UTC' || id === 'Etc/UTC', zone: localZone(), allDay: !!t, wall: t?.wall };
}
function needZone(cal, tzid, moment) {
  if (!tzid || !zoneOf(tzid) || cal.blocks.some((b) => b.name === 'VTIMEZONE' && first(b, 'TZID')?.value.trim() === tzid)) return;
  cal.blocks.unshift(describeZone(tzid, moment));
}
const ruleText = (r) => prop('RRULE', r);
const guestProp = (g, asks = true) => prop('ATTENDEE', `mailto:${cleanAddress(g.email)}`, { CN: g.name || g.email, ROLE: 'REQ-PARTICIPANT', PARTSTAT: PARTSTAT[g.status] || 'NEEDS-ACTION', ...(asks && !PARTSTAT[g.status]?.match(/ACC|DEC|TEN/) && { RSVP: 'TRUE' }) });
/** An address that cannot carry anything but itself. */
export const cleanAddress = (a) => String(a || '').replace(/[\s<>"',;\u0000-\u001f\u007f]/g, '');

/** Move a component to another time. Returns how far its wall time moved. */
function setWhen(cal, c, set, zones) {
  const clock = clockOf(c, zones), old = clock.wall ?? 0, oldEnd = first(c, 'DTEND'), endTime = oldEnd && readTime(oldEnd, zones);
  let wall;
  if (set.allDay) {
    wall = dayWall(set.start);
    put(c, 'DTSTART', timeProp('DTSTART', { wall, allDay: true }));
    put(c, 'DURATION'); put(c, 'DTEND', timeProp('DTEND', { wall: Math.max(dayWall(set.end + 36e5), wall + DAY), allDay: true })); // an hour's grace where the clocks skip midnight
  } else {
    if (clock.allDay || !clock.tzid) { // a repeat needs a real zone to stay at its time when the clocks change
      if (clock.utc && first(c, 'RRULE') && zoneOf(deviceZone()) !== UTC) Object.assign(clock, { tzid: deviceZone(), utc: false, zone: localZone() });
    }
    wall = set.start + clock.zone.offset(set.start);
    put(c, 'DTSTART', timeProp('DTSTART', { wall, allDay: false }, clock.tzid, clock.utc));
    const own = endTime && !endTime.allDay && !clock.allDay ? { tzid: param(oldEnd, 'TZID') || null, utc: /Z\s*$/i.test(oldEnd.value), zone: endTime.zone || localZone() } : clock; // a flight may end in another zone
    put(c, 'DURATION'); put(c, 'DTEND', timeProp('DTEND', { wall: set.end + own.zone.offset(set.end), allDay: false }, own.tzid, own.utc));
    needZone(cal, clock.tzid, set.start); needZone(cal, own.tzid, set.start);
  }
  for (const a of c.blocks) if (a.name === 'VALARM') put(a, 'ACKNOWLEDGED');
  return wall - old;
}
/** The dates that belong to a series move with it: days taken out, days added, and the places of changed days. */
function shiftDays(cal, uid, top, by, before, zones) {
  const clock = clockOf(top, zones), allDay = !!readTime(first(top, 'DTSTART'), zones).allDay;
  const move = (name, walls) => put(top, name, ...walls.map((w) => timeProp(name, { wall: w + by, allDay }, clock.tzid, clock.utc)));
  if (before.gone.length) move('EXDATE', before.gone);
  if (before.extra.length) move('RDATE', before.extra);
  for (const c of eventsOf(cal)) {
    const p = uidOf(c) === uid && first(c, 'RECURRENCE-ID'), t = p && readTime(p, zones);
    if (t) put(c, 'RECURRENCE-ID', timeProp('RECURRENCE-ID', { wall: wallIn(t, before.start) + by, allDay }, clock.tzid, clock.utc));
  }
}

function setPeople(c, base, set, who) {
  let list = every(c, 'ATTENDEE');
  const of = (l) => new Map((l || []).map((g) => [lower(g.email), g])), was = of(base.guests), now = of(set.guests);
  const key = (p) => { const a = lower(addressOf(p)); return who.own.has(a) ? lower(who.email) : a; };
  list = list.filter((p) => !was.has(key(p)) || now.has(key(p)));
  list = list.map((p) => { const g = now.get(key(p)), old = was.get(key(p)); return g && (!old || old.status !== g.status) ? answered(p, g.status) : p; });
  for (const [k, g] of now) if (!was.has(k) && !list.some((p) => key(p) === k)) list.push(guestProp(g));
  put(c, 'ATTENDEE', ...list);
  if (list.length && !first(c, 'ORGANIZER')) c.props.push(prop('ORGANIZER', `mailto:${cleanAddress(who.email)}`, { CN: who.name || who.email }));
  if (!list.length && first(c, 'ORGANIZER') && who.own.has(lower(addressOf(first(c, 'ORGANIZER'))))) put(c, 'ORGANIZER');
}
const answered = (p, status) => withParams(p, { PARTSTAT: PARTSTAT[status] || 'NEEDS-ACTION', RSVP: PARTSTAT[status] && status !== 'waiting' ? null : 'TRUE' });
export function setAnswer(c, status, who, comment) {
  const list = every(c, 'ATTENDEE');
  let i = list.findIndex((p) => who.own.has(lower(addressOf(p))));
  if (i < 0) i = list.findIndex((p) => isMe(who, addressOf(p)));
  put(c, 'ATTENDEE', ...(i < 0 ? [...list, answered(guestProp({ email: who.email, name: who.name }), status)] : list.with(i, answered(list[i], status))));
  if (comment) put(c, 'COMMENT', prop('COMMENT', escape(comment)));
}
function setReminder(c, minutes, base) {
  const isShown = (a) => a.name === 'VALARM' && ['DISPLAY', 'AUDIO', ''].includes(text(a, 'ACTION').toUpperCase());
  if (minutes == null) { c.blocks = c.blocks.filter((a) => !isShown(a)); return; }
  const trigger = prop('TRIGGER', minutesText(minutes)), old = c.blocks.find((a) => isShown(a) && base != null && Math.round(-(duration(first(a, 'TRIGGER')?.value) ?? NaN) / 6e4) === base) || (base != null && c.blocks.find(isShown));
  if (old) { put(old, 'TRIGGER', trigger); put(old, 'ACKNOWLEDGED'); put(old, 'X-APPLE-DEFAULT-ALARM'); } else c.blocks.push(block('VALARM', [prop('ACTION', 'DISPLAY'), prop('DESCRIPTION', escape(text(c, 'SUMMARY') || 'Reminder')), trigger]));
}
const setText = (c, name, value) => put(c, name, ...(value ? [prop(name, escape(value))] : []));

/** Write changed fields into one component. */
function setFields(cal, c, set, base, who, zones) {
  let moved = null;
  if ('title' in set) setText(c, 'SUMMARY', base.cancelled ? plainTitle(set.title || '') : set.title);
  if ('location' in set) { setText(c, 'LOCATION', set.location); put(c, 'X-APPLE-STRUCTURED-LOCATION'); }
  if ('notes' in set) { setText(c, 'DESCRIPTION', set.notes); put(c, 'X-ALT-DESC'); }
  if ('online' in set) put(c, 'X-ONLINE', prop('X-ONLINE', set.online ? 'TRUE' : 'FALSE'));
  if ('start' in set) moved = setWhen(cal, c, set, zones);
  if ('guests' in set) setPeople(c, base, set, who);
  if ('response' in set && set.response) setAnswer(c, set.response, who);
  if ('reminder' in set) setReminder(c, set.reminder, base.reminder);
  return moved;
}
/** Say that the component changed. Only the organiser counts versions; the count tells guests which one is newer. */
function touch(c, now, who, counts) {
  const o = first(c, 'ORGANIZER'), stamp = `${timeStamp(now)}Z`;
  put(c, 'DTSTAMP', prop('DTSTAMP', stamp)); put(c, 'LAST-MODIFIED', prop('LAST-MODIFIED', stamp));
  if (counts && (!o || who.own.has(lower(addressOf(o))))) put(c, 'SEQUENCE', prop('SEQUENCE', sequenceOf(c) + 1));
}

/**
 * Apply edits to a calendar object. Each edit: { sub, set: { changed fields }, base: entry before the change } or { sub, remove: true }.
 * sub '*' reaches the series and every changed day. Returns the new object, or null when nothing is left of it.
 */
export function editIcs(original, uid, edits, who, now = Date.now()) {
  const cal = copy(original), zones = zonesIn(cal), comps = () => eventsOf(cal).filter((c) => uidOf(c) === uid), top = () => comps().find((c) => !first(c, 'RECURRENCE-ID'));
  const counts = (set) => ['start', 'location', 'repeat', 'skip', 'guests'].some((k) => k in set);
  const ridAt = (c, like) => wallIn(readTime(first(c, 'RECURRENCE-ID'), zones), like);
  const like = () => { const t = top(); return t ? readTime(first(t, 'DTSTART'), zones) : null; };
  const dayOf = (rid) => comps().find((c) => first(c, 'RECURRENCE-ID') && ridAt(c, like() || readTime(first(c, 'RECURRENCE-ID'), zones)) === rid);
  const timesFor = (name, wall) => { const t = top(), clock = clockOf(t, zones); return timeProp(name, { wall, allDay: like().allDay }, clock.tzid, clock.utc); };
  const takeOut = (rid) => {
    const c = dayOf(rid);
    if (c) cal.blocks = cal.blocks.filter((b) => b !== c);
    if (top() && !lists(top(), 'EXDATE', zones, like()).includes(rid)) top().props.push(timesFor('EXDATE', rid));
  };
  const master = () => readSeries(cal, who).find((s) => s.uid === uid)?.master;

  for (const { sub, set = {}, base = {}, remove } of [...edits].sort((a, b) => a.sub.length - b.sub.length)) {
    if (sub === '*') { for (const c of comps()) { setFields(cal, c, set, base, who, zones); touch(c, now, who, false); } continue; }
    if (sub) {
      const rid = ridOf(sub);
      if (remove) { takeOut(rid); if (top()) touch(top(), now, who, true); continue; }
      let c = dayOf(rid);
      if (!c) { // the first change to this day: a copy of the series for one day
        const t = top();
        if (!t) continue;
        const m = readEvent(t, zones, who), clock = clockOf(t, zones);
        c = copy(t);
        for (const n of ['RRULE', 'RDATE', 'EXDATE', 'EXRULE', 'DURATION']) put(c, n);
        put(c, 'DTSTART', timesFor('DTSTART', rid));
        if (first(t, 'DTEND') || first(t, 'DURATION')) put(c, 'DTEND', timeProp('DTEND', { wall: rid + m.length, allDay: m.start.allDay }, clock.tzid, clock.utc));
        c.props.splice(c.props.findIndex((p) => p.name === 'DTSTART'), 0, timesFor('RECURRENCE-ID', rid));
        cal.blocks.push(c);
      }
      const { repeat: _, skip: __, ...own } = set; // one day has no repeat of its own
      setFields(cal, c, own, base, who, zones); touch(c, now, who, counts(own));
      continue;
    }
    const c = top();
    if (!c) continue;
    const before = master();
    const by = setFields(cal, c, set, base, who, zones);
    if (by !== null && first(c, 'RRULE')) {
      if (by || before.start.allDay !== !!set.allDay || before.start.zone !== like().zone) shiftDays(cal, uid, c, by, before, zones);
      if (Math.floor((before.start.wall + by) / DAY) !== Math.floor(before.start.wall / DAY) && ['weekly', 'monthly', 'yearly'].includes(base.repeat)) put(c, 'RRULE', ruleText(ruleFor(base.repeat, like().wall)));
    }
    if ('repeat' in set) {
      put(c, 'RDATE'); put(c, 'EXRULE');
      if (!set.repeat) { put(c, 'RRULE'); put(c, 'EXDATE'); cal.blocks = cal.blocks.filter((b) => b.name !== COMPONENT || uidOf(b) !== uid || b === c); } else {
        const clock = clockOf(c, zones), t = readTime(first(c, 'DTSTART'), zones);
        if (clock.utc && localZone() !== UTC) { const m = instant(t), length = readEvent(c, zones, who).length; put(c, 'DTSTART'); setWhen(cal, c, { start: m, end: m + length, allDay: false }, zones); }
        put(c, 'RRULE', ruleText(ruleFor(set.repeat, readTime(first(c, 'DTSTART'), zones).wall)));
      }
    }
    if ('skip' in set && first(c, 'RRULE')) {
      const m = master(), zone = m.start.zone || localZone(), dateAt = (w) => (m.start.allDay ? dateStamp(w).replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3') : localDate(zone.moment(w)));
      const want = new Set(set.skip || []), changedDays = new Set(comps().filter((x) => first(x, 'RECURRENCE-ID')).map((x) => ridAt(x, m.start))), have = new Set(m.gone.map(dateAt));
      const keep = m.gone.filter((w) => want.has(dateAt(w)));
      if (keep.length !== m.gone.length) put(c, 'EXDATE', ...keep.map((w) => timesFor('EXDATE', w)));
      for (const day of want) {
        const at = parseStamp(day.replace(/-/g, ''))?.wall;
        if (have.has(day) || at === undefined) continue;
        const wall = wallsOf(m, { from: at - 2 * DAY, to: at + 3 * DAY }).find((w) => dateAt(w) === day);
        if (wall !== undefined && !changedDays.has(wall)) takeOut(wall); // a changed day is on the list as well, it stays
      }
    }
    touch(c, now, who, counts(set));
  }
  return comps().length ? cal : null;
}

const newUid = () => { const h = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}`; };
export { newUid };

/** A calendar object for an event made in the app. */
export function newIcs(json, who, now = Date.now()) {
  const stamp = `${timeStamp(now)}Z`, organizer = json.organizer?.email && !isMe(who, json.organizer.email) ? json.organizer : null;
  const c = block(COMPONENT, [prop('UID', json.uid), prop('DTSTAMP', stamp), prop('CREATED', stamp), prop('LAST-MODIFIED', stamp), prop('SEQUENCE', 0)]), cal = block('VCALENDAR', [prop('VERSION', '2.0'), prop('PRODID', PRODID), prop('CALSCALE', 'GREGORIAN')], [c]), zones = zonesIn(cal);
  if (json.repeat) c.props.push(prop('RRULE', 'FREQ=DAILY')); // setWhen looks for it; the real rule follows
  setFields(cal, c, { title: json.title, location: json.location, notes: json.notes, start: json.start, end: json.end, allDay: json.allDay }, {}, who, zones);
  const rule = json.repeat && ruleFor(json.repeat, readTime(first(c, 'DTSTART'), zones).wall);
  put(c, 'RRULE', ...(rule ? [ruleText(rule)] : []));
  if (json.online) c.props.push(prop('X-ONLINE', 'TRUE'));
  if (organizer) c.props.push(prop('ORGANIZER', `mailto:${cleanAddress(organizer.email)}`, { CN: organizer.name || organizer.email }));
  if (json.guests?.length) setPeople(c, {}, { guests: json.guests }, who);
  if (organizer && json.response) setAnswer(c, json.response, who);
  if (json.reminder != null) setReminder(c, json.reminder, null);
  c.props.push(prop('TRANSP', json.allDay ? 'TRANSPARENT' : 'OPAQUE'));
  return json.skip?.length && json.repeat ? editIcs(cal, json.uid, [{ sub: '', set: { skip: json.skip } }], who, now) : cal;
}

// --- invitations (RFC 5546) --------------------------------------------------------------------------
export const methodOf = (cal) => text(cal, 'METHOD').trim().toUpperCase();
/** Keep what belongs in a stored object: no METHOD, one UID. */
export function storable(cal, uid) {
  const out = copy(cal);
  put(out, 'METHOD');
  out.blocks = out.blocks.filter((b) => b.name === 'VTIMEZONE' || (b.name === COMPONENT && uidOf(b) === uid));
  if (!first(out, 'VERSION')) out.props.unshift(prop('VERSION', '2.0'));
  if (!first(out, 'PRODID')) out.props.push(prop('PRODID', PRODID));
  return out;
}
const PERSONAL = ['TRANSP', 'CATEGORIES', 'COLOR', 'X-MOZ-LASTACK', 'X-MOZ-GENERATION', 'X-ONLINE'];
/**
 * Put a newer invitation over the stored event. The organiser's facts win; reminders and other personal things stay.
 * The own answer stays only when the time did not change. Returns the object and whether the meeting moved.
 */
export function applyRequest(stored, request, uid, who) {
  const cal = copy(stored), zones = zonesIn(cal), newZones = zonesIn(request), of = (root) => eventsOf(root).filter((c) => uidOf(c) === uid), key = (c, z) => { const p = first(c, 'RECURRENCE-ID'), t = p && readTime(p, z); return t ? instant(t) : 'all'; };
  const old = new Map(of(cal).map((c) => [key(c, zones), c])), fresh = of(request), whole = fresh.some((c) => key(c, newZones) === 'all');
  let moved = false;
  const next = fresh.map((c) => {
    const was = old.get(key(c, newZones)) || old.get('all'), n = copy(c);
    if (!was) { moved = true; return n; }
    const a = readTime(first(was, 'DTSTART'), zones), b = readTime(first(c, 'DTSTART'), newZones), same = a && b && instant(a) === instant(b) && first(was, 'RRULE')?.value === first(c, 'RRULE')?.value;
    if (!same && (old.has(key(c, newZones)))) moved = true;
    for (const name of PERSONAL) if (first(was, name)) put(n, name, ...every(was, name));
    n.blocks = [...n.blocks.filter((x) => x.name !== 'VALARM'), ...was.blocks.filter((x) => x.name === 'VALARM').map(copy)];
    const mine = every(was, 'ATTENDEE').find((p) => who.own.has(lower(addressOf(p)))), status = STATUS[(param(mine, 'PARTSTAT') || '').toUpperCase()];
    if (status && every(n, 'ATTENDEE').some((p) => who.own.has(lower(addressOf(p))))) setAnswer(n, same ? status : 'waiting', who);
    return n;
  });
  const replaced = new Set(next.map((c) => key(c, newZones)));
  cal.blocks = [...cal.blocks.filter((b) => b.name !== COMPONENT || uidOf(b) !== uid || (!whole && !replaced.has(key(b, zones)))), ...next];
  for (const z of request.blocks) if (z.name === 'VTIMEZONE') { const id = first(z, 'TZID')?.value; cal.blocks = [z, ...cal.blocks.filter((b) => b.name !== 'VTIMEZONE' || first(b, 'TZID')?.value !== id)]; }
  return { cal, moved };
}
/** The organiser called it off, wholly or for some days. The event stays, marked as cancelled, until the person removes it. */
export function applyCancel(stored, message, uid, who, now = Date.now()) {
  let cal = copy(stored);
  const zones = zonesIn(cal), other = zonesIn(message);
  for (const c of eventsOf(message).filter((x) => uidOf(x) === uid)) {
    const p = first(c, 'RECURRENCE-ID'), t = p && readTime(p, other), comps = eventsOf(cal).filter((x) => uidOf(x) === uid), top = comps.find((x) => !first(x, 'RECURRENCE-ID'));
    const mark = (x) => { put(x, 'STATUS', prop('STATUS', 'CANCELLED')); put(x, 'TRANSP', prop('TRANSP', 'TRANSPARENT')); put(x, 'SEQUENCE', prop('SEQUENCE', Math.max(sequenceOf(x), sequenceOf(c)))); put(x, 'DTSTAMP', prop('DTSTAMP', `${timeStamp(now)}Z`)); };
    if (!t) comps.forEach(mark);
    else if (top) { // one day: it gets its own entry that says so
      const like = readTime(first(top, 'DTSTART'), zones), sub = `@${like.allDay ? dateStamp(wallIn(t, like)) : timeStamp(wallIn(t, like))}`;
      cal = editIcs(cal, uid, [{ sub, set: {} }], who, now) || cal;
      const day = eventsOf(cal).find((x) => uidOf(x) === uid && first(x, 'RECURRENCE-ID') && instant(readTime(first(x, 'RECURRENCE-ID'), zones)) === instant(t));
      if (day) mark(day);
    } else comps.filter((x) => instant(readTime(first(x, 'RECURRENCE-ID'), zones)) === instant(t)).forEach(mark);
  }
  return cal;
}
/** A guest answered: write it down. Returns null when it changes nothing or the guest is not on the list. */
export function applyReply(stored, message, uid) {
  const cal = copy(stored), zones = zonesIn(cal), other = zonesIn(message);
  let hit = false;
  for (const c of eventsOf(message).filter((x) => uidOf(x) === uid)) {
    const answer = first(c, 'ATTENDEE'), email = lower(addressOf(answer)), status = STATUS[(param(answer, 'PARTSTAT') || '').toUpperCase()];
    if (!email || !status) continue;
    const p = first(c, 'RECURRENCE-ID'), t = p && readTime(p, other);
    for (const x of eventsOf(cal).filter((e) => uidOf(e) === uid)) {
      const r = first(x, 'RECURRENCE-ID'), rt = r && readTime(r, zones);
      if (t ? !rt || instant(rt) !== instant(t) : false) continue;
      const list = every(x, 'ATTENDEE'), i = list.findIndex((g) => lower(addressOf(g)) === email);
      if (i < 0 || STATUS[(param(list[i], 'PARTSTAT') || '').toUpperCase()] === status) continue;
      put(x, 'ATTENDEE', ...list.with(i, answered(list[i], status)));
      hit = true;
    }
  }
  return hit ? cal : null;
}
/** Who a message speaks for: the guest of a REPLY, the organiser of the rest. */
export const speaker = (cal, method) => { const c = eventsOf(cal)[0]; return c ? lower(addressOf(method === 'REPLY' ? first(c, 'ATTENDEE') : first(c, 'ORGANIZER'))) : ''; };

const zonesOf = (cal) => cal.blocks.filter((b) => b.name === 'VTIMEZONE');
const envelope = (method, cal, events) => block('VCALENDAR', [prop('PRODID', PRODID), prop('VERSION', '2.0'), prop('CALSCALE', 'GREGORIAN'), prop('METHOD', method)], [...zonesOf(cal), ...events]);
/** The answer to an invitation, for its organiser. */
export function replyIcs(cal, uid, status, comment, who, { sub = '', now = Date.now() } = {}) {
  let comps = eventsOf(cal).filter((c) => uidOf(c) === uid);
  if (sub) { // the answer for one day of a series
    const zones = zonesIn(cal), top = comps.find((c) => !first(c, 'RECURRENCE-ID')), like = top && readTime(first(top, 'DTSTART'), zones), day = comps.filter((c) => { const t = first(c, 'RECURRENCE-ID') && readTime(first(c, 'RECURRENCE-ID'), zones); return t && wallIn(t, like || t) === ridOf(sub); });
    if (day.length) comps = day;
  }
  return envelope('REPLY', cal, comps.map((c) => {
    const n = block(COMPONENT, ['UID', 'RECURRENCE-ID', 'DTSTART', 'DTEND', 'DURATION', 'SUMMARY', 'LOCATION', 'ORGANIZER', 'SEQUENCE'].flatMap((k) => every(c, k)));
    const me = every(c, 'ATTENDEE').find((p) => who.own.has(lower(addressOf(p)))) || every(c, 'ATTENDEE').find((p) => isMe(who, addressOf(p)));
    n.props.push(prop('DTSTAMP', `${timeStamp(now)}Z`), prop('ATTENDEE', me ? me.value : `mailto:${cleanAddress(who.email)}`, { CN: who.name || who.email, PARTSTAT: PARTSTAT[status] || 'NEEDS-ACTION' }));
    if (comment) n.props.push(prop('COMMENT', escape(comment)));
    return n;
  }));
}
/** An invitation, an update or a cancellation for the guests. Reminders and private notes of the organiser stay here. */
export function requestIcs(cal, uid, method, who, now = Date.now()) {
  const comps = eventsOf(cal).filter((c) => uidOf(c) === uid).map((c) => {
    const n = copy(c);
    n.blocks = n.blocks.filter((b) => b.name !== 'VALARM');
    n.props = n.props.filter((p) => !/^X-(MOZ|APPLE|ONLINE)/.test(p.name)).map((p) => (['ATTENDEE', 'ORGANIZER'].includes(p.name) && param(p, 'SCHEDULE-AGENT') ? withParams(p, { 'SCHEDULE-AGENT': null }) : p));
    put(n, 'DTSTAMP', prop('DTSTAMP', `${timeStamp(now)}Z`));
    if (method === 'CANCEL') { put(n, 'STATUS', prop('STATUS', 'CANCELLED')); put(n, 'SEQUENCE', prop('SEQUENCE', sequenceOf(c) + 1)); }
    return n;
  });
  return envelope(method, cal, method === 'CANCEL' && comps.some((c) => !first(c, 'RECURRENCE-ID')) ? comps.filter((c) => !first(c, 'RECURRENCE-ID')) : comps);
}
/** Ask the server not to write to guests itself: the app does that, after asking the person. */
export function speakForMyself(cal, uid) {
  const out = copy(cal);
  for (const c of eventsOf(out).filter((x) => uidOf(x) === uid)) c.props = c.props.map((p) => (['ATTENDEE', 'ORGANIZER'].includes(p.name) && !param(p, 'SCHEDULE-AGENT') ? withParams(p, { 'SCHEDULE-AGENT': 'CLIENT' }) : p));
  return out;
}
export const writeIcs = (cal) => write(cal);

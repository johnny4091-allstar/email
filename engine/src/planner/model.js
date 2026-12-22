// Between a server's idea of an event and the interface's. Every provider turns what it has into a `series`; this file
// works out which days it falls on, says it in the interface's shape, and compares and merges versions.
//
// series: { uid, master, days }
//   master: { start, length, facts, rules: [rule], extra: [wall], gone: [wall] } or null when only single days are known
//   days:   [{ rid, start, length, facts, gone }]   changed (or cancelled) single days; `rid` is the wall time they replace
//   start:  { wall, allDay, zone }, length in milliseconds (of wall-clock days for all-day events)
//   facts:  what does not depend on the day: title, location, notes, online, link, guests, organizer, response, reminder, …
//
// Each event gets one entry ('' is the whole series) or one per day ('@20260305T090000', the wall time in the event's own zone).
import { expand, wordFor, describe, timeStamp, dateStamp, parseStamp } from './rules.js';
import { DAY, localZone, localDate, localMidnight, addDays, addMonths, dayWall } from './zones.js';
import { same } from '../util.js';

export const windowAround = (now = Date.now()) => ({ from: now - 366 * DAY, to: now + 731 * DAY });
/** One series never fills the calendar with more single days than this. */
const MOST = 1100;

export const momentOf = (t) => (t.allDay ? localMidnight(t.wall) : (t.zone || localZone()).moment(t.wall));
export const subOf = (rid, allDay) => `@${allDay ? dateStamp(rid) : timeStamp(rid)}`;
export const ridOf = (sub) => { const s = sub && parseStamp(sub.slice(1)); return s ? s.wall : null; };

/** The days the interface would show for a repeat it knows. The same arithmetic as occurrences() in js/views/calendar.js. */
export function shownDays(repeat, base, from, to) {
  const out = [], unit = { daily: 1, weekdays: 1, weekly: 7 }[repeat], months = { monthly: 1, yearly: 12 }[repeat];
  const a = new Date(from), b = new Date(base), gap = unit ? Math.round((dayWall(from) - dayWall(base)) / DAY) / unit : ((a.getFullYear() - b.getFullYear()) * 12 + a.getMonth() - b.getMonth()) / months;
  for (let i = Math.max(0, Math.floor(gap) - 2); ; i++) {
    const t = unit ? addDays(base, i * unit) : addMonths(base, i * months);
    if (t > to) return out;
    if (t >= from && (repeat !== 'weekdays' || new Date(t).getDay() % 6)) out.push(t);
  }
}

/** All wall times of a repeating event inside a window, before anything is taken out. */
export function wallsOf(m, { from, to }) {
  const pad = 2 * DAY, zone = m.start.zone || localZone(), walls = new Set([m.start.wall, ...(m.extra || [])]);
  for (const r of m.rules || []) {
    const until = !r.until ? Infinity : r.until.utc && !m.start.allDay ? r.until.wall + zone.offset(r.until.wall) : r.until.date && !m.start.allDay ? r.until.wall + DAY - 1 : r.until.wall;
    expand(r, m.start.wall, { from: from - pad - m.length, to: to + pad, until, max: 4000 }).forEach((w) => walls.add(w));
  }
  return [...walls].sort((a, b) => a - b);
}

/** Does any entry touch the window? */
export const inside = (entries, { from, to }) => { for (const e of entries.values()) if (e.repeat ? e.start <= to : e.end >= from && e.start <= to) return true; return false; };
/** Entries for one series inside the window: Map of sub -> what the interface shows. */
export function spread(series, { from, to }) {
  const out = new Map(), { master: m, days } = series;
  const entry = (start, length, facts, more) => {
    const begin = momentOf(start), end = start.allDay ? localMidnight(start.wall + Math.max(DAY, length)) : begin + Math.max(0, length);
    return { uid: series.uid, ...facts, start: begin, end, allDay: !!start.allDay, repeat: null, ...more };
  };
  const put = (sub, e) => { if (e.end >= from && e.start <= to) out.set(sub, e); };
  const single = (words) => { for (const d of days) if (!d.gone) put(subOf(d.rid, (m || d).start.allDay), entry(d.start, d.length, d.facts, words)); };
  if (!m) { single({}); return out; }
  // An event that happens once is always given: the window decides what is fetched, not what a person may put far ahead.
  if (!m.rules?.length && !m.extra?.length) { out.set('', entry(m.start, m.length, m.facts)); single({ changedDay: true }); return out; }

  const at = (wall) => momentOf({ ...m.start, wall }), taken = new Set([...(m.gone || []), ...days.map((d) => d.rid)]);
  const walls = wallsOf(m, { from, to }).map((w) => [w, at(w)]), begin = at(m.start.wall), left = walls.filter(([w]) => !taken.has(w));
  const skip = [...new Set([...taken].filter((w) => w >= m.start.wall).map((w) => localDate(at(w))))].sort();
  const word = m.rules.length === 1 && !m.extra?.length ? wordFor(m.rules[0]) : null;
  if (word) { // is the interface's repeat really the same, in this time zone, on every day of the window?
    const lo = Math.max(from, begin), real = left.map(([, t]) => t).filter((t) => t >= lo && t <= to);
    if (same(shownDays(word, begin, lo, to).filter((t) => !skip.includes(localDate(t))), real)) {
      if (begin <= to) out.set('', { ...entry(m.start, m.length, m.facts), repeat: word, ...(skip.length && { skip }) });
      single({ changedDay: true });
      return out;
    }
  }
  const words = { complexRepeat: true, repeatText: m.rules.map((r) => describe(r, m.start.wall)).join('; ') || 'On chosen days' };
  const fits = left.filter(([, t]) => t + m.length >= from && t <= to);
  // Too many: keep the ones around today, most of them ahead.
  const now = Date.now(), first = fits.length > MOST ? Math.max(0, Math.min(fits.findIndex(([, t]) => t >= now) - MOST / 4, fits.length - MOST)) : 0;
  for (const [w] of fits.slice(first, first + MOST)) put(subOf(w, m.start.allDay), entry({ ...m.start, wall: w }, m.length, m.facts, words));
  single({ ...words, changedDay: true });
  return out;
}

// --- comparing ------------------------------------------------------------------------------------
const low = (s) => String(s || '').trim().toLowerCase();
const minute = (t) => Math.floor(Number(t || 0) / 6e4);
const status = (s) => (['yes', 'no', 'maybe'].includes(s) ? s : 'waiting');
const people = (list) => (list || []).map((g) => `${low(g.email)}|${status(g.status)}`).sort();
const plain = (a, b) => same(a || null, b || null);
const number = (a, b) => (a ?? null) === (b ?? null);
/** How each field a person can change is compared. Anything not listed is only shown. */
const EVENT = {
  title: plain, location: plain, notes: plain, online: (a, b) => !!a === !!b, start: (a, b) => minute(a) === minute(b), end: (a, b) => minute(a) === minute(b), allDay: (a, b) => !!a === !!b,
  repeat: plain, skip: (a, b) => same([...(a || [])].sort(), [...(b || [])].sort()), guests: (a, b) => same(people(a), people(b)), response: (a, b) => (a ? status(a) : null) === (b ? status(b) : null), reminder: number,
};
const listed = (list) => (list || []).filter((x) => x.value).map((x) => ({ label: x.label || '', value: x.value }));
const CONTACT = {
  name: plain, title: plain, company: plain, birthday: plain, address: plain, notes: plain, favourite: (a, b) => !!a === !!b,
  emails: (a, b) => same(listed(a), listed(b)), phones: (a, b) => same(listed(a), listed(b)), groups: (a, b) => same([...(a || [])].sort(), [...(b || [])].sort()),
};
export const FIELDS = { events: EVENT, contacts: CONTACT };
/** Contacts may come with one address and no list; the list is what counts. */
export const tidy = (c, json) => (c === 'contacts' && json.email && !json.emails?.length ? { ...json, emails: [{ label: 'Email', value: json.email }] } : json);

/** The fields that differ between two versions. */
export const changed = (c, a, b) => Object.keys(FIELDS[c]).filter((k) => !FIELDS[c][k]((a || {})[k], (b || {})[k]));

const mergeSets = (base, mine, theirs) => { const b = new Set(base || []), m = new Set(mine || []); return [...new Set([...(theirs || []).filter((x) => m.has(x) || !b.has(x)), ...[...m].filter((x) => !b.has(x))])]; };
function mergeGuests(base, mine, theirs) {
  const by = (l) => new Map((l || []).map((g) => [low(g.email), g])), b = by(base), m = by(mine), out = [];
  for (const g of theirs || []) {
    const k = low(g.email), was = b.get(k), is = m.get(k);
    if (was && !is) continue; // taken off here
    out.push(is && (!was || status(was.status) !== status(is.status)) ? { ...g, status: is.status } : g);
  }
  for (const [k, g] of m) if (!b.has(k) && !out.some((x) => low(x.email) === k)) out.push(g);
  return out;
}
const mergeRows = (base, mine, theirs) => { const b = listed(base).map((x) => x.value), m = listed(mine), t = listed(theirs); return [...m.filter((x) => !b.includes(x.value) || t.some((y) => y.value === x.value)), ...t.filter((x) => !b.includes(x.value) && !m.some((y) => y.value === x.value))]; };

/**
 * A change made here meets a newer version from the server. Fields only one side touched are taken from that side.
 * Returns { json, clash }: `clash` names the fields both sides changed differently, where the server's value is in `json`.
 */
export function merge(c, base, mine, theirs) {
  const touched = changed(c, base, mine), json = { ...mine, ...theirs }, clash = [], eq = FIELDS[c];
  const group = (k) => (c === 'events' && ['start', 'end', 'allDay'].includes(k) ? ['start', 'end', 'allDay'] : [k]);
  for (const k of touched) {
    if (eq[k](mine[k], theirs[k])) continue;
    if (k === 'guests') json.guests = mergeGuests(base?.guests, mine.guests, theirs.guests);
    else if (k === 'skip' || k === 'groups') json[k] = mergeSets(base?.[k], mine[k], theirs[k]);
    else if (k === 'emails' || k === 'phones') json[k] = mergeRows(base?.[k], mine[k], theirs[k]);
    else if (['response', 'reminder', 'online', 'favourite'].includes(k) || group(k).every((x) => eq[x](theirs[x], base?.[x]))) for (const x of group(k)) json[x] = mine[x];
    else if (k === 'notes' && c === 'contacts') json.notes = [theirs.notes, mine.notes].filter(Boolean).join('\n\n'); // two notes make one longer note
    else clash.push(k);
  }
  if (c === 'contacts') json.email = json.emails?.[0]?.value || '';
  return { json, clash };
}

/** Has something happened on the server that a person who deletes the event should know about? */
export const matters = (c, a, b) => changed(c, a, b).some((k) => !['reminder', 'response', 'guests', 'groups', 'favourite', 'skip'].includes(k));

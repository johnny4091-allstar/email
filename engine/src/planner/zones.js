// Time zones: names from every program to one form, and conversion between moments and wall-clock time.
// A zone is { id, offset(moment), moment(wall) }. `wall` is wall-clock time in milliseconds as if the clock showed UTC.
import { parseRule, parseStamp, expand, timeStamp } from './rules.js';
import { block, prop, first, every, write } from './lines.js';

const DAY = 864e5, HOUR = 36e5;
// Windows' own names (Unicode CLDR, windowsZones), as Exchange and Outlook write them.
const WINDOWS = Object.fromEntries(`Dateline Standard Time=Etc/GMT+12|UTC-11=Etc/GMT+11|Aleutian Standard Time=America/Adak|Hawaiian Standard Time=Pacific/Honolulu|Marquesas Standard Time=Pacific/Marquesas|Alaskan Standard Time=America/Anchorage|UTC-09=Etc/GMT+9|Pacific Standard Time (Mexico)=America/Tijuana|UTC-08=Etc/GMT+8|Pacific Standard Time=America/Los_Angeles|US Mountain Standard Time=America/Phoenix|Mountain Standard Time (Mexico)=America/Mazatlan|Mountain Standard Time=America/Denver|Yukon Standard Time=America/Whitehorse|Central America Standard Time=America/Guatemala|Central Standard Time=America/Chicago|Easter Island Standard Time=Pacific/Easter|Central Standard Time (Mexico)=America/Mexico_City|Canada Central Standard Time=America/Regina|SA Pacific Standard Time=America/Bogota|Eastern Standard Time (Mexico)=America/Cancun|Eastern Standard Time=America/New_York|Haiti Standard Time=America/Port-au-Prince|Cuba Standard Time=America/Havana|US Eastern Standard Time=America/Indiana/Indianapolis|Turks And Caicos Standard Time=America/Grand_Turk|Paraguay Standard Time=America/Asuncion|Atlantic Standard Time=America/Halifax|Venezuela Standard Time=America/Caracas|Central Brazilian Standard Time=America/Cuiaba|SA Western Standard Time=America/La_Paz|Pacific SA Standard Time=America/Santiago|Newfoundland Standard Time=America/St_Johns|Tocantins Standard Time=America/Araguaina|E. South America Standard Time=America/Sao_Paulo|SA Eastern Standard Time=America/Cayenne|Argentina Standard Time=America/Argentina/Buenos_Aires|Greenland Standard Time=America/Godthab|Montevideo Standard Time=America/Montevideo|Magallanes Standard Time=America/Punta_Arenas|Saint Pierre Standard Time=America/Miquelon|Bahia Standard Time=America/Bahia|UTC-02=Etc/GMT+2|Mid-Atlantic Standard Time=Etc/GMT+2|Azores Standard Time=Atlantic/Azores|Cape Verde Standard Time=Atlantic/Cape_Verde|UTC=Etc/UTC|Coordinated Universal Time=Etc/UTC|GMT Standard Time=Europe/London|Greenwich Standard Time=Atlantic/Reykjavik|Sao Tome Standard Time=Africa/Sao_Tome|Morocco Standard Time=Africa/Casablanca|W. Europe Standard Time=Europe/Berlin|Central Europe Standard Time=Europe/Budapest|Romance Standard Time=Europe/Paris|Central European Standard Time=Europe/Warsaw|W. Central Africa Standard Time=Africa/Lagos|Jordan Standard Time=Asia/Amman|GTB Standard Time=Europe/Bucharest|Middle East Standard Time=Asia/Beirut|Egypt Standard Time=Africa/Cairo|E. Europe Standard Time=Europe/Chisinau|Syria Standard Time=Asia/Damascus|West Bank Standard Time=Asia/Hebron|South Africa Standard Time=Africa/Johannesburg|FLE Standard Time=Europe/Kiev|Israel Standard Time=Asia/Jerusalem|South Sudan Standard Time=Africa/Juba|Kaliningrad Standard Time=Europe/Kaliningrad|Sudan Standard Time=Africa/Khartoum|Libya Standard Time=Africa/Tripoli|Namibia Standard Time=Africa/Windhoek|Arabic Standard Time=Asia/Baghdad|Turkey Standard Time=Europe/Istanbul|Arab Standard Time=Asia/Riyadh|Belarus Standard Time=Europe/Minsk|Russian Standard Time=Europe/Moscow|E. Africa Standard Time=Africa/Nairobi|Volgograd Standard Time=Europe/Volgograd|Iran Standard Time=Asia/Tehran|Arabian Standard Time=Asia/Dubai|Astrakhan Standard Time=Europe/Astrakhan|Azerbaijan Standard Time=Asia/Baku|Russia Time Zone 3=Europe/Samara|Mauritius Standard Time=Indian/Mauritius|Saratov Standard Time=Europe/Saratov|Georgian Standard Time=Asia/Tbilisi|Caucasus Standard Time=Asia/Yerevan|Afghanistan Standard Time=Asia/Kabul|West Asia Standard Time=Asia/Tashkent|Qyzylorda Standard Time=Asia/Qyzylorda|Ekaterinburg Standard Time=Asia/Yekaterinburg|Pakistan Standard Time=Asia/Karachi|India Standard Time=Asia/Kolkata|Sri Lanka Standard Time=Asia/Colombo|Nepal Standard Time=Asia/Kathmandu|Central Asia Standard Time=Asia/Bishkek|Bangladesh Standard Time=Asia/Dhaka|Omsk Standard Time=Asia/Omsk|Myanmar Standard Time=Asia/Yangon|SE Asia Standard Time=Asia/Bangkok|Altai Standard Time=Asia/Barnaul|W. Mongolia Standard Time=Asia/Hovd|North Asia Standard Time=Asia/Krasnoyarsk|N. Central Asia Standard Time=Asia/Novosibirsk|Tomsk Standard Time=Asia/Tomsk|China Standard Time=Asia/Shanghai|North Asia East Standard Time=Asia/Irkutsk|Singapore Standard Time=Asia/Singapore|W. Australia Standard Time=Australia/Perth|Taipei Standard Time=Asia/Taipei|Ulaanbaatar Standard Time=Asia/Ulaanbaatar|Aus Central W. Standard Time=Australia/Eucla|Transbaikal Standard Time=Asia/Chita|Tokyo Standard Time=Asia/Tokyo|North Korea Standard Time=Asia/Pyongyang|Korea Standard Time=Asia/Seoul|Yakutsk Standard Time=Asia/Yakutsk|Cen. Australia Standard Time=Australia/Adelaide|AUS Central Standard Time=Australia/Darwin|E. Australia Standard Time=Australia/Brisbane|AUS Eastern Standard Time=Australia/Sydney|West Pacific Standard Time=Pacific/Port_Moresby|Tasmania Standard Time=Australia/Hobart|Vladivostok Standard Time=Asia/Vladivostok|Lord Howe Standard Time=Australia/Lord_Howe|Bougainville Standard Time=Pacific/Bougainville|Russia Time Zone 10=Asia/Srednekolymsk|Magadan Standard Time=Asia/Magadan|Norfolk Standard Time=Pacific/Norfolk|Sakhalin Standard Time=Asia/Sakhalin|Central Pacific Standard Time=Pacific/Guadalcanal|Russia Time Zone 11=Asia/Kamchatka|Kamchatka Standard Time=Asia/Kamchatka|New Zealand Standard Time=Pacific/Auckland|UTC+12=Etc/GMT-12|Fiji Standard Time=Pacific/Fiji|Chatham Islands Standard Time=Pacific/Chatham|UTC+13=Etc/GMT-13|Tonga Standard Time=Pacific/Tongatapu|Samoa Standard Time=Pacific/Apia|Line Islands Standard Time=Pacific/Kiritimati|tzone://Microsoft/Utc=Etc/UTC`
  .split('|').map((x) => x.split('=')).map(([k, v]) => [k.toLowerCase(), v]));

/** The zone of this device, asked again each time: people travel. */
export const deviceZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC';

const formats = new Map();
function format(id) {
  let f = formats.get(id);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: id, hourCycle: 'h23', era: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); formats.set(id, f); }
  return f;
}
const known = new Map();
/** Is this a zone name the platform knows? "+01:00" and the like are left out: they are not names. */
export function isZone(id) {
  if (!id || !/^[A-Za-z][\w+\-/]*$/.test(id)) return false;
  if (!known.has(id)) { try { format(id); known.set(id, true); } catch { known.set(id, false); } }
  return known.get(id);
}
function askOffset(id, moment) {
  const p = {};
  for (const { type, value } of format(id).formatToParts(moment)) p[type] = value;
  const year = p.era === 'BC' ? 1 - p.year : +p.year;
  return Date.UTC(year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(moment / 1000) * 1000;
}

/** Wall-clock time to a moment. A time the clocks skip counts with the offset before the change; a time they repeat is the first one. */
function momentOf(offset, wall) {
  const before = offset(wall - DAY), a = wall - before;
  if (offset(a) === before) return a;
  const after = offset(wall + DAY), b = wall - after;
  return offset(b) === after ? b : a;
}

const named = new Map();
function namedZone(id) {
  if (named.has(id)) return named.get(id);
  // Offsets only change a few times a year: remember the changes per year instead of asking for every date.
  const years = new Map();
  const changes = (y) => {
    if (years.has(y)) return years.get(y);
    const from = Date.UTC(y, 0, 1), to = Date.UTC(y + 1, 0, 1), out = [{ at: from, offset: askOffset(id, from) }];
    for (let t = from; t < to; t += 7 * DAY) { // a week apart, because Morocco changes twice within a month
      const next = Math.min(t + 7 * DAY, to - 1), was = out.at(-1).offset, now = askOffset(id, next);
      if (now === was) continue;
      let a = t, b = next;
      while (b - a > 1000) { const m = Math.floor((a + b) / 2000) * 1000; if (m <= a) break; if (askOffset(id, m) === was) a = m; else b = m; }
      out.push({ at: b, offset: now });
    }
    years.set(y, out);
    return out;
  };
  const offset = (t) => changes(new Date(t).getUTCFullYear()).findLast((x) => x.at <= t).offset;
  const zone = { id, named: true, offset, changes, moment: (wall) => momentOf(offset, wall) };
  named.set(id, zone);
  return zone;
}
export const UTC = { id: 'UTC', named: true, offset: () => 0, changes: () => [{ at: -Infinity, offset: 0 }], moment: (wall) => wall };
export const zoneOf = (id) => (['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Z'].includes(id) ? UTC : isZone(id) ? namedZone(id) : null);
export const localZone = () => zoneOf(deviceZone()) || UTC;

/** The usual (IANA) name behind the names programs invent, or null. */
export function zoneName(tzid) {
  const id = String(tzid || '').trim().replace(/^"|"$/g, '');
  if (WINDOWS[id.toLowerCase()]) return WINDOWS[id.toLowerCase()];
  if (isZone(id)) return id;
  const parts = id.split('/').filter(Boolean); // /mozilla.org/20050126_1/Europe/Berlin
  for (const n of [3, 2]) { const tail = parts.slice(-n).join('/'); if (parts.length > n && isZone(tail)) return tail; }
  return null;
}

const offsetValue = (s) => { const m = /^([+-])(\d\d)(\d\d)(\d\d)?$/.exec(String(s || '').trim()); return m ? (m[1] === '-' ? -1 : 1) * ((+m[2] * 60 + +m[3]) * 60 + +(m[4] || 0)) * 1000 : null; };
/** A zone only described in the calendar itself: its VTIMEZONE says when the clocks change. */
function describedZone(tz, id) {
  const changes = [], end = Date.UTC(new Date().getUTCFullYear() + 12, 0, 1);
  for (const b of tz.blocks) {
    const start = parseStamp(first(b, 'DTSTART')?.value), from = offsetValue(first(b, 'TZOFFSETFROM')?.value), to = offsetValue(first(b, 'TZOFFSETTO')?.value);
    if (!start || from === null || to === null) continue;
    const walls = new Set([start.wall]);
    for (const p of every(b, 'RRULE')) { const r = parseRule(p.value); if (r) expand(r, start.wall, { to: end, until: r.until ? r.until.wall + (r.until.utc ? from : 0) : Infinity, from: Math.max(start.wall, Date.UTC(1990, 0, 1)), max: 200 }).forEach((w) => walls.add(w)); }
    for (const p of every(b, 'RDATE')) for (const v of p.value.split(',')) { const s = parseStamp(v); if (s) walls.add(s.wall); }
    for (const w of walls) changes.push({ at: w - from, offset: to, from });
  }
  if (!changes.length) return null;
  changes.sort((a, b) => a.at - b.at);
  const offset = (t) => changes.findLast((c) => c.at <= t)?.offset ?? changes[0].from;
  return { id, offset, moment: (wall) => momentOf(offset, wall) };
}

/** Finds the zone for each TZID of a calendar: by its name when that is known, else by its description. */
export function zonesIn(root) {
  const own = new Map(), made = new Map();
  const walk = (b) => { for (const x of b.blocks) { if (x.name === 'VTIMEZONE') own.set(first(x, 'TZID')?.value.trim(), x); else if (x.name === 'VCALENDAR') walk(x); } };
  walk(root);
  return (tzid) => {
    if (!made.has(tzid)) {
      const tz = own.get(tzid), name = zoneName(tzid) || zoneName(tz && first(tz, 'X-LIC-LOCATION')?.value);
      made.set(tzid, zoneOf(name) || (tz && describedZone(tz, tzid)) || null);
    }
    return made.get(tzid);
  };
}

// --- writing ---------------------------------------------------------------------------------------
const offsetText = (ms) => { const s = Math.abs(ms) / 1000, p = (n) => String(Math.floor(n)).padStart(2, '0'); return `${ms < 0 ? '-' : '+'}${p(s / 3600)}${p((s / 60) % 60)}${s % 60 ? p(s % 60) : ''}`; };
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** The VTIMEZONE for a named zone, good from the year of `moment` on. */
export function describeZone(id, moment) {
  const zone = zoneOf(id) || UTC, year = new Date(moment).getUTCFullYear(), tz = block('VTIMEZONE', [prop('TZID', id)]);
  const observance = (c, before, more = []) => block(c.offset > before ? 'DAYLIGHT' : 'STANDARD', [prop('TZOFFSETFROM', offsetText(before)), prop('TZOFFSETTO', offsetText(c.offset)), prop('DTSTART', timeStamp(c.at + before)), ...more]);
  const of = (y) => { const l = zone.changes(y); return l.slice(1).map((c, i) => ({ ...c, before: l[i].offset, wall: c.at + l[i].offset })); };
  const now = of(year), spot = (c) => { const d = new Date(c.wall), last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); return { m: d.getUTCMonth() + 1, d: DAYS[d.getUTCDay()], n: Math.ceil(d.getUTCDate() / 7), last: d.getUTCDate() + 7 > last, clock: c.wall % DAY, to: c.offset }; };
  if (!now.length && !of(year + 1).length && !of(year + 2).length) {
    const offset = zone.offset(moment);
    tz.blocks.push(block('STANDARD', [prop('TZOFFSETFROM', offsetText(offset)), prop('TZOFFSETTO', offsetText(offset)), prop('DTSTART', '19700101T000000')]));
    return tz;
  }
  // The same two weekdays every year fit one rule each; anything else is written out year by year.
  const later = [1, 2, 3, 4, 5, 6].map((k) => of(year + k).map(spot)), here = now.map(spot);
  const rule = here.map((s, i) => {
    const all = [s, ...later.map((l) => l[i])];
    if (here.length !== 2 || later.some((l) => l.length !== 2) || all.some((x) => x.m !== s.m || x.d !== s.d || x.clock !== s.clock || x.to !== s.to)) return null;
    return all.every((x) => x.last) ? `FREQ=YEARLY;BYMONTH=${s.m};BYDAY=-1${s.d}` : all.every((x) => x.n === s.n) ? `FREQ=YEARLY;BYMONTH=${s.m};BYDAY=${s.n}${s.d}` : null;
  });
  if (rule.length && rule.every(Boolean)) { // start a year earlier, so the first months have an offset too
    of(year - 1).slice(-1).forEach((c) => tz.blocks.push(observance(c, c.before)));
    now.forEach((c, i) => tz.blocks.push(observance(c, c.before, [prop('RRULE', rule[i])])));
  } else for (let y = year - 1; y < year + 12; y++) of(y).forEach((c) => tz.blocks.push(observance(c, c.before)));
  if (!tz.blocks.length || first(tz.blocks[0], 'DTSTART').value > timeStamp(moment)) tz.blocks.unshift(observance({ at: Date.UTC(1970, 0, 1), offset: zone.offset(Date.UTC(year - 1, 0, 1)) }, zone.offset(Date.UTC(year - 1, 0, 1))));
  return tz;
}
export const describeZoneText = (id, moment) => write(describeZone(id, moment));

// --- the device's own days, as the interface counts them ----------------------------------------------
const p2 = (n) => String(n).padStart(2, '0');
/** The date a moment falls on here: "2026-01-05". */
export const localDate = (t) => { const d = new Date(t); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
/** Midnight here on a wall-clock date. */
export const localMidnight = (wall) => { const d = new Date(wall); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime(); };
/** The wall-clock date of a local midnight, tolerant of clocks that skip midnight. */
export const dayWall = (t) => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
export const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
export const addMonths = (t, n) => { const d = new Date(t), day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return d.getTime(); };
export { DAY, HOUR };

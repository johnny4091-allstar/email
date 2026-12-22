// Repeat rules (RFC 5545, RRULE). Everything here is wall-clock time: milliseconds as if the clock showed UTC.
// Time zones are applied afterwards, so "every day at 9" stays at 9 when the clocks change.
const DAY = 864e5, NAMES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'], UNIT = { HOURLY: 36e5, MINUTELY: 6e4, SECONDLY: 1e3 };
const FREQ = ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY', 'MINUTELY', 'SECONDLY'];
const LAST_YEAR = 2200;

const day = (y, m, d) => Date.UTC(y, m, d);
const floorDay = (t) => Math.floor(t / DAY) * DAY;
const weekday = (t) => new Date(t).getUTCDay();
const monthDays = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** "20260105T090000Z" or "20260105" -> { wall, utc, date } or null */
export function parseStamp(s) {
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?$/.exec(String(s).trim());
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
  return { wall: Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), Math.min(59, +(m[6] || 0))), utc: !!m[7], date: m[4] === undefined };
}
const p2 = (n) => String(n).padStart(2, '0');
export const dateStamp = (wall) => { const d = new Date(wall); return `${String(d.getUTCFullYear()).padStart(4, '0')}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}`; };
export const timeStamp = (wall) => { const d = new Date(wall); return `${dateStamp(wall)}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`; };

/** Read a rule. Null when it makes no sense. */
export function parseRule(value) {
  const given = Object.fromEntries(String(value).replace(/^RRULE:/i, '').split(';').map((x) => x.split('=')).filter((x) => x.length === 2).map(([k, v]) => [k.trim().toUpperCase(), v.trim().toUpperCase()]));
  if (!FREQ.includes(given.FREQ)) return null;
  const list = (k, lo, hi) => { const l = (given[k] || '').split(',').filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && Math.abs(n) <= hi && n >= lo); return l.length ? [...new Set(l)] : null; };
  const byday = (given.BYDAY || '').split(',').map((x) => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x.trim())).filter(Boolean).map((m) => ({ n: Number(m[1] || 0), d: NAMES.indexOf(m[2]) }));
  const until = given.UNTIL ? parseStamp(given.UNTIL) : null, count = given.COUNT ? parseInt(given.COUNT, 10) : null;
  if ((given.UNTIL && !until) || (given.COUNT && !(count > 0))) return null;
  return {
    freq: given.FREQ, interval: Math.max(1, parseInt(given.INTERVAL, 10) || 1), count, until, byday: byday.length ? byday : null,
    bymonth: list('BYMONTH', 1, 12), bymonthday: list('BYMONTHDAY', -31, 31), byyearday: list('BYYEARDAY', -366, 366), byweekno: list('BYWEEKNO', -53, 53),
    byhour: list('BYHOUR', 0, 23), byminute: list('BYMINUTE', 0, 59), bysecond: list('BYSECOND', 0, 59), bysetpos: list('BYSETPOS', -366, 366),
    wkst: Math.max(0, NAMES.indexOf(given.WKST || 'MO')),
  };
}

/** Week number and number of weeks in that week's year, for weeks that start on `wkst`. */
function weekOf(t, wkst) {
  const middle = floorDay(t) - ((weekday(t) - wkst + 7) % 7) * DAY + 3 * DAY, y = new Date(middle).getUTCFullYear();
  const startOf = (year) => { const jan4 = day(year, 0, 4); return jan4 - ((weekday(jan4) - wkst + 7) % 7) * DAY; };
  return { no: Math.floor((middle - startOf(y)) / (7 * DAY)) + 1, all: Math.round((startOf(y + 1) - startOf(y)) / (7 * DAY)) };
}

/**
 * The wall-clock times of a rule that starts at `start`, from `from` up to and including `to`, at most `max` of them.
 * `until` is the last allowed wall-clock time, already in the zone of the event.
 */
export function expand(rule, start, { from = start, to, until = Infinity, max = 5000 }) {
  const out = [], s = new Date(start), startDay = floorDay(start), last = Math.min(to, until), { freq, interval } = rule;
  let { byday, bymonth, bymonthday } = rule;
  if (!byday && !bymonthday && !rule.byyearday && !rule.byweekno) {
    if (freq === 'YEARLY') { bymonth ??= [s.getUTCMonth() + 1]; bymonthday = [s.getUTCDate()]; } else if (freq === 'MONTHLY') bymonthday = [s.getUTCDate()]; else if (freq === 'WEEKLY') byday = [{ n: 0, d: s.getUTCDay() }];
  } else if (freq === 'YEARLY' && rule.byweekno && !byday && !bymonthday && !rule.byyearday) byday = [{ n: 0, d: s.getUTCDay() }];

  const nth = (t, d, m, y) => { // is this the n-th such weekday of its month or year?
    if (!d.n || !['MONTHLY', 'YEARLY'].includes(freq)) return true;
    const inYear = freq === 'YEARLY' && !bymonth, first = inYear ? day(y, 0, 1) : day(y, m, 1), end = inYear ? day(y, 11, 31) : day(y, m, monthDays(y, m));
    return d.n > 0 ? Math.floor((t - first) / (7 * DAY)) + 1 === d.n : Math.floor((end - t) / (7 * DAY)) + 1 === -d.n;
  };
  const fits = (t) => {
    const x = new Date(t), y = x.getUTCFullYear(), m = x.getUTCMonth(), d = x.getUTCDate(), w = x.getUTCDay();
    if (bymonth && !bymonth.includes(m + 1)) return false;
    if (bymonthday && !bymonthday.includes(d) && !bymonthday.includes(d - monthDays(y, m) - 1)) return false;
    if (rule.byyearday) { const n = Math.round((t - day(y, 0, 1)) / DAY) + 1, len = Math.round((day(y + 1, 0, 1) - day(y, 0, 1)) / DAY); if (!rule.byyearday.includes(n) && !rule.byyearday.includes(n - len - 1)) return false; }
    if (rule.byweekno) { const k = weekOf(t, rule.wkst); if (!rule.byweekno.includes(k.no) && !rule.byweekno.includes(k.no - k.all - 1)) return false; }
    return !byday || byday.some((b) => b.d === w && nth(t, b, m, y));
  };

  let found = 0;
  /** Take the times of one period, in order. False when there can be no more. */
  const take = (times) => {
    if (rule.bysetpos) times = [...new Set(rule.bysetpos.map((n) => (n > 0 ? times[n - 1] : times[times.length + n])).filter((x) => x !== undefined))].sort((a, b) => a - b);
    for (const t of times) {
      if (t < start) continue;
      if (t > last || (rule.count && found >= rule.count) || out.length >= max) return false;
      found++;
      if (t >= from) out.push(t);
    }
    return true;
  };

  if (UNIT[freq]) { // several times a day: step through them; rare in calendars, so a simple bounded walk will do
    const step = UNIT[freq] * interval, minutes = freq === 'HOURLY' && rule.byminute;
    let t = start;
    if (!rule.count && from > start) t += Math.floor((from - start) / step) * step;
    for (let i = 0; i < 50000 && t <= last; i++, t += step) {
      const x = new Date(t);
      if (!fits(floorDay(t)) || (rule.byhour && !rule.byhour.includes(x.getUTCHours())) || (!minutes && rule.byminute && !rule.byminute.includes(x.getUTCMinutes()))) continue;
      const hour = Math.floor(t / 36e5) * 36e5;
      if (!take(minutes ? [...minutes].sort((a, b) => a - b).map((m) => hour + m * 6e4 + x.getUTCSeconds() * 1e3) : [t])) break;
    }
    return out;
  }

  const sorted = (l) => [...l].sort((a, b) => a - b);
  const clock = sorted(rule.byhour || [s.getUTCHours()]).flatMap((h) => sorted(rule.byminute || [s.getUTCMinutes()]).flatMap((m) => sorted(rule.bysecond || [s.getUTCSeconds()]).map((x) => ((h * 60 + m) * 60 + x) * 1000)));
  const Y = s.getUTCFullYear(), M = s.getUTCMonth(), week0 = startDay - ((weekday(startDay) - rule.wkst + 7) % 7) * DAY;
  /** First day and number of days of period i. */
  const period = (i) => {
    if (freq === 'DAILY') return [startDay + i * interval * DAY, 1];
    if (freq === 'WEEKLY') return [week0 + i * interval * 7 * DAY, 7];
    if (freq === 'MONTHLY') { const y = Y + Math.floor((M + i * interval) / 12), m = (M + i * interval) % 12; return [day(y, m, 1), monthDays(y, m)]; }
    return [day(Y + i * interval, 0, 1), Math.round((day(Y + i * interval + 1, 0, 1) - day(Y + i * interval, 0, 1)) / DAY)];
  };
  let i = 0;
  if (!rule.count && from > start) { // jump close to the window
    const f = new Date(from), months = (f.getUTCFullYear() - Y) * 12 + f.getUTCMonth() - M;
    i = Math.max(0, Math.floor((freq === 'DAILY' ? (from - startDay) / DAY : freq === 'WEEKLY' ? (from - week0) / (7 * DAY) : freq === 'MONTHLY' ? months : months / 12) / interval) - 1);
  }
  for (let empty = 0; empty < 3000; i++) {
    const [begin, days] = period(i);
    if (begin > last || new Date(begin).getUTCFullYear() > LAST_YEAR) break;
    const times = [];
    for (let k = 0; k < days; k++) { const t = begin + k * DAY; if (fits(t)) for (const c of clock) times.push(t + c); }
    empty = times.length ? 0 : empty + 1;
    if (!take(times)) break;
  }
  return out;
}

// --- the few repeats the interface offers ----------------------------------------------------------
/** The rule for a repeat chosen in the interface. It keeps to the end of shorter months, as the interface does. */
export function ruleFor(repeat, wall) {
  const d = new Date(wall), n = d.getUTCDate(), m = d.getUTCMonth() + 1;
  const late = (max) => (n > max ? `;BYMONTHDAY=${Array.from({ length: n - max + 1 }, (_, i) => max + i).join(',')};BYSETPOS=-1` : '');
  if (repeat === 'daily') return 'FREQ=DAILY';
  if (repeat === 'weekdays') return 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
  if (repeat === 'weekly') return `FREQ=WEEKLY;BYDAY=${NAMES[d.getUTCDay()]}`;
  if (repeat === 'monthly') return `FREQ=MONTHLY${late(28) || `;BYMONTHDAY=${n}`}`;
  if (repeat === 'yearly') return m === 2 && n === 29 ? 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=28,29;BYSETPOS=-1' : 'FREQ=YEARLY';
  return null;
}
/** The interface's word a rule could be, to be checked against the days it really gives. */
export function wordFor(rule) {
  if (rule.interval !== 1 || rule.count || rule.until) return null;
  const five = rule.byday?.length === 5 && rule.byday.every((b) => b.d > 0 && b.d < 6);
  return { DAILY: five ? 'weekdays' : 'daily', WEEKLY: five ? 'weekdays' : 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' }[rule.freq] || null;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const and = (l) => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l.at(-1)}`);
/** A rule in words, for repeats the interface has no word for. */
export function describe(rule, wall) {
  const s = new Date(wall), n = rule.interval, unit = { YEARLY: 'year', MONTHLY: 'month', WEEKLY: 'week', DAILY: 'day', HOURLY: 'hour', MINUTELY: 'minute', SECONDLY: 'second' }[rule.freq];
  const place = (k) => ({ 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', 5: 'fifth', '-1': 'last', '-2': 'second to last' }[k]);
  if (rule.freq === 'DAILY' && n === 1 && rule.byday) return describe({ ...rule, freq: 'WEEKLY' }, wall);
  let t = n === 1 ? `Every ${unit}` : n === 2 ? `Every other ${unit}` : `Every ${n} ${unit}s`;
  const days = rule.byday && [...rule.byday].sort((a, b) => ((a.d + 6) % 7) - ((b.d + 6) % 7)), work = days?.length === 5 && days.every((b) => b.d % 6);
  if (rule.freq === 'WEEKLY') t += ` on ${work ? 'weekdays' : and((days || [{ d: s.getUTCDay() }]).map((b) => DAYS[b.d]))}`;
  else if (days?.some((b) => b.n)) t += ` on the ${and(days.filter((b) => place(b.n)).map((b) => `${place(b.n)} ${DAYS[b.d]}`)) || 'chosen days'}`;
  else if (days?.length && rule.bysetpos?.length === 1 && place(rule.bysetpos[0])) t += ` on the ${place(rule.bysetpos[0])} ${work ? 'weekday' : days.length === 1 ? DAYS[days[0].d] : 'of the chosen days'}`;
  else if (days?.length) t += ` on ${work ? 'weekdays' : and(days.map((b) => DAYS[b.d]))}`;
  else if (rule.bymonthday && rule.freq !== 'DAILY') t += rule.bymonthday.length === 1 && rule.bymonthday[0] === -1 ? ' on the last day' : ` on day ${and(rule.bymonthday.map(String))}`;
  else if (rule.freq === 'MONTHLY') t += ` on day ${s.getUTCDate()}`;
  if (rule.freq === 'YEARLY') t += rule.bymonth ? ` in ${and(rule.bymonth.map((m) => MONTHS[m - 1]))}` : rule.byday || rule.bymonthday ? '' : ` on ${s.getUTCDate()} ${MONTHS[s.getUTCMonth()]}`;
  if (rule.until) { const u = new Date(rule.until.wall); t += `, until ${u.getUTCDate()} ${MONTHS[u.getUTCMonth()]} ${u.getUTCFullYear()}`; } else if (rule.count) t += `, ${rule.count} times`;
  return t;
}

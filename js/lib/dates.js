// Date helpers. Everything works in the viewer's own time zone; timestamps are epoch milliseconds.
export const MIN = 60e3, HOUR = 3600e3, DAY = 864e5;

export const startOfDay = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
export const addMonths = (t, n) => {
  const d = new Date(t), day = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d.getTime();
};
export const sameDay = (a, b) => startOfDay(a) === startOfDay(b);
export const dayDiff = (a, b = Date.now()) => Math.round((startOfDay(a) - startOfDay(b)) / DAY);
/** weekStart: 0 Sunday, 1 Monday */
export const startOfWeek = (t = Date.now(), weekStart = 1) => {
  const d = new Date(startOfDay(t));
  d.setDate(d.getDate() - ((d.getDay() - weekStart + 7) % 7));
  return d.getTime();
};
export const startOfMonth = (t = Date.now()) => { const d = new Date(startOfDay(t)); d.setDate(1); return d.getTime(); };
/** Day offset from today plus a clock time: at(-1, 9, 30) is yesterday 09:30. */
export const at = (days, h = 9, m = 0) => { const d = new Date(addDays(startOfDay(), days)); d.setHours(h, m, 0, 0); return d.getTime(); };

const f = (o) => { const x = new Intl.DateTimeFormat(undefined, o); return (t) => x.format(new Date(t)); };
export const fmtTime = f({ hour: 'numeric', minute: '2-digit' });
export const fmtWeekday = f({ weekday: 'short' });
export const fmtWeekdayLong = f({ weekday: 'long' });
export const fmtDay = f({ day: 'numeric', month: 'short' });
export const fmtDayYear = f({ day: 'numeric', month: 'short', year: 'numeric' });
export const fmtDate = f({ weekday: 'short', day: 'numeric', month: 'short' });
export const fmtDateLong = f({ weekday: 'long', day: 'numeric', month: 'long' });
export const fmtMonth = f({ month: 'long', year: 'numeric' });
export const fmtFull = f({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Short stamp for a message row: time today, weekday this week, otherwise the date. */
export const fmtStamp = (t) => {
  const d = dayDiff(t);
  if (d === 0) return fmtTime(t);
  if (d < 0 && d > -7) return fmtWeekday(t);
  return new Date(t).getFullYear() === new Date().getFullYear() ? fmtDay(t) : fmtDayYear(t);
};
/** "Today, 14:00", "Tomorrow, 08:00", "Fri 9 Jan, 08:00" */
export const fmtWhen = (t) => {
  const d = dayDiff(t);
  const day = d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : d === -1 ? 'Yesterday' : new Date(t).getFullYear() === new Date().getFullYear() ? fmtDate(t) : `${fmtWeekday(t)} ${fmtDayYear(t)}`;
  return `${day}, ${fmtTime(t)}`;
};
/** Group heading for a message list. */
export const groupOf = (t, weekStart = 1) => {
  const d = dayDiff(t), week = startOfWeek(Date.now(), weekStart);
  if (d === 0) return 'Today';
  if (d === 1) return 'Tomorrow';
  if (d > 1) return d < 7 ? 'Next 7 days' : 'Later';
  if (d === -1) return 'Yesterday';
  if (t >= week) return 'Earlier this week';
  if (t >= addDays(week, -7)) return 'Last week';
  return fmtMonth(t);
};
/** Values for <input type="date"> and <input type="time">, in local time. */
const p2 = (n) => String(n).padStart(2, '0');
export const toDateInput = (t) => { const d = new Date(t); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
export const toTimeInput = (t) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
export const fromInputs = (date, time = '00:00') => {
  const [y, m, d] = date.split('-').map(Number), [h, i] = (time || '00:00').split(':').map(Number);
  return new Date(y, m - 1, d, h, i).getTime();
};
/** Preset times shared by Snooze and Send later. */
export const laterPresets = () => {
  const now = Date.now(), hour = new Date(now).getHours(), dow = new Date(now).getDay();
  const out = [];
  if (hour < 17) out.push({ id: 'later', label: 'Later today', at: at(0, Math.min(hour + 3, 18)), icon: 'clock' });
  out.push({ id: 'tomorrow', label: 'Tomorrow morning', at: at(1, 8), icon: 'sunrise' });
  if (dow >= 1 && dow <= 4) out.push({ id: 'weekend', label: 'This weekend', at: at(6 - dow, 9), icon: 'sofa' });
  if (dow !== 0) out.push({ id: 'week', label: 'Next week', at: at(8 - dow, 8), icon: 'calendar' }); // on a Sunday that is tomorrow
  return out;
};

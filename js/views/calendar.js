// Calendar: day, week, month and agenda, event details, the event editor, invitations inside mail, reminders.
// All-day events run from the first midnight to the midnight after their last day.
import { html, cx, Icon, IconBtn, Btn, Avatar, ProviderMark, Switch, Segmented, Select, Field, Side, Empty, openMenu, openPopover, openDialog, closeAll, DialogHead, toast, useMedia, PHONE, DRAWER, useState, useEffect, useLayoutEffect, useMemo, useRef } from '../lib/ui.js';
import { state, ui, setUI, useApp, transact, undo, dropUndo, uid, byId, accountOf } from '../store.js';
import { backend } from '../backend.js';
import { ask, reasonOf, delivered } from '../live.js';
import { openCompose } from '../actions.js';
import { knownPeople } from '../select.js';
import { MIN, DAY, startOfDay, addDays, addMonths, sameDay, dayDiff, startOfWeek, startOfMonth, fmtTime, fmtWeekday, fmtWeekdayLong, fmtDay, fmtDate, fmtDateLong, fmtMonth, fmtWhen, toDateInput, toTimeInput, fromInputs } from '../lib/dates.js';

const HOUR_H = 48, LANE = 23, SHORT = 22; // pixels: one hour, one all-day bar, the smallest event
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const many = (k, one, more = `${one}s`) => (k === 1 ? `1 ${one}` : `${k} ${more}`);

// --- words for dates -----------------------------------------------------------------------------
const hour12 = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12;
/** Compact clock time for tight places: 9:30am, 9am or 09:30. */
const clock = (t) => (hour12 ? fmtTime(t).replace(':00', '').replace(/\s/g, '').toLowerCase() : fmtTime(t));
const hourLabel = (h) => (hour12 ? `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}` : `${String(h).padStart(2, '0')}:00`);
const range = (a, b, o) => new Intl.DateTimeFormat(undefined, o).formatRange(a, b);
/** A clock time on a day, given as minutes after midnight. */
const onDay = (day, min) => { const d = new Date(day); d.setHours(0, min, 0, 0); return d.getTime(); };
const minutesOf = (t) => { const d = new Date(t); return d.getHours() * 60 + d.getMinutes(); };
const isoWeek = (t) => {
  const d = new Date(startOfDay(t));
  d.setDate(d.getDate() + 4 - (d.getDay() || 7));
  return Math.ceil((dayDiff(d.getTime(), new Date(d.getFullYear(), 0, 1).getTime()) + 1) / 7);
};
const lastDay = (e) => startOfDay(Math.max(e.start, e.end - 1));
function whenText(o, day = fmtDateLong) {
  const last = lastDay(o);
  if (o.allDay) return sameDay(o.start, last) ? `${day(o.start)}, all day` : `${fmtDate(o.start)} to ${fmtDate(last)}, all day`;
  return sameDay(o.start, last) ? `${day(o.start)}, ${fmtTime(o.start)} to ${fmtTime(o.end)}` : `${fmtDate(o.start)}, ${fmtTime(o.start)} to ${fmtDate(o.end)}, ${fmtTime(o.end)}`;
}

/** The same in two parts, for a details panel: the day, then the hours. */
const whenLines = (o) => (!o.allDay && sameDay(o.start, lastDay(o)) ? html`${fmtDateLong(o.start)}<br />${fmtTime(o.start)} to ${fmtTime(o.end)}` : whenText(o));

// --- questions about events ----------------------------------------------------------------------
const mine = (p) => !!p?.email && state.accounts.some((a) => a.email.toLowerCase() === p.email.toLowerCase());
const invited = (e) => (e.organizer ? !mine(e.organizer) : !!e.response);
const known = (s) => (['yes', 'maybe', 'no'].includes(s) ? s : 'waiting');
/** Robin's answer to an invitation, or null for own events. */
const statusOf = (e) => (invited(e) ? known(e.response || e.guests?.find(mine)?.status) : null);
const STATUS = { yes: { label: 'Yes', icon: 'check' }, maybe: { label: 'Maybe', icon: 'circle-help' }, no: { label: 'No', icon: 'x' }, waiting: { label: 'Not answered', icon: 'clock' } };
/** The account that speaks for a calendar. One on this device has none of its own. */
const speakerOf = (c) => byId('accounts', c?.account) || accountOf(state.settings.defaultAccount);
const canWrite = (c) => !!c && !c.readOnly;
/** The calendar for a new event: one of the account that can be written in, rather one that is shown. */
export function defaultCalendar(account = speakerOf()?.id) {
  const all = state.calendars.filter(canWrite), best = (l) => l.find((c) => c.visible !== false && c.primary) || l.find((c) => c.visible !== false) || l[0];
  return best(all.filter((c) => c.account === account)) || best(all);
}
/** Calendars that can be written in, the accounts' first, then those of this device. */
export const calendarChoices = () => [...state.accounts, null].flatMap((a) => state.calendars.filter((c) => canWrite(c) && (a ? c.account === a.id : !byId('accounts', c.account))).map((c) => ({ v: c.id, label: a ? `${c.name} (${a.email})` : c.name })));
/** An account can come without a calendar. The first event makes one; in the apps there is always the one on this device. */
function firstCalendar(account = state.settings.defaultAccount) {
  if (backend) return null;
  const a = accountOf(account), c = a && { id: uid('cal'), account: a.id, name: a.label || a.email, color: a.color, visible: true };
  if (c) transact(null, (t) => t.add('calendars', c));
  return c && byId('calendars', c.id);
}

const STEPS = { daily: ['d', 1], weekdays: ['d', 1], weekly: ['d', 7], monthly: ['m', 1], yearly: ['m', 12] };
const repeatText = (e) => e.repeatText || (e.changedDay ? 'One day of a repeating event, changed' : {
  daily: 'Every day', weekdays: 'Every weekday', weekly: `Every ${fmtWeekdayLong(e.start)}`,
  monthly: `Every month on day ${new Date(e.start).getDate()}`, yearly: `Every year on ${fmtDay(e.start)}`,
}[e.repeat]);

/** Every event between two times, with repeats worked out and deleted repeats left out. `events` looks at some of them only. */
export function occurrences(from, to, { hidden = false, events = state.events } = {}) {
  const cals = new Map(state.calendars.map((c) => [c.id, c])), out = [];
  for (const e of events) {
    const c = cals.get(e.calendar), base = e.allDay ? startOfDay(e.start) : e.start;
    if (!c || !Number.isFinite(base) || (!hidden && c.visible === false)) continue;
    const span = dayDiff(lastDay(e), e.start), len = Math.max(0, e.end - e.start), step = STEPS[e.repeat], said = statusOf(e);
    const put = (start) => {
      const end = e.allDay ? addDays(start, span + 1) : start + len;
      if (start >= to || (end <= from && !(end === start && start >= from)) || e.skip?.includes(toDateInput(start))) return;
      out.push({ e, c, key: step ? `${e.id}@${toDateInput(start)}` : e.id, start, end, allDay: !!e.allDay, long: !!e.allDay || end - start >= DAY, status: said, gone: said === 'no' || !!e.cancelled });
    };
    if (!step) { put(base); continue; }
    const [unit, n] = step, a = new Date(from), b = new Date(base);
    const gap = unit === 'd' ? dayDiff(from, base) - span : (a.getFullYear() - b.getFullYear()) * 12 + a.getMonth() - b.getMonth() - Math.ceil(span / 28);
    for (let i = Math.max(0, Math.floor(gap / n) - 1); ; i++) {
      const start = unit === 'd' ? addDays(base, i * n) : addMonths(base, i * n);
      if (start >= to) break;
      if (e.repeat !== 'weekdays' || new Date(start).getDay() % 6) put(start);
    }
  }
  return out.sort((x, y) => x.start - y.start || y.end - x.end || (x.e.title < y.e.title ? -1 : 1));
}
const onThe = (day) => occurrences(day, addDays(day, 1));
/** Own timed events that overlap a time. */
const clashes = (start, end, except) => (end > start ? occurrences(start, end, { hidden: true }).filter((o) => !o.allDay && !o.gone && o.end > o.start && !except(o.e)) : []);
const clashText = (list) => `Clashes with ${list.slice(0, 2).map((o) => `${o.e.title || 'an event'}, ${clock(o.start)} to ${clock(o.end)}`).join(' and ')}${list.length > 2 ? ` and ${list.length - 2} more` : ''}`;
const Free = ({ list }) => html`<p class=${cx('free', list.length ? 'busy' : 'ok')}><${Icon} n=${list.length ? 'triangle-alert' : 'check'} size=${16} /><span>${list.length ? clashText(list) : 'You are free at this time'}</span></p>`;

// --- people in a meeting ---------------------------------------------------------------------------
const othersOf = (e) => (e?.guests || []).filter((g) => g.email && !mine(g) && g.email !== e.organizer?.email);
/** Guests who can be told about a change: only the organiser writes to them. */
const guestsOf = (e) => (e && !invited(e) ? othersOf(e) : []);
const nameOf = (p) => p?.name || p?.email || 'The organiser';
const namesOf = (l) => (l.length > 2 ? `${nameOf(l[0])} and ${l.length - 1} others` : l.map(nameOf).join(' and '));
/** Wait for something and say so when it takes a while. */
async function slowly(text, job) {
  let done = () => {};
  const slow = setTimeout(() => { done = toast(text, { ms: 60000, hold: true }); }, 300);
  try { return await job; } finally { clearTimeout(slow); done(); }
}
const LETTERS = {
  new: { title: 'Send the invitation?', text: (who) => `${who} will get an email with the invitation.`, ok: 'Send', no: 'Do not send' },
  change: { title: 'Tell the guests?', text: (who) => `${who} will get an email with the change.`, ok: 'Tell them', no: 'Do not tell' },
  again: { title: 'Send the invitation again?', text: (who) => `${who} will get an email with the meeting as it is now.`, ok: 'Send', no: 'Cancel' },
  cancel: { title: 'Tell the guests?', text: (who) => `${who} will get an email that this is cancelled.`, ok: 'Tell them', no: 'Do not tell' },
};
/**
 * The app writes to the guests only when it is told to. `letters`: { event, kind } for the engine; `entry` is what Undo would take back.
 * A letter cannot be taken back, so Undo goes with it. The engine holds a cancellation for half a minute: until then Undo works.
 */
function askGuests(why, people, letters, entry) {
  if (!backend || !people.length) return;
  const undoable = letters.every((l) => l.kind === 'cancel');
  openDialog((close) => html`<${TellGuests} why=${why} people=${people} final=${!undoable} close=${close} onSend=${async (comment) => {
    if (!undoable) dropUndo(entry);
    await delivered();
    const sent = [];
    for (const l of letters) { const r = await slowly('Writing to the guests', ask('notifyGuests', { ...l, comment })); if (!r) return; sent.push(r.state); }
    if (undoable) { entry.dismiss?.(); toast(`${namesOf(people)} will be told in half a minute`, { action: 'Undo', onAction: () => undo(entry), ms: 12000 }); setTimeout(() => dropUndo(entry), 25000); } else toast(sent.every((x) => x === 'sent') ? `Email to ${namesOf(people)} sent` : `The email to ${namesOf(people)} goes out as soon as possible`, { icon: 'send' });
  }} />`, { label: LETTERS[why].title, width: 440, cls: 'cal-edit' });
}
function TellGuests({ why, people, final, close, onSend }) {
  const [note, setNote] = useState(''), w = LETTERS[why];
  return html`<${DialogHead} title=${w.title} onClose=${() => close()} />
  <form onSubmit=${(e) => { e.preventDefault(); close(); onSend(note.trim()); }}>
    <div class="dbody"><p>${w.text(namesOf(people))}${final && ' It cannot be taken back.'}</p>
      <${Field} label="Note (optional)" for="tell-note"><textarea id="tell-note" rows="2" maxlength="2000" value=${note} onInput=${(e) => setNote(e.target.value)}></textarea><//></div>
    <footer class="dfoot"><${Btn} onClick=${() => close()}>${w.no}<//><${Btn} kind="solid" type="submit" data-autofocus>${w.ok}<//></footer>
  </form>`;
}

// --- changes -------------------------------------------------------------------------------------
/** Why an event cannot be moved or changed, in a sentence, or ''. */
const stuck = (e) => {
  const c = byId('calendars', e.calendar);
  return !canWrite(c) ? `${c?.name || 'This calendar'} can only be read` : e.cancelled ? 'The organiser cancelled this meeting' : backend && invited(e) ? `Only ${nameOf(e.organizer)} can move this meeting` : '';
};
/** Deleted repeats after the first day of a series moves from one date to another: the same week, month or year stays deleted. */
export function moveSkips(skip, repeat, from, to) {
  if (!skip?.length || !STEPS[repeat]) return null;
  const [unit, n] = STEPS[repeat], days = dayDiff(to, from);
  if (unit === 'd') return skip.map((x) => toDateInput(addDays(fromInputs(x), days % n))); // every day: the date itself stays deleted
  const months = (a, b) => { const x = new Date(a), y = new Date(b); return (x.getFullYear() - y.getFullYear()) * 12 + x.getMonth() - y.getMonth(); };
  const later = Math.abs(days) < 28 * n ? 0 : Math.trunc(months(to, from) / n) * n;
  return skip.map((x) => toDateInput(addMonths(to, months(fromInputs(x), from) - later)));
}
/** Move or resize what is on screen. A repeating event moves as a whole. */
function reschedule(o, start, end) {
  const e = o.e, no = stuck(e);
  if (start === o.start && end === o.end) return;
  if (no) { toast(no); return; }
  const tell = (entry) => askGuests('change', guestsOf(e), [{ event: e.id, kind: 'request' }], entry);
  const said = start === o.start ? `${e.title || 'Event'} now ends at ${fmtTime(end)}` : `Moved to ${o.allDay ? fmtDate(start) : fmtWhen(start).replace(/^(Today|Tomorrow|Yesterday)/, (w) => w.toLowerCase())}`;
  if (!STEPS[e.repeat]) { tell(transact(said, (t) => t.set('events', e.id, { start, end }))); return; }
  const everyDay = ['daily', 'weekdays'].includes(e.repeat), shift = everyDay ? 0 : dayDiff(start, o.start), len = end - start;
  if (!shift && minutesOf(start) === minutesOf(o.start) && len === o.end - o.start) { toast(`${repeatText(e)}, so it cannot move to another day`); return; }
  const first = o.allDay ? addDays(startOfDay(e.start), shift) : onDay(addDays(startOfDay(e.start), shift), minutesOf(start));
  tell(transact(start === o.start ? `Every repeat now ends at ${fmtTime(end)}` : `Every repeat moved to ${shift ? `${fmtWeekdayLong(start)}${o.allDay ? '' : ', '}` : ''}${o.allDay ? '' : fmtTime(start)}`, (t) => t.set('events', e.id, {
    start: first, end: o.allDay ? addDays(first, dayDiff(end, start)) : first + len, ...(e.skip?.length && { skip: moveSkips(e.skip, e.repeat, e.start, first) }),
  })));
}
const shiftDays = (o, n) => n && reschedule(o, addDays(o.start, n), o.allDay ? addDays(o.end, n) : addDays(o.start, n) + (o.end - o.start));

function removeEvent(e, start, anchor) {
  const cal = byId('calendars', e.calendar), people = guestsOf(e);
  if (!canWrite(cal)) { toast(stuck(e)); return; }
  const gone = (label, items, whole = e) => askGuests('cancel', people, [{ event: whole, kind: 'cancel' }], transact(label, (t) => items.forEach((x) => t.remove('events', x.id))));
  // A series is one event, or one for each day where the repeat is a special one. Changed days are always events of their own.
  const id = STEPS[e.repeat] ? e.id : e.series;
  if (!id) { gone('Event deleted', [e]); return; }
  const day = e.series ? () => gone('One repeat deleted', [e]) : () => askGuests('cancel', people, [{ event: e.id, kind: 'request' }], transact('One repeat deleted', (t) => t.set('events', e.id, { skip: [...(e.skip || []), toDateInput(start)] })));
  openMenu(anchor, [
    { heading: 'This event repeats' },
    { label: `Delete ${fmtDate(start)} only`, onClick: day },
    { label: 'Delete all repeats', danger: true, onClick: () => gone('All repeats deleted', state.events.filter((x) => x.id === id || x.series === id), { ...(byId('events', id) || e), id }) },
  ], { label: 'Delete event' });
}

function withAnswer(guests = [], status, email) {
  const i = guests.findIndex((g) => g.email?.toLowerCase() === email.toLowerCase()), k = i < 0 ? guests.findIndex(mine) : i;
  return k < 0 ? [...guests, { name: accountOf(state.accounts.find((a) => a.email === email)?.id).name, email, status }] : guests.with(k, { ...guests[k], status });
}
/** Answer an invitation from its message or from the calendar; both sides stay in step. */
export function answer(status, { event, message, comment }) {
  if (backend) return sendAnswer(status, { event, message, comment });
  const inv = message?.invite, key = event?.uid || inv?.uid;
  const e = event || (key && state.events.find((x) => x.uid === key));
  const cal = e ? byId('calendars', e.calendar) : defaultCalendar(message?.account) || firstCalendar(message?.account);
  if (!cal) return;
  const email = accountOf(message?.account || cal.account).email;
  const label = { yes: `Accepted. It is in your ${cal.name} calendar`, maybe: `Answered maybe. It is in your ${cal.name} calendar`, no: 'Declined. It stays in the calendar, crossed out' }[status];
  transact(label, (t) => {
    const facts = inv && { title: inv.title, start: inv.start, end: inv.end, allDay: !!inv.allDay, location: inv.location || '', online: !!inv.online, notes: inv.notes || '', repeat: inv.repeat || null };
    // `asked` keeps what the invitation said, so a newer one brings the organiser's changes and leaves your own alone.
    const asked = facts && { ...facts, date: message.date || 0 }, news = facts && e?.asked && asked.date >= e.asked.date && Object.fromEntries(Object.entries(facts).filter(([k, v]) => v !== e.asked[k]));
    if (e) t.set('events', e.id, { ...news, ...((news || (facts && !e.asked)) && { asked }), response: status, guests: withAnswer(e.guests?.length ? e.guests : inv?.guests, status, email) });
    else t.add('events', { id: uid('e'), uid: key, calendar: cal.id, ...facts, asked, organizer: inv.organizer || message.from, guests: withAnswer(inv.guests, status, email), response: status, reminder: facts.allDay ? null : 10 });
    if (status !== 'no' && cal.visible === false) t.set('calendars', cal.id, { visible: true }); // it says "it is in your calendar", so show it
    state.messages.filter((m) => m.invite && (m.id === message?.id || (key && m.invite.uid === key))).forEach((m) => t.set('messages', m.id, { invite: { ...m.invite, guests: withAnswer(m.invite.guests, status, email) } }));
  });
}
/**
 * In the apps the engine writes to the organiser and puts the meeting into the calendar, with everything the invitation says.
 * What is known here shows at once. A letter cannot be taken back, so there is no Undo: another answer replaces the first.
 */
async function sendAnswer(status, { event, message, comment = '' }) {
  const key = event?.uid || message?.invite?.uid, e = event || (key && state.events.find((x) => x.uid === key));
  const email = accountOf(message?.account || byId('calendars', e?.calendar)?.account).email, host = nameOf(event?.organizer || message?.invite?.organizer || message?.from);
  const entry = transact('Answer', (t) => {
    // A meeting shown day by day is answered as a whole from its message, and one day at a time from the calendar.
    for (const x of event ? [event] : key ? state.events.filter((y) => y.uid === key) : []) t.set('events', x.id, { response: status, guests: withAnswer(x.guests, status, email) });
    if (!event || !event.series) for (const m of state.messages.filter((x) => x.invite && (x.id === message?.id || (key && x.invite.uid === key)))) t.set('messages', m.id, { invite: { ...m.invite, guests: withAnswer(m.invite.guests, status, email) } });
  }, { quiet: true });
  dropUndo(entry);
  await delivered();
  try {
    const r = await slowly('Sending your answer', backend.call('invite', { ...(message ? { message: message.id } : { event: event.id }), response: status, comment }));
    toast(`${{ yes: 'Accepted', maybe: 'Answered maybe', no: 'Declined' }[status]}. ${r.state === 'sent' ? `${host} has been told` : `${host} will be told as soon as possible`}`, { icon: 'check' });
    return true;
  } catch (error) {
    transact(null, (t) => entry?.ops.forEach((o) => t.set(o.c, o.id, o.old)));
    toast(reasonOf(error), { icon: 'triangle-alert', ms: 9000 });
  }
}
const Answers = ({ value, onAnswer, again }) => html`<div class="answers" role="group" aria-label="Your answer">${['yes', 'maybe', 'no'].map((s) => html`<button type="button" key=${s} class=${value === s ? 'on' : ''} aria-pressed=${String(value === s)} onClick=${() => (value !== s || again) && onAnswer(s)}><${Icon} n=${STATUS[s].icon} size=${16} />${STATUS[s].label}</button>`)}</div>`;

function showCalendar(date, mode) {
  if (location.hash.slice(1) !== 'calendar') location.hash = 'calendar';
  setUI({ view: 'calendar', calDate: date, drawer: false, ...(mode && { calMode: mode }) });
}

// --- event details -------------------------------------------------------------------------------
const fixed = (r) => ({ getBoundingClientRect: () => r });
/** A place for a popover beside something, or under it when there is no room. */
function beside(el, width) {
  const r = el.getBoundingClientRect();
  const x = r.right + 8 + width <= innerWidth - 8 ? r.right + 8 : r.left - 8 - width >= 8 ? r.left - 8 - width : null;
  return x === null ? fixed(r) : fixed({ left: x, right: x, top: -1e4, bottom: clamp(r.top, 64, innerHeight) - 4, width: 0, height: 0 });
}
let showing = null; // the event whose details are open
function showEvent(e, start, el) {
  showing = e.id;
  setUI({ eventId: e.id, eventAt: start });
  const opts = { label: e.title || 'Event', cls: 'cal-pop', onClose: () => { showing = null; setUI({ eventId: null, eventAt: null }); } };
  const view = (close) => html`<${EventInfo} id=${e.id} start=${start} close=${close} />`;
  if (el && !matchMedia(PHONE).matches) openPopover(beside(el, 340), view, { ...opts, width: 340 });
  else openDialog(view, { ...opts, width: 440 });
}
/** Show one event from anywhere in the app. `start` picks a repeat, `anchor` puts the details beside something. */
export function openEvent(id, { start, anchor } = {}) {
  const e = byId('events', id);
  if (!e) { toast('That event is no longer in the calendar'); return; }
  const next = STEPS[e.repeat] ? occurrences(startOfDay(), addDays(Date.now(), 400), { hidden: true, events: [e] }).find((o) => o.end > Date.now()) : null;
  showEvent(e, start ?? next?.start ?? e.start, anchor);
}
/** A reminder or another view asked for an event with ui.eventId; ui.calDate is the day it was asked for. */
function openAsked() {
  const id = ui.eventId, at = ui.calDate, e = byId('events', id);
  closeAll();
  setUI({ eventId: id });
  if (!e) setUI({ eventId: null });
  openEvent(id, { start: e && STEPS[e.repeat] ? occurrences(startOfDay(at), addDays(startOfDay(at), 1), { hidden: true, events: [e] })[0]?.start : undefined });
}

/** Where a meeting takes place online: { url, host }. The address comes from a stranger, so its host is shown beside the button. */
export function joinOf(e) {
  const text = e.link || /https?:\/\/[^\s<>"'),;]+/i.exec(e.location || '')?.[0].replace(/[.!?:]+$/, '');
  try { const u = new URL(text); return ['https:', 'http:'].includes(u.protocol) ? { url: u.href, host: u.hostname.replace(/^www\./, '') } : null; } catch { return null; }
}
const Join = ({ e }) => {
  const at = backend && joinOf(e);
  if (!e.online && !at) return null;
  return html`<div class="mid"><${Icon} n="video" size=${16} /><p>Online meeting${at && html`<small>${at.host}</small>`}</p>${(at || !backend) && html`<${Btn} small onClick=${() => { if (at) window.open(at.url, '_blank', 'noopener'); else toast('Calls are not part of this preview'); }}>Join<//>`}</div>`;
};
/** The place in words. A meeting link has its own line. */
const placeOf = (e) => (backend && joinOf(e)?.url && /^\s*https?:\S+\s*$/i.test(e.location || '') ? '' : e.location);

function EventInfo({ id, start, close }) {
  useApp();
  const e = byId('events', id), foot = useRef();
  useEffect(() => { if (!e) close(); }, [!e]);
  if (!e) return null;
  const c = byId('calendars', e.calendar), own = byId('accounts', c?.account), acc = speakerOf(c), status = e.cancelled ? null : statusOf(e), writable = canWrite(c);
  const at = STEPS[e.repeat] ? start : e.start, o = { allDay: e.allDay, start: at, end: e.allDay ? addDays(at, dayDiff(lastDay(e), e.start) + 1) : at + (e.end - e.start) };
  const host = e.organizer, guests = (e.guests || []).filter((g) => g.email !== host?.email);
  const others = [...(host && !mine(host) ? [host] : []), ...guests.filter((g) => !mine(g))], told = guestsOf(e);
  const write = () => openCompose({ account: acc.id, to: others.map((p) => ({ name: p.name, email: p.email })), subject: e.title || '' });
  const below = (ev) => fixed(ev.currentTarget.getBoundingClientRect()); // the menu stays where the button was
  const guest = (p, s) => html`<li key=${p.email}><${Avatar} person=${p} size=${24} /><span class="clip" title=${p.email}>${mine(p) ? 'You' : p.name || p.email}</span><small class=${s ? `is-${s}` : ''}>${s ? STATUS[s].label : 'Organiser'}</small></li>`;
  return html`<div class="info" style=${{ '--c': c?.color }}>
    <header><i class="sw"></i><h2 class=${status === 'no' || e.cancelled ? 'gone' : ''}>${e.title || '(No title)'}</h2><${IconBtn} n="x" label="Close" onClick=${() => close()} /></header>
    <div class="facts">
      ${e.cancelled && html`<div class="off"><${Icon} n="ban" size=${16} /><p>${nameOf(host)} cancelled this meeting</p></div>`}
      <div><${Icon} n="clock" size=${16} /><p>${whenLines(o)}${repeatText(e) && html`<small>${repeatText(e)}</small>`}</p></div>
      ${placeOf(e) && html`<div><${Icon} n="map-pin" size=${16} /><p>${e.location}</p></div>`}
      <${Join} e=${e} />
      ${(host || guests.length > 0) && html`<div><${Icon} n="users" size=${16} /><ul class="guests scroll-y">${host && guest(host)}${guests.map((g) => guest(g, known(mine(g) && status ? status : g.status)))}</ul></div>`}
      ${e.notes && html`<div><${Icon} n="align-left" size=${16} /><p class="notes scroll-y">${e.notes}</p></div>`}
      ${e.reminder != null && html`<div><${Icon} n="bell" size=${16} /><p>${remindLabel(e.reminder)}</p></div>`}
      <div class="mid"><${Icon} n="calendar" size=${16} /><p class="cal-name">${own && html`<${ProviderMark} account=${own} size=${18} />`}<span class="clip">${own ? `${c.name}, ${own.email}` : c?.name}</span>${!writable && html`<small>Can only be read</small>`}</p></div>
    </div>
    ${status && writable && html`<div class="ask"><b>${status === 'waiting' ? 'Will you go?' : 'Your answer'}</b><${Answers} value=${status} onAnswer=${(s) => answer(s, { event: e })} /></div>`}
    ${(writable || others.length > 0) && html`<footer ref=${foot}>
      ${writable && !e.cancelled && html`<${Btn} small icon="pencil" onClick=${(ev) => { const r = below(ev); close(); changeEvent(e, at, r); }}>Edit<//>`}
      ${others.length > 0 && html`<${Btn} small icon="mail" onClick=${(ev) => {
        const r = below(ev);
        close();
        if (!backend || !told.length) write(); else openMenu(r, [{ label: 'Write to the guests', icon: 'square-pen', onClick: write }, { label: 'Send the invitation again', icon: 'send', onClick: () => askGuests('again', told, [{ event: e.id, kind: 'request' }]) }], { label: 'Email guests' });
      }}>Email guests<//>`}
      ${writable && html`<${Btn} small kind="quiet" cls="del" icon="trash-2" onClick=${(ev) => { const r = below(ev); close(); removeEvent(e, at, r); }}>Delete<//>`}
    </footer>`}
  </div>`;
}

// --- writing events ------------------------------------------------------------------------------
const REMIND = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
const remindLabel = (m) => {
  if (m == null || m === '') return 'No reminder';
  m = Number(m);
  if (!m) return 'Reminder at the start';
  return `${m % 10080 === 0 ? many(m / 10080, 'week') : m % 1440 === 0 ? many(m / 1440, 'day') : m % 60 === 0 ? many(m / 60, 'hour') : many(m, 'minute')} before`;
};
const nextSlot = () => Math.ceil(Date.now() / (30 * MIN)) * 30 * MIN;
/** Start time for a new event with no time given: soon when today is on screen, else early on the shown day. */
function suggestedStart() {
  if (ui.view !== 'calendar' || sameDay(ui.calDate, Date.now())) return nextSlot();
  return onDay(startOfDay(ui.calDate), (Number(state.settings.dayStart) + 1) * 60);
}
const toDraft = (e) => ({
  id: e.id, title: e.title || '', allDay: !!e.allDay, sd: toDateInput(e.start), st: e.allDay ? '09:00' : toTimeInput(e.start), ed: toDateInput(e.allDay ? lastDay(e) : e.end), et: e.allDay ? '10:00' : toTimeInput(e.end),
  repeat: STEPS[e.repeat] ? e.repeat : '', calendar: e.calendar, location: e.location || '', online: !!e.online, guests: e.guests || [], typing: '', reminder: e.reminder == null ? '' : String(e.reminder), notes: e.notes || '',
});
const timesOf = (d) => (!d.sd || !d.ed || (!d.allDay && (!d.st || !d.et)) ? null : d.allDay ? { start: fromInputs(d.sd), end: addDays(fromInputs(d.ed), 1) } : { start: fromInputs(d.sd, d.st), end: fromInputs(d.ed, d.et) });

/** `first` is how the form looked before anything was typed. */
function openDraft(draft, first = JSON.stringify(draft)) {
  // Closing by accident keeps the text: the toast brings the editor back.
  const box = { draft, saved: false, first };
  openDialog((close) => html`<${Editor} box=${box} close=${close} />`, {
    label: draft.id ? 'Edit event' : 'New event', width: 620, cls: 'cal-edit',
    onClose: () => { if (!box.saved && JSON.stringify(box.draft) !== box.first) toast(draft.id ? 'Changes not saved' : 'Event not saved', { action: 'Keep editing', onAction: () => { openDraft(box.draft, first); } }); },
  });
}
/** `day` is the start of the one repeat that is meant. */
const editEvent = (e, day) => openDraft({ ...toDraft(day == null ? e : { ...e, repeat: null, start: day, end: e.allDay ? addDays(day, dayDiff(lastDay(e), e.start) + 1) : day + (e.end - e.start) }), day });
function changeEvent(e, start, anchor) {
  if (!backend || !STEPS[e.repeat] || invited(e)) { editEvent(e); return; }
  openMenu(anchor, [{ heading: 'This event repeats' }, { label: `Change ${fmtDate(start)} only`, onClick: () => editEvent(e, start) }, { label: 'Change all repeats', onClick: () => editEvent(e) }], { label: 'Edit event' });
}
/** Calendars that make a meeting link by themselves. */
const makesLinks = (c) => !backend || ['gmail', 'outlook', 'microsoft365'].includes(byId('accounts', c?.account)?.provider);
/** Editor for a new event. partial: { title, start, end, allDay, guests, notes, location, online, calendar }. `typed` means the person wrote some of it. */
export function openEventEditor(partial = {}, typed = false) {
  const cal = [byId('calendars', partial.calendar)].find(canWrite) || defaultCalendar(partial.account || undefined) || firstCalendar(partial.account || undefined);
  if (!cal) { toast('There is no calendar you can write in'); return; }
  const start = partial.start || suggestedStart();
  openDraft(toDraft({
    title: '', location: '', notes: '', reminder: partial.allDay ? null : 10, ...partial, id: undefined, calendar: cal.id, start, end: partial.end > start ? partial.end : start + 30 * MIN,
    guests: (partial.guests || []).filter((g) => g?.email && !mine(g)).map((g) => ({ name: g.name || '', email: g.email, status: 'waiting' })),
  }), typed ? '' : undefined);
}

function Editor({ box, close }) {
  const { state } = useApp();
  const [d, setD] = useState(box.draft), [tried, setTried] = useState(false), form = useRef(), guest = useRef(), length = useRef(null), reminder = useRef(!d.id && d.allDay && !d.reminder ? 'off' : null); // 'off': left out because of the whole day, 'chosen': picked here
  const put = (patch) => setD((x) => (box.draft = { ...x, ...patch }));
  const was = d.id && byId('events', d.id), t = timesOf(d), cal = byId('calendars', d.calendar) || defaultCalendar();
  // One day of a series that is changed becomes an event of its own, and the series leaves that day out. Where a repeat is shown day by day, the days are events already.
  const one = d.day != null || !!was?.series, theirs = !!backend && !!was && invited(was);
  // The length survives while a date or time is half typed, when the field counts as empty. It is null when the end lies before the start.
  if (t) { const len = d.allDay ? dayDiff(t.end, t.start) - 1 : t.end - t.start; length.current = len >= 0 ? len : null; }
  const moveStart = (patch) => { // the end follows the start
    const next = { ...d, ...patch }, b = timesOf({ ...next, ed: next.sd, et: next.st }), len = length.current;
    if (b && len !== null) { const end = d.allDay ? addDays(b.start, len) : b.start + len; Object.assign(patch, { ed: toDateInput(end), ...(!d.allDay && { et: toTimeInput(end) }) }); }
    put(patch);
  };
  const setAllDay = (allDay) => {
    const patch = { allDay };
    // Ten minutes before midnight helps nobody. The usual reminder goes while the event lasts all day, unless it was chosen here.
    if (reminder.current !== 'chosen' && d.reminder === (allDay ? '10' : '') && (allDay || reminder.current === 'off')) { patch.reminder = allDay ? '' : '10'; reminder.current = allDay ? 'off' : null; }
    // An end at midnight belongs to the day before.
    if (allDay && d.et === '00:00' && d.ed > d.sd) patch.ed = toDateInput(addDays(fromInputs(d.ed), -1));
    if (!allDay && d.sd && d.ed === d.sd && d.et < d.st) patch.ed = toDateInput(addDays(fromInputs(d.ed), 1));
    put(patch);
  };
  const bad = {
    title: !d.title.trim() && 'Give the event a title',
    start: !(d.sd && (d.allDay || d.st)) && 'Choose when it starts',
    end: !(d.ed && (d.allDay || d.et)) ? 'Choose when it ends' : t && (d.allDay ? t.end <= t.start : t.end < t.start) && 'It ends before it starts',
  };
  const err = (k) => (tried || (k === 'end' && t)) && bad[k];
  const save = (ev) => {
    ev.preventDefault();
    setTried(true);
    const first = ['title', 'start', 'end'].find((k) => bad[k]);
    if (first) { form.current.querySelector(`[data-f="${first}"]`)?.focus(); return; }
    const typed = theirs ? [] : guest.current();
    if (!typed) return;
    const guests = [...d.guests, ...typed], facts = { title: d.title.trim(), ...t, allDay: d.allDay, repeat: d.repeat || null, calendar: cal.id, location: d.location.trim(), online: d.online, guests, reminder: d.reminder === '' ? null : Number(d.reminder), notes: d.notes.trim() };
    const acc = speakerOf(cal);
    if (theirs) { // the rest is the organiser's
      box.saved = true;
      transact('Event saved', (x) => { x.set('events', was.id, { reminder: facts.reminder, ...(!one && { calendar: facts.calendar }) }); if (cal.visible === false) x.set('calendars', cal.id, { visible: true }); });
      close();
      return;
    }
    if (was?.series) { delete facts.repeat; delete facts.calendar; }
    if (!was?.organizer) facts.organizer = guests.length ? { name: acc.name, email: acc.email } : null;
    if (was?.skip?.length) facts.skip = d.repeat && d.repeat !== was.repeat ? was.skip : moveSkips(was.skip, d.repeat, was.start, t.start);
    if (d.day != null) { delete facts.skip; Object.assign(facts, { repeat: null, organizer: was.organizer || facts.organizer || null, guests: guests.map((g) => ({ ...g, status: 'waiting' })) }); }
    box.saved = true;
    const id = was && d.day == null ? was.id : uid('e'), before = was ? guestsOf(was) : [], news = !was || ['title', 'start', 'end', 'allDay', 'repeat', 'location', 'online', 'notes'].some((k) => k in facts && (facts[k] || null) !== (was[k] || null)) || JSON.stringify(facts.guests.map((g) => g.email)) !== JSON.stringify((was.guests || []).map((g) => g.email));
    const entry = transact(was ? (d.repeat && was.repeat ? 'All repeats saved' : 'Event saved') : 'Event added', (x) => {
      if (id === was?.id) x.set('events', id, facts); else x.add('events', { id, response: null, ...facts });
      if (d.day != null) x.set('events', was.id, { skip: [...(was.skip || []), toDateInput(d.day)] });
      if (cal.visible === false) x.set('calendars', cal.id, { visible: true });
    });
    const people = [...new Map([...before, ...othersOf(facts)].map((g) => [g.email.toLowerCase(), g])).values()];
    if (news) askGuests(before.length ? 'change' : 'new', people, [...(d.day != null && before.length ? [{ event: was.id, kind: 'request' }] : []), ...(d.day == null || othersOf(facts).length ? [{ event: id, kind: 'request' }] : [])], entry);
    if (ui.view === 'calendar' && !(STEPS[was?.repeat] && d.repeat)) setUI({ calDate: t.start });
    close();
  };
  const reminders = ['', ...REMIND.map(String)], lists = calendarChoices();
  if (!reminders.includes(d.reminder)) reminders.push(d.reminder);
  const says = t || { start: Date.now() }, where = !was?.series && html`<${Field} label="Calendar" for="ev-cal"><${Select} id="ev-cal" value=${cal.id} options=${lists} onChange=${(v) => put({ calendar: v })} /><//>`;
  return html`<${DialogHead} title=${was ? 'Edit event' : 'New event'} onClose=${() => close()} />
  <form ref=${form} onSubmit=${save} novalidate>
    <div class="dbody">
      ${was && (one || STEPS[was.repeat]) && !theirs && html`<p class="series"><${Icon} n="repeat" size=${16} /><span>This event repeats. Changes apply to ${one ? `${fmtDate(d.day ?? was.start)} only` : `every repeat, from the first on ${fmtDate(was.start)}`}.</span></p>`}
      ${theirs && html`<p class="series"><${Icon} n="users" size=${16} /><span>${nameOf(was.organizer)} organises this meeting. You can choose your own reminder${one ? '' : ' and calendar'}.</span></p>`}
      ${!theirs && html`<div class="own">
      <${Field} label="Title" for="ev-title"><input id="ev-title" type="text" data-f="title" data-autofocus autocomplete="off" value=${d.title} aria-invalid=${err('title') ? 'true' : undefined} onInput=${(e) => put({ title: e.target.value })} />${err('title') && html`<small class="err" role="alert">${bad.title}</small>`}<//>
      <div class="when">
        <${Field} label="Starts" for="ev-sd"><div class="dt"><input id="ev-sd" type="date" data-f="start" value=${d.sd} onInput=${(e) => moveStart({ sd: e.target.value })} />${!d.allDay && html`<input type="time" aria-label="Start time" value=${d.st} onInput=${(e) => moveStart({ st: e.target.value })} />`}</div>${err('start') && html`<small class="err" role="alert">${bad.start}</small>`}<//>
        <${Field} label="Ends" for="ev-ed"><div class="dt"><input id="ev-ed" type="date" data-f="end" value=${d.ed} min=${d.sd} aria-invalid=${err('end') ? 'true' : undefined} onInput=${(e) => put({ ed: e.target.value })} />${!d.allDay && html`<input type="time" aria-label="End time" value=${d.et} aria-invalid=${err('end') ? 'true' : undefined} onInput=${(e) => put({ et: e.target.value })} />`}</div>${err('end') && html`<small class="err" role="alert">${bad.end}</small>`}<//>
      </div>
      <div class="ev-line"><label class="sw-row"><${Switch} on=${d.allDay} label="All day" onChange=${setAllDay} /><span aria-hidden="true">All day</span></label>
        ${t && !d.allDay && !bad.end && html`<${Free} list=${clashes(t.start, t.end, (e) => e.id === d.id)} />`}</div></div>`}
      <div class="pair">
        ${!one && !theirs && html`<${Field} label="Repeat" for="ev-rep"><${Select} id="ev-rep" value=${d.repeat} onChange=${(v) => put({ repeat: v })} options=${[{ v: '', label: 'Does not repeat' }, ...Object.keys(STEPS).map((v) => ({ v, label: repeatText({ start: says.start, repeat: v }) }))]} /><//>`}
        <${Field} label="Reminder" for="ev-rem"><${Select} id="ev-rem" value=${d.reminder} onChange=${(v) => { reminder.current = 'chosen'; put({ reminder: v }); }} options=${reminders.map((v) => ({ v, label: remindLabel(v) }))} /><//>
        ${(one && !theirs) || (theirs && !was.series) ? where : null}
      </div>
      ${!theirs && html`<div class="own"><div class="pair">
        <${Field} label="Place" for="ev-loc"><input id="ev-loc" type="text" autocomplete="off" placeholder=${makesLinks(cal) ? '' : 'Address, room or meeting link'} value=${d.location} onInput=${(e) => put({ location: e.target.value })} /><//>
        ${!one && where}
      </div>
      ${makesLinks(cal) && html`<div class="ev-line"><label class="sw-row"><${Switch} on=${d.online} label="Online meeting" onChange=${(v) => put({ online: v })} /><span aria-hidden="true">Online meeting</span></label></div>`}
      <${Guests} list=${d.guests} onChange=${(guests) => put({ guests })} text=${d.typing} setText=${(typing) => put({ typing })} rest=${guest} />
      <${Field} label="Notes" for="ev-notes"><textarea id="ev-notes" rows="3" value=${d.notes} onInput=${(e) => put({ notes: e.target.value })}></textarea><//></div>`}
    </div>
    <footer class="dfoot">${was && html`<${Btn} kind="quiet" cls="del" icon="trash-2" onClick=${(ev) => { const r = ev.currentTarget.getBoundingClientRect(); box.saved = true; close(); removeEvent(was, d.day ?? was.start, fixed(r)); }}>Delete<//>`}<${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">Save<//></footer>
  </form>`;
}

/** `rest` gets a function for saving: what is still typed as a list of guests, or null when it is not clear who is meant. */
function Guests({ list, onChange, text, setText, rest }) {
  const { state } = useApp();
  const [pick, setPick] = useState(0), [bad, setBad] = useState(false), input = useRef(), everyone = useMemo(() => knownPeople(state), [state.contacts, state.messages]);
  const have = new Set(list.map((g) => g.email.toLowerCase())), q = text.trim().toLowerCase();
  const fits = q ? everyone.filter((p) => !have.has(p.email.toLowerCase()) && `${p.name} ${p.email}`.toLowerCase().includes(q)) : [], found = fits.slice(0, 5);
  useEffect(() => { if (bad) (document.getElementById('ev-found') || input.current).scrollIntoView({ block: 'nearest' }); }, [bad]); // the choice is under the message
  const asGuest = (p) => ({ name: p.name || '', email: p.email, status: 'waiting' });
  const add = (p) => { onChange([...list, asGuest(p)]); setText(''); setPick(0); setBad(false); input.current?.focus(); };
  const whole = () => { // a complete address: the guest, false for somebody already there, null for anything else
    const email = text.trim().replace(/[,;]+$/, '');
    if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) return null;
    return !have.has(email.toLowerCase()) && asGuest({ name: everyone.find((p) => p.email.toLowerCase() === email.toLowerCase())?.name, email });
  };
  const typed = () => { const p = whole(); if (p) add(p); else if (p === false) setText(''); else setBad(true); };
  rest.current = () => {
    const named = (l) => l.filter((p) => p.name?.toLowerCase() === q), p = whole();
    if (!q || p === false || named(list).length) return [];
    if (p) return [p];
    // Only when one person can be meant. With several, a guess could invite the wrong one.
    const exact = named(fits), one = exact.length === 1 ? exact : fits.length === 1 && ` ${fits[0].name} ${fits[0].email}`.toLowerCase().includes(` ${q}`) ? fits : null;
    if (one) return one.map(asGuest);
    setBad(true); input.current.focus();
    return null;
  };
  const keys = (e) => {
    if (e.key === 'ArrowDown' && found.length) { e.preventDefault(); setPick((pick + 1) % found.length); }
    else if (e.key === 'ArrowUp' && found.length) { e.preventDefault(); setPick((pick + found.length - 1) % found.length); }
    else if (e.key === 'Enter' || ((e.key === ',' || e.key === ';') && text.trim())) { if (!text.trim()) return; e.preventDefault(); if (found[pick] && e.key === 'Enter') add(found[pick]); else typed(); }
    else if (e.key === 'Escape' && text) { e.preventDefault(); e.stopPropagation(); setText(''); setBad(false); }
    else if (e.key === 'Backspace' && !text && list.length) onChange(list.slice(0, -1));
  };
  return html`<div class="field guest-field"><label for="ev-guests">Guests</label>
    <div class="chips" onMouseDown=${(e) => { if (e.target === e.currentTarget) { e.preventDefault(); input.current.focus(); } }}>
      ${list.map((g) => html`<span class="chip" key=${g.email} title=${g.email}><${Avatar} person=${g} size=${20} /><span class="clip">${mine(g) ? 'You' : g.name || g.email}</span><button type="button" aria-label=${`Remove ${g.name || g.email}`} onClick=${() => onChange(list.filter((x) => x !== g))}><${Icon} n="x" size=${14} /></button></span>`)}
      <input ref=${input} id="ev-guests" type="text" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded=${String(found.length > 0)} aria-controls="ev-found" aria-activedescendant=${found[pick] ? `ev-found-${pick}` : undefined} aria-invalid=${bad ? 'true' : undefined} placeholder=${list.length ? '' : 'Name or email address'} value=${text} onInput=${(e) => { setText(e.target.value); setPick(0); setBad(false); }} onKeyDown=${keys} onBlur=${() => { if (text.includes('@')) typed(); }} />
    </div>
    ${found.length > 0 && html`<div class="found" id="ev-found" role="listbox" aria-label="People">${found.map((p, i) => html`<button type="button" key=${p.email} id=${`ev-found-${i}`} role="option" tabindex="-1" aria-selected=${String(i === pick)} class=${i === pick ? 'on' : ''} onMouseDown=${(e) => e.preventDefault()} onClick=${() => add(p)}><${Avatar} person=${p} size=${26} /><span class="clip">${p.name || p.email}</span><small class="clip">${p.name ? p.email : ''}</small></button>`)}</div>`}
    ${bad && html`<small class="err" role="alert">Choose a person from the list, or enter a full address such as name@company.example</small>`}</div>`;
}

/** Small form shown where someone clicked or dragged in the calendar. */
function QuickNew({ span, box, close }) {
  const { state } = useApp();
  const [title, setTitle] = useState(''), [st, setSt] = useState(toTimeInput(span.start)), [et, setEt] = useState(toTimeInput(span.end)), [calendar, setCalendar] = useState(defaultCalendar()?.id), [bad, setBad] = useState(''), length = useRef(span.end - span.start);
  // The form shows one day. Only an end at midnight belongs to the next one.
  const day = toDateInput(span.start), midnight = addDays(startOfDay(span.start), 1), endAt = (v) => (v === '00:00' ? midnight : fromInputs(day, v));
  const start = span.allDay ? span.start : fromInputs(day, st), end = span.allDay ? span.end : endAt(et);
  const draft = { title: title.trim(), start, end, calendar, allDay: span.allDay };
  box.draft = title.trim() ? { ...draft, ...(!(st && et && end >= start) && { start: span.start, end: span.end }) } : null;
  const full = () => { box.done = true; close(); openEventEditor(draft, !!title.trim()); };
  const save = (e) => {
    e.preventDefault();
    if (!title.trim()) { setBad('Give the event a title'); return; }
    if (!st || !et || end < start) { setBad(st && et ? 'It ends before it starts' : 'Choose a start and an end time'); return; }
    box.done = true;
    transact('Event added', (t) => {
      t.add('events', { id: uid('e'), calendar, title: title.trim(), start, end, allDay: !!span.allDay, location: '', online: false, notes: '', guests: [], organizer: null, response: null, reminder: span.allDay ? null : 10, repeat: null });
      if (byId('calendars', calendar)?.visible === false) t.set('calendars', calendar, { visible: true });
    });
    close();
  };
  // The end follows the start. The length is remembered, because a half typed time counts as empty or is a wrong one for a moment.
  const move = (v) => {
    const a = v && fromInputs(day, v);
    setSt(v); setBad('');
    if (a && length.current >= 0) setEt(toTimeInput(Math.min(a + length.current, midnight))); else if (a && et) length.current = end - a;
  };
  const moveEnd = (v) => { setEt(v); setBad(''); if (v && st) length.current = endAt(v) - start; };
  return html`<form class="quick" onSubmit=${save} novalidate>
    <input type="text" data-autofocus aria-label="Title" autocomplete="off" placeholder="Add a title" value=${title} aria-invalid=${bad && !title.trim() ? 'true' : undefined} onInput=${(e) => { setTitle(e.target.value); setBad(''); }} />
    <p><${Icon} n="clock" size=${16} /><span>${span.allDay ? whenText(span) : fmtDateLong(span.start)}</span></p>
    ${!span.allDay && html`<div class="dt"><input type="time" aria-label="Start time" value=${st} onInput=${(e) => move(e.target.value)} /><span>to</span><input type="time" aria-label="End time" value=${et} onInput=${(e) => moveEnd(e.target.value)} /></div>`}
    <${Select} label="Calendar" value=${calendar} onChange=${setCalendar} options=${backend ? calendarChoices() : state.calendars.map((c) => ({ v: c.id, label: c.name }))} />
    ${bad && html`<small class="err" role="alert">${bad}</small>`}
    <footer><${Btn} small kind="quiet" onClick=${full}>More options<//><${Btn} small kind="solid" type="submit">Save<//></footer>
  </form>`;
}
function quickNew(span, rect, done = () => {}) {
  if (!state.calendars.some(canWrite) || matchMedia(PHONE).matches) { done(); openEventEditor(span); return; }
  const box = {}; // a title survives a stray click, like the text in the full editor
  openPopover(beside(fixed(rect), 300), (close) => html`<${QuickNew} span=${span} box=${box} close=${close} />`, { label: 'New event', width: 300, cls: 'cal-pop', onClose: () => {
    done();
    if (box.draft && !box.done) toast('Event not saved', { action: 'Keep editing', onAction: () => openEventEditor(box.draft, true) });
  } });
}

// --- shared pieces of the views ------------------------------------------------------------------
const evClass = (o, ...more) => cx('ev', o.gone ? 'ev-no' : o.status && `ev-${o.status}`, ui.eventId === o.e.id && ui.eventAt === o.start && 'open', ...more);
const evName = (o) => [o.e.title || '(No title)', whenText(o), o.e.location, o.c.name, !o.e.cancelled && o.status && (o.status === 'waiting' ? 'not answered' : `your answer: ${STATUS[o.status].label}`)].filter(Boolean).join(', ');
/** Pointer follow-up on the window until release. Escape gives up. */
function follow(onMove, onEnd) {
  const end = (ok) => { removeEventListener('pointermove', onMove); removeEventListener('pointerup', up); removeEventListener('pointercancel', no); removeEventListener('keydown', key, true); document.body.style.cursor = ''; onEnd(ok); };
  const up = () => end(true), no = () => end(false), key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); end(false); } };
  addEventListener('pointermove', onMove); addEventListener('pointerup', up); addEventListener('pointercancel', no); addEventListener('keydown', key, true);
}
/** Alt with arrows moves an event, Alt Shift with up or down changes its end, Delete removes it. */
const eventKeys = (o) => (e) => {
  const step = { ArrowUp: -15, ArrowDown: 15 }[e.key], days = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); removeEvent(o.e, o.start, e.currentTarget); return; }
  if (!e.altKey || (!step && !days)) return;
  e.preventDefault(); e.stopPropagation();
  if (days) shiftDays(o, days);
  else if (!o.long && !e.shiftKey) reschedule(o, o.start + step * MIN, o.end + step * MIN);
  else if (!o.long && o.end + step * MIN >= o.start + 15 * MIN) reschedule(o, o.start, o.end + step * MIN);
  requestAnimationFrame(() => document.querySelector(`.cal [data-ev="${CSS.escape(o.e.id)}"]`)?.focus());
};
/** Drag an event to another day. Days are any elements with data-day. */
function useDayDrag() {
  const [held, setHeld] = useState(null), moved = useRef(false);
  const dayAt = (x, y) => { const el = document.elementsFromPoint(x, y).find((n) => n.dataset?.day); return el ? Number(el.dataset.day) : null; };
  const grab = (ev, o) => {
    moved.current = false;
    if (ev.button || ev.pointerType === 'touch') return;
    const from = dayAt(ev.clientX, ev.clientY);
    let over = null;
    follow((e) => {
      if (!moved.current && Math.hypot(e.clientX - ev.clientX, e.clientY - ev.clientY) < 5) return;
      moved.current = true;
      over = dayAt(e.clientX, e.clientY);
      setHeld({ o, x: e.clientX, y: e.clientY, day: over });
    }, (ok) => { setHeld(null); if (ok && moved.current && over !== null && from !== null) shiftDays(o, dayDiff(over, from)); });
  };
  const shadow = held && html`<div class="held" style=${{ '--c': held.o.c.color, left: held.x + 10, top: held.y + 10 }}>${held.o.e.title}</div>`;
  return { held, moved, grab, shadow };
}

/** Stack events of a run of days into lanes; what does not fit in `max` lanes is counted per day. */
function lanes(occs, days, max = Infinity) {
  const n = days.length, ends = [];
  const items = occs.map((o) => { const a = dayDiff(o.start, days[0]), b = o.long ? dayDiff(Math.max(o.start, o.end - 1), days[0]) : a; return { o, a: Math.max(0, a), b: Math.min(n - 1, b), left: a < 0, right: b > n - 1 }; })
    .filter((i) => i.b >= i.a).sort((x, y) => y.o.long - x.o.long || x.a - y.a || (y.b - y.a) - (x.b - x.a) || x.o.start - y.o.start);
  for (const i of items) { let k = ends.findIndex((row) => row.every(([a, b]) => i.a > b || i.b < a)); if (k < 0) k = ends.push([]) - 1; ends[k].push([i.a, i.b]); i.lane = k; }
  const more = days.map(() => 0);
  for (let again = true; again;) {
    again = false;
    for (const i of items) if (!i.hide && (i.lane >= max || (i.lane === max - 1 && more.slice(i.a, i.b + 1).some(Boolean)))) { i.hide = again = true; for (let d = i.a; d <= i.b; d++) more[d]++; }
  }
  return { items: items.filter((i) => !i.hide), more, rows: Math.min(ends.length, max) };
}
function Bars({ occs, days, max, top = 0, drag, month }) {
  const n = days.length, { items, more } = lanes(occs, days, max);
  return html`<div class="bars">${items.map(({ o, a, b, lane, left, right }) => html`<button type="button" key=${o.key} data-ev=${o.e.id} class=${evClass(o, o.long ? 'cal-bar' : 'dotted', left && 'from-left', right && 'to-right', drag.held?.o.key === o.key && 'lifted')} aria-label=${evName(o)} title=${evName(o)}
      style=${{ '--c': o.c.color, left: `calc(${(a * 100) / n}% + ${left ? 0 : 3}px)`, width: `calc(${((b - a + 1) * 100) / n}% - ${(left ? 0 : 3) + (right ? 0 : 4)}px)`, top: top + lane * LANE }}
      onPointerDown=${(ev) => drag.grab(ev, o)} onKeyDown=${eventKeys(o)} onClick=${(ev) => { if (!drag.moved.current) showEvent(o.e, o.start, ev.currentTarget); }}>
      ${!o.long && html`<i class="sw"></i>`}${month && !o.long && html`<time>${clock(o.start)}</time>`}<span class="clip">${o.e.title || '(No title)'}</span></button>`)}
    ${more.map((k, d) => k > 0 && html`<button type="button" class="more" key=${`more${d}`} aria-label=${`${k} more on ${fmtDate(days[d])}`} style=${{ left: `calc(${(d * 100) / n}% + 3px)`, width: `calc(${100 / n}% - 7px)`, top: top + (max - 1) * LANE }} onClick=${(ev) => openPopover(ev, (close) => html`<${DayPop} day=${days[d]} close=${close} />`, { label: fmtDateLong(days[d]), width: 300, cls: 'cal-pop' })}>+${k} more</button>`)}</div>`;
}

function EventRow({ o, day, onOpen }) {
  const first = sameDay(o.start, day), days = dayDiff(lastDay(o), o.start) + 1, nth = dayDiff(day, o.start) + 1, last = o.end <= addDays(day, 1);
  const time = o.allDay || (o.long && !first && !last) ? [days > 1 ? `Day ${nth} of ${days}` : 'All day'] : first ? [fmtTime(o.start), last && o.end > o.start && fmtTime(o.end)] : ['Until', fmtTime(o.end)];
  const more = [placeOf(o.e), (o.e.online || (backend && joinOf(o.e))) && 'online', repeatText(o.e)?.replace('Every', 'every')].filter(Boolean).join(', ').replace(/^[oe](?=nline|very)/, (c) => c.toUpperCase());
  return html`<button type="button" class=${evClass(o, 'cal-ev')} style=${{ '--c': o.c.color }} aria-label=${evName(o)} onClick=${(ev) => onOpen(o, ev.currentTarget)}>
    <span class="t num"><b>${time[0]}</b>${time[1] && html`<small>${time[1]}</small>`}</span><i class="sw"></i>
    <span class="w"><b class="clip">${o.e.title || '(No title)'}</b>${more && html`<small class="clip">${more}</small>`}</span>
    <small class="c clip">${o.status === 'waiting' && !o.gone ? 'Not answered' : o.c.name}</small></button>`;
}
function DayPop({ day, close }) {
  useApp();
  const list = onThe(day);
  const open = (o, el) => { const r = el.getBoundingClientRect(); close(); showEvent(o.e, o.start, fixed(r)); };
  return html`<div class="day-pop"><header><h2>${fmtDateLong(day)}</h2><${IconBtn} n="x" label="Close" onClick=${() => close()} /></header>
    <div class="rows">${list.map((o) => html`<${EventRow} key=${o.key} o=${o} day=${day} onOpen=${open} />`)}</div></div>`;
}

// --- day and week grid ---------------------------------------------------------------------------
/** Place timed events of one day side by side where they overlap. Times are minutes. */
function pack(list, least = (SHORT / HOUR_H) * 60) {
  list.sort((a, b) => a.from - b.from || b.to - a.to);
  let group = [], ends = [], edge = -1;
  const close = () => {
    for (const s of group) { s.cols = ends.length; s.wide = 1; while (s.col + s.wide < ends.length && !group.some((x) => x.col === s.col + s.wide && x.from < s.till && s.from < x.till)) s.wide++; }
    group = []; ends = [];
  };
  for (const s of list) {
    s.till = Math.max(s.to, s.from + least);
    if (s.from >= edge) close();
    let k = ends.findIndex((x) => x <= s.from);
    if (k < 0) k = ends.length;
    ends[k] = s.till; s.col = k; edge = Math.max(group.length ? edge : -1, s.till); group.push(s);
  }
  close();
  return list;
}
/** The part of an event that falls on each of the days. */
const pieces = (o, days) => days.flatMap((day, i) => {
  const next = addDays(day, 1);
  if (o.start >= next || (o.end <= day && o.start < day)) return [];
  return [{ o, i, from: o.start <= day ? 0 : minutesOf(o.start), to: o.end >= next ? 1440 : minutesOf(o.end), head: o.start >= day, tail: o.end <= next }];
});
const top = (min) => (min / 60) * HOUR_H;

function TimeGrid({ days, phone }) {
  const { state } = useApp();
  const n = days.length, from = days[0], occs = occurrences(from, addDays(days[n - 1], 1));
  const [now, setNow] = useState(Date.now()), [ghost, setGhost] = useState(null), [wide, setWide] = useState(600);
  const scroller = useRef(), head = useRef(), cols = useRef(), moved = useRef(false), touch = useRef(false), drag = useDayDrag();
  const dayStart = clamp(Number(state.settings.dayStart) || 0, 0, 23), dayEnd = clamp(Number(state.settings.dayEnd) || 24, dayStart + 1, 24);
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 20000); return () => clearInterval(id); }, []);
  useLayoutEffect(() => {
    scroller.current.scrollTop = Math.max(0, top(dayStart * 60) - 12);
    const see = () => setWide(cols.current.clientWidth), ro = new ResizeObserver(see);
    see(); ro.observe(cols.current);
    return () => ro.disconnect();
  }, []);

  const point = (e) => { const r = cols.current.getBoundingClientRect(); return { i: clamp(Math.floor((e.clientX - r.left) / (r.width / n)), 0, n - 1), min: clamp(((e.clientY - r.top) / HOUR_H) * 60, 0, 1440) }; };
  const snap = (m, by = 15) => Math.round(m / by) * by;
  const create = (span, i) => {
    const r = cols.current.getBoundingClientRect(), w = r.width / n, y = r.top + top(minutesOf(span.start));
    setGhost({ ...span, fresh: true });
    quickNew(span, { left: r.left + i * w, right: r.left + (i + 1) * w - 6, top: y, bottom: y + top((span.end - span.start) / MIN), width: w, height: 0 }, () => setGhost(null));
  };
  const slot = (p) => { const m = Math.min(1410, Math.floor(p.min / 30) * 30); return { start: onDay(days[p.i], m), end: onDay(days[p.i], m + 30) }; };
  const start = (ev, kind, s) => {
    moved.current = false; touch.current = ev.pointerType === 'touch';
    if (ev.button || touch.current) return;
    ev.stopPropagation();
    const p0 = point(ev), o = s?.o;
    let span = null;
    if (kind === 'size') document.body.style.cursor = 'ns-resize';
    follow((e) => {
      if (!span && Math.hypot(e.clientX - ev.clientX, e.clientY - ev.clientY) < 4) return;
      moved.current = true;
      const box = scroller.current.getBoundingClientRect(), lid = head.current.offsetHeight;
      if (e.clientY > box.bottom - 24) scroller.current.scrollTop += 14; else if (e.clientY < box.top + lid + 16) scroller.current.scrollTop -= 14;
      const p = point(e);
      if (kind === 'new') {
        const a = Math.floor(p0.min / 15) * 15, b = snap(p.min);
        span = b > a ? { start: onDay(days[p0.i], a), end: onDay(days[p0.i], Math.max(b, a + 15)) } : { start: onDay(days[p0.i], Math.min(b, a)), end: onDay(days[p0.i], a + 15) };
      } else if (kind === 'size') {
        const day = days[s.i], low = s.head ? minutesOf(o.start) + 15 : 15;
        span = { start: o.start, end: onDay(day, Math.max(low, snap(p.min))) };
      } else {
        const m = clamp(snap(minutesOf(o.start) + p.min - p0.min), 0, 1425), a = onDay(addDays(startOfDay(o.start), p.i - p0.i), m);
        span = { start: a, end: a + (o.end - o.start) };
      }
      setGhost({ ...span, key: o?.key, c: o?.c, title: o?.e.title });
    }, (ok) => {
      if (kind === 'new') { if (ok) create(span || slot(p0), p0.i); else setGhost(null); return; }
      setGhost(null);
      if (ok && span) reschedule(o, span.start, span.end);
    });
  };
  const timed = days.flatMap((_, i) => pack(occs.filter((o) => !o.long).flatMap((o) => pieces(o, days).filter((s) => s.i === i))));
  const long = occs.filter((o) => o.long), rows = lanes(long, days, 3).rows, w = 100 / n, gap = phone ? 4 : 9;
  const label = (s) => (s.head ? html`<i>${clock(s.o.start)}</i><i>to ${clock(s.o.end)}</i>` : `Until ${clock(s.o.end)}`);
  const today = days.findIndex((d) => sameDay(d, now));
  const heads = days.map((d) => html`<button type="button" key=${d} data-day=${d} class=${cx('dh', sameDay(d, now) && 'today')} aria-label=${`${fmtDateLong(d)}, show this day`} onClick=${() => setUI({ calDate: d, calMode: 'day' })}><span>${fmtWeekday(d)}</span><b class="num">${new Date(d).getDate()}</b></button>`);
  return html`<div class="grid scroll-y" ref=${scroller} tabindex="-1" style=${{ '--lid': `${Math.max(1, rows) * LANE + 54}px` }}>
    <div class="cal-head" ref=${head}>
      <div class="corner"></div><div class="heads">${heads}</div>
      <div class="corner"><small>All day</small></div>
      <div class="allday" style=${{ height: Math.max(1, rows) * LANE + 6 }}>
        ${days.map((d) => html`<div class=${cx('slot', drag.held?.day === d && 'over')} key=${d} data-day=${d} onClick=${(e) => quickNew({ start: d, end: addDays(d, 1), allDay: true }, e.currentTarget.getBoundingClientRect())}></div>`)}
        <${Bars} occs=${long} days=${days} max=${3} top=${3} drag=${drag} />
      </div>
    </div>
    <div class="cal-body" style=${{ '--h': `${HOUR_H}px`, height: HOUR_H * 24 }}>
      <div class="hours" aria-hidden="true">${Array.from({ length: 23 }, (_, i) => html`<small key=${i} class="num" style=${{ top: top((i + 1) * 60) }}>${hourLabel(i + 1)}</small>`)}</div>
      <div class="cols" ref=${cols} onPointerDown=${(e) => start(e, 'new')} onClick=${(e) => { if (touch.current && e.target.dataset.day) { const p = point(e); create(slot(p), p.i); } }}>
        ${days.map((d) => html`<div class=${cx('col', drag.held?.day === d && 'over')} key=${d} data-day=${d}>${new Date(d).getDay() % 6 > 0 && html`<i class="work" data-day=${d} style=${{ top: top(dayStart * 60), height: top((dayEnd - dayStart) * 60) }}></i>`}</div>`)}
        ${timed.map((s) => {
          const px = Math.max(SHORT, top(s.to - s.from)) - 1, slim = (s.wide / s.cols) * (wide / n - gap) < 64, size = px < 34 ? 'one' : px < 41 ? 'snug' : px < 57 ? 'two' : 'tall', inner = `(${w}% - ${gap}px)`;
          return html`<button type="button" key=${`${s.o.key}/${s.i}`} data-ev=${s.o.e.id} class=${evClass(s.o, 'block', size, slim && 'slim', ghost?.key === s.o.key && 'lifted')} aria-label=${evName(s.o)} title=${evName(s.o)}
            style=${{ '--c': s.o.c.color, top: top(s.from), height: px, left: `calc(${s.i * w}% + ${s.col / s.cols} * ${inner} + 1px)`, width: `calc(${s.wide / s.cols} * ${inner} - 1px)`, '--lines': Math.max(1, Math.floor((px - 6) / 17)) }}
            onPointerDown=${(e) => start(e, 'move', s)} onKeyDown=${eventKeys(s.o)} onClick=${(e) => { e.stopPropagation(); if (!moved.current) showEvent(s.o.e, s.o.start, e.currentTarget); }}>
            <b>${s.o.e.title || '(No title)'}</b><span class="tm num">${size === 'one' ? clock(s.o.start) : label(s)}</span>${size === 'tall' && s.o.e.location && html`<span>${s.o.e.location}</span>`}
            ${s.tail && html`<i class="edge" onPointerDown=${(e) => start(e, 'size', s)}></i>`}</button>`;
        })}
        ${ghost && pieces({ ...ghost }, days).map((s) => html`<div class=${cx('cal-ghost', !ghost.key && 'new', top(s.to - s.from) < 34 ? 'one' : top(s.to - s.from) < 41 && 'snug')} key=${`g${s.i}`} style=${{ '--c': ghost.c?.color || 'var(--blue)', top: top(s.from), height: Math.max(SHORT, top(s.to - s.from)) - 1, left: `calc(${s.i * w}% + 1px)`, width: `calc(${w}% - ${gap}px)` }}><b>${ghost.title || (ghost.key ? '(No title)' : 'New event')}</b><span class="tm num"><i>${clock(ghost.start)}</i><i>to ${clock(ghost.end)}</i></span></div>`)}
        ${today >= 0 && html`<i class="now" style=${{ top: top(minutesOf(now)), left: `${today * w}%`, width: `${w}%` }}></i>`}
      </div>
    </div>
  </div>${drag.shadow}`;
}

// --- month ---------------------------------------------------------------------------------------
const weeksOf = (date, weekStart) => {
  const first = startOfMonth(date), end = addMonths(first, 1), out = [];
  for (let d = startOfWeek(first, weekStart); d < end; d = addDays(d, 7)) out.push(Array.from({ length: 7 }, (_, i) => addDays(d, i)));
  return out;
};
const weekNo = (week) => isoWeek(week.find((d) => new Date(d).getDay() === 4));

function Month({ date }) {
  const { state } = useApp();
  const weeks = weeksOf(date, state.settings.weekStart), month = new Date(date).getMonth(), drag = useDayDrag();
  const box = useRef(), [tall, setTall] = useState(110);
  useLayoutEffect(() => {
    const see = () => setTall(box.current.clientHeight / weeks.length), ro = new ResizeObserver(see);
    see(); ro.observe(box.current);
    return () => ro.disconnect();
  }, [weeks.length]);
  const max = Math.max(1, Math.floor((tall - 32) / LANE)), occs = occurrences(weeks[0][0], addDays(weeks.at(-1)[6], 1));
  const create = (e, d) => { const start = onDay(d, (Number(state.settings.dayStart) + 1) * 60); quickNew({ start, end: start + 30 * MIN }, e.currentTarget.getBoundingClientRect()); };
  return html`<div class="month"><div class="mhd"><span></span>${weeks[0].map((d) => html`<b key=${d}>${fmtWeekday(d)}</b>`)}</div>
    <div class="weeks" ref=${box}>${weeks.map((week) => html`<div class="week" key=${week[0]}>
      <small class="wk num" title=${`Week ${weekNo(week)}`}>${weekNo(week)}</small>
      <div class="cells">${week.map((d) => html`<div key=${d} data-day=${d} class=${cx('cell', new Date(d).getMonth() !== month && 'out', drag.held?.day === d && 'over')} onClick=${(e) => { if (e.target === e.currentTarget) create(e, d); }}>
          <button type="button" class=${cx('dn num', sameDay(d, Date.now()) && 'today')} aria-label=${`${fmtDateLong(d)}, show this day`} onClick=${() => setUI({ calDate: d, calMode: 'day' })}>${new Date(d).getDate() === 1 ? fmtDay(d) : new Date(d).getDate()}</button></div>`)}
        <${Bars} occs=${occs.filter((o) => o.start < addDays(week[6], 1) && o.end >= week[0])} days=${week} max=${max} top=${29} drag=${drag} month /></div></div>`)}</div>
  </div>${drag.shadow}`;
}

/** Phones: dots in the month, and the chosen day listed under it. */
function PhoneMonth({ date }) {
  const { state } = useApp();
  const weeks = weeksOf(date, state.settings.weekStart), month = new Date(date).getMonth(), list = onThe(startOfDay(date));
  const occs = occurrences(weeks[0][0], addDays(weeks.at(-1)[6], 1));
  const dots = (d) => occs.filter((o) => o.start < addDays(d, 1) && o.end > d && !o.gone).slice(0, 3);
  return html`<div class="pmonth"><div class="mhd">${weeks[0].map((d) => html`<b key=${d}>${fmtWeekday(d)}</b>`)}</div>
    <div class="pdays">${weeks.flat().map((d) => html`<button type="button" key=${d} class=${cx(new Date(d).getMonth() !== month && 'out', sameDay(d, date) && 'on', sameDay(d, Date.now()) && 'today')} aria-pressed=${String(sameDay(d, date))} aria-label=${`${fmtDateLong(d)}, ${many(occs.filter((o) => o.start < addDays(d, 1) && o.end > d).length, 'event')}`} onClick=${() => setUI({ calDate: d })}><span class="num">${new Date(d).getDate()}</span><i>${dots(d).map((o) => html`<em key=${o.key} style=${{ background: o.c.color }}></em>`)}</i></button>`)}</div>
    <div class="agenda scroll-y"><section><h2>${fmtDateLong(date)}</h2>${list.length ? html`<div class="rows">${list.map((o) => html`<${EventRow} key=${o.key} o=${o} day=${startOfDay(date)} onOpen=${(x, el) => showEvent(x.e, x.start, el)} />`)}</div>` : html`<p class="none">Nothing planned</p>`}</section></div></div>`;
}

// --- agenda --------------------------------------------------------------------------------------
function Agenda({ days }) {
  const occs = occurrences(days[0], addDays(days.at(-1), 1)), groups = days.map((d) => [d, occs.filter((o) => o.start < addDays(d, 1) && (o.end > d || o.start === d))]).filter(([, l]) => l.length);
  const name = (d) => ({ 0: 'Today', 1: 'Tomorrow' })[dayDiff(d)];
  return html`<div class="agenda scroll-y" key=${days[0]}>${groups.length ? groups.map(([d, list]) => html`<section key=${d}><h2 class=${name(d) === 'Today' ? 'today' : ''}>${name(d) ? `${name(d)}, ` : ''}${fmtDateLong(d)}</h2><div class="rows">${list.map((o) => html`<${EventRow} key=${o.key} o=${o} day=${d} onOpen=${(x, el) => showEvent(x.e, x.start, el)} />`)}</div></section>`)
    : html`<${Empty} title="Nothing planned" text=${`There are no events from ${fmtDate(days[0])} to ${fmtDate(days.at(-1))}.`}><${Btn} icon="plus" onClick=${() => openEventEditor()}>New event<//><//>`}</div>`;
}

// --- side pane -----------------------------------------------------------------------------------
function MiniMonth({ shown }) {
  const { state, ui } = useApp();
  const [at, setAt] = useState(startOfMonth(ui.calDate)), grid = useRef();
  useEffect(() => setAt(startOfMonth(ui.calDate)), [ui.calDate]);
  const first = startOfWeek(at, state.settings.weekStart), days = Array.from({ length: 42 }, (_, i) => addDays(first, i)), month = new Date(at).getMonth();
  const busy = new Set(occurrences(first, addDays(first, 42)).filter((o) => !o.gone).flatMap((o) => { const a = Math.max(0, dayDiff(o.start, first)), b = Math.min(41, o.long ? dayDiff(lastDay(o), first) : a); return days.slice(a, b + 1); }));
  const stop = days.includes(startOfDay(ui.calDate)) ? startOfDay(ui.calDate) : at;
  const go = (d) => setUI({ calDate: d, drawer: false });
  const keys = (e) => {
    const d = Number(e.target.dataset.d), to = { ArrowLeft: () => addDays(d, -1), ArrowRight: () => addDays(d, 1), ArrowUp: () => addDays(d, -7), ArrowDown: () => addDays(d, 7), PageUp: () => addMonths(d, -1), PageDown: () => addMonths(d, 1) }[e.key]?.();
    if (!d || !to) return;
    e.preventDefault(); e.stopPropagation();
    if (new Date(to).getMonth() !== month) setAt(startOfMonth(to));
    requestAnimationFrame(() => grid.current?.querySelector(`[data-d="${to}"]`)?.focus());
  };
  return html`<div class="mini"><header><b>${fmtMonth(at)}</b><${IconBtn} n="chevron-left" label="Previous month" onClick=${() => setAt(addMonths(at, -1))} /><${IconBtn} n="chevron-right" label="Next month" onClick=${() => setAt(addMonths(at, 1))} /></header>
    <div class="md" ref=${grid} onKeyDown=${keys}>${days.slice(0, 7).map((d) => html`<small key=${`h${d}`} aria-hidden="true">${fmtWeekday(d).slice(0, 2)}</small>`)}
      ${days.map((d) => html`<button type="button" key=${d} data-d=${d} tabindex=${d === stop ? 0 : -1} class=${cx('num', new Date(d).getMonth() !== month && 'out', shown(d) && 'shown', sameDay(d, Date.now()) && 'today', busy.has(d) && 'busy')} aria-label=${`${fmtDateLong(d)}${busy.has(d) ? ', has events' : ''}`} aria-current=${sameDay(d, Date.now()) ? 'date' : undefined} onClick=${() => go(d)}>${new Date(d).getDate()}</button>`)}</div></div>`;
}
const COLOURS = [['Blue', '#0a63c9'], ['Teal', '#0f766e'], ['Green', '#3f7d20'], ['Amber', '#a15c07'], ['Red', '#d33b2c'], ['Pink', '#b02a6b'], ['Purple', '#6b3fc0'], ['Grey', '#596070']];
function calendarMenu(e, c) {
  const others = state.calendars.filter((x) => x.id !== c.id), only = c.visible !== false && others.every((x) => x.visible === false);
  openMenu(e, [
    { label: only ? 'Show all calendars' : 'Show only this one', icon: 'eye', onClick: () => transact(null, (t) => state.calendars.forEach((x) => t.set('calendars', x.id, { visible: only || x.id === c.id }))) },
    ...(canWrite(c) ? [{ label: 'New event in this calendar', icon: 'plus', onClick: () => openEventEditor({ calendar: c.id }) }] : []),
    '-', { heading: 'Colour' },
    ...COLOURS.map(([label, color]) => ({ label, dot: color, checked: c.color === color, onClick: () => transact('Calendar colour changed', (t) => t.set('calendars', c.id, { color }), { quiet: true }) })),
  ], { label: c.name });
}
/** Calendars or address books that cannot be read at the moment, with a way to try again. The engine goes on trying by itself. */
export function Trouble({ what }) {
  const { state, ui } = useApp(), [list, setList] = useState([]), [busy, setBusy] = useState([]);
  const look = () => backend.call('calendarTrouble').then((l) => setList(l || []), () => {});
  const news = `${Object.values(ui.status).map((s) => s.state)} ${Math.floor(Date.now() / MIN)}`;
  useEffect(() => { if (backend) look(); }, [news]);
  const again = async (account) => { setBusy((b) => [...b, account]); await ask('sync', { account }); await look(); setBusy((b) => b.filter((x) => x !== account)); };
  return list.filter((t) => t.what === what && byId('accounts', t.account)).map((t) => html`<div class="cal-trouble" role="status" key=${t.account}><${Icon} n="triangle-alert" size=${16} />
    <p>${state.accounts.length > 1 && html`<b class="clip">${byId('accounts', t.account).email}</b>`}${t.message}<span class="acts"><button type="button" disabled=${busy.includes(t.account)} onClick=${() => again(t.account)}>${busy.includes(t.account) ? 'Trying' : 'Try again'}</button>${['signin', 'auth', 'refused'].includes(t.code) && html`<button type="button" onClick=${async () => (await import('./settings.js')).openSettings('accounts', t.account)}>Account settings</button>`}</span></p></div>`);
}
function CalendarSide({ shown }) {
  const { state } = useApp(), here = state.calendars.filter((c) => !byId('accounts', c.account));
  const row = (c) => html`<div class="cal-row" key=${c.id} style=${{ '--c': c.color }}><label><input type="checkbox" checked=${c.visible !== false} onChange=${(e) => { const visible = e.target.checked; transact(null, (t) => t.set('calendars', c.id, { visible })); }} /><span class="clip">${c.name}</span>${!canWrite(c) && html`<${Icon} n="lock" size=${14} /><span class="sr">Can only be read</span>`}</label><${IconBtn} n="ellipsis" size=${16} label=${`Options for ${c.name}`} onClick=${(e) => calendarMenu(e, c)} /></div>`;
  return html`<${Side} label="Calendars" cls="cal-side">
    <${Btn} kind="solid" icon="plus" cls="new" onClick=${() => { setUI({ drawer: false }); openEventEditor(); }}>New event<//>
    <div class="scroll-y">
      <${MiniMonth} shown=${shown} />
      ${state.accounts.map((a) => [a, state.calendars.filter((c) => c.account === a.id)]).filter(([, l]) => l.length).map(([a, l]) => html`<section key=${a.id} aria-label=${a.email}>
        <h3 title=${a.email}><${ProviderMark} account=${a} size=${18} /><span class="clip">${a.label || a.email}</span></h3>
        ${l.map(row)}</section>`)}
      ${here.length > 0 && html`<section aria-label="On this device">${here.map(row)}</section>`}
      <${Trouble} what="calendar" />
    </div><//>`;
}

// --- the view ------------------------------------------------------------------------------------
const MODES = [{ v: 'day', label: 'Day' }, { v: 'workweek', label: 'Work week' }, { v: 'week', label: 'Week' }, { v: 'month', label: 'Month' }, { v: 'agenda', label: 'Agenda' }];
const PHONE_MODES = [{ v: 'day', label: 'Day' }, { v: 'days3', label: '3 days' }, { v: 'month', label: 'Month' }, { v: 'agenda', label: 'Agenda' }];
function daysOf(mode, date, weekStart) {
  const run = (from, n) => Array.from({ length: n }, (_, i) => addDays(from, i));
  if (mode === 'day') return [startOfDay(date)];
  if (mode === 'days3') return run(startOfDay(date), 3);
  if (mode === 'week') return run(startOfWeek(date, weekStart), 7);
  if (mode === 'workweek') return run(startOfWeek(date, weekStart), 7).filter((d) => new Date(d).getDay() % 6);
  if (mode === 'agenda') return run(startOfDay(date), 30);
  return weeksOf(date, weekStart).flat();
}
const paged = (mode, date, n) => (mode === 'month' ? addMonths(date, n) : addDays(date, n * { day: 1, days3: 3, agenda: 30 }[mode] || n * 7));

let opened = false;
export function CalendarView() {
  const { state, ui } = useApp();
  const phone = useMedia(PHONE), narrow = useMedia(DRAWER), brief = useMedia('(max-width: 1239px)'), ws = Number(state.settings.weekStart);
  // Seven columns are cramped on a medium screen, so there the first look is the work week.
  if (!opened) { opened = true; if (narrow && ui.calMode === 'week' && new Date(ui.calDate).getDay() % 6) ui.calMode = 'workweek'; }
  useEffect(() => { if (backend && ui.eventId && ui.eventId !== showing) openAsked(); }, [ui.eventId]);
  const mode = phone ? { week: 'days3', workweek: 'days3' }[ui.calMode] || ui.calMode : ui.calMode === 'days3' ? 'workweek' : ui.calMode;
  const date = ui.calDate, days = daysOf(mode, date, ws), month = brief ? 'short' : 'long';
  const title = mode === 'month' ? new Intl.DateTimeFormat(undefined, { month, year: 'numeric' }).format(date) : mode === 'day' ? new Intl.DateTimeFormat(undefined, { weekday: month, day: 'numeric', month, ...(!brief && { year: 'numeric' }) }).format(date) : brief && new Date(days[0]).getMonth() !== new Date(days.at(-1)).getMonth() ? `${fmtDay(days[0])} – ${fmtDay(days.at(-1))}` : range(days[0], days.at(-1), { day: 'numeric', month, ...(!brief && { year: 'numeric' }) });
  const go = (n) => setUI({ calDate: paged(mode, date, n) }), unit = { day: 'day', days3: '3 days', month: 'month', agenda: '30 days' }[mode] || 'week';
  const inView = new Set(days), shown = (d) => (mode === 'month' ? sameDay(d, date) : mode === 'agenda' ? sameDay(d, date) : inView.has(d));
  const now = days.some((d) => sameDay(d, Date.now())) && (mode !== 'month' || startOfMonth(date) === startOfMonth());
  const pick = html`<${Segmented} label="View" value=${mode} options=${phone ? PHONE_MODES : MODES} onChange=${(v) => setUI({ calMode: v })} />`;
  return html`<${CalendarSide} shown=${shown} />
  <div class=${cx('cal panel', phone && 'is-phone')}>
    <div class="cbar">
      <${Btn} cls="today-btn" disabled=${now && sameDay(date, Date.now())} onClick=${() => setUI({ calDate: Date.now() })}>Today<//>
      <${IconBtn} n="chevron-left" label=${`Previous ${unit}`} onClick=${() => go(-1)} /><${IconBtn} n="chevron-right" label=${`Next ${unit}`} onClick=${() => go(1)} />
      <h1 aria-live="polite">${title}</h1>${!narrow && ['week', 'workweek', 'day'].includes(mode) && html`<small class="wn num">Week ${isoWeek(days[Math.min(days.length - 1, 3)])}</small>`}
      ${!phone && pick}
      ${narrow && html`<${IconBtn} n="plus" label="New event" cls="add" size=${20} onClick=${() => openEventEditor()} />`}
    </div>
    ${phone && html`<div class="cmodes">${pick}</div>`}
    ${mode === 'month' ? (phone ? html`<${PhoneMonth} key="pm" date=${date} />` : html`<${Month} key="m" date=${date} />`) : mode === 'agenda' ? html`<${Agenda} key="a" days=${days} />` : html`<${TimeGrid} key="g" days=${days} phone=${phone} />`}
  </div>`;
}

// --- invitations in the reading pane -------------------------------------------------------------
/** Mail about a meeting that asks nothing: an answer, a cancellation, another time that a guest suggests. */
function InviteNews({ inv, message, own }) {
  const from = inv.method === 'CANCEL' ? inv.organizer || message.from : (inv.guests || []).find((g) => g.status && g.status !== 'waiting') || inv.guests?.[0] || message.from;
  const said = { CANCEL: 'cancelled this meeting', COUNTER: 'suggests another time' }[inv.method] || { yes: 'accepted', no: 'declined', maybe: 'may come' }[from.status] || 'answered';
  const icon = { CANCEL: 'ban', COUNTER: 'clock' }[inv.method] || STATUS[from.status]?.icon || 'calendar', cal = own && byId('calendars', own.calendar);
  return html`<section class="cal-inv news" aria-label=${inv.title || 'Meeting'} style=${{ '--c': cal?.color }}><div class="in">
    <div class="what"><h3 class=${inv.method === 'CANCEL' ? 'gone' : ''}>${own?.title?.replace(/^Cancelled: /, '') || inv.title || '(No title)'}</h3>
      <div class="facts">
        <div class=${{ yes: 'is-yes', no: 'is-no', maybe: 'is-maybe' }[from.status] || (inv.method === 'CANCEL' ? 'is-no' : '')}><${Icon} n=${icon} size=${16} /><p>${nameOf(from)} ${said}</p></div>
        ${Number.isFinite(inv.start || own?.start) && html`<div><${Icon} n="calendar" size=${16} /><p>${whenLines(inv.start ? inv : own)}</p></div>`}
      </div></div>
    <div class="acts">${inv.method === 'COUNTER' && own && !stuck(own) && inv.start && html`<${Btn} icon="pencil" onClick=${() => openDraft(toDraft({ ...own, start: inv.start, end: inv.end || inv.start + (own.end - own.start) }), JSON.stringify(toDraft(own)))}>Change the meeting<//>`}
      ${own ? html`<${Btn} kind="quiet" icon="calendar" onClick=${() => openEvent(own.id)}>Show the event<//>${inv.method === 'CANCEL' && canWrite(cal) && html`<${Btn} kind="quiet" icon="trash-2" onClick=${(ev) => removeEvent(own, own.start, ev.currentTarget)}>Remove from calendar<//>`}` : html`<${Btn} kind="quiet" icon="calendar" onClick=${() => showCalendar(inv.start || Date.now())}>Open calendar<//>`}</div>
  </div></section>`;
}
export function InviteCard({ message }) {
  const { state } = useApp();
  const inv = message.invite, [note, setNote] = useState(null), [going, setGoing] = useState(null), field = useRef();
  useEffect(() => { if (note !== null) field.current?.focus(); }, [note !== null]);
  if (!inv) return null;
  const all = inv.uid ? state.events.filter((e) => e.uid === inv.uid) : [], own = all.find((e) => !e.series || e.start === inv.start) || all.find((e) => e.end > Date.now()) || all[0], host = inv.organizer || message.from;
  if (['REPLY', 'CANCEL', 'COUNTER'].includes(inv.method) || !Number.isFinite(inv.start)) return html`<${InviteNews} inv=${inv} message=${message} own=${own} />`;
  const asked = !mine(host) && inv.method !== 'PUBLISH', plain = inv.method === 'PUBLISH' && !own; // a booking, for example: nobody waits for an answer
  const guests = inv.guests || [], said = known(own?.response || guests.find(mine)?.status), status = going || (own || said === 'no' ? said : 'waiting'), cal = (own && byId('calendars', own.calendar)) || defaultCalendar(message.account);
  const same = (e) => !!inv.uid && e.uid === inv.uid, busy = inv.allDay ? [] : clashes(inv.start, inv.end, same);
  const seen = guests.filter((g) => g.email !== host.email).sort((a, b) => mine(b) - mine(a)), first = seen.slice(0, 4), text = inv.repeatText || repeatText(inv) || own?.repeatText;
  const news = backend && own && (own.cancelled ? `${nameOf(host)} cancelled this meeting` : !own.repeat && !own.series && (own.start !== inv.start || own.end !== inv.end) && `${state.messages.some((m) => m.invite?.uid === inv.uid && m.date > message.date && m.invite.method === 'REQUEST') ? 'This has changed since' : 'Your calendar still has'}: ${whenText(own)}`);
  const reply = async (s) => { setGoing(s); const ok = await answer(s, { message, comment: note?.trim() }); setGoing(null); if (ok) setNote(null); };
  const add = () => transact(`Added to ${cal.name}`, (t) => t.add('events', { id: uid('e'), uid: inv.uid, calendar: cal.id, title: inv.title, start: inv.start, end: inv.end, allDay: !!inv.allDay, location: inv.location || '', online: !!inv.online, notes: inv.notes || '', repeat: STEPS[inv.repeat] ? inv.repeat : null, organizer: null, guests: [], response: null, reminder: inv.allDay ? null : 60 }));
  return html`<section class="cal-inv" aria-label=${`Invitation: ${inv.title}`} style=${{ '--c': cal?.color }}><div class="in">
    <div class="what">
      <h3 class=${(status === 'no' && asked) || own?.cancelled ? 'gone' : ''}>${inv.title || '(No title)'}</h3>
      <div class="facts">
        <div><${Icon} n="clock" size=${16} /><p>${whenLines(inv)}${text && html`<small>${text}</small>`}</p></div>
        ${news && html`<div class="is-maybe"><${Icon} n="triangle-alert" size=${16} /><p>${news}</p></div>`}
        ${(inv.location || inv.online) && html`<div><${Icon} n=${inv.location ? 'map-pin' : 'video'} size=${16} /><p>${[inv.location, inv.online && (inv.location ? 'and online' : 'Online meeting')].filter(Boolean).join(' ')}</p></div>`}
        ${!plain && html`<div><${Icon} n="users" size=${16} /><ul class="guests"><li><span class="clip">${mine(host) ? 'You' : nameOf(host)}</span><small>Organiser</small></li>${first.map((g) => { const s = mine(g) && asked ? status : known(g.status); return html`<li key=${g.email}><span class="clip" title=${g.email}>${mine(g) ? 'You' : g.name || g.email}</span><small class=${`is-${s}`}>${STATUS[s].label}</small></li>`; })}${seen.length > 4 && html`<li><small>and ${seen.length - 4} more</small></li>`}</ul></div>`}
      </div>
    </div>
    ${!inv.allDay && inv.end - inv.start < DAY && !own?.cancelled && html`<${DayStrip} inv=${inv} same=${same} busy=${busy} />`}
    ${note !== null && html`<div class="note"><input type="text" aria-label=${`Note for ${nameOf(host)}`} placeholder=${`Note for ${nameOf(host)}, sent with your answer`} maxlength="1000" value=${note} ref=${field} onInput=${(e) => setNote(e.target.value)} /></div>`}
    <div class="acts">${asked && !own?.cancelled && (!own || canWrite(cal)) && html`<${Answers} value=${status} again=${!!note?.trim() && !going} onAnswer=${backend ? (s) => { if (!going) reply(s); } : (s) => answer(s, { message })} />`}${plain && html`<${Btn} icon="calendar-plus" onClick=${add}>Add to calendar<//>`}
      ${backend && asked && !own?.cancelled && note === null && html`<${Btn} kind="quiet" icon="message-square" onClick=${() => setNote('')}>Add a note<//>`}<${Btn} kind="quiet" icon="calendar" onClick=${() => (backend && own ? openEvent(own.id, { start: inv.start }) : showCalendar(inv.start))}>${backend && own ? 'Show the event' : 'Open calendar'}<//></div>
  </div></section>`;
}
/** The hours around an invitation, with own events beside it. */
function DayStrip({ inv, same, busy }) {
  const day = startOfDay(inv.start), next = addDays(day, 1), a = minutesOf(inv.start), b = inv.end >= next ? 1440 : minutesOf(inv.end), H = 36;
  let from = Math.max(0, Math.floor(a / 60) - 1), to = Math.min(24, Math.ceil(b / 60) + 1);
  if (to - from > 6) to = from + 6;
  const at = (m) => ((m - from * 60) / 60) * H;
  const list = occurrences(onDay(day, from * 60), onDay(day, to * 60), { hidden: true }).filter((o) => !o.long && !o.gone && !same(o.e));
  const blocks = pack([{ me: true, from: a, to: b }, ...list.flatMap((o) => pieces(o, [day]))].map((s) => ({ ...s, from: Math.max(s.from, from * 60), to: Math.min(s.to, to * 60) })), (18 / H) * 60);
  return html`<div class="strip">
    <div class="sday" style=${{ height: (to - from) * H, '--h': `${H}px` }} role="img" aria-label=${busy.length ? clashText(busy) : 'You are free at this time'}>
      ${Array.from({ length: to - from }, (_, i) => html`<small key=${i} class="num" style=${{ top: i * H }}>${hourLabel(from + i)}</small>`)}
      <div class="lane">${blocks.map((s, i) => html`<div key=${s.me ? 'me' : `${s.o.key}${i}`} class=${cx('ev', s.me ? 'this' : 'other')} style=${{ '--c': s.me ? undefined : s.o.c.color, top: at(s.from), height: Math.max(18, at(s.to) - at(s.from)) - 1, left: `${(s.col / s.cols) * 100}%`, width: `calc(${(s.wide / s.cols) * 100}% - 2px)` }}><span class="clip">${s.me ? inv.title : s.o.e.title}</span></div>`)}</div>
    </div>
    <${Free} list=${busy} /></div>`;
}

// --- reminders -----------------------------------------------------------------------------------
let checked = Date.now() - MIN;
const reminded = new Set();
/** Called every 5 seconds by main.js: says when an event is about to start, once for each. */
export function checkReminders() {
  const now = Date.now(), since = checked;
  checked = now;
  if (!state) return; // each event has its own reminder, "none" included; the setting is about new mail
  const ahead = Math.max(0, ...state.events.map((e) => Number(e.reminder) || 0)) * MIN;
  for (const o of occurrences(since - DAY, now + ahead + MIN, { hidden: true })) {
    const at = o.start - Number(o.e.reminder) * MIN, id = `${o.key}/${at}`;
    if (o.e.reminder == null || o.status === 'no' || at <= since || at > now || reminded.has(id)) continue;
    reminded.add(id);
    const left = Math.round((o.start - now) / MIN), name = o.e.title || 'An event';
    toast(left < 1 ? `${name} starts now` : left < 60 ? `${name} starts in ${many(left, 'minute')}` : `${name}: ${o.allDay ? fmtDate(o.start) : fmtWhen(o.start)}`, { action: 'Open', icon: 'bell', ms: 15000, onAction: () => { if (byId('events', o.e.id)) openEvent(o.e.id, { start: o.start }); else toast('That event is no longer in the calendar'); } });
  }
}

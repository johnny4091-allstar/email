// A notification before an event starts, once per reminder and for every day of a repeating event, also while the app is in
// the background: the time of the next one is given to host.wakeAt(), which wakes the app for it.
import { shownDays } from './model.js';
import { localDate, DAY } from './zones.js';

/** Times in milliseconds; tests shorten them. `late`: a reminder that is this old is not worth much any more when the event has started. */
export const tuning = { ahead: 35 * DAY, late: 15 * 60000, settle: 1000, set: 60000 };
const MIN = 60000, KEY = 'planner';

/** Reminders of one event as minutes before the start. The list from the server counts only while the person has not chosen another one. */
const minutesOf = (e) => (e.reminder == null ? [] : e.reminders?.includes(e.reminder) ? e.reminders : [Number(e.reminder)]).filter((m) => Number.isFinite(m));
/** The starts of an event between two moments. */
function startsOf(e, from, to) {
  if (!e.repeat) return e.start >= from && e.start <= to ? [e.start] : [];
  const skip = new Set(e.skip || []);
  return shownDays(e.repeat, e.start, Math.max(from, e.start), to).filter((t) => !skip.has(localDate(t)));
}
/** All reminders due between two moments: [{ id, at, start, event }] in order of time. */
export function remindersOf(events, from, to) {
  const out = [];
  for (const e of events) {
    if (e.response === 'no' || e.cancelled || !Number.isFinite(e.start)) continue;
    for (const m of minutesOf(e)) for (const start of startsOf(e, from + m * MIN, to + m * MIN)) {
      const at = start - m * MIN;
      if (e.seenAt && e.seenAt >= at) continue; // dismissed on another device
      out.push({ id: `${e.id}/${start}/${m}`, at, start, event: e });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export function textFor({ event: e, start }, now = Date.now()) {
  const left = Math.round((start - now) / MIN), show = (o) => new Intl.DateTimeFormat(undefined, o).format(start), clock = { hour: '2-digit', minute: '2-digit' }, days = Math.round((Date.parse(localDate(start)) - Date.parse(localDate(now))) / DAY);
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : show({ weekday: 'long', day: 'numeric', month: 'long' });
  const when = e.allDay ? day : left < -1 ? `Started at ${show(clock)}` : left < 1 ? 'Starts now' : left < 60 ? `Starts in ${plural(left, 'minute')}` : `${day} at ${show(clock)}`;
  return { title: String(e.title || 'Event').slice(0, 200), body: [when, String(e.location || '').replace(/\s+/g, ' ').slice(0, 200)].filter(Boolean).join(' · ') };
}

export function createReminders(ctx, ledger) {
  const { db, store, host, lock } = ctx;
  const hushed = new Set(); // accounts whose calendar arrives for the first time
  let timer = null, soon = null, stopped = false;
  const calendars = async () => new Map((await store.docs('calendars')).map((c) => [c.id, c.account || null]));
  async function events() {
    const cals = await calendars();
    return (await store.docs('events')).filter((e) => cals.has(e.calendar)).map((e) => ({ ...e, account: cals.get(e.calendar) }));
  }
  const noted = (list) => (list.length ? db.run(...list.map((r) => ['INSERT OR IGNORE INTO planner_reminded (id, at) VALUES (?, ?)', [r.id, r.at]])) : null);

  /** Show what is due and ask to be woken for the next one. */
  const check = () => lock('planner:reminders', async () => {
    clearTimeout(timer); timer = null;
    if (stopped) return;
    await ledger.open();
    const now = Date.now(), all = await events(), before = Math.max(0, ...all.flatMap(minutesOf)) * MIN;
    const due = remindersOf(all, now - before - DAY, now).filter((r) => (r.event.allDay ? r.start + DAY > now : Math.max(r.start + tuning.late, 0) > now));
    const known = new Set(due.length ? (await db.all('SELECT id FROM planner_reminded')).map((r) => r.id) : []), fresh = due.filter((r) => !known.has(r.id));
    for (const r of fresh) {
      // Written down first: a reminder that is lost in a crash is better than one that comes again and again.
      const [done] = await db.run(['INSERT OR IGNORE INTO planner_reminded (id, at) VALUES (?, ?)', [r.id, r.at]]);
      if (!done.changes || hushed.has(r.event.account)) continue;
      try { await host.notify?.({ id: `event/${r.event.id}`, ...textFor(r, now), account: r.event.account || undefined, event: r.event.id, start: r.start, actions: [] }); } catch (e) { ctx.log('warn', `planner: a reminder could not be shown (${e?.name})`); }
    }
    await db.run(['DELETE FROM planner_reminded WHERE at < ?', [now - before - 40 * DAY]]);
    const [next] = remindersOf(all, now + 1, now + tuning.ahead);
    await host.wakeAt?.(KEY, next ? next.at : now + tuning.ahead - DAY);
    if (!host.wakeAt && next) { timer = setTimeout(() => check().catch(() => {}), Math.min(next.at - now, 2 ** 31 - 1)); timer.unref?.(); }
  });
  return {
    check,
    /** Events changed: work out the next reminder again, in a moment. */
    changed(ops = []) {
      for (const op of ops) if (op.c === 'events' && op.kind === 'remove') Promise.resolve(host.dismiss?.(`event/${op.id}`)).catch(() => {});
      if (stopped || soon) return;
      soon = setTimeout(() => { soon = null; check().catch((e) => ctx.log('error', `planner: ${e?.stack || e}`)); }, tuning.settle);
      soon.unref?.();
    },
    /** The person made or moved an event whose reminder is over already: they know. */
    async passed(ids) {
      const now = Date.now(), all = (await events()).filter((e) => ids.has(e.id));
      await noted(remindersOf(all, now - 60 * DAY, now - tuning.set));
    },
    /** While the calendars of an account arrive for the first time, what is due in them is old news. */
    async hush(account, job) { hushed.add(account); try { return await job(); } finally { await check().catch(() => {}); hushed.delete(account); } },
    stop() { stopped = true; clearTimeout(timer); clearTimeout(soon); soon = null; }, start() { stopped = false; },
  };
}

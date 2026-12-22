// Calendars, events and contacts: synced with the accounts' servers, plus invitations and reminders.
//
//   books.js      which calendars and address books there are, and when they are synced
//   ledger.js     the device's copy, and how changes travel in both directions
//   dav.js        CalDAV and CardDAV;  google.js  Google;  ../graph/planner.js  Microsoft
//   meetings.js   invitations, answers and what guests are told
//   reminders.js  notifications before an event starts
//   model.js, rules.js, zones.js, ical.js, vcard.js, lines.js, xml.js   the formats
import { createLedger } from './ledger.js';
import { createBooks, pace } from './books.js';
import { createDav } from './dav.js';

export function createPlanner(ctx) {
  const hooks = {}, ledger = createLedger(ctx, hooks);
  const books = createBooks(ctx, ledger, { dav: createDav(ctx) }, hooks);
  const timers = new Map(), offs = [], running = new Set();
  let started = false;

  const track = (p) => { running.add(p); p.finally(() => running.delete(p)).catch(() => {}); return p; };
  /** Look after an account at a time; an earlier time wins. */
  function at(id, time, options) {
    if (!started || time === Infinity) return;
    const old = timers.get(id);
    if (old && old.time <= time) return;
    clearTimeout(old?.timer);
    const timer = setTimeout(() => { timers.delete(id); go(id, options).catch(() => {}); }, Math.min(Math.max(0, time - Date.now()), 2 ** 31 - 1));
    timer?.unref?.();
    timers.set(id, { time, timer });
  }
  async function go(id, options) {
    if (!started) return;
    if (!books.online()) return; // 'online' starts again
    at(id, await track(books.sync(id, options)), { pushOnly: true, reason: 'changes' });
  }
  const everyone = async () => (await ctx.store.accounts()).map((a) => a.id);
  hooks.soon = () => everyone().then((ids) => ids.forEach((id) => at(id, Date.now() + pace.soon, { pushOnly: true, reason: 'changes' }))).catch(() => {});
  let poll = null, last = 0;
  async function round(reason) {
    clearTimeout(poll);
    if (!started) return;
    poll = setTimeout(() => round('poll').catch(() => {}), pace.poll);
    poll?.unref?.();
    if (Date.now() - last < pace.again && reason !== 'poll') return;
    last = Date.now();
    for (const id of await everyone()) await go(id, { reason });
  }

  return {
    ledger, books,
    methods: { calendarTrouble: async () => books.troubles() },
    /** Called while the change is being saved, so it only takes notes. */
    onCommit(changes) {
      const now = Date.now();
      let work = false;
      for (const { op } of changes) if (['events', 'contacts'].includes(op.c)) { ledger.since.set(op.id ?? op.item.id, now); work = true; }
      if (work) hooks.soon();
    },
    async start() {
      started = true; books.start();
      await ledger.open();
      for (const e of ['online', 'resume']) offs.push(ctx.host.on?.(e, () => round(e).catch(() => {})));
      poll = setTimeout(() => round('poll').catch(() => {}), pace.poll);
      poll?.unref?.();
    },
    async stop() {
      started = false; books.stop();
      clearTimeout(poll); timers.forEach((t) => clearTimeout(t.timer)); timers.clear();
      offs.splice(0).forEach((off) => off?.());
      await Promise.race([Promise.allSettled([...running]), new Promise((r) => { setTimeout(r, 3000); })]);
    },
    async syncAccount(account, { reason } = {}) {
      last = Date.now();
      at(account.id, await track(books.sync(account.id, { reason })), { pushOnly: true, reason: 'changes' });
    },
    removeAccount: (account) => books.forget(account),
  };
}

// Calendars, events and contacts: synced with the accounts' servers, plus invitations and reminders.
//
//   books.js      which calendars and address books there are, and when they are synced
//   ledger.js     the device's copy, and how changes travel in both directions
//   dav.js        CalDAV and CardDAV;  google.js  Google;  ../graph/planner.js  Microsoft
//   meetings.js   invitations, answers and what guests are told
//   reminders.js  notifications before an event starts
//   model.js, rules.js, zones.js, ical.js, vcard.js, lines.js, xml.js   the formats
import { MailError } from '../util.js';
import { createLedger } from './ledger.js';
import { createBooks, pace } from './books.js';
import { createDav } from './dav.js';
import { createGoogle } from './google.js';
import { createGraphPlanner } from '../graph/planner.js';
import { createMeetings, complete } from './meetings.js';
import { createReminders } from './reminders.js';

export function createPlanner(ctx) {
  const hooks = { complete }, ledger = createLedger(ctx, hooks);
  const books = createBooks(ctx, ledger, { dav: createDav(ctx), google: createGoogle(ctx), graph: createGraphPlanner(ctx) }, hooks);
  const meetings = createMeetings(ctx, ledger, books, hooks), reminders = createReminders(ctx, ledger);
  const timers = new Map(), offs = [], running = new Set();
  let started = false;

  const track = (p) => { running.add(p); p.finally(() => running.delete(p)).catch(() => {}); return p; };
  const oops = (e) => ctx.log('error', `planner: ${e?.stack || e}`);
  /** Do something at a time; an earlier time for the same thing wins. */
  function at(id, time, job) {
    if (!started || !Number.isFinite(time)) return;
    const old = timers.get(id);
    if (old && old.time <= time) { if (job.full) old.job.full = true; return; }
    clearTimeout(old?.timer);
    const entry = { time, job: { ...job, full: job.full || old?.job.full } };
    entry.timer = setTimeout(() => { timers.delete(id); track(work(id, entry.job)).catch(oops); }, Math.min(Math.max(0, time - Date.now()), 2 ** 31 - 1));
    entry.timer?.unref?.();
    timers.set(id, entry);
  }
  async function work(id, { full = false, reason = 'changes' } = {}) {
    if (!started) return;
    if (id === 'wishes') { at('wishes', await meetings.run(), {}); return; }
    if (!books.online()) return; // 'online' starts again
    at(id, await one(id, { reason, pushOnly: !full }), {});
  }
  /** One account: its calendars and address books, the invitations in its mail, and what people still have to be told. */
  async function one(id, options) {
    let next = await books.sync(id, options);
    const account = await ctx.store.account(id);
    if (account && !options.pushOnly) try { const more = await meetings.mailbox(account); if (await books.unsent(account)) next = Math.min(next, await books.sync(id, { ...options, pushOnly: true })); if (more) at(id, Date.now() + pace.soon, { full: true }); } catch (e) { if (!(e instanceof MailError)) oops(e); }
    at('wishes', await meetings.run().catch((e) => { oops(e); return Date.now() + pace.again; }), {});
    return next;
  }
  const everyone = async () => (await ctx.store.accounts()).map((a) => a.id);
  const soon = (job) => everyone().then((ids) => ids.forEach((id) => at(id, Date.now() + pace.soon, job))).catch(() => {});
  Object.assign(hooks, {
    soon: () => { if (started) soon({}); }, look: (id) => at(id, Date.now() + pace.soon, { full: true }), at: (time) => at('wishes', time, {}),
    told: meetings.told, changed: (ops) => reminders.changed(ops), first: (id, job) => reminders.hush(id, job),
    noted: (changes) => { for (const { op } of changes) ledger.since.set(op.id ?? op.item?.id, Date.now()); },
  });
  const passes = new Map();
  let poll = null, last = 0;
  async function round(reason) {
    clearTimeout(poll);
    if (!started) return;
    poll = setTimeout(() => round('poll').catch(oops), pace.poll);
    poll?.unref?.();
    if (reason !== 'poll') await reminders.check();
    if (Date.now() - last < pace.again && reason !== 'poll') { soon({}); return; }
    last = Date.now();
    for (const id of await everyone()) await track(work(id, { full: true, reason }));
  }
  // Heard also in a short run in the background, where start() is not called.
  ctx.host.on?.('wake', ({ keys } = {}) => (!keys || keys.includes('planner') ? track(reminders.check()).catch(oops) : undefined));

  const photos = new Map();
  return {
    ledger, books, meetings, reminders,
    /** An invitation, or an answer to one, was stored with its message: the event it belongs to changes with it. */
    incoming: (message) => track(meetings.incoming(message)).catch((e) => { if (!(e instanceof MailError)) oops(e); return false; }),
    methods: {
      ...meetings.methods,
      /** Trouble with calendars and address books: [{ account, what: 'calendar' | 'contacts', code, message }]. The mail may be fine. */
      calendarTrouble: async () => books.troubles(),
      /** The picture of a contact: { url } with a data: address, or null. */
      async contactPhoto({ id }) {
        await ledger.open();
        const doc = await ledger.docRow('contacts', id), row = doc?.remote && (await ledger.item('contacts', doc.remote.home, doc.remote.key)), account = row?.raw && doc.json.photo && (await ctx.store.account(doc.remote.account));
        if (!account) return null;
        const sign = `${id} ${doc.json.photo} ${row.etag}`;
        if (!photos.has(sign)) {
          if (photos.size > 300) photos.delete(photos.keys().next().value);
          photos.set(sign, books.open(account, 'contacts').then((b) => { const home = b?.homes.get(doc.remote.home); return home ? b.adapter.photo(account, home, row.raw) : null; }).then((p) => (p && /^image\/(png|jpeg|gif|webp)$/.test(p.type) && /^[A-Za-z0-9+/=]+$/.test(p.data) ? { url: `data:${p.type};base64,${p.data}` } : null)).catch((e) => { photos.delete(sign); if (!(e instanceof MailError)) throw e; return null; }));
        }
        return photos.get(sign);
      },
    },
    /** Called while the change is being saved, so it only takes notes. */
    onCommit(changes) {
      const mine = changes.filter(({ op }) => ['events', 'contacts'].includes(op.c)), events = mine.filter(({ op }) => op.c === 'events');
      if (mine.length) { hooks.noted(mine); hooks.soon(); }
      if (events.length) {
        reminders.changed(events.map((x) => x.op));
        const ids = new Set(events.filter(({ op, before, after }) => after && op.kind !== 'remove' && ['start', 'reminder', 'repeat'].some((k) => before?.[k] !== after[k])).map(({ after }) => after.id));
        if (ids.size) track(ledger.open().then(() => reminders.passed(ids))).catch(oops);
      }
      if (changes.some(({ op }) => op.c === 'accounts')) soon({ full: true }); // sync of calendar or contacts was switched on or off
    },
    async start() {
      started = true; books.start(); reminders.start();
      await ledger.open();
      for (const e of ['online', 'resume']) offs.push(ctx.host.on?.(e, () => round(e).catch(oops)));
      poll = setTimeout(() => round('poll').catch(oops), pace.poll);
      poll?.unref?.();
      await reminders.check();
      at('wishes', Date.now() + pace.soon, {});
    },
    async stop() {
      started = false; books.stop(); reminders.stop();
      clearTimeout(poll); timers.forEach((t) => clearTimeout(t.timer)); timers.clear();
      offs.splice(0).forEach((off) => off?.());
      let t;
      await Promise.race([Promise.allSettled([...running]), new Promise((r) => { t = setTimeout(r, 3000); })]);
      clearTimeout(t);
    },
    /**
     * With every check for mail. Never throws: trouble with a calendar must not mark the mailbox as broken. Rules and notifications
     * come after this, so a slow calendar server is waited for only a while; its pass goes on, and the next check joins it.
     */
    async syncAccount({ id }, { reason } = {}) {
      last = Date.now();
      if (!passes.has(id)) passes.set(id, track(one(id, { reason })).then((next) => at(id, next, {})).catch(oops).finally(() => passes.delete(id)));
      let t;
      await Promise.race([passes.get(id), new Promise((r) => { t = setTimeout(r, pace.wait); })]);
      clearTimeout(t);
    },
    removeAccount: (account) => { clearTimeout(timers.get(account.id)?.timer); timers.delete(account.id); return books.forget(account); },
  };
}

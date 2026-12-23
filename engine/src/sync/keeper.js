// Looks after one account: when to look, in which order, what to do after a failure. The work itself is in pull and push.
import { MailError } from '../util.js';
import { Line, Refused, connect, pauseAfter, tuning } from './line.js';
import { BATCH, gmailOf } from './pull.js';
import { createState } from './push.js';

const MINUTE = 60000, HOUR = 60 * MINUTE, FIRST_LOOK = 50;
/** Folders in the order people miss them. */
const ORDER = ['inbox', 'sent', 'drafts', 'archive', null, 'trash', 'junk'];
export const readable = (r) => !r.dropped && !r.extra.noselect && !r.extra.virtual;
const needsMore = (r, days) => readable(r) && !r.extra.gone && (!r.extra.filled || (r.extra.days !== 0 && (days === 0 || days > r.extra.days)));

/** The password could not be found on this device just now. No server has heard of it, so asking again soon harms nobody. */
const HERE_ONLY = ['missing', 'unreadable'];
/** The server refused to show it a moment ago. It is tried again after an hour, and nobody waits for it. */
const unreadable = (r) => r.failed > Date.now() - HOUR;

export class Keeper {
  constructor(ctx, kit, id) {
    Object.assign(this, { ctx, kit, id, line: new Line(ctx, id), state: createState(), live: false, stopped: false, healed: false, failing: false, busyTimes: 0, deepAt: 0, timers: new Map(), chain: Promise.resolve(), wakes: new Set(), ear: null, hears: false, filling: null, passing: null, listening: null });
  }
  async gm() { return gmailOf(await this.kit.book.rows(this.id)); }
  run(job, options) { return this.line.run(job, options); }

  // --- one after the other --------------------------------------------------------------------------------
  /** Looks and passes never overlap: they share what is known about the folders. */
  turn(job) { const next = this.chain.then(job, job); this.chain = next.catch(() => {}); return next; }
  /** Do something soon. Several wishes for the same thing become one. */
  kick(what, delay = 0) {
    if (this.stopped || !this.live) return;
    const at = Date.now() + delay, old = this.timers.get(what);
    if (old && old.at <= at) return;
    clearTimeout(old?.timer);
    this.timers.set(what, { at, timer: setTimeout(() => { this.timers.delete(what); this.guard(() => this[what]()); }, Math.min(delay, 2 ** 31 - 1)) });
  }
  /** Our own work: nobody waits for the answer, so a failure becomes the account's state. */
  async guard(job) {
    try { await job(); this.well(); } catch (e) { this.trouble(e); }
  }
  well() { this.busyTimes = 0; if (this.failing && !this.stopped) { this.failing = false; this.ctx.status(this.id, 'idle'); } }
  trouble(e) {
    if (this.stopped || e?.code === 'cancelled') return;
    // Being turned away for a moment is normal at the large providers and not worth a warning at once.
    if (e?.code !== 'busy' || ++this.busyTimes > 3) { this.failing = true; this.ctx.fail(this.id, e); }
    if (['signin', 'auth', 'tls', 'invalid', 'refused'].includes(e?.code) && !HERE_ONLY.includes(e.reason)) this.line.until = Math.max(this.line.until, Date.now() + 30 * MINUTE); // trying a wrong password again and again locks accounts
    this.kick('full', Math.max(tuning.pauses[0], this.line.until - Date.now()) + 100);
  }

  // --- a full pass ----------------------------------------------------------------------------------------
  /** Everything once: folders, wishes, every folder where something changed. Whoever asks while one is waiting to begin shares it. */
  pass(options = {}) {
    if (this.waiting) { Object.assign(this.waiting.options, options); return this.waiting.promise; }
    const mine = { options: { ...options } };
    mine.promise = this.turn(() => { this.waiting = null; return this.everything(mine.options); });
    this.waiting = mine;
    return mine.promise;
  }
  full() { return this.pass(); }
  async everything({ deep = false } = {}) {
    const { ctx, id, state } = this, { pull, folders, push } = this.kit, account = await ctx.store.account(id);
    if (!account) throw new MailError('cancelled', 'This account was removed.');
    if (!this.healed) { await pull.heal(id); this.healed = true; }
    const missing = await pull.limbo(id);
    const refused = await this.run(async (client) => {
      await folders.refresh(client, account);
      const out = await folders.push(client, id, { toTrash: (row) => push.empty(client, id, row, state) });
      const rows = await this.kit.book.rows(id), added = rows.filter((r) => r.isNew);
      await pull.regroup(client, id, added.map((r) => r.path)); added.forEach((r) => { r.isNew = false; });
      await pull.countViews(id, rows);
      return out;
    }, { again: true });
    for (const text of refused) ctx.emit('toast', { text });
    state.folders = false;
    for (const x of state.held) state.skip.delete(x); // they waited for a folder
    state.held.clear();
    await this.push();

    const compare = deep || Date.now() - this.deepAt > 60 * MINUTE, rows = await this.kit.book.rows(id);
    const due = rows.filter((r) => readable(r) && r.uidnext && (state.look.has(r) || pull.due(r, { deep: compare }))).sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role));
    for (const row of due) await this.look(row, { deep: compare });
    if (compare) this.deepAt = Date.now();
    await this.settle(missing);
    if (await push.found(id, state)) this.kick('push', 100);
    if (rows.some((r) => r.extra.gone)) this.kick('full', tuning.grace + 1000);
    if (this.live) { this.kick('full', (this.hears ? 5 : 2) * MINUTE * (0.85 + Math.random() * 0.3)); this.listen(); this.fill(); }
  }
  /** Look at one folder and take in what is new. */
  async look(row, { deep = false } = {}) {
    const { id, state } = this, { pull } = this.kit, since = row.extra.checked ?? null;
    state.look.delete(row);
    if (!readable(row)) return;
    let found;
    try { found = await this.run(async (client) => pull.look(client, id, row, { deep, gm: await this.gm() }), { again: true }); } catch (e) {
      if (!(e instanceof Refused)) throw e;
      state.folders = true; // renamed or deleted a moment ago, or locked: other folders can still be read
      this.kick('full', 5000);
      return;
    }
    for (let end = found.strays.length; end > 0; end -= BATCH) await this.run(async (client) => pull.take(client, id, row, found.strays.slice(Math.max(0, end - BATCH), end), { gm: await this.gm() }), { again: true });
    if (found.strays.length) await this.run((client) => pull.finished(client, row), { again: true });
    if (!found.news.length) return;
    const last = found.news.at(-1), arrivals = row.role === 'inbox' || row.extra.all;
    for (let end = found.news.length; end > 0; end -= BATCH) { // the newest first; `uidnext` moves only when all of them are here
      const part = found.news.slice(Math.max(0, end - BATCH), end);
      const { arrived } = await this.run(async (client) => pull.take(client, id, row, part, { gm: await this.gm(), since: arrivals ? since : null }), { again: true });
      if (arrived.length) await this.arrive(row, arrived);
    }
    await this.run(() => pull.seen(row, last));
  }
  /** New mail in the inbox: rules and blocked senders first, then it is stored, then notifications and automatic answers. */
  async arrive(row, items) {
    const { ctx, id } = this, { arrivals } = ctx.parts, account = await ctx.store.account(id);
    if (!account) return;
    const report = (what, e) => ctx.log('error', `${what}: ${e?.stack || e}`);
    try {
      const sorted = new Map(((await arrivals?.sort?.(account, items.map((x) => x.entry))) || []).filter((m) => m?.id).map((m) => [m.id, m]));
      for (const x of items) if (sorted.has(x.entry.id)) x.entry = { ...sorted.get(x.entry.id), account: id };
    } catch (e) { report('sorting new mail', e); } // unsorted mail is better than no mail
    const stored = await this.run(() => this.kit.pull.insert(id, row, items));
    if (!stored.length) return;
    try { await arrivals?.arrived?.(account, stored.map((x) => x.entry)); } catch (e) { report('new mail', e); }
    this.kick('push', 100); // a rule may have moved some of it
  }
  /** Messages that are nowhere any more. They are looked for in folders not read yet, and only then forgotten. */
  async settle(missing) {
    const { id } = this, { pull, book } = this.kit;
    let lost = await pull.limbo(id);
    const sure = new Map([...lost].filter(([k]) => missing.has(k)));
    if ([...lost.keys()].some((k) => !missing.has(k))) this.again = true; // went missing just now: one more pass to be sure
    const open = (await book.rows(id)).filter((r) => readable(r) && !r.extra.filled && !unreadable(r));
    if (sure.size && open.length) {
      if (sure.size > 200) return; // a folder is being read anew; most of them will turn up there
      const ids = [...new Set(sure.values())].filter((x) => x && !x.startsWith('none-'));
      for (const [k, v] of sure) if (!ids.includes(v)) sure.delete(k);
      for (const row of open) await this.run(async (client) => { const gm = await this.gm(); if (!row.uidnext) await pull.look(client, id, row, { gm }); await pull.seek(client, id, row, ids, gm); }, { again: true }).catch((e) => { if (!(e instanceof Refused)) throw e; });
    }
    if (sure.size) await this.run(() => pull.settle(id, new Set(sure.keys())));
    lost = null;
    if (this.again) { this.again = false; this.kick('full', 400); }
  }

  // --- the person's wishes ----------------------------------------------------------------------------------
  push() {
    // One at a time. A wish that comes in meanwhile is seen by the run that follows.
    const next = (this.pushing || Promise.resolve()).then(() => this.carryOut(), () => this.carryOut());
    this.pushing = next.catch(() => {});
    return next;
  }
  async carryOut() {
    const { id, state } = this, { push } = this.kit;
    await push.work(id, state);
    if (state.folders) this.kick('full', 500); else if (state.look.size) this.kick('peek', 300);
    const at = await push.due(id), waiting = [...state.skip.values()].filter((t) => t > Date.now());
    for (const [k, t] of state.skip) if (t <= Date.now()) { state.skip.delete(k); state.astray.delete(k); }
    if (at || waiting.length) this.kick('push', Math.max(200, Math.min(at || Infinity, ...waiting) - Date.now() + 100));
  }
  /** Something happened in the inbox, or in folders we changed ourselves. */
  peek() {
    return this.turn(async () => {
      if (!this.healed) return this.everything();
      const rows = [...this.state.look];
      for (const row of rows) await this.look(row);
      if (await this.kit.push.found(this.id, this.state)) this.kick('push', 100);
      if ((await this.kit.pull.limbo(this.id)).size) this.kick('full', 700);
    });
  }
  async inbox() {
    const gm = await this.gm(), row = gm ? gm.all : await this.kit.book.byUi(this.id, 'inbox');
    if (!row?.uidnext) return this.pass();
    row.hint = true;
    this.state.look.add(row);
    return this.peek();
  }

  // --- the first reading --------------------------------------------------------------------------------------
  /** Read what is not here yet, the newest of every folder first, a batch at a time, behind everything else. */
  fill({ rounds = Infinity } = {}) {
    this.filling ??= this.readAll(rounds).finally(() => { this.filling = null; });
    if (rounds === Infinity && this.live) this.filling.catch((e) => this.trouble(e));
    return this.filling;
  }
  async readAll(rounds) {
    const { ctx, id } = this, { pull, book } = this.kit;
    let done = 0, told = false, shown = 0;
    for (let i = 0; i < rounds && !this.stopped; i++) {
      const account = await ctx.store.account(id), days = account?.private?.sync?.days ?? 90, rows = (await book.rows(id)).filter((r) => needsMore(r, days) && !unreadable(r));
      if (!account || !rows.length) break;
      const rank = (r) => (r.rounds || 0) * (r.role === 'inbox' || r.extra.all ? 1 : 2) + ORDER.indexOf(r.role) / 100 + (r.role === 'inbox' || r.extra.all ? 0 : 0.5);
      const row = rows.sort((a, b) => rank(a) - rank(b))[0];
      if (!told) { told = true; ctx.status(id, 'syncing', 'Fetching your mail', 0); }
      try {
        done += await this.run(async (client) => {
          const gm = await this.gm();
          if (!row.uidnext) await pull.look(client, id, row, { gm });
          if (!row.todo) await pull.plan(client, row, days, gm);
          const part = row.todo.slice(-(row.rounds ? BATCH : FIRST_LOOK));
          if (part.length) { await pull.take(client, id, row, part, { gm }); row.todo?.splice(-part.length); }
          row.rounds = (row.rounds || 0) + 1;
          if (row.todo && !row.todo.length) { await pull.filled(client, row, days); await pull.countViews(id, await book.rows(id)); }
          return part.length;
        }, { level: 0, again: true });
      } catch (e) {
        if (!(e instanceof Refused)) { if (told && this.live) this.failing = true; throw e; }
        row.failed = Date.now(); // a folder that cannot be read must not stop the others
        continue;
      }
      const left = rows.reduce((n, r) => n + (r.todo ? r.todo.length : Math.min(r.now?.exists || 0, 1000)), 0);
      shown = Math.max(shown, Math.min(0.99, done / Math.max(1, done + left)));
      ctx.status(id, 'syncing', 'Fetching your mail', shown);
    }
    if (!told) return;
    if (!this.stopped) ctx.status(id, 'idle');
    if ((await pull.limbo(id)).size) this.kick('full', 500);
  }

  // --- listening ------------------------------------------------------------------------------------------------
  /** A second connection that waits for news in the inbox, so that mail shows up the moment it arrives. */
  listen() { this.listening ??= this.hear().catch(() => {}).finally(() => { this.listening = null; this.hears = false; }); }
  async hear() {
    for (let failures = 0; this.live && !this.stopped;) {
      const inbox = await this.kit.book.byUi(this.id, 'inbox');
      if (!inbox) return;
      let client;
      try {
        client = await connect(this.ctx, this.id, { idle: true, opening: (c) => { this.ear = c; if (this.stopped) c.close(); } });
        if (!client.capabilities.has('IDLE')) { client.close(); return; } // then the full passes come more often
        client.on('exists', (e) => { if (e.count > e.prevCount) this.kick('inbox', 50); });
        client.on('expunge', () => this.kick('inbox', 800));
        client.on('flags', () => this.kick('inbox', 800));
        const closed = new Promise((r) => { client.once('close', r); });
        await client.mailboxOpen(inbox.path, { readOnly: true });
        this.hears = true; failures = 0;
        this.kick('inbox', 200); // whatever came while nobody was listening
        const since = Date.now();
        if (client.usable) await closed;
        this.hears = false;
        if (Date.now() - since < 20000) failures++;
      } catch (e) {
        failures++;
        client?.close();
        if (['signin', 'auth', 'tls', 'invalid'].includes(e?.code)) return; // the working connection reports it
        if (e?.code === 'busy') failures = Math.max(failures, 7); // too many connections: do with one for a while
      }
      this.ear = null;
      if (failures) await this.pause(pauseAfter(failures));
    }
  }
  pause(ms) { return this.stopped ? null : new Promise((r) => { const go = () => { clearTimeout(t); this.wakes.delete(go); r(); }, t = setTimeout(go, ms); this.wakes.add(go); }); }

  // --- life -----------------------------------------------------------------------------------------------------
  /** The network came back, or the computer woke up. Old connections may only look alive. */
  async refresh() {
    if (!this.live || this.stopped) return;
    this.line.forgive();
    const ear = this.ear;
    if (ear?.usable) { const late = setTimeout(() => ear.close(), 8000); ear.noop().catch(() => ear.close()).finally(() => clearTimeout(late)); }
    await this.line.check();
    [...this.wakes].forEach((go) => go());
    this.kick('full', 100);
  }
  /** Other servers, another password: connections made with the old ones are of no use. */
  renew(account) {
    const key = JSON.stringify([account.private?.imap, account.private?.user, account.private?.auth]);
    if (this.key && this.key !== key) { this.line.drop(this.line.client); this.ear?.close(); }
    this.key = key;
  }
  async stop() {
    this.stopped = true; this.live = false;
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    [...this.wakes].forEach((go) => go());
    this.ear?.close();
    await this.line.close();
    await Promise.race([Promise.allSettled([this.chain, this.pushing, this.filling, this.listening]), new Promise((r) => { setTimeout(r, 3000); })]);
  }
}

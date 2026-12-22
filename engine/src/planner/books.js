// The calendars and address books of the accounts: which there are, when they are looked at, and in what order.
import { MailError, same } from '../util.js';
import { windowAround } from './model.js';
import { whoIs } from './ical.js';
import { deviceZone, zoneOf, UTC, localMidnight, DAY } from './zones.js';

/** Times in milliseconds; tests shorten them. */
export const pace = { poll: 10 * 60000, soon: 1500, again: 60000, rediscover: 7 * 864e5, unsupported: 864e5, vanish: 10 * 60000, window: 30 * 864e5, wait: 30000 };
const SERVICE = { events: 'calendar', contacts: 'contacts' }, COLOURS = ['#0a63c9', '#0f766e', '#6b3fc0', '#a15c07', '#b02a6b', '#3f7d20', '#d33b2c', '#596070'];
const isGraph = (p) => p?.api === 'graph' || p?.oauth === 'microsoft';

/** The same short text for the same place, so a calendar keeps its id on this device. */
export function idOf(...parts) {
  let a = 5381, b = 52711;
  for (const c of parts.join('\n')) { const n = c.codePointAt(0); a = (Math.imul(a, 33) ^ n) >>> 0; b = (Math.imul(b, 31) + n) >>> 0; }
  return a.toString(36) + b.toString(36);
}

export function createBooks(ctx, ledger, adapters, hooks = {}) {
  const { db, store, lock, host } = ctx, said = new Map(), troubles = new Map(), leaving = new Set();
  let stopped = false;
  const over = (id) => stopped || leaving.has(id);

  /** The way to an account's calendars or contacts, or null when there is none. */
  function adapterFor(account, c, { even = false } = {}) {
    const p = account.private || {}, service = SERVICE[c];
    if (!p.sync?.[service] && !even) return null;
    if (isGraph(p)) return adapters.graph[c];
    if (p.oauth === 'google') return adapters.google[c];
    if (p.dav && service in p.dav && !p.dav[service] && account.provider === 'gmail') return null; // an app password opens the mail only
    return adapters.dav[c];
  }
  const keyOf = (id, c) => `planner:${id}:${c}`;
  const load = async (id, c) => (await db.meta(keyOf(id, c))) || { place: null, homes: {} };
  const save = (id, c, book) => db.setMeta(keyOf(id, c), book);
  async function whoOf(account, addresses = []) {
    const all = (await store.accounts()).map((a) => a.email);
    return whoIs(account.email, account.name || '', [...(account.aliases || []).map((a) => a?.email || a), ...addresses, ...(isGraph(account.private) || account.private?.oauth === 'google' ? [] : [account.private?.user].filter((u) => /@/.test(u || '')))], all);
  }

  // --- which calendars there are ---------------------------------------------------------------------
  async function look(account, c, adapter, book) {
    const now = Date.now();
    if (book.none && now - book.none < pace.unsupported) return null;
    let list = null;
    if (book.place && now - (book.at || 0) < pace.rediscover) {
      try { list = await adapter.homes(account, book.place); } catch (e) { if (!(e instanceof MailError) || !['notfound', 'invalid', 'refused'].includes(e.code)) throw e; }
    }
    if (!list) {
      try { book.place = await adapter.discover(account); } catch (e) {
        if (e.code === 'unsupported') { book.none = now; await save(account.id, c, book); }
        throw e;
      }
      book.at = now; delete book.none;
      list = await adapter.homes(account, book.place);
    }
    const seen = new Set();
    for (const h of list) {
      const id = `${c === 'events' ? 'cal' : 'cards'}-${idOf(account.id, h.key)}`, old = book.homes[id];
      seen.add(id);
      book.homes[id] = { ...h, id, user: book.place.user, schedules: !!book.place.schedules, state: old?.state ?? null, windowAt: old?.windowAt ?? null };
    }
    // A calendar that is missing once may only be a slip of the server. Its events leave the device when it stays away.
    for (const [id, h] of Object.entries(book.homes)) if (!seen.has(id)) h.missing ??= now;
    return book;
  }
  const alive = (book) => Object.values(book.homes).filter((h) => !h.missing);

  /** Show the calendars in the interface. Names and colours chosen here stay until the server's own change. */
  async function show(account, book) {
    await lock('commit', async () => {
      const have = new Map((await db.all("SELECT id, json, remote, deleted FROM docs WHERE c = 'calendars'")).map((r) => [r.id, { ...r, json: JSON.parse(r.json), remote: r.remote ? JSON.parse(r.remote) : null }])), ops = [];
      const mine = [...have.values()].filter((r) => r.json.account === account.id && !r.deleted).map((r) => r.json.color), order = (h) => (h.primary ? 0 : h.readOnly ? 2 : 1);
      for (const h of alive(book).sort((a, b) => order(a) - order(b) || (a.order || 0) - (b.order || 0))) {
        const old = have.get(h.id), remote = { account: account.id, key: h.key, name: h.name, color: h.color || null }, facts = { readOnly: !!h.readOnly, primary: !!h.primary };
        if (!old || old.deleted) {
          const color = h.color || COLOURS.find((x) => !mine.includes(x)) || COLOURS[mine.length % COLOURS.length];
          mine.push(color);
          ops.push({ kind: 'add', c: 'calendars', item: { id: h.id, account: account.id, name: h.name, color, visible: !h.hidden, ...facts }, remote });
        } else {
          const patch = {};
          if (old.remote?.name !== h.name) patch.name = h.name;
          if (h.color && old.remote?.color !== h.color) patch.color = h.color;
          for (const [k, v] of Object.entries(facts)) if (!!old.json[k] !== v) patch[k] = v;
          if (Object.keys(patch).length || !same(old.remote, remote)) ops.push({ kind: 'set', c: 'calendars', id: h.id, patch, remote });
        }
      }
      if (ops.length) await ctx.change(ops);
    });
  }
  const hide = (id) => ctx.change([{ kind: 'remove', c: 'calendars', id }]);

  // --- one account --------------------------------------------------------------------------------------
  /** What the ledger needs to know. Null when nothing was found for the account yet. */
  async function bookFor(account, c, book, options) {
    const adapter = adapterFor(account, c, options);
    if (!adapter || !book?.place) return null;
    const homes = new Map(alive(book).map((h) => [h.id, h])), all = new Map();
    if (c === 'events') for (const x of await store.docs('calendars')) all.set(x.id, x.account || null);
    // A calendar that the person took out of the app is not asked for changes, least of all for deletions.
    if (c === 'events') for (const id of homes.keys()) if (!all.has(id)) homes.delete(id);
    const away = new Set(Object.values(book.homes).filter((h) => h.missing).map((h) => h.id));
    return { c, account, adapter, who: await whoOf(account, book.place.addresses), homes, away, all, book };
  }
  /**
   * Bring over what changed. `looked`: when the list of calendars was read, whose marks say which of them changed at all.
   * Without it no mark is trusted and every calendar is asked: something is missing and may have moved to another one.
   */
  async function pull(b, reason, looked) {
    const window = windowAround(), now = Date.now();
    let first = null;
    for (const home of b.homes.values()) {
      if (over(b.account.id)) return;
      const at = { ...b, home }, old = home.windowAt && now - home.windowAt > pace.window;
      try {
        if (old) await ledger.again(at, null, true); // what lies too far back leaves the device
        await ledger.reclaim(at);
        const state = await b.adapter.changes(b.account, home, old ? null : home.state, { who: b.who, reason, window, sure: !looked, known: await ledger.known(b.c, home.id), knownGroups: b.c === 'contacts' ? await ledger.groupsKnown(home.id) : null, load: (key) => ledger.item(b.c, home.id, key), take: (part) => (over(b.account.id) ? Promise.reject(new MailError('cancelled', 'The app is closing.')) : ledger.absorb(at, part)) });
        // Read again before writing: the state must never be newer than what was stored.
        home.state = state; home.windowAt = old || !home.windowAt ? now : home.windowAt;
        await save(b.account.id, b.c, b.book);
      } catch (e) {
        if (!(e instanceof MailError) || !['notfound', 'refused', 'server', 'invalid', 'busy'].includes(e.code)) throw e;
        first ??= e; // one bad calendar does not stop the others
      }
    }
    if (first) throw first;
    if (b.c === 'events') ledger.seen(b.account.id, looked || now);
  }
  /** Calendars that went away, or that are no longer wanted. */
  async function tidyUp(account, c, book, everything = false) {
    const now = Date.now();
    for (const [id, h] of Object.entries(book.homes)) {
      if (!everything && !(h.missing && now - h.missing >= pace.vanish)) continue;
      await ledger.drop(c, id, { keep: true });
      if (c === 'events') await hide(id);
      delete book.homes[id];
      await save(account.id, c, book);
    }
  }
  /** One pass: what was changed here goes out, then what changed there comes in. Returns when to come back. */
  async function pass(account, c, { reason, pushOnly = false }) {
    await ledger.open();
    const adapter = adapterFor(account, c), book = await load(account.id, c);
    if (!adapter) { // switched off: what was changed here goes out before everything leaves the device
      if (!Object.keys(book.homes).length) return Infinity;
      const b = await bookFor(account, c, book, { even: true });
      if (b && (await ledger.waiting(c, b.homes))) {
        const { next } = await ledger.push(b, { urgent: true }).catch(() => ({ next: Infinity }));
        if (next < Date.now() + pace.again && (await ledger.waiting(c, b.homes))) return next; // Undo is still possible
      }
      await tidyUp(account, c, book, true);
      return Infinity;
    }
    if (pushOnly && !book.place) return Infinity;
    const looked = Date.now();
    await rezone();
    if (!pushOnly) {
      if (c === 'events') { // taken out of the app together with its events: nothing of that is meant for the server
        for (const h of Object.values(book.homes)) { const doc = await store.doc('calendars', h.id); if (h.windowAt && (!doc || doc.deleted)) { await ledger.drop(c, h.id); await db.run(["DELETE FROM docs WHERE c = 'calendars' AND id = ?", [h.id]]); h.state = null; h.windowAt = null; } }
      }
      if (!(await look(account, c, adapter, book))) return Infinity;
      await save(account.id, c, book);
      if (c === 'events') await show(account, book);
      await tidyUp(account, c, book);
    }
    const b = await bookFor(account, c, book);
    if (!b) return Infinity;
    const zone = deviceZone();
    if (c === 'events' && book.zone && book.zone !== zone) for (const home of b.homes.values()) await ledger.again({ ...b, home });
    if (book.zone !== zone) { book.zone = zone; await save(account.id, c, book); }
    const urgent = reason === 'asked' || reason === 'online';
    let out = await ledger.push(b, { urgent });
    if (out.error && ['offline', 'timeout', 'signin', 'auth', 'tls'].includes(out.error.code)) throw Object.assign(out.error, { next: out.next });
    if (!pushOnly || out.look) { const job = () => pull(b, reason, out.look ? null : looked); await (c === 'events' && hooks.first && [...b.homes.values()].some((h) => !h.windowAt) ? hooks.first(account.id, job) : job()); }
    if (out.look) out = await ledger.push(b, { urgent });
    if (out.error) ctx.log('warn', `planner: a change is waiting (${out.error.code})`);
    return out.next;
  }

  /** The person travelled: whole days stay the same dates, so their moments move. */
  async function rezone() {
    const zone = deviceZone(), was = await db.meta('planner:zone');
    if (was === zone) return;
    const old = was && (zoneOf(was) || UTC);
    await lock('commit', async () => {
      const sql = [], ops = [];
      if (old) for (const r of await db.all("SELECT id, json FROM docs WHERE c = 'events'")) {
        const e = JSON.parse(r.json);
        if (!e.allDay) continue;
        const day = (t) => localMidnight(Math.round((t + old.offset(t)) / DAY) * DAY), patch = { start: day(e.start), end: day(e.end) };
        if (patch.start === e.start && patch.end === e.end) continue;
        sql.push(["UPDATE docs SET json = ? WHERE c = 'events' AND id = ?", [JSON.stringify({ ...e, ...patch }), r.id]]); ops.push({ kind: 'set', c: 'events', id: r.id, patch });
      }
      await db.run(...sql, ['INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', ['planner:zone', JSON.stringify(zone)]]);
      if (ops.length) { ctx.emit('patch', { ops }); hooks.changed?.(ops); }
    });
  }

  const LABEL = { events: 'calendar', contacts: 'contacts' };
  /** Trouble with a calendar never marks the mailbox as broken. The person hears about it once, when there is something to do. */
  function trouble(account, c, e) {
    const key = `${account.id}/${c}`;
    if (!e) { said.delete(key); troubles.delete(key); return; }
    const known = e instanceof MailError ? e : new MailError('server', `Something went wrong with the ${LABEL[c]}. It will be tried again.`);
    if (known !== e) ctx.log('error', `planner: ${e?.stack || e}`); else ctx.log('info', `planner: ${c} ${e.code}`);
    troubles.set(key, { account: account.id, what: SERVICE[c], code: known.code, message: known.message });
    if (!['signin', 'auth', 'refused'].includes(known.code) || said.get(key) === known.code) return;
    said.set(key, known.code);
    ledger.say(`The ${LABEL[c]} of ${account.email} ${c === 'events' ? 'is' : 'are'} not up to date. ${known.message}`);
  }
  /** Look after one account. Never throws. Returns the time of the next necessary pass. */
  async function sync(id, options = {}) {
    let next = Infinity;
    for (const c of ['events', 'contacts']) {
      const at = await lock(`planner:${id}`, async () => {
        const account = !over(id) && (await store.account(id));
        if (!account) return Infinity;
        try { const n = await pass(account, c, options); if (!options.pushOnly) trouble(account, c, null); return n; } catch (e) { if (!over(id)) trouble(account, c, e); return Math.min(e.next ?? Infinity, Date.now() + pace.again * (options.pushOnly ? 1 : 10)); }
      });
      next = Math.min(next, at);
    }
    return next;
  }

  /** The account leaves the app: everything of its calendars and address books leaves too, the servers keep it. */
  const forget = (account) => { leaving.add(account.id); return lock(`planner:${account.id}`, () => clear(account)).finally(() => leaving.delete(account.id)); };
  async function clear(account) {
    await ledger.open();
    const homes = [];
    for (const c of ['events', 'contacts']) homes.push(...Object.keys((await load(account.id, c)).homes));
    await lock('commit', async () => {
      const cals = new Set([...homes, ...(await db.all("SELECT id, json FROM docs WHERE c = 'calendars'")).filter((r) => JSON.parse(r.json).account === account.id).map((r) => r.id)]), ops = [], sql = [];
      for (const r of await db.all("SELECT c, id, json, remote, deleted FROM docs WHERE c IN ('events', 'contacts', 'calendars')")) {
        const json = JSON.parse(r.json), mine = r.c === 'events' ? cals.has(json.calendar) || JSON.parse(r.remote || '{}').account === account.id : json.account === account.id || JSON.parse(r.remote || '{}').account === account.id;
        if (!mine) continue;
        sql.push(['DELETE FROM docs WHERE c = ? AND id = ?', [r.c, r.id]], ['DELETE FROM planner_wishes WHERE doc = ?', [r.id]]);
        if (!r.deleted) ops.push({ kind: 'remove', c: r.c, id: r.id });
      }
      for (const h of homes) sql.push(['DELETE FROM planner_items WHERE home = ?', [h]]);
      for (const w of await db.all('SELECT doc, json FROM planner_wishes')) if (JSON.parse(w.json).account === account.id) sql.push(['DELETE FROM planner_wishes WHERE doc = ?', [w.doc]]);
      sql.push(['DELETE FROM planner_invitations WHERE account IN (?, ?)', [account.id, `out:${account.id}`]], ['DELETE FROM meta WHERE k IN (?, ?, ?)', [keyOf(account.id, 'events'), keyOf(account.id, 'contacts'), `planner:mail:${account.id}`]]);
      await db.run(...sql);
      if (ops.length) { ctx.emit('patch', { ops }); hooks.changed?.(ops); }
    });
    for (const k of [...said.keys()]) if (k.startsWith(`${account.id}/`)) { said.delete(k); troubles.delete(k); }
  }

  return {
    sync, forget, adapterFor, whoOf,
    /** Is a change waiting that belongs to this account? */
    async unsent(account) { const b = await bookFor(account, 'events', await load(account.id, 'events')); return !!b && ledger.waiting('events', b.homes); },
    /** Run a job on the calendars of an account while nothing else does. */
    using: (id, job) => lock(`planner:${id}`, job),
    /** The calendar an event was in, also when it is no longer there. */
    async homeAt(account, home) { const b = await bookFor(account, 'events', await load(account.id, 'events')), h = b?.book.homes[home]; return h ? { ...b, home: h } : null; },
    /** The book of an account as it was last seen, for work on a single event. */
    async open(account, c) { return bookFor(account, c, await load(account.id, c)); },
    troubles: () => [...troubles.values()],
    stop() { stopped = true; }, start() { stopped = false; },
    online: () => host.online?.() !== false,
  };
}

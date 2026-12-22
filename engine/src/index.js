// The mail engine: puts the parts together and answers the interface.
import { openDb } from './db.js';
import { createStore } from './store.js';
import { MailError, keyedLock } from './util.js';
import { createAccounts } from './accounts.js';
import { createSync } from './sync/index.js';
import { createGraph } from './graph/index.js';
import { routeMail } from './route.js';
import { createOutbox } from './outbox.js';
import { createContent } from './content.js';
import { createPlanner } from './planner/index.js';
import { createArrivals } from './arrivals.js';
import { createSearch } from './search.js';

/**
 * Every part is made by a function that takes `ctx` and returns any of:
 *   methods  { name: async (params) => result }    answered to the interface
 *   onCommit(changes)                               after the interface changed something: [{ op, before, after }]
 *   start(), stop()                                 with the app
 *   syncAccount(account, { reason })                one pass over an account: called at start, by "check for mail", and in the background
 *   removeAccount(account)                          forget what the part keeps for it
 *
 * ctx: { host, db, store, emit, change, status, lock, log, parts }
 *   change(ops, { from: 'server' | 'engine' })      the way every part changes data (see store.apply)
 *   status(accountId, state, text, progress)        'idle' | 'syncing' | 'offline' | 'signin' | 'error'
 *   lock(key, job)                                  one job at a time per key
 *   sync({ account, reason })                       run a pass over one account or all
 *   parts.accounts, .sync, .outbox, .content, .planner, .arrivals, .search
 */
export async function createEngine(host) {
  const listeners = new Set(), lock = keyedLock(), parts = {}, states = new Map();
  let countTimer, stopped = false;
  const emit = (event, data) => { if (!stopped) listeners.forEach((fn) => fn(event, data)); };
  const db = await openDb(host), store = createStore({ db, emit });
  await store.firstRun();

  const recount = () => { clearTimeout(countTimer); countTimer = setTimeout(async () => { if (!stopped) emit('counts', await store.counts()); }, 200); };
  const ctx = {
    host, db, store, emit, lock, parts,
    log: (level, text) => host.log(level, text),
    async change(ops, { from = 'server', wait } = {}) {
      const changes = await store.apply(ops, { from, wait });
      if (changes.some((x) => x.op.c === 'messages')) recount();
      if (from === 'engine' && changes.length) await tell(changes);
      return changes;
    },
    status(account, state, text = '', progress = null) {
      const now = JSON.stringify([state, text, progress]);
      if (states.get(account)?.key === now) return;
      states.set(account, { key: now, account, state, text, progress });
      emit('status', { account, state, text, progress });
    },
  };
  const tell = async (changes) => { for (const p of Object.values(parts)) await p.onCommit?.(changes); };

  parts.accounts = createAccounts(ctx);
  parts.content = createContent(ctx);
  parts.arrivals = createArrivals(ctx);
  parts.outbox = createOutbox(ctx);
  parts.sync = routeMail(ctx, createSync(ctx), createGraph(ctx));
  parts.planner = createPlanner(ctx);
  parts.search = createSearch(ctx);

  const methods = {
    async init() { return { ...(await store.snapshot()), status: [...states.values()].map(({ key: _, ...s }) => s), platform: host.platform, version: host.version }; },
    /** The interface changed something. It is saved before this answers. */
    commit: ({ ops }) => lock('commit', async () => {
      // Deleting for good waits half a minute, so Undo can still bring the message back.
      const changes = await store.apply(ops, { from: 'ui', wait: 30000 });
      if (changes.some((x) => x.op.c === 'messages')) recount();
      await tell(changes);
      return { ok: true };
    }),
    async sync({ account, reason = 'asked' } = {}) {
      const all = (await store.accounts()).filter((a) => !account || a.id === account);
      const results = await Promise.all(all.map((a) => lock(`sync:${a.id}`, async () => {
        ctx.status(a.id, 'syncing', 'Checking for mail');
        try {
          await parts.outbox.syncAccount?.(a, { reason });
          await parts.sync.syncAccount(a, { reason });
          await parts.planner.syncAccount?.(a, { reason });
          await parts.arrivals.syncAccount?.(a, { reason });
          ctx.status(a.id, 'idle');
          return true;
        } catch (e) { ctx.fail(a.id, e); return false; }
      })));
      return { ok: results.every(Boolean) };
    },
    async removeAccount({ id }) {
      const a = await store.account(id);
      if (!a) return { ok: true };
      for (const p of [parts.sync, parts.outbox, parts.planner, parts.arrivals, parts.content, parts.accounts]) await p.removeAccount?.(a);
      await db.run(
        ['DELETE FROM words WHERE rowid IN (SELECT n FROM messages WHERE account = ?)', [id]],
        ...['bodies', 'files', 'places'].map((t) => [`DELETE FROM ${t} WHERE message IN (SELECT id FROM messages WHERE account = ?)`, [id]]),
        ['DELETE FROM messages WHERE account = ?', [id]], ['DELETE FROM folders WHERE account = ?', [id]], ['DELETE FROM accounts WHERE id = ?', [id]]);
      states.delete(id); recount();
      return { ok: true };
    },
  };
  ctx.sync = methods.sync;
  /** Turn an error into the state the person sees for this account. */
  ctx.fail = (account, e) => {
    const known = e instanceof MailError ? e : new MailError('server', 'Something went wrong while checking this mailbox. It will be tried again.', { cause: e });
    if (!(e instanceof MailError)) host.log('error', `sync: ${e?.stack || e}`);
    ctx.status(account, ['auth', 'signin'].includes(known.code) ? 'signin' : ['offline', 'timeout'].includes(known.code) ? 'offline' : 'error', known.message);
    return known;
  };
  for (const p of Object.values(parts)) for (const [name, fn] of Object.entries(p.methods || {})) {
    if (methods[name]) throw new Error(`Two parts answer "${name}"`);
    methods[name] = fn;
  }

  return {
    ctx,
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** Answer a request. Never throws: { result } or { error: { code, message } }. */
    async call(method, params = {}) {
      try {
        if (!Object.hasOwn(methods, method)) throw new MailError('unsupported', `The app does not know "${method}".`);
        return { result: (await methods[method](params ?? {})) ?? null };
      } catch (e) {
        if (!(e instanceof MailError)) host.log('error', `${method}: ${e?.stack || e}`);
        return { error: e instanceof MailError ? { code: e.code, message: e.message, ...(e.reason && { reason: e.reason }), ...(e.help && { help: e.help }) } : { code: 'server', message: 'Something went wrong. Please try again.' } };
      }
    },
    /** background: a short run without the interface (Android): one pass over every account, no lasting connections. */
    async start({ background = false } = {}) {
      if (!background) for (const p of Object.values(parts)) await p.start?.();
      return methods.sync({ reason: background ? 'background' : 'start' });
    },
    async stop() { for (const p of Object.values(parts).reverse()) await p.stop?.(); clearTimeout(countTimer); stopped = true; },
  };
}

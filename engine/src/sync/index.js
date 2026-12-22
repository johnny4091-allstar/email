// Mail between the server and the device, over IMAP.
//
//   line.js     one connection, its queue of jobs, signing in          wire.js   IMAP commands made safe
//   folders.js  folders on both sides                                  shape.js  what a message looks like
//   pull.js     server -> device                                       push.js   device -> server
//   threads.js  conversations                                          read.js   text, files, older mail, search
//   keeper.js   one per account: when to do what
import { same } from '../util.js';
import { SHARED } from '../store.js';
import { createBook, createFolders } from './folders.js';
import { createPull } from './pull.js';
import { createPush } from './push.js';
import { createReader } from './read.js';
import { Keeper } from './keeper.js';

const ours = (account) => !!account && account.private?.api !== 'graph';

export function createSync(ctx) {
  const { db, store, host } = ctx, keepers = new Map(), offs = [];
  let live = false, stopped = false;
  // Reading a row and writing it back must not be mixed with a change by the person, so both take the same lock.
  const change = (ops) => (ops.length ? ctx.lock('commit', () => ctx.change(ops, { from: 'server' })) : []);
  const keeper = (id) => { if (!keepers.has(id)) keepers.set(id, new Keeper(ctx, kit, id)); return keepers.get(id); };
  const lineOf = (id) => keeper(id).line, book = createBook(db), shared = { book, change, lineOf };
  /** This account holds a copy of a message that belongs to another one. */
  const leaving = (id, message) => { const k = keeper(id); k.state.leaving.add(message); k.kick('push', 500); };
  const pull = createPull(ctx, shared), folders = createFolders(ctx, shared), push = createPush(ctx, { ...shared, pull, folders, leaving });
  const kit = { book, pull, folders, push }, reader = createReader(ctx, { ...shared, pull, push, refresh: (id) => keeper(id).pass() });

  function wake(id) {
    const k = keeper(id);
    k.live = k.line.keep = live && !stopped;
    return k;
  }

  return {
    methods: {
      /** older { account, folder, before }: older mail, sent as `patch`. `before` is the date of the oldest message shown. */
      older: (params) => reader.older(params),
    },
    append: (account, ui, raw, options) => push.append(account, ui, raw, options),
    raw: (message) => reader.raw(message),
    part: (message, number, options) => reader.part(message, number, options),
    find: (account, options) => reader.find(account, options),

    /** One pass over an account. Without start() everything is read in here and the connection is closed afterwards. */
    async syncAccount(account, { reason = 'asked' } = {}) {
      if (!ours(account)) return;
      const k = wake(account.id);
      k.renew(account);
      k.line.forgive();
      try {
        await k.pass({ deep: reason !== 'background' });
        if (!k.live) {
          await k.fill({ rounds: reason === 'background' ? 3 : Infinity });
          if ((await pull.limbo(account.id)).size) await k.pass();
        }
      } catch (e) {
        if (k.live) k.trouble(e);
        throw e;
      } finally { if (!k.live && !stopped) await k.line.rest(); }
    },

    /** Runs inside the interface's change, so it only takes notes and lets the work begin. */
    async onCommit(changes) {
      const mine = new Map(), is = async (id) => { if (!mine.has(id)) mine.set(id, ours(await store.account(id))); return mine.get(id); };
      for (const { op, before, after } of changes) {
        if (op.c === 'messages') {
          const from = before?.account, to = after?.account ?? from;
          if (before && after && from === to && SHARED.every((k) => same(before[k], after[k]))) continue;
          if (from && from !== to && (await is(from))) leaving(from, after.id);
          if (to && (await is(to))) keeper(to).kick('push', 500);
        } else if (op.c === 'accounts' && before && after && !same(before.folders, after.folders) && (await is(after.id))) {
          const { back } = await folders.onCommit(before, after), k = keeper(after.id);
          if (back.length) setTimeout(() => k.guard(() => folders.setList(after.id, (list) => [...list, ...back.filter((f) => !list.some((x) => x.id === f.id))])), 0);
          k.kick('full', 500); // it sees which folders wait to be deleted, and comes back for them
        }
      }
    },

    async start() {
      live = true;
      for (const a of await store.accounts()) if (ours(a)) wake(a.id);
      const all = () => keepers.forEach((k) => k.refresh().catch(() => {}));
      offs.push(host.on('online', all), host.on('resume', all));
    },
    async stop() {
      stopped = true; live = false;
      offs.splice(0).forEach((off) => off?.());
      await Promise.all([...keepers.values()].map((k) => k.stop()));
      keepers.clear();
    },
    async removeAccount(account) {
      const k = keepers.get(account.id);
      if (k) { keepers.delete(account.id); await k.stop(); }
      book.forget(account.id); reader.forget(account.id);
      await push.forget(account.id);
    },
  };
}

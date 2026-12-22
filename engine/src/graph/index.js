// Mail for Microsoft accounts through Microsoft Graph, with the same functions as the IMAP sync. Leaves all other accounts alone.
//
//   client.js   requests to Graph: four at once per mailbox, waiting when asked to, signing in again
//   places.js   which local message is which one at Microsoft
//   folders.js  folders in both directions
//   entry.js    a Graph message as a list entry
//   pull.js     from the server: new, changed, moved, gone, older
//   push.js     to the server: flags, moves, deletions, other accounts
//   upload.js   a complete message into a folder
//   send.js, find.js
//
// Graph can only tell a server on the web about new mail, so the app asks: the inbox often, the rest less often.
import { MailError } from '../util.js';
import { FIRST, LOCAL } from '../store.js';
import { usesGraph } from '../route.js';
import { forgetGraph, graphFor } from './client.js';
import { createFolders } from './folders.js';
import { createPull, uploading } from './pull.js';
import { createUpload } from './upload.js';
import { createPush } from './push.js';
import { createSend } from './send.js';
import { createFind } from './find.js';
import { gidOf } from './places.js';

const SECOND = 1000, MINUTE = 60 * SECOND;
/** How often to ask. Tests shorten it. */
export const pace = {
  desk: { inbox: 30 * SECOND, rest: 5 * MINUTE }, battery: { inbox: 2 * MINUTE, rest: 20 * MINUTE }, quiet: 30 * MINUTE, // a folder whose counts did not change
  finish: 10 * SECOND, // how long closing waits for a message that is being sent
  failed: [30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE], push: 300, claim: [3 * SECOND, 15 * SECOND, MINUTE, 10 * MINUTE], first: 20 * SECOND, background: 25 * SECOND,
};
const ORDER = ['inbox', 'drafts', 'sent', null, 'archive', 'trash', 'junk'];
const gone = () => new MailError('notfound', 'This message is no longer in the mailbox at Microsoft.', { retry: false });

export function createGraph(ctx) {
  const { db, store, host } = ctx, graph = (id) => graphFor(ctx, id);
  const folders = createFolders(ctx, { graph }), pull = createPull(ctx, { graph, folders }), upload = createUpload(ctx, { graph, folders, pull }), push = createPush(ctx, { graph, folders, pull, upload });
  const send = createSend(ctx, { graph, pull }), find = createFind(ctx, { graph, folders, pull });
  const sending = new Set(), live = new Map(), mine = new Map(), healed = new Set(), cursors = new Map(), off = []; // live: account -> { timers, failures, rest, unfinished }
  let running = false;

  /** Is this one of ours? Remembered, because it is asked for every change. */
  async function ours(id) {
    if (!id) return false;
    if (!mine.has(id)) { const a = await store.account(id); if (!a) return false; mine.set(id, usesGraph(a)); }
    return mine.get(id);
  }
  const state = (id) => { if (!live.has(id)) live.set(id, { timers: new Map(), failures: 0, rest: 0, unfinished: true }); return live.get(id); };
  function later(id, name, ms, job) {
    const s = state(id);
    clearTimeout(s.timers.get(name));
    if (!running || !Number.isFinite(ms)) return;
    const t = setTimeout(() => { s.timers.delete(name); if (running) job().catch((e) => ctx.log('error', `graph: ${e?.stack || e}`)); }, Math.max(0, Math.min(ms, 60 * MINUTE)));
    t.unref?.();
    s.timers.set(name, t);
  }

  // --- one pass over an account --------------------------------------------------------------------------------
  /** Returns true when nothing is left to read. `all`: every folder and not only the inbox. */
  async function round(id, { all = true, until = Infinity, every = false } = {}) {
    let account = await store.account(id);
    if (!usesGraph(account)) return true;
    if (!healed.has(id)) { await pull.heal(id); await upload.tidy(account); healed.add(id); }
    if (all || !(await folders.byUi(id, 'inbox'))) { await folders.refresh(account); account = await store.account(id); }
    await push.work(account);
    const inbox = await folders.byUi(id, 'inbox');
    if (!all && !inbox.complete) await folders.count(account, inbox);
    const rank = (r) => ORDER.indexOf(ORDER.includes(r.role) ? r.role : null), rows = !all ? [] : [...(await folders.rows(id))].filter((r) => r.role !== 'inbox' && !r.extra.missing).sort((a, b) => rank(a) - rank(b) || (b.total || 0) - (a.total || 0));
    const closed = new Set();
    if (all && !inbox.extra.done) { // the first time: the newest mail of every folder before the rest of a large inbox
      await pull.folder(account, inbox, { until: 0 });
      for (const row of rows) if (!row.extra.link && Date.now() < until) await careful(row, closed, () => pull.folder(account, row, { until: 0 }));
    }
    let done = await pull.folder(account, inbox, { until });
    if (all) {
      await pull.sweep(account);
      for (const row of rows) {
        if (closed.has(row)) continue;
        const counts = `${row.total}/${row.unseen}`, looked = row.extra.looked || 0;
        if (!every && row.extra.done && row.extra.counts === counts && !row.extra.check && !row.extra.fill && Date.now() - looked < pace.quiet) continue;
        if (Date.now() > until) { done = false; break; }
        if (await careful(row, closed, () => pull.folder(account, row, { until }))) { if (!row.dropped) await folders.save(row, { json: { counts, looked: Date.now() } }); } else done = false;
      }
      await pull.claimSent(account);
    }
    if (await push.waiting(account)) await push.work(await store.account(id));
    return done;
  }

  /** One folder that Exchange does not want to show must not keep all others from being read. */
  async function careful(row, closed, job) {
    try { return await job(); } catch (e) {
      if (!(e instanceof MailError) || e.retry || ['signin', 'cancelled'].includes(e.code)) throw e;
      ctx.log('warn', `graph: a folder could not be read (${row.role || 'own'}, ${e.detail?.status || e.code} ${e.detail?.code || ''})`);
      closed.add(row);
      return true;
    }
  }

  async function syncAccount(account, { reason = 'asked' } = {}) {
    if (!usesGraph(account)) return;
    const { id } = account, s = state(id), started = Date.now();
    mine.set(id, true);
    if (reason !== 'background') push.forgive(id);
    // The rest of a first reading goes on by itself while the app is open.
    const until = reason === 'background' ? started + pace.background : running ? started + pace.first : Infinity;
    try {
      s.unfinished = !(await round(id, { until, every: reason !== 'background' }));
      s.failures = 0; s.rest = started;
    } catch (e) { s.failures++; throw e; } finally { await plan(id); }
  }
  /** Set the clock for the next look and for deletions whose Undo is over. */
  async function plan(id) {
    if (!running) return;
    const s = state(id), p = host.platform === 'android' ? pace.battery : pace.desk;
    later(id, 'look', s.failures ? pace.failed[Math.min(s.failures, pace.failed.length) - 1] : s.unfinished ? 50 : p.inbox, () => look(id));
    await planPush(id);
  }
  async function planPush(id) {
    const account = running && (await store.account(id));
    if (account) later(id, 'due', (await push.due(account)) - Date.now() + 50, () => change(id));
  }
  /** One look while the app is open. */
  async function look(id) {
    const wait = graph(id).paused(), p = host.platform === 'android' ? pace.battery : pace.desk;
    if (host.online?.() === false) return later(id, 'look', p.inbox, () => look(id)); // 'online' comes sooner
    if (wait) return later(id, 'look', wait + 500, () => look(id));
    return ctx.lock(`sync:${id}`, async () => {
      const s = state(id), started = Date.now(), all = s.unfinished || started - s.rest >= p.rest, before = s.failures;
      if (!running || !(await ours(id))) return;
      try {
        if (s.unfinished) ctx.status(id, 'syncing', 'Fetching older mail');
        const done = await round(id, { all, until: started + pace.first });
        if (all) { s.unfinished = !done; s.rest = started; }
        s.failures = 0;
        if (!s.unfinished || before) ctx.status(id, 'idle');
      } catch (e) {
        if (e?.code === 'cancelled') return;
        s.failures++; ctx.fail(id, e);
      }
      await plan(id);
    });
  }
  /** Send what the person changed. Soon after the change, not at once: often several come together. */
  async function change(id) {
    const account = await store.account(id);
    if (!usesGraph(account) || host.online?.() === false) return;
    try { await push.work(account); } catch (e) {
      if (e?.code === 'cancelled') return;
      state(id).failures++; ctx.fail(id, e); await plan(id); // the next look tries again
      return;
    }
    await planPush(id);
  }
  const kick = (id) => later(id, 'push', pace.push, () => change(id));
  /** Exchange files a sent message by itself, some seconds later. Then the copy here learns which one it is. */
  function claim(id, turn = 0) {
    if (turn >= pace.claim.length) return;
    later(id, 'claim', pace.claim[turn], async () => {
      const account = await store.account(id);
      if (!usesGraph(account)) return;
      try { await push.work(account); if (!(await pull.claimSent(account))) return; } catch (e) { if (e?.code === 'cancelled') return; }
      claim(id, turn + 1);
    });
  }

  // --- what other parts ask for -----------------------------------------------------------------------------------
  /** Do something with a message where it is now. When it is not there, find out where it went and try once more. */
  async function at(message, act) {
    for (let turn = 0; ; turn++) {
      const r = await store.row(message), ids = Object.keys(r?.srv?.gids || {}), id = [r?.account, ...ids].find((x) => gidOf(r, x));
      const account = id && (await store.account(id));
      if (!usesGraph(account)) throw gone();
      try { return await act(account, gidOf(r, id)); } catch (e) {
        if (e.code !== 'notfound') throw e;
        if (turn) throw gone();
        await pull.resolve(account, [gidOf(r, id)]);
      }
    }
  }
  const raw = (message) => at(message, async (account, gid) => { const bytes = await pull.source(account.id, gid); if (!bytes?.length) throw gone(); return bytes; });

  /** Older mail of a folder: first what the device has and the interface does not, then from Microsoft. */
  async function older({ account: id, folder, before, limit = 100 }) {
    const account = await store.account(id), key = `${id}/${folder}`;
    if (!usesGraph(account) || !folder) return { more: false };
    const from = Number(before) || cursors.get(key) || (await db.get('SELECT date FROM messages WHERE account = ? AND folder = ? AND deleted = 0 ORDER BY date DESC LIMIT 1 OFFSET ?', [id, folder, FIRST - 1]))?.date || Infinity;
    const base = 'SELECT id, json, date FROM messages WHERE account = ? AND folder = ? AND deleted = 0', rows = from === Infinity ? [] : await db.all(`${base} AND date < ? ORDER BY date DESC LIMIT ?`, [id, folder, from, limit]);
    if (rows.length === limit) { const last = rows.at(-1).date, seen = new Set(rows.map((r) => r.id)); rows.push(...(await db.all(`${base} AND date = ?`, [id, folder, last])).filter((r) => !seen.has(r.id))); } // all of the same moment come along
    const reach = (date) => { if (date) cursors.set(key, Math.min(date, from)); };
    reach(rows.at(-1)?.date);
    if (rows.length) ctx.emit('patch', { ops: rows.map((r) => ({ kind: 'add', c: 'messages', item: JSON.parse(r.json) })) });
    if (rows.length >= limit) return { more: true };
    const row = LOCAL.includes(folder) ? null : await folders.byUi(id, folder);
    if (!row) return { more: false };
    try {
      const { more } = await pull.older(account, row, { top: limit, urgent: true });
      reach((await db.get('SELECT MIN(date) AS date FROM messages WHERE account = ? AND folder = ? AND deleted = 0', [id, folder]))?.date);
      return { more };
    } catch (e) { if (rows.length) return { more: true }; throw e; } // something new is shown; the rest can be asked for again
  }

  /** Wait until nothing is written for these accounts any more. Their requests end at once, because the clients are closed. */
  const quiet = (ids) => atMost(4000, Promise.all(ids.flatMap((id) => [`graph:push:${id}`, `graph:folders:${id}`, `graph:${id}`]).map((key) => ctx.lock(key, () => {}))));
  /** See send.js. Closing the app waits for it, because cutting it off would only leave a question behind. */
  async function sendNow(account, message) {
    const job = send(account, message);
    sending.add(job);
    try { const result = await job; if (result.state !== 'failed') claim(account.id); return result; } finally { sending.delete(job); }
  }

  return {
    syncAccount, raw, find, send: sendNow,
    append: (account, ui, bytes, options) => upload.append(account, ui, bytes, options),
    /**
     * Graph gives a message whole or not at all, and Exchange may number the parts anew. Null: the content part then takes
     * the whole message apart and picks the file by its name too, so nobody gets the wrong one.
     */
    part: async () => null,
    methods: { older },

    async onCommit(changes) {
      const touched = new Set();
      for (const { op, before, after } of changes) {
        if (op.c === 'accounts' && before && after && (await ours(after.id)) && (await folders.note(after.id, before, after))) touched.add(after.id);
        if (op.c !== 'messages') continue;
        const from = before?.account, to = after?.account ?? from;
        if (from && to !== from && (await ours(from))) push.left(from, before.id);
        for (const id of new Set([from, to])) if (await ours(id)) touched.add(id);
      }
      touched.forEach(kick);
    },
    async start() {
      running = true;
      const awake = () => { for (const [id, s] of live) { s.failures = 0; later(id, 'look', 0, () => look(id)); kick(id); } };
      off.push(host.on?.('online', awake), host.on?.('resume', awake));
      for (const a of (await store.accounts()).filter(usesGraph)) { mine.set(a.id, true); later(a.id, 'look', pace.desk.inbox, () => look(a.id)); }
    },
    async stop() {
      running = false;
      off.splice(0).forEach((f) => f?.());
      for (const s of live.values()) { s.timers.forEach(clearTimeout); s.timers.clear(); }
      if (sending.size) await atMost(pace.finish, Promise.all([...sending]));
      for (const [id, yes] of mine) if (yes) graph(id).close();
      await quiet([...live.keys()]);
    },
    async removeAccount(account) {
      if (!usesGraph(account)) return;
      const { id } = account;
      live.get(id)?.timers.forEach(clearTimeout);
      graph(id).close();
      await quiet([id]);
      live.delete(id); mine.delete(id); healed.delete(id);
      for (const k of [...cursors.keys()]) if (k.startsWith(`${id}/`)) cursors.delete(k);
      folders.forget(id); push.forget(id); forgetGraph(ctx, id);
      const notes = (await db.all(`SELECT k, v FROM meta WHERE k LIKE '${uploading('%')}' OR k LIKE 'graph:drop:%'`)).filter((r) => JSON.parse(r.v).account === id);
      if (notes.length) await db.run(...notes.map((r) => ['DELETE FROM meta WHERE k = ?', [r.k]]));
    },
  };
}
function atMost(ms, job) {
  let timer;
  return Promise.race([job, new Promise((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

// From the device to Microsoft: read and flagged, moves, deletions, folders, and mail that goes to another account.
// Nothing is remembered as "to do": the database is asked what differs, that is sent, and what Graph confirmed is written
// down. So this can be cut off anywhere and simply be done again.
import { MailError } from '../util.js';
import { temporary } from './client.js';
import { messageUrl } from './entry.js';
import { discardSql, dropPlace, elsewhere, erasedSql, erasingSql, erasures, gidOf, placed, purge, putPlaces, writer } from './places.js';
import { uploading } from './pull.js';

const STEP = 40, TRIES = 3, MINUTE = 60000;
export const flagsFor = (m) => [...(m.unread ? [] : ['\\Seen']), ...(m.flagged ? ['\\Flagged'] : []), ...(m.answered ? ['\\Answered'] : [])];

export function createPush(ctx, { graph, folders, pull, upload }) {
  const { db, store } = ctx, { still, change } = writer(ctx), states = new Map();
  const state = (id) => { if (!states.has(id)) states.set(id, { tries: new Map(), skip: new Map(), leaving: new Set(), scanned: false, notes: new Map() }); return states.get(id); };
  const note = (st, text) => st.notes.set(text, (st.notes.get(text) || 0) + 1);
  const set = (id, patch, srv) => ({ kind: 'set', c: 'messages', id, patch, srv });
  /** After this many refusals the wish is taken back, because it would be sent for ever. */
  const often = (st, id) => { const n = (st.tries.get(id) || 0) + 1; st.tries.set(id, n); if (n >= TRIES) st.tries.delete(id); return n >= TRIES; };

  /** One group of messages with work. Returns where to go on, or null after the last one. */
  async function step(account, st, after) {
    const lost = [], unsure = [], g = graph(account.id);
    let stopped = null, last = null;
    await pull.alone(account.id, async () => {
      const rows = await placed(db, account.id, "m.dirty = 1 AND m.account = f.account AND m.n > ? AND m.wait <= ? AND (m.deleted = 1 OR m.folder NOT IN ('outbox', 'scheduled'))", [after, Date.now()], STEP, 'm.n');
      if (!rows.length) return;
      last = rows.at(-1).n;
      const due = rows.filter((r) => gidOf(r, account.id) && (st.skip.get(r.id) || 0) <= Date.now()), url = (r) => messageUrl(gidOf(r, account.id));
      /** Send one request per message. Returns the rows it worked for. */
      const ask = async (list, request) => {
        if (!list.length || stopped) return [];
        const got = await g.batch(list.map(request)), fine = [];
        list.forEach((r, i) => {
          const { error } = got[i];
          if (!error) { fine.push([r, got[i].data]); return; }
          if (error.code === 'notfound') lost.push(gidOf(r, account.id)); else if (temporary(error)) stopped ||= error; else unsure.push(r);
        });
        return fine;
      };
      const stay = due.filter((r) => !r.deleted && !(r.json.folder === 'sent' && r.srv.draft)), is = (o, k) => !!o[k];

      const marks = await ask(stay.filter((r) => is(r.json, 'unread') !== is(r.srv, 'unread') || is(r.json, 'flagged') !== is(r.srv, 'flagged')), (r) => ({
        method: 'PATCH', url: url(r), json: { ...(is(r.json, 'unread') !== is(r.srv, 'unread') && { isRead: !r.json.unread }), ...(is(r.json, 'flagged') !== is(r.srv, 'flagged') && { flag: { flagStatus: r.json.flagged ? 'flagged' : 'notFlagged' } }) },
      }));
      // Graph has no way to say "answered", so that is only noted here.
      const noted = new Map(marks.map(([r]) => [r.id, { unread: is(r.json, 'unread'), flagged: is(r.json, 'flagged') }]));
      for (const r of stay) if (is(r.json, 'answered') !== is(r.srv, 'answered')) noted.set(r.id, { ...noted.get(r.id), answered: is(r.json, 'answered') });
      for (const [r] of marks) await folders.recount(account.id, r.place, { unseen: is(r.json, 'unread') - is(r.srv, 'unread') });
      await change([...noted].map(([id, srv]) => set(id, {}, srv)));

      const moves = [];
      for (const r of stay.filter((x) => x.json.folder !== x.srv.folder && !lost.includes(gidOf(x, account.id)))) {
        const to = await folders.target(account, r.json.folder);
        if (to && to.id === r.place) await change([set(r.id, {}, { folder: to.ui })]); else if (to) moves.push([r, to]);
        else if (!((await store.account(account.id))?.folders || []).some((f) => f.id === r.json.folder)) await change([set(r.id, { folder: r.srv.folder })]); // that folder is gone: it stays where it is
      }
      const to = new Map(moves), moved = await ask(moves.map(([r]) => r), (r) => ({ method: 'POST', url: `${url(r)}/move`, json: { destinationId: to.get(r).path } }));
      for (const [r, data] of moved) {
        const row = to.get(r), gid = data?.id || gidOf(r, account.id);
        await db.run(...(await putPlaces(db, account.id, row.id, [[gid, r.id]])));
        for (const [id, n] of [[r.place, -1], [row.id, 1]]) await folders.recount(account.id, id, { total: n, unseen: r.json.unread ? n : 0 });
        await change([set(r.id, {}, { folder: row.ui, gids: { ...r.srv.gids, [account.id]: gid } })]);
      }

      // A draft that has been sent: Exchange files the sent message by itself, so the draft goes.
      for (const r of due.filter((x) => !x.deleted && x.json.folder === 'sent' && x.srv.draft)) {
        await db.run(discardSql(account.id, gidOf(r, account.id), r.srv), dropPlace(account.id, r.id));
        await change([set(r.id, {}, null)]);
      }

      const away = stopped ? [] : (await placed(db, account.id, `m.deleted = 1 AND m.dirty = 1 AND m.wait <= ? AND m.id IN (${due.map(() => '?').join(', ') || 'NULL'})`, [Date.now(), ...due.map((r) => r.id)])).filter((r) => r.account === account.id);
      if (away.length) {
        await db.run(...away.map((r) => erasingSql(account.id, r.id, gidOf(r, account.id))));
        const done = await upload.erase(account, away.map((r) => gidOf(r, account.id)));
        for (const r of away) {
          if (!done.has(gidOf(r, account.id))) { unsure.push(r); continue; }
          await folders.recount(account.id, r.place, { total: -1, unseen: r.srv.unread ? -1 : 0 });
          if (await purge(db, r.id)) await db.run(erasedSql(r.id)); // else Undo came at the very last moment, see undone()
        }
      }
    });
    if (lost.length || unsure.length) await pull.resolve(account, [...lost, ...unsure.map((r) => gidOf(r, account.id))]); // where is it really? Perhaps the answer to an earlier try got lost
    for (const r of unsure) {
      await still(async (put) => {
        const now = await store.row(r.id);
        if (!now?.dirty || !now.srv || now.account !== account.id || !often(st, r.id)) return;
        if (now.deleted) await put([{ kind: 'add', c: 'messages', item: { ...now.json, folder: now.srv.folder } }]);
        else await put([set(r.id, { folder: now.srv.folder, unread: !!now.srv.unread, flagged: !!now.srv.flagged })]);
        note(st, 'Microsoft did not accept a change to a message, so it was taken back.');
      });
    }
    if (stopped) throw stopped;
    return last;
  }

  /** The person wants a message back that we have just deleted at the server, or tried to. */
  async function undone(account) {
    const g = graph(account.id);
    for (const { message, gid } of await erasures(db, account.id)) {
      const r = await store.row(message);
      if (r?.deleted) continue;
      if (r && r.account === account.id && gidOf(r, account.id) === gid) {
        let now = null;
        try { now = await g.get(`${messageUrl(gid)}?$select=id,parentFolderId`); } catch (e) { if (e.code !== 'notfound') throw e; }
        let row = now && (await folders.byPath(account.id, now.parentFolderId));
        if (now && !row) { // Exchange keeps deleted mail in a hidden folder for some days: take it back from there
          const home = await folders.target(account, r.json.folder);
          try { if (home) { await g.post(`${messageUrl(gid)}/move`, { destinationId: home.path }); row = home; } } catch (e) { if (temporary(e)) throw e; }
        }
        await pull.alone(account.id, async () => {
          if (row) { await db.run(...(await putPlaces(db, account.id, row.id, [[gid, message]]))); await change([set(message, {}, { folder: row.ui })]); return; }
          await db.run(dropPlace(account.id, message)); // it is uploaded again
          await change([set(message, {}, null)]);
        });
      }
      await db.run(erasedSql(message));
    }
  }

  /** Mail that has no copy at the server: one that Undo brought back after it was deleted, or that never left this device. */
  async function orphans(account) {
    const free = 'NOT EXISTS (SELECT 1 FROM places p WHERE p.message = m.id)';
    for (const { id } of await db.all(`SELECT m.id FROM messages m WHERE m.dirty = 1 AND m.deleted = 1 AND m.account = ? AND m.wait <= ? AND ${free} LIMIT 200`, [account.id, Date.now()])) if (!(await db.meta(uploading(id)))) await purge(db, id);
    const rows = await db.all(`SELECT m.id FROM messages m WHERE m.dirty = 1 AND m.deleted = 0 AND m.account = ? AND m.srv IS NULL AND m.folder NOT IN ('drafts', 'sent', 'outbox', 'scheduled') AND ${free} LIMIT 50`, [account.id]); // drafts are uploaded by the outbox
    for (const { id } of rows) {
      const m = await store.message(id), body = m && (await store.body(id));
      if (!m) continue;
      try {
        const made = body && (await ctx.parts.content.compose(id, { draft: true, msgid: m.msgid, date: m.date }));
        if (made && (await upload.append(account, m.folder, made.copy || made.raw, { flags: flagsFor(m), date: m.date, message: id }))) continue;
      } catch (e) {
        if (temporary(e) && e instanceof MailError) throw e;
        if (!(e instanceof MailError)) ctx.log('error', `graph: a message could not be put together again: ${e?.name}`);
      }
      await change([set(id, { local: true })]); // better only here than nowhere
    }
  }

  // --- to another account ---------------------------------------------------------------------------------------
  /** Messages the person moved from this account to another one: upload there, make sure it is there, only then delete here. */
  async function leave(account, st) {
    if (!st.scanned) {
      for (const r of await db.all('SELECT DISTINCT p.message FROM folders f JOIN places p ON p.folder = f.id JOIN messages m ON m.id = p.message WHERE f.account = ? AND m.account <> ?', [account.id, account.id])) st.leaving.add(r.message);
      st.scanned = true;
    }
    for (const id of [...st.leaving]) {
      const [here] = await placed(db, account.id, 'm.id = ?', [id]), gid = gidOf(here, account.id);
      if (!here || !gid || here.account === account.id) { st.leaving.delete(id); continue; }
      if (here.wait > Date.now() || (st.skip.get(id) || 0) > Date.now()) continue;
      const there = await elsewhere(db, account.id, id), target = await store.account(here.account);
      if (here.deleted) { await takeAway(account, id, gid); if (!there) await purge(db, id); st.leaving.delete(id); continue; }
      const place = await folders.byId(account.id, here.place);
      if (place?.role === 'drafts' || ['outbox', 'scheduled'].includes(here.json.folder)) { // the outbox writes it anew for the other account
        if (there || here.json.folder === 'sent') { await db.run(discardSql(account.id, gid, there ? null : here.srv), dropPlace(account.id, id)); st.leaving.delete(id); }
        continue;
      }
      if (!target) continue;
      try {
        if (!there && !(await handOver(account, target, here, gid))) { st.skip.set(id, Date.now() + 2 * MINUTE); continue; }
        await takeAway(account, id, gid);
        st.leaving.delete(id);
      } catch (e) {
        if (!(e instanceof MailError) || e.code === 'cancelled') throw e;
        if (temporary(e)) { st.skip.set(id, Date.now() + MINUTE); continue; } // one of the two cannot be reached now
        await still(async (put) => { const now = await store.row(id); if (now && !now.deleted && now.account === here.account) await put([set(id, { account: account.id, folder: place.ui }, { folder: place.ui })]); });
        note(st, `A message could not be moved to ${target.name || target.email || 'the other account'}: ${e.message}`);
        st.leaving.delete(id);
      }
    }
  }
  /** True once the other account has it. */
  async function handOver(account, target, here, gid) {
    let raw;
    try { raw = await pull.source(account.id, gid); } catch (e) { if (e.code !== 'notfound') throw e; await pull.resolve(account, [gid]); return false; }
    const now = await store.row(here.id);
    if (!raw?.length || !now || now.deleted || now.account !== here.account) return false; // changed their mind meanwhile
    await ctx.parts.sync.append(target, now.json.folder, raw, { flags: flagsFor(now.json), date: here.srv.at || now.json.date, message: here.id, moved: true });
    return elsewhere(db, account.id, here.id);
  }
  /** Delete this account's copy of a message that lives in another account now. */
  async function takeAway(account, id, gid) {
    await pull.alone(account.id, async () => {
      if (!(await upload.erase(account, [gid])).has(gid)) throw new MailError('server', 'Microsoft did not delete the message. It will be tried again.');
      await db.run(dropPlace(account.id, id));
    });
  }

  const push = {
    /** Everything that is due for this account. Throws when Graph cannot be reached; what was done until then is written down. */
    work: (account) => ctx.lock(`graph:push:${account.id}`, async () => {
      const st = state(account.id);
      try {
        for (const text of await folders.push(account)) note(st, text);
        for (let after = 0; after !== null;) after = await step(account, st, after);
        await undone(account);
        await orphans(account);
        await upload.clearDiscards(account);
        await leave(account, st);
        for (const row of (await folders.condemned(account)).due) {
          if ((await placed(db, account.id, 'm.dirty = 1 AND p.folder = ?', [row.id], 1)).length) continue; // its mail is moved out first
          const text = await folders.remove(account, row);
          if (text) note(st, text);
        }
      } finally {
        for (const [text, n] of st.notes) ctx.emit('toast', { text: n > 1 ? `${text} (${n} times)` : text });
        st.notes.clear();
      }
    }),
    /** Does anything wait to be sent? */
    async waiting(account) {
      return state(account.id).leaving.size > 0 || !!(await db.get("SELECT 1 AS x FROM messages WHERE dirty = 1 AND account = ? AND wait <= ? AND (deleted = 1 OR folder NOT IN ('outbox', 'scheduled', 'drafts')) LIMIT 1", [account.id, Date.now()]));
    },
    /** When something becomes due by itself: a deletion whose Undo is over. Infinity when there is nothing. */
    async due(account) {
      const r = await db.get('SELECT MIN(wait) AS at FROM messages WHERE dirty = 1 AND account = ? AND wait > ?', [account.id, Date.now()]);
      const { next } = await folders.condemned(account);
      return Math.min(r?.at ?? Infinity, next > Date.now() ? next : Infinity); // what is overdue comes with the next look, not in a circle
    },
    left: (account, message) => state(account).leaving.add(message),
    /** The person asks for it now: do not wait any longer before trying again. */
    forgive: (id) => state(id).skip.clear(),
    forget: (id) => states.delete(id),
  };
  return push;
}

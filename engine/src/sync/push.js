// From the device to the server: flags, moves, deletions, uploads. Nothing is remembered as "to do": every step asks the
// database again what differs, does one group of it, and writes down what the server confirmed. So a step can be cut off
// anywhere and simply be done again.
import { chunks, marks } from '../db.js';
import { LOCAL } from '../store.js';
import { MailError, same } from '../util.js';
import { Refused, tuning } from './line.js';
import { bare, headersOf, idsIn, short } from './shape.js';
import { append as upload, copy, erase, fetch, has, move, open, pack, search, setFlag, setLabel, source } from './wire.js';
import { gmailFolder, gmailOf, inInbox } from './pull.js';
import { assignThreads } from './threads.js';

const FLAGS = { unread: ['\\Seen', (v) => !v], flagged: ['\\Flagged', (v) => !!v], answered: ['\\Answered', (v) => !!v] };
const HOUR = 3600e3, PIECE = 200;
/** What `srv` may still hold from another account or from an earlier copy. */
const CLEAN = { eid: undefined, thread: undefined, labels: undefined, twin: undefined, pending: undefined, gid: undefined };

/** A refusal in words for the person who asked for something. */
export function refusal(e, what = 'this message') {
  if (e.code === 'OVERQUOTA') return new MailError('quota', 'The mailbox is full. Delete some mail or get more space, then try again.', { cause: e });
  if (['TOOBIG', 'APPENDLIMIT'].includes(e.code)) return new MailError('toobig', 'The message is too large for this mail server.', { cause: e });
  if (e.passing) return new MailError('busy', 'The mail server is busy. It will be tried again.', { cause: e });
  return new MailError('refused', `The mail server did not accept ${what}.`, { cause: e });
}
/** The notes of one kind that belong to one account: bounds for the key. (LIKE would take the _ of an address for any character.) */
const under = (kind, id) => [`${kind}:${id}:`, `${kind}:${id};`];
/** What was refused in one run, told in one sentence each instead of one per message. */
export function createState() { return { skip: new Map(), tries: new Map(), passing: new Map(), look: new Set(), leaving: new Set(), held: new Set(), astray: new Map(), stuck: new Map(), notes: new Map(), folders: false, scanned: false }; }

export function createPush(ctx, { book, folders, pull, change, lineOf, leaving }) {
  const { db, store } = ctx, kept = new Map();
  const inside = (list) => marks(list.length), write = (...sql) => (sql.length ? db.run(...sql) : []);
  const srvOnly = (id, srv) => ({ kind: 'set', c: 'messages', id, patch: {}, srv });
  const note = (state, key, n, text) => state.notes.set(key, { n: (state.notes.get(key)?.n || 0) + n, text });

  // --- what to do next --------------------------------------------------------------------------------
  async function placesOf(ids) {
    const out = new Map(ids.map((x) => [x, []]));
    for (const part of chunks(ids)) for (const p of await db.all(`SELECT p.message, p.folder, p.uid, f.account, f.ui, f.role FROM places p JOIN folders f ON f.id = p.folder WHERE p.message IN (${inside(part)}) ORDER BY p.uid DESC`, part)) out.get(p.message)?.push(p);
    return out;
  }
  /** The one next thing this message needs: a key that groups it with others, or null when it has to wait. */
  function need(r, id, gm) {
    const here = r.places.filter((p) => p.account === id), { json } = r, srv = r.srv || {};
    if (r.deleted) return here.length ? { kind: 'erase', from: here[0].folder, place: here[0] } : r.places.length || r.srv ? null : { kind: 'forget' };
    if (!here.length) return r.places.length || r.srv || json.folder === 'drafts' ? null : { kind: 'restore', row: r.id }; // drafts are uploaded by the outbox
    const target = json.folder, at = (gm ? null : here.find((p) => p.ui === target)) || here.find((p) => p.ui === srv.folder) || here[0];
    // It was sent. The server still has the draft, and the final form is about to appear in Sent: the outbox puts it there, or
    // the provider does. The draft must not take its place, and it must never look like an unsent one again.
    if (target === 'sent' && (at.role === 'drafts' || srv.folder === 'drafts') && (gm || r.sending || Date.now() - json.date < HOUR)) return null;
    for (const k of Object.keys(FLAGS)) if (!!json[k] !== !!srv[k]) return { kind: 'flag', from: at.folder, place: at, k, value: !!json[k] };
    if (target === srv.folder) return null;
    if (!gm && at.ui === target) return { kind: 'landed', from: at.folder, place: at, others: here.filter((p) => p !== at) };
    return { kind: 'move', from: at.folder, place: at, was: srv.folder, target };
  }
  const keyOf = (n) => [n.kind, n.from, n.k, n.value, n.was, n.target, n.row].join('|');

  async function next(id, state, gm) {
    for (let after = 0; ;) {
      const rows = await db.all("SELECT n, id, json, srv, deleted, sending FROM messages WHERE dirty > 0 AND account = ? AND wait <= ? AND n > ? AND (deleted = 1 OR folder NOT IN ('outbox', 'scheduled')) ORDER BY n LIMIT 600", [id, Date.now(), after]);
      if (!rows.length) return null;
      after = rows.at(-1).n;
      const where = await placesOf(rows.map((r) => r.id));
      let group = null;
      for (const r of rows) {
        if ((state.skip.get(r.id) || 0) > Date.now()) continue;
        Object.assign(r, { json: JSON.parse(r.json), srv: r.srv ? JSON.parse(r.srv) : null, places: where.get(r.id) });
        const n = need(r, id, gm);
        if (!n) continue;
        const key = keyOf(n), tried = `${r.id}|${key}|${n.place?.uid}`;
        if (group && group.key !== key) continue;
        // Nothing may go round in circles: what did not help three times waits, longer every time.
        state.tries.set(tried, (state.tries.get(tried) || 0) + 1);
        if (state.tries.get(tried) > 3) { const times = (state.stuck.get(r.id) || 0) + 1; state.stuck.set(r.id, times); state.skip.set(r.id, Date.now() + tuning.later * 2 ** Math.min(times, 6)); state.tries.delete(tried); continue; }
        group ??= { ...n, key, rows: [] };
        group.rows.push(Object.assign(r, { place: n.place, others: n.others }));
      }
      if (group) return group;
    }
  }

  // --- helpers ----------------------------------------------------------------------------------------
  /** Open a folder whose UIDs we are about to use. False when they mean nothing any more. */
  async function enter(client, row, state, options) {
    try {
      const box = await open(client, row.path, options);
      if (!row.uidvalidity || row.uidvalidity === box.uidvalidity) return box;
      await pull.forget(row);
      state?.look.add(row);
    } catch (e) {
      if (!(e instanceof Refused) || e.passing) throw e;
      if (state) state.folders = true; // renamed or deleted by somebody else a moment ago
    }
    return null;
  }
  const later = (state, rows, ms = tuning.later) => rows.forEach((r) => state.skip.set(r.id, Date.now() + ms));

  const spotOf = (place, row) => `${place.folder}/${place.uid}/${row?.uidvalidity}`;
  /** Their folder could not be opened, or is not the one we knew. They wait, but only until they are found somewhere else: see found(). */
  const astray = (state, row, rows) => { later(state, rows); rows.forEach((r) => state.astray.set(r.id, spotOf(r.place, row))); };

  /** Do something for many messages. When the server refuses, find out for which ones, and leave the others alone. */
  async function attempt(state, rows, act, refuse) {
    let single = 0;
    const go = async (part) => {
      try { await act(part); } catch (e) {
        if (!(e instanceof Refused)) throw e;
        if (e.passing) { // try again on later passes, but not for ever
          const tired = [], again = [];
          for (const r of part) { const n = (state.passing.get(r.id) || 0) + 1; state.passing.set(r.id, n); (n > 6 ? tired : again).push(r); }
          later(state, again);
          if (tired.length) { tired.forEach((r) => state.passing.delete(r.id)); await refuse(tired, e); }
        } else if (part.length > 1 && single < 8 && !['OVERQUOTA', 'NOPERM', 'READ-ONLY'].includes(e.code)) {
          await go(part.slice(0, part.length >> 1));
          await go(part.slice(part.length >> 1));
        } else { single++; await refuse(part, e); }
      }
    };
    for (const part of chunks(rows, PIECE)) await go(part);
  }
  /** The person's wish cannot be fulfilled: show what the server has, unless they wish for something else by now. */
  async function undoMove(rows, target, back) {
    const now = new Map((await store.messages(rows.map((r) => r.id))).map((m) => [m.id, m]));
    await change(rows.filter((r) => now.get(r.id)?.folder === target).map((r) => ({ kind: 'set', c: 'messages', id: r.id, patch: { folder: back }, srv: { folder: back } })));
  }

  // --- the steps --------------------------------------------------------------------------------------
  const acts = {
    async flag(client, id, { from, k, value, rows }, state) {
      const row = await book.byId(id, from), [flag, on] = FLAGS[k];
      if (!(await enter(client, row, state))) return astray(state, row, rows);
      await attempt(state, rows, async (part) => {
        const uids = part.map((r) => r.place.uid);
        await setFlag(client, uids, flag, on(value));
        // A server says OK for messages that are not there any more. Their wish has to wait until they are found again.
        const there = new Set(await search(client, { uid: pack(uids) })), lost = uids.filter((u) => !there.has(u));
        if (lost.length) { await pull.drop(row, lost); state.look.add(row); }
        const done = part.filter((r) => there.has(r.place.uid));
        if (k === 'unread') for (const ui of new Set(done.map((r) => r.srv?.folder))) await pull.count(await book.byUi(id, ui), { unseen: (value ? 1 : -1) * done.filter((r) => r.srv?.folder === ui).length });
        await change(done.map((r) => srvOnly(r.id, { [k]: value })));
      }, async (part) => {
        if (k === 'answered') return change(part.map((r) => srvOnly(r.id, { answered: value }))); // only a small arrow in the list
        await change(part.map((r) => ({ kind: 'set', c: 'messages', id: r.id, patch: { [k]: !value }, srv: { [k]: !value } })));
        note(state, 'flag', part.length, (n) => `The mail server did not accept the change to ${n === 1 ? 'a message' : `${n} messages`}, so it was taken back.`);
      });
    },

    async move(client, id, { from, was, target, rows }, state) {
      const row = await book.byId(id, from), gm = gmailOf(await book.rows(id));
      const back = (part) => undoMove(part, target, gm ? was || row.ui : row.ui);
      let to = await book.byUi(id, target);
      if (!to || to.extra.noselect) {
        const known = (await store.account(id))?.folders?.some((f) => f.id === target);
        if (!to && known) { state.folders = true; rows.forEach((r) => state.held.add(r.id)); return later(state, rows, 5000); } // made by the person a moment ago, about to be created
        try { to = await folders.need(client, id, target); } catch (e) { if (!(e instanceof Refused)) throw e; }
        if (!to) { note(state, `folder ${target}`, rows.length, () => 'A folder does not exist on the mail server any more, so the messages were put back.'); return back(rows); }
      }
      if (to === row && !row.extra.all) return change(rows.map((r) => srvOnly(r.id, { folder: row.ui })));
      const refuse = async (part, e) => {
        if (['TRYCREATE', 'NONEXISTENT'].includes(e.code) && !state.folders) { state.folders = true; part.forEach((r) => state.held.add(r.id)); return later(state, part, 3000); } // the folder is gone: look at the list of folders first
        await back(part);
        note(state, `move ${e.code === 'OVERQUOTA' ? 'full' : target}`, part.length, (n) => `${e.code === 'OVERQUOTA' ? 'The mailbox is full' : 'The mail server did not accept the move'}, so ${n === 1 ? 'a message was' : `${n} messages were`} put back.`);
      };
      if (!(await enter(client, row, state))) return astray(state, row, rows);
      if (gm && row.extra.all && !['trash', 'junk'].includes(target)) return attempt(state, rows, (part) => relabel(client, part, was, to, gm, state), refuse);
      await attempt(state, rows, async (part) => {
        if (!(await enter(client, row, state))) return astray(state, row, part);
        if (!has(client, 'MOVE')) return copyThenErase(client, id, row, to, part, state);
        const map = await move(client, part.map((r) => r.place.uid), to.path), landed = map && !to.extra.virtual ? part.filter((r) => map.has(r.place.uid)) : [];
        const other = part.filter((r) => !landed.includes(r));
        await write(...landed.flatMap((r) => [dropPlace(r.place), putPlace(to, map.get(r.place.uid), r.id)]), ...other.map((r) => dropPlace(r.place)));
        const fresh = landed.filter((r) => r.srv?.unread).length;
        await pull.count(row, { total: -landed.length, unseen: -fresh });
        await pull.count(to, { total: landed.length, unseen: fresh });
        await change(landed.map((r) => srvOnly(r.id, { folder: to.ui })));
        if (!other.length) return;
        // Either the server does not say where they went, or somebody else was faster. Both show when we look there.
        if ((!map && !has(client, 'UIDPLUS')) || to.extra.virtual) await change(other.map((r) => srvOnly(r.id, { pending: true })));
        state.look.add(to.extra.virtual ? gm.all : to).add(row);
      }, refuse);
    },

    /** It is in its new folder already; what is left in the old one goes, after a look whether the new one is really there. */
    async landed(client, id, { from, rows }, state) {
      const row = await book.byId(id, from);
      if (!(await enter(client, row, state, { fresh: true }))) return astray(state, row, rows);
      const there = new Set(await search(client, { uid: pack(rows.map((r) => r.place.uid)), deleted: false }));
      await pull.drop(row, rows.filter((r) => !there.has(r.place.uid)).map((r) => r.place.uid));
      const sure = rows.filter((r) => there.has(r.place.uid));
      for (const old of new Set(sure.flatMap((r) => r.others.filter((p) => p.ui === r.srv?.folder).map((p) => p.folder)))) {
        const source = await book.byId(id, old), uids = sure.flatMap((r) => r.others.filter((p) => p.folder === old).map((p) => p.uid));
        if (!(await enter(client, source, state))) continue;
        try { await erase(client, uids); await pull.drop(source, uids); } catch (e) { if (!(e instanceof Refused)) throw e; }
      }
      await change(sure.map((r) => srvOnly(r.id, { folder: row.ui })));
    },

    /** Delete for good. At Gmail that is only possible from Trash and Spam, so the message goes there first. */
    async erase(client, id, { from, rows }, state) {
      const row = await book.byId(id, from), gm = gmailOf(await book.rows(id)), box = await enter(client, row, state);
      if (!box) return astray(state, row, rows);
      const refuse = async (part) => {
        await change(part.map((r) => ({ kind: 'add', c: 'messages', item: r.json, srv: {} })));
        note(state, 'erase', part.length, (n) => `The mail server did not delete ${n === 1 ? 'a message' : `${n} messages`}. ${n === 1 ? 'It is' : 'They are'} back in the list.`);
      };
      if (gm && row.extra.all) {
        const trash = await book.byUi(id, 'trash');
        if (!trash || trash.extra.virtual) return refuse(rows);
        return attempt(state, rows, async (part) => {
          const map = await move(client, part.map((r) => r.place.uid), trash.path);
          await write(...part.flatMap((r) => [dropPlace(r.place), ...(map?.has(r.place.uid) ? [putPlace(trash, map.get(r.place.uid), r.id)] : [])]));
          if (!map || part.some((r) => !map.has(r.place.uid))) state.look.add(trash);
        }, refuse);
      }
      await attempt(state, rows, async (part) => {
        // Undo can come late. A few messages are kept in memory for that.
        if (rows.length <= 10) for (const r of part) if ((r.srv?.size || 0) < 2e6 && r.json.folder !== 'drafts') { const m = await source(client, r.place.uid); if (m) keep(r.id, m.raw); }
        await erase(client, part.map((r) => r.place.uid));
        await db.run(...part.map((r) => dropPlace(r.place)));
        await forget(part);
      }, refuse);
    },
    async forget(client, id, { rows }) { await forget(rows); },

    /** Undo of a deletion that the server had carried out already: the message is uploaded again. */
    async restore(client, id, { rows: [r] }, state) {
      const body = await store.body(r.id);
      let raw = kept.get(r.id)?.raw;
      if (!raw && body && ctx.parts.content.compose) raw = (await ctx.parts.content.compose(r.id, { draft: true }).catch(() => null))?.raw;
      const to = raw && (await folders.need(client, id, r.json.folder).catch((e) => { if (e instanceof Refused) return null; throw e; }));
      const stay = () => change([{ kind: 'set', c: 'messages', id: r.id, patch: { local: true } }]); // better only here than nowhere
      if (!to) return stay();
      await attempt(state, [r], async () => { await put(client, id, to, raw, { flags: flagsFor(r.json), date: r.json.date, message: r.id }); kept.delete(r.id); }, stay);
    },
  };
  const dropPlace = (p) => ['DELETE FROM places WHERE folder = ? AND uid = ?', [p.folder, p.uid]];
  const putPlace = (row, uid, message) => ['INSERT OR REPLACE INTO places (folder, uid, message) VALUES (?, ?, ?)', [row.id, uid, message]];
  const flagsFor = (m) => [...(m.unread ? [] : ['\\Seen']), ...(m.flagged ? ['\\Flagged'] : []), ...(m.answered ? ['\\Answered'] : [])];

  function keep(id, raw) {
    kept.set(id, { raw, until: Date.now() + HOUR });
    let sum = 0;
    for (const [k, v] of [...kept].reverse()) { sum += v.raw.length; if (sum > 2e7 || v.until < Date.now()) kept.delete(k); }
  }
  /** The server has no copy any more. Forget the message, unless Undo asked for it in the meantime: then it is uploaded again. */
  async function forget(rows) {
    const ids = rows.map((r) => r.id), left = await placesOf(ids), free = ids.filter((x) => !left.get(x).length);
    await pull.purge(free);
    await change((await store.messages(free)).map((m) => ({ kind: 'set', c: 'messages', id: m.id, patch: {}, srv: null })));
  }

  /** Gmail: everything stays in All Mail, only the labels change. */
  async function relabel(client, part, was, to, gm, state) {
    const uids = part.map((r) => r.place.uid), old = [...gm.names].find(([, ui]) => ui === was)?.[0], add = to.role === 'inbox' ? '\\Inbox' : to.role ? null : to.path;
    if (add) await setLabel(client, uids, add, true);
    if (add !== '\\Inbox') await setLabel(client, uids, '\\Inbox', false);
    if (old && add !== '\\Inbox' && old !== add) await setLabel(client, uids, old, false);
    const by = new Map((await fetch(client, uids, { labels: true, flags: true })).map((m) => [m.uid, [...(m.labels || [])]])), lost = uids.filter((u) => !by.has(u));
    if (lost.length) { await pull.drop(gm.all, lost); state.look.add(gm.all); }
    const ops = [];
    for (const r of part.filter((x) => by.has(x.place.uid))) {
      const labels = by.get(r.place.uid), folder = gmailFolder(labels, gm.names, to.ui, labels);
      ops.push(srvOnly(r.id, { labels, folder }));
      if (folder !== to.ui) { await undoMove([r], to.ui, folder); note(state, 'label', 1, () => 'Gmail decides itself what belongs in this folder, so the message was put back.'); }
    }
    await change(ops);
  }

  /** Copies that an interrupted attempt already made: Map(message id -> UID in `to`). */
  async function copies(client, to, rows) {
    const box = await open(client, to.path, { fresh: true }), out = new Map();
    if (!box.exists) return out;
    const from = to.uidnext && to.uidvalidity === box.uidvalidity ? to.uidnext : Math.max(1, box.uidnext - 300);
    const uids = (await search(client, { uid: `${from}:*` })).filter((u) => u >= from), known = new Set();
    for (const part of chunks(uids)) for (const p of await db.all(`SELECT uid FROM places WHERE folder = ? AND uid IN (${inside(part)})`, [to.id, ...part])) known.add(p.uid);
    const list = await fetch(client, uids.filter((u) => !known.has(u)), { envelope: true, size: true, internalDate: true });
    for (const r of rows) {
      const i = list.findIndex((m) => m.size === r.srv?.size && (r.json.msgid?.startsWith('none-') ? Math.abs(+new Date(m.internalDate) - r.srv.at) < 2000 : bare(m.envelope?.messageId) === bare(r.json.msgid)));
      if (i >= 0) out.set(r.id, list.splice(i, 1)[0].uid);
    }
    return out;
  }
  async function copyThenErase(client, id, row, to, part, state) {
    const at = await copies(client, to, part), rest = part.filter((r) => !at.has(r.id));
    if (rest.length) {
      if (!(await enter(client, row, state))) return astray(state, row, part);
      const map = await copy(client, rest.map((r) => r.place.uid), to.path);
      if (map) for (const r of rest) { const uid = map.get(r.place.uid); if (uid) at.set(r.id, uid); }
      else for (const [k, uid] of await copies(client, to, rest)) at.set(k, uid);
    }
    const done = part.filter((r) => at.has(r.id)), open_ = part.filter((r) => !at.has(r.id));
    if (done.length) {
      await db.run(...done.map((r) => putPlace(to, at.get(r.id), r.id)));
      if (!(await enter(client, row, state))) return;
      await erase(client, done.map((r) => r.place.uid));
      await db.run(...done.map((r) => dropPlace(r.place)));
      await change(done.map((r) => srvOnly(r.id, { folder: to.ui })));
    }
    if (!open_.length) return;
    // Not copied, although the server said OK. Usually another program has taken it away, and then it has to be found again first. Nothing is deleted.
    state.look.add(row).add(to);
    const there = new Set((await enter(client, row, state)) ? await search(client, { uid: pack(open_.map((r) => r.place.uid)), deleted: false }) : []);
    await pull.drop(row, open_.map((r) => r.place.uid).filter((u) => !there.has(u)));
    later(state, open_.filter((r) => there.has(r.place.uid)));
  }

  // --- uploads ----------------------------------------------------------------------------------------
  const intentKey = (id, message) => `append:${id}:${message}`;
  /** Find the message of an upload whose answer never came. */
  async function locate(client, intent) {
    let box;
    try { box = await open(client, intent.path, { fresh: true }); } catch (e) { if (e instanceof Refused && !e.passing) return null; throw e; }
    if (box.uidvalidity !== intent.uidvalidity || !box.exists) return null;
    const uids = (await search(client, { uid: `${Math.max(1, intent.uidnext)}:*` })).filter((u) => u >= intent.uidnext);
    const list = (await fetch(client, uids, { envelope: true, size: true })).filter((m) => bare(m.envelope?.messageId) === intent.msgid);
    return (list.find((m) => m.size === intent.size) || (intent.msgid ? list.at(-1) : null))?.uid ?? null;
  }
  /** Gmail keeps the message in All Mail, whatever folder it was uploaded to. Returns where it is and Gmail's id for it. */
  async function settled(client, id, to, uid) {
    const gm = gmailOf(await book.rows(id));
    if (!gm) return { row: to, uid };
    await open(client, to.path);
    const [m] = await fetch(client, [uid], { labels: true, threadId: true });
    if (!m?.emailId) return { row: to.extra.virtual ? null : to, uid };
    const facts = { eid: String(m.emailId), thread: m.threadId ? String(m.threadId) : undefined, labels: [...(m.labels || [])] };
    if (!to.extra.virtual) return { row: to, uid, facts };
    await open(client, gm.all.path, { fresh: true });
    const [at] = await search(client, { emailId: m.emailId });
    if (!at) return { row: null, facts };
    facts.labels = [...((await fetch(client, [at], { labels: true }))[0]?.labels || facts.labels)]; // inside a label's own folder Gmail leaves that label out
    return { row: gm.all, uid: at, facts };
  }
  /**
   * Upload a message into a folder and write down where it is. An older copy of the same message in this account (the
   * draft before the last change) is thrown away afterwards, never before.
   */
  async function put(client, id, to, raw, { flags = [], date, message, moved = false, patch = {} }) {
    const heads = headersOf(raw), msgid = bare(heads.get('message-id')?.[0]), name = short(`${raw.length}\n${msgid}\n${sum(raw)}`), key = intentKey(id, message || `raw.${name}`);
    let uid = null, left = null;
    const before = await db.meta(key);
    if (before) { // an earlier attempt was cut off. Did it arrive?
      const found = await locate(client, before);
      const there = found && (await book.byId(id, before.folder));
      if (there && !before.draft) { uid = found; to = there; } // from there it is an ordinary move, if that is needed at all
      else if (there && before.name === name && there === to) uid = found;
      else if (there) left = { folder: before.folder, uid: found, uidvalidity: before.uidvalidity, msgid: before.msgid };
    }
    if (!uid && message && !moved && to.role !== 'drafts') uid = await already(client, id, to, message, msgid);
    const all = [...new Set([...flags, ...(to.role === 'drafts' ? ['\\Draft', '\\Seen'] : [])])];
    if (!uid) {
      const box = await open(client, to.path, { fresh: true }), intent = { folder: to.id, path: to.path, uidvalidity: box.uidvalidity, uidnext: box.uidnext, size: raw.length, msgid, name, draft: to.role === 'drafts', flags: all, date: +new Date(date || Date.now()) };
      await db.setMeta(key, intent);
      try { uid = (await upload(client, to.path, raw, all, date ? new Date(date) : undefined)) || (await locate(client, intent)); } catch (e) { if (e instanceof Refused) await db.run(['DELETE FROM meta WHERE k = ?', [key]]); throw e; }
      if (!to.uidvalidity) await book.update(to, { uidvalidity: box.uidvalidity });
    }
    if (!message) { await db.run(['DELETE FROM meta WHERE k = ?', [key]]); return { uid }; }
    return record(client, id, to, { key, uid, message, flags: all, size: raw.length, date: +new Date(date || Date.now()), msgid, left, patch });
  }
  /** An upload has arrived: write down where the message is now, and that its older copies here can go. */
  async function record(client, id, to, { key, uid, message, flags, size, date, msgid, left = null, patch = {} }) {
    const spot = uid ? await settled(client, id, to, uid) : {}, row = await store.row(message), done = ['DELETE FROM meta WHERE k = ?', [key]];
    if (!row || row.deleted) return discardNew(id, done, spot.row || to, spot.uid ?? uid, msgid, row);
    if (row.account !== id) { // it went to another account, or back, while it was on its way here: this copy goes when the other one is there
      if (spot.row) await db.run(done, putPlace(spot.row, spot.uid, message)); else await db.run(done);
      leaving(id, message);
      return { uid: spot.uid ?? uid };
    }
    const old = (await placesOf([message])).get(message).filter((p) => p.account === id && !(p.folder === spot.row?.id && p.uid === spot.uid));
    if (left) old.push(left);
    const twin = spot.row && (await db.get('SELECT message FROM places WHERE folder = ? AND uid = ? AND message <> ?', [spot.row.id, spot.uid, message]))?.message;
    await db.run(done, ...(await Promise.all(old.map((p) => pull.discard(id, p, row)))).flat(), ...(spot.row ? [putPlace(spot.row, spot.uid, message)] : []));
    const has = new Set(flags), facts = { ...CLEAN, unread: !has.has('\\Seen'), flagged: has.has('\\Flagged'), answered: has.has('\\Answered'), folder: to.ui, size, at: date, ...spot.facts, pending: spot.row ? undefined : true };
    await change([...(twin ? [{ kind: 'remove', c: 'messages', id: twin }] : []), { kind: 'set', c: 'messages', id: message, patch: { ...patch, ...(row.json.local && { local: false }), ...(msgid && bare(row.json.msgid) !== msgid && { msgid }) }, srv: facts }]);
    return { uid: spot.uid ?? uid };
  }
  /** Is this message in the folder without our doing? Mail in Sent often is: many providers file it themselves. */
  async function already(client, id, to, message, msgid) {
    const at = (await placesOf([message])).get(message).find((p) => p.folder === to.id);
    if (!at && !(to.role === 'sent' && msgid)) return null;
    await open(client, to.path, { fresh: true });
    const [uid] = at ? await search(client, { uid: String(at.uid), deleted: false }) : [];
    if (uid || to.role !== 'sent' || !msgid) return uid || null;
    const [last] = (await search(client, { deleted: false, header: { 'message-id': msgid } })).slice(-1);
    if (!last) return null;
    // The sync may have seen the provider's copy first and taken it for another message. Then the two become one again.
    const other = await db.get('SELECT p.message, (SELECT COUNT(*) FROM places q WHERE q.message = p.message) AS n FROM places p WHERE p.folder = ? AND p.uid = ? AND p.message <> ?', [to.id, last, message]);
    return !other || other.n === 1 ? last : null;
  }
  /** The message was deleted here while it was being uploaded. A draft goes again; anything else stays, because it may be the only copy. */
  async function discardNew(id, done, to, uid, msgid, row) {
    const sql = [done];
    if (uid && row) sql.push(putPlace(to, uid, row.id)); // it waits to be deleted, and now it is known where
    else if (uid && (to.role === 'drafts' || to.extra.all)) sql.push(...(await pull.discard(id, { folder: to.id, uid, uidvalidity: to.uidvalidity, path: to.path, msgid })));
    await db.run(...sql);
    return { uid };
  }
  const sum = (raw) => { let h = 7; for (let i = 0; i < raw.length; i++) h = (Math.imul(h, 31) + raw[i]) | 0; return h; };

  // --- old copies -------------------------------------------------------------------------------------
  async function clearDiscards(client, id) {
    const list = (await db.all('SELECT k, v FROM meta WHERE k >= ? AND k < ?', under('discard', id))).map((r) => ({ k: r.k, ...JSON.parse(r.v) }));
    const gm = gmailOf(await book.rows(id));
    for (const d of list) {
      const row = await book.byId(id, d.folder);
      try {
        const box = row && (await open(client, row.path));
        if (box && box.uidvalidity === d.uidvalidity) {
          const [m] = await fetch(client, [d.uid], { envelope: true, flags: true, labels: !!gm });
          const draft = m && (row.role === 'drafts' || [...(m.flags || []), ...(m.labels || [])].some((x) => /^\\drafts?$/i.test(x)));
          if (draft && bare(m.envelope?.messageId) === d.msgid) await destroy(client, id, gm, row, d.uid); // only ever a draft: nothing else is replaced
        }
      } catch (e) { if (!(e instanceof Refused)) throw e; }
      await db.run(['DELETE FROM meta WHERE k = ?', [d.k]]);
    }
  }
  /** Take one message off the server for good. */
  async function destroy(client, id, gm, row, uid) {
    await open(client, row.path);
    if (!gm || !row.extra.all) return erase(client, [uid]);
    const trash = await book.byUi(id, 'trash');
    if (!trash || trash.extra.virtual) return;
    const at = (await move(client, [uid], trash.path))?.get(uid);
    if (at) { await open(client, trash.path); await erase(client, [at]); }
  }
  /** Uploads that were cut off and that nobody has asked for again. */
  async function clearIntents(client, id) {
    for (const { k, v } of await db.all('SELECT k, v FROM meta WHERE k >= ? AND k < ?', under('append', id))) {
      const intent = JSON.parse(v), message = k.slice(`append:${id}:`.length), row = await store.row(message);
      const uid = await locate(client, intent), to = await book.byId(id, intent.folder);
      if (!uid || !to) { await db.run(['DELETE FROM meta WHERE k = ?', [k]]); continue; }
      if (row && !row.deleted && intent.draft) { // the outbox uploads the current version again
        const spot = await settled(client, id, to, uid);
        await db.run(['DELETE FROM meta WHERE k = ?', [k]], ...(await pull.discard(id, { folder: (spot.row || to).id, uid: spot.uid ?? uid, uidvalidity: (spot.row || to).uidvalidity, msgid: intent.msgid })));
        continue;
      }
      await record(client, id, to, { key: k, uid, message, flags: intent.flags || [], size: intent.size, date: intent.date || row?.json.date, msgid: intent.msgid });
    }
  }

  // --- to another account -----------------------------------------------------------------------------
  /** Messages that the person moved from this account to another one: upload there, make sure it is there, only then delete here. */
  async function leave(id, state) {
    if (!state.scanned) {
      for (const r of await db.all('SELECT DISTINCT p.message FROM folders f JOIN places p ON p.folder = f.id JOIN messages m ON m.id = p.message WHERE f.account = ? AND m.account <> ?', [id, id])) state.leaving.add(r.message);
      state.scanned = true;
    }
    for (const message of [...state.leaving]) {
      const r = await store.row(message), places = (await placesOf([message])).get(message), here = places.filter((p) => p.account === id), there = places.find((p) => p.account === r?.account);
      if (!r || !here.length || r.account === id) { state.leaving.delete(message); continue; }
      if (r.wait > Date.now() || (state.skip.get(message) || 0) > Date.now()) continue;
      if (r.deleted) { await takeAway(id, message); await forget([r]); state.leaving.delete(message); continue; }
      if (here[0].role === 'drafts' || LOCAL.includes(r.json.folder)) { // the outbox writes it anew for the other account
        if (there || r.json.folder === 'sent') { await takeAway(id, message); state.leaving.delete(message); }
        continue;
      }
      const target = await store.account(r.account);
      if (!target) continue;
      const back = async (text) => {
        await change([{ kind: 'set', c: 'messages', id: message, patch: { account: id, folder: here[0].ui }, srv: { folder: here[0].ui } }]);
        note(state, 'leave', 1, (n) => `${n === 1 ? 'A message' : `${n} messages`} could not be moved to ${target.name || target.email || 'the other account'}: ${text}`);
        state.leaving.delete(message);
      };
      try {
        if (!there || !(await isThere(target, there))) {
          const got = await lineOf(id).run(async (client) => {
            const row = await book.byId(id, here[0].folder);
            if (!(await enter(client, row, state))) return null;
            const m = await source(client, here[0].uid);
            if (m) return m;
            if (!(await pull.absent(client, row, here[0].uid))) return null;
            state.look.add(row);
            return 'gone';
          }, { again: true });
          if (got === 'gone') { await back('another program moved or deleted it at the same moment.'); continue; } // back in this account, the sync finds out where it is
          if (!got) { state.skip.set(message, Date.now() + tuning.later); continue; }
          const now = await store.row(message);
          if (!now || now.deleted || now.account !== r.account) continue; // changed their mind meanwhile
          await ctx.parts.sync.append(target, now.json.folder, got.raw, { flags: flagsFor(now.json), date: +new Date(got.internalDate) || now.json.date, message, moved: true });
          const arrived = (await placesOf([message])).get(message).find((p) => p.account === target.id);
          if (!arrived) { state.skip.set(message, Date.now() + 120000); continue; } // accepted, but not seen there yet: both copies stay
          const still = await store.row(message);
          if (still?.account !== r.account || still.deleted) { state.skip.set(message, Date.now() + 1000); continue; } // changed their mind during the upload: begin again
        }
        await takeAway(id, message);
        state.leaving.delete(message);
      } catch (e) {
        if (e instanceof Refused) await back('the mail server did not accept it.');
        else if (e instanceof MailError && ['refused', 'quota', 'toobig', 'notfound', 'invalid', 'unsupported'].includes(e.code)) await back(e.message);
        else if (e instanceof MailError) state.skip.set(message, Date.now() + tuning.later); // the other account cannot be reached now
        else throw e;
      }
    }
  }
  /** Ask the other account's server, not only our own notes. */
  async function isThere(target, place) {
    if (target.private?.api === 'graph') return true; // looked after by the other part
    return lineOf(target.id).run(async (client) => {
      const row = await book.byId(target.id, place.folder), box = row && (await enter(client, row, null, { fresh: true }));
      const [uid] = box ? await search(client, { uid: String(place.uid), deleted: false }) : [];
      if (row && !uid) await pull.drop(row, [place.uid]);
      return !!uid;
    }, { again: true });
  }
  /** Delete this account's copies of a message that lives in another account now. At Gmail they go to Trash. */
  async function takeAway(id, message) {
    await lineOf(id).run(async (client) => {
      const gm = gmailOf(await book.rows(id));
      for (const p of (await placesOf([message])).get(message).filter((x) => x.account === id)) {
        const row = await book.byId(id, p.folder);
        if (!(await enter(client, row, null))) continue;
        try {
          if (gm && row.extra.all) { const trash = await book.byUi(id, 'trash'); if (trash) await move(client, [p.uid], trash.path); } else await erase(client, [p.uid]);
        } catch (e) { if (!(e instanceof Refused)) throw e; } // it stays there as a second copy, which is better than none
        await db.run(dropPlace(p));
      }
    }, { again: true });
  }

  return {
    /** Everything that is due for this account. */
    async work(id, state, { level = 1 } = {}) {
      const line = lineOf(id);
      if (await db.get('SELECT 1 FROM meta WHERE (k >= ? AND k < ?) OR (k >= ? AND k < ?) LIMIT 1', [...under('append', id), ...under('discard', id)])) await line.run(async (client) => { await clearIntents(client, id); await clearDiscards(client, id); }, { level, again: true });
      state.tries.clear();
      while (await db.get("SELECT 1 FROM messages WHERE dirty > 0 AND account = ? AND wait <= ? AND (deleted = 1 OR folder NOT IN ('outbox', 'scheduled')) LIMIT 1", [id, Date.now()])) {
        const did = await line.run(async (client) => {
          const group = await next(id, state, gmailOf(await book.rows(id)));
          if (group) await acts[group.kind](client, id, group, state);
          return !!group;
        }, { level, again: true });
        if (!did) break;
      }
      await leave(id, state);
      for (const { n, text } of state.notes.values()) ctx.emit('toast', { text: text(n) });
      state.notes.clear();
    },
    /** After looking around: which of the messages that had to wait for that are in a new place now? Their wishes need not wait any longer. True when there are some. */
    async found(id, state) {
      if (!state.astray.size) return false;
      const rows = await book.rows(id), where = await placesOf([...state.astray.keys()]);
      let any = false;
      for (const [message, spot] of [...state.astray]) {
        const here = where.get(message).filter((p) => p.account === id);
        if (!here.length || here.some((p) => spotOf(p, rows.find((r) => r.id === p.folder)) === spot)) continue;
        state.astray.delete(message); state.skip.delete(message); any = true;
      }
      return any;
    },
    /** When the next deletion may be carried out, or null. */
    async due(id) { return (await db.get('SELECT MIN(wait) AS at FROM messages WHERE dirty > 0 AND account = ? AND wait > ?', [id, Date.now()]))?.at ?? null; },

    /** Upload a message. `flags`: ['\\Seen', …] or { unread, flagged, answered }. `moved`: it comes from another account. */
    async append(account, ui, raw, { flags: given = [], date, message, moved = false } = {}) {
      const { id } = account, flags = Array.isArray(given) || given instanceof Set ? [...given] : flagsFor(given);
      try {
        return await lineOf(id).run(async (client) => {
          const to = await folders.need(client, id, ui);
          if (!to) throw new MailError('notfound', 'This folder does not exist on the mail server any more.');
          const patch = {};
          if (moved) { // conversations are named per account
            const heads = headersOf(raw), item = { entry: { msgid: bare(heads.get('message-id')?.[0]) || message, date: +date || Date.now() }, facts: {}, refs: [...new Set([...idsIn(heads.get('references')?.join(' ')), ...idsIn(heads.get('in-reply-to')?.join(' '))])] };
            await assignThreads(db, id, [item]);
            patch.thread = item.entry.thread;
          }
          return put(client, id, to, raw, { flags, date, message, moved, patch });
        }, { level: 1, again: true });
      } catch (e) { throw e instanceof Refused ? refusal(e) : e; }
    },

    /** Move everything in a folder to Trash, known here or not, because the folder is about to be deleted. True when it is empty. */
    async empty(client, id, row, state) {
      if (!(await enter(client, row, state, { fresh: true }))) return false;
      const trash = await folders.need(client, id, 'trash');
      for (let last = 0; ;) {
        await open(client, row.path, { fresh: true });
        const uids = (await search(client, { deleted: false })).slice(0, PIECE);
        if (!uids.length) return true;
        if (uids[0] <= last) return false; // the server keeps them
        last = uids[0];
        const rows = (await pull.known(row, uids)).map((r) => ({ ...r, place: { folder: row.id, uid: r.uid } })), known = new Set(rows.map((r) => r.uid)), others = uids.filter((u) => !known.has(u));
        if (rows.length) await undoMove(rows, row.ui, 'trash');
        if (has(client, 'MOVE')) {
          const map = await move(client, uids, trash.path);
          await write(...rows.flatMap((r) => [dropPlace(r.place), ...(map?.has(r.uid) ? [putPlace(trash, map.get(r.uid), r.id)] : [])]));
          await change(rows.map((r) => srvOnly(r.id, map?.has(r.uid) ? { folder: 'trash' } : { pending: true })));
        } else {
          if (rows.length) await copyThenErase(client, id, row, trash, rows, state);
          if (others.length) { await open(client, row.path); await copy(client, others, trash.path); await erase(client, others); }
        }
        state.look.add(trash);
      }
    },
    /** The account is about to be removed. Messages on their way to or from another account must not hang between the two. */
    async forget(id) {
      await db.run(['DELETE FROM meta WHERE (k >= ? AND k < ?) OR (k >= ? AND k < ?)', [...under('append', id), ...under('discard', id)]]);
      // Wished into this account, but the other server still has them: back to where they are.
      const back = await db.all('SELECT p.message, f.account, f.ui FROM places p JOIN folders f ON f.id = p.folder JOIN messages m ON m.id = p.message WHERE m.account = ? AND f.account <> ?', [id, id]);
      await change(back.map((r) => ({ kind: 'set', c: 'messages', id: r.message, patch: { account: r.account, folder: r.ui }, srv: { folder: r.ui } })));
      // Wished out of this account, but never carried out: the server keeps them, and here they would be there in name only.
      const out = await db.all('SELECT m.id FROM messages m WHERE m.account <> ? AND EXISTS (SELECT 1 FROM places p JOIN folders f ON f.id = p.folder WHERE p.message = m.id AND f.account = ?) AND NOT EXISTS (SELECT 1 FROM places p JOIN folders f ON f.id = p.folder WHERE p.message = m.id AND f.account <> ?)', [id, id, id]);
      await change(out.map((r) => ({ kind: 'remove', c: 'messages', id: r.id })));
      await db.run(['DELETE FROM places WHERE folder IN (SELECT id FROM folders WHERE account = ?)', [id]]);
    },
    placesOf, enter,
  };
}

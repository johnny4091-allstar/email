// From the server to the device: what is new, what changed, what is gone, and older mail in the background.
// `places` says which message is where on the server and is always written first: a place without its message is found
// and fetched again, while a message without its place would be taken for a second one.
import { chunks, marks } from '../db.js';
import { LOCAL, SHARED } from '../store.js';
import { newId } from '../util.js';
import { Refused, tuning } from './line.js';
import { HEADERS, bare, digestMessage, flagsOf, marked, short, textPart } from './shape.js';
import { fetch, open, pack, search, status } from './wire.js';
import { assignThreads, byMessageId } from './threads.js';

export const BATCH = 100;
const DAY = 864e5;
const INBOX = /^\\inbox$/i, DRAFT = /^\\drafts?$/i, SENT = /^\\sent$/i;
export const inInbox = (labels) => (labels || []).some((l) => INBOX.test(l));

/**
 * Gmail: one message, many labels, one folder in the interface. `previous` is where the person saw it last: it stays
 * there as long as that is true. `had` are the labels it had then: a message that was archived with its labels stays in
 * Archive until it gets another label.
 */
export function gmailFolder(labels, names, previous, had) {
  const has = (re) => labels.some((l) => re.test(l)), own = labels.filter((l) => names.has(l));
  if (has(INBOX)) return 'inbox';
  if (has(DRAFT)) return 'drafts';
  if (own.some((l) => names.get(l) === previous)) return previous;
  if (previous === 'archive' && had && own.every((l) => had.includes(l))) return 'archive';
  return has(SENT) ? 'sent' : own.length ? names.get(own[0]) : 'archive';
}
/** Gmail's special arrangement of an account, or null for every other server: { all: the row of All Mail, names: label -> folder id }. */
export function gmailOf(rows) {
  const all = rows.find((r) => r.extra.all);
  return all ? { all, names: new Map(rows.filter((r) => r.extra.virtual && !r.role).map((r) => [r.path, r.ui])) } : null;
}
/**
 * What to change here when the server says `facts`. A field the person changed and that is not carried out yet keeps
 * the person's value; everything else follows the server.
 */
export function follow(json, srv, facts) {
  const patch = {}, is = (o, k) => (k === 'folder' ? o[k] : !!o[k]);
  for (const k of SHARED) if (k in facts && is(json, k) !== is(facts, k) && (srv ? is(json, k) === is(srv, k) : k === 'folder')) patch[k] = facts[k];
  return patch;
}

export function createPull(ctx, { book, change }) {
  const { db } = ctx, { update } = book, patience = new Map();
  const inside = (list) => marks(list.length);

  /** Messages for UIDs of a folder: [{ uid, id, json, srv, deleted, dirty }]. */
  async function known(row, uids) {
    const out = [];
    for (const part of chunks([...uids])) out.push(...(await db.all(`SELECT p.uid, m.id, m.account, m.json, m.srv, m.deleted, m.dirty FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ? AND p.uid IN (${inside(part)})`, [row.id, ...part])).map((r) => ({ ...r, json: JSON.parse(r.json), srv: r.srv ? JSON.parse(r.srv) : null })));
    return out;
  }
  const allUids = async (row) => (await db.all('SELECT uid FROM places WHERE folder = ? ORDER BY uid', [row.id])).map((r) => r.uid);
  const place = (row, uid, message) => ['INSERT OR REPLACE INTO places (folder, uid, message) VALUES (?, ?, ?)', [row.id, uid, message]];

  /** Fetch what a list entry needs. The first bytes of the text come in a second round, grouped by where they are. */
  async function read(client, uids, gm) {
    const list = await fetch(client, uids, { flags: true, envelope: true, bodyStructure: true, internalDate: true, size: true, headers: HEADERS, ...(gm && { threadId: true, labels: true }) });
    const groups = new Map();
    for (const m of list) {
      const t = m.bodyStructure && textPart(m.bodyStructure);
      if (t) { const key = `${t.part}|${t.html ? 12288 : 2048}`; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(m); }
    }
    for (const [key, of] of groups) {
      const [part, maxLength] = key.split('|'), by = new Map(of.map((m) => [m.uid, m]));
      try { for (const m of await fetch(client, [...by.keys()], { bodyParts: [{ key: part, maxLength: Number(maxLength) }] })) if (m.bodyParts) by.get(m.uid) && (by.get(m.uid).bodyParts = m.bodyParts); } catch (e) { if (!(e instanceof Refused)) throw e; } // a preview is not worth failing for
    }
    return list;
  }
  /** Facts as the sync stores them in `srv`, for a message found in `row`. */
  const factsIn = (row, facts, gm, r) => ({ ...facts, folder: gm && row.extra.all ? gmailFolder(facts.labels || [], gm.names, r?.json.folder, r?.srv?.labels) : row.ui });

  /**
   * Sort messages found in a folder into ones the device has already (moved here, sent from here, known by Gmail's id)
   * and new ones. A message that was moved keeps its row, and with it its id, categories, pin and snooze.
   */
  async function match(client, id, row, items, gm) {
    const take = [], fresh = [], check = [], used = new Set();
    const rows = await byMessageId(db, id, items.map((x) => x.entry.msgid), 'id, msgid, json, srv, deleted, dirty');
    if (gm) for (const x of items) x.id = `m-${short(`${id}\n${x.facts.eid}`)}`;
    const direct = new Map();
    if (gm) for (const part of chunks(items.map((x) => x.id))) for (const r of await db.all(`SELECT id, msgid, json, srv, deleted, dirty FROM messages WHERE id IN (${inside(part)})`, part)) direct.set(r.id, r);
    const byId = new Map([...[...rows.values()].flat(), ...direct.values()].map((r) => [r.id, r])), every = [...byId.values()], where = new Map(every.map((r) => [r.id, []]));
    for (const part of chunks([...where.keys()])) for (const p of await db.all(`SELECT p.message, p.uid, p.folder, f.path, f.uidvalidity, f.account FROM places p JOIN folders f ON f.id = p.folder WHERE p.message IN (${inside(part)})`, part)) where.get(p.message).push(p);
    for (const r of every) { r.json = JSON.parse(r.json); r.srv = r.srv ? JSON.parse(r.srv) : null; r.places = where.get(r.id); }

    const role = (x) => (row.extra.all ? gmailFolder(x.facts.labels || [], gm.names) : row.ui);
    const rate = (x, r) => { // how sure is it that row r is message x? 0: it is not. Below 0: only if it is no longer where we saw it.
      if (used.has(r.id) || r.places.some((p) => p.account !== id)) return 0;
      // The server filed what this device sent. Up to now it only had the draft.
      if (role(x) === 'sent' && [...LOCAL, 'sent'].includes(r.json.folder) && (!r.srv || r.srv.folder === 'drafts')) return 8;
      if (gm) { if (r.srv?.eid) return r.srv.eid === x.facts.eid ? 9 : 0; if (r.id === x.id) return 9; }
      if (r.places.some((p) => p.folder === row.id)) return 0; // the same letter twice in one folder is two messages
      const alike = r.srv ? (r.srv.size && r.srv.size === x.facts.size ? 2 : 0) + (r.srv.at && Math.abs(r.srv.at - x.facts.at) < 2000 ? 1 : 0) : 0;
      if (r.places.length) return alike ? (r.dirty && r.json.folder === row.ui ? 6 : -alike) : 0; // our own move whose answer got lost: that is the message
      if (r.srv) return alike ? 4 + alike : r.srv.pending ? 4 : 0;
      return role(x) === r.json.folder || (gm && r.json.folder === 'sent' && x.facts.labels?.some((l) => SENT.test(l))) ? 3 : 0; // never on the server so far
    };
    for (const x of items) {
      const candidates = new Set([...(rows.get(x.entry.msgid) || []).map((r) => r.id), ...(direct.has(x.id) ? [x.id] : [])]); // the same row can be found both ways
      const list = [...candidates].map((k) => byId.get(k)).map((r) => [rate(x, r), r]).filter(([n]) => n).sort((a, b) => b[0] - a[0]);
      if (list[0]?.[0] > 0) { used.add(list[0][1].id); take.push([x, list[0][1]]); } else if (list.length) { const r = list.at(-1)[1]; used.add(r.id); check.push([x, r]); } else fresh.push(x);
    }
    // Is the known one still in its old folder? Then this is a copy. If not, it moved here a moment ago.
    const spots = new Map();
    for (const [, r] of check) for (const p of r.places) { if (!spots.has(p.folder)) spots.set(p.folder, { ...p, uids: [] }); spots.get(p.folder).uids.push(p.uid); }
    const left = new Set();
    for (const s of spots.values()) {
      try {
        const box = await open(client, s.path, { fresh: true });
        if (box.uidvalidity !== s.uidvalidity) continue;
        const there = new Set(await search(client, { uid: pack(s.uids), deleted: false }));
        const lost = s.uids.filter((u) => !there.has(u));
        for (const u of lost) left.add(`${s.folder}/${u}`);
        for (const part of chunks(lost)) await db.run([`DELETE FROM places WHERE folder = ? AND uid IN (${inside(part)})`, [s.folder, ...part]]);
      } catch (e) { if (!(e instanceof Refused)) throw e; }
    }
    for (const [x, r] of check) if (r.places.every((p) => left.has(`${p.folder}/${p.uid}`))) take.push([x, r]); else { x.facts.twin = r.id; fresh.push(x); }
    // Gmail's own id names the row. If that name is in use, by a message that went to another account, a new one is made.
    if (gm) for (const x of fresh) if (direct.has(x.id)) x.id = undefined;
    return { take, fresh };
  }

  /** Write down messages that the device already had under this row. */
  async function adopt(id, row, pairs, gm) {
    if (!pairs.length) return;
    const sql = [], ops = [], role = (x) => (row.extra.all ? gmailFolder(x.facts.labels || [], gm.names) : row.ui);
    for (const [x, r] of pairs) {
      const sent = r.srv?.folder === 'drafts' && role(x) === 'sent';
      if (sent) for (const p of r.places) sql.push(...(await pull.discard(id, p, r))); // the draft of a message that has been sent
      else if (gm) sql.push(['DELETE FROM places WHERE message = ?', [r.id]]); // Gmail keeps a message in exactly one of All Mail, Spam and Trash
      sql.push(place(row, x.uid, r.id));
      const facts = { ...factsIn(row, x.facts, gm, r), twin: undefined, pending: undefined };
      if (r.deleted) {
        // It waits to be deleted, and now it is known where. But when somebody took it out of Trash meanwhile, it stays.
        if (!['trash', r.srv?.folder].includes(facts.folder)) ops.push({ kind: 'add', c: 'messages', item: { ...r.json, folder: facts.folder }, srv: facts });
        continue;
      }
      // Our own move, interrupted between copying and deleting: it stays unfinished until the old copy is gone too.
      if (!gm && !sent && r.dirty && r.json.folder === row.ui && r.places.some((p) => p.folder !== row.id)) delete facts.folder;
      const patch = follow(r.json, r.srv, facts);
      if (LOCAL.includes(r.json.folder) && facts.folder === 'sent') Object.assign(patch, { folder: 'sent', sendAt: null }); // it is in Sent, so it did go out
      if (gm && x.facts.thread && r.json.thread !== x.entry.thread) patch.thread = x.entry.thread;
      ops.push({ kind: 'set', c: 'messages', id: r.id, patch, srv: facts });
    }
    await db.run(...sql);
    await change(ops);
  }
  /** Store new messages. Places that appeared meanwhile win, so nothing is stored twice. */
  async function insert(id, row, items) {
    const now = new Set();
    for (const part of chunks(items.map((x) => x.uid))) for (const r of await db.all(`SELECT uid FROM places WHERE folder = ? AND uid IN (${inside(part)})`, [row.id, ...part])) now.add(r.uid);
    const list = items.filter((x) => !now.has(x.uid));
    if (!list.length) return [];
    await db.run(...list.map((x) => place(row, x.uid, x.entry.id)));
    await change(list.map((x) => ({ kind: 'add', c: 'messages', item: x.entry, srv: x.srv })));
    return list;
  }
  const finish = (id, row, x, gm) => {
    const facts = factsIn(row, x.facts, gm);
    x.srv = facts;
    Object.assign(x.entry, { id: x.id || newId('m'), account: id, folder: facts.folder, unread: facts.unread, flagged: facts.flagged, answered: facts.answered });
    return x;
  };

  const pull = {
    known, allUids, change,
    /**
     * Fetch UIDs of a folder and store them. With `since` (the time up to which everything was known), messages that
     * really just arrived in the inbox are not stored but returned, so that rules can look at them first.
     */
    async take(client, id, row, uids, { gm = null, since = null } = {}) {
      const have = new Set();
      for (const part of chunks(uids)) for (const r of await db.all(`SELECT uid FROM places WHERE folder = ? AND uid IN (${inside(part)})`, [row.id, ...part])) have.add(r.uid);
      const want = uids.filter((u) => !have.has(u));
      if (!want.length) return { arrived: [], stored: 0, hidden: 0 };
      await open(client, row.path);
      const all = await read(client, want, gm), list = all.filter((m) => !marked(m)), items = list.map((m) => digestMessage(m, ctx.parts.content));
      const { take, fresh } = await match(client, id, row, items, gm);
      const renamed = await assignThreads(db, id, [...fresh, ...(gm ? take.map(([x]) => x) : [])]);
      await adopt(id, row, take, gm);
      for (const x of fresh) finish(id, row, x, gm);
      const isNew = (x) => since !== null && x.entry.folder === 'inbox' && x.facts.at >= since - DAY && !x.facts.twin;
      const arrived = fresh.filter(isNew), stored = await insert(id, row, fresh.filter((x) => !isNew(x)));
      await change(renamed.map((r) => ({ kind: 'set', c: 'messages', id: r.id, patch: { thread: r.thread } })));
      return { arrived, stored: stored.length + take.length, hidden: all.length - list.length };
    },
    insert,

    /** Flags (and Gmail's labels) as the server has them now, for messages the device knows. Returns the UIDs that are marked as deleted. */
    async flags(id, row, list, gm) {
      const gone = [], by = new Map(list.map((m) => [m.uid, m]));
      for (const part of chunks([...by.keys()])) {
        const ops = [];
        for (const r of await known(row, part)) {
          const m = by.get(r.uid);
          if (!m.flags) continue;
          if (marked(m)) { gone.push(r.uid); continue; }
          if (r.deleted || r.account !== id) continue; // on its way to another account: that copy counts
          const facts = flagsOf(m);
          if (gm && m.labels) { facts.labels = [...m.labels]; if (row.extra.all) facts.folder = gmailFolder(facts.labels, gm.names, r.json.folder, r.srv?.labels); }
          const patch = follow(r.json, r.srv, facts);
          if (Object.keys(patch).length || Object.entries(facts).some(([k, v]) => JSON.stringify(r.srv?.[k]) !== JSON.stringify(v))) ops.push({ kind: 'set', c: 'messages', id: r.id, patch, srv: facts });
        }
        await change(ops);
      }
      return gone;
    },
    /** Compare these messages of the open folder one by one with the server: flags, and whether they are there at all. Returns how many are gone. */
    async compare(client, id, row, uids, gm) {
      if (!uids.length) return 0;
      const list = await fetch(client, uids, { flags: true, ...(gm && { labels: true }) }), there = new Set(list.map((m) => m.uid));
      return pull.drop(row, [...uids.filter((u) => !there.has(u)), ...(await pull.flags(id, row, list, gm))]);
    },
    /** The server gave nothing for this message of the open folder. Only when it also says that it is gone, its place is forgotten. */
    async absent(client, row, uid) {
      if ((await search(client, { uid: String(uid), deleted: false })).length) return false;
      await pull.drop(row, [uid]);
      return true;
    },
    /** These UIDs are gone. Their messages stay until settle() knows whether they turned up elsewhere. */
    async drop(row, uids) {
      let n = 0;
      for (const part of chunks([...uids])) n += (await db.run([`DELETE FROM places WHERE folder = ? AND uid IN (${inside(part)})`, [row.id, ...part]]))[0].changes;
      return n;
    },
    /** The folder was made anew on the server: every UID we know means nothing now. The messages wait to be recognised. */
    async forget(row) {
      const [r] = await db.all('SELECT MIN(m.date) AS first FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ?', [row.id]);
      await db.run(['DELETE FROM places WHERE folder = ?', [row.id]]);
      await update(row, { uidvalidity: null, uidnext: null, modseq: null, complete: 0, extra: { filled: undefined, rest: undefined, exists: undefined, refill: Math.min(r?.first ?? Infinity, row.extra.refill ?? Infinity) === Infinity ? undefined : Math.min(r?.first ?? Infinity, row.extra.refill ?? Infinity) } });
      row.todo = null;
    },

    /** Does the server's short answer about this folder say that something happened? */
    due(row, { deep = false } = {}) {
      const s = row.now;
      if (row.extra.noselect || row.extra.virtual) return false;
      if (!s || !row.uidnext) return true;
      return s.uidvalidity !== row.uidvalidity || s.uidnext !== row.uidnext || s.exists !== row.extra.exists || (s.modseq ? s.modseq !== row.modseq : deep || s.unseen !== row.unseen);
    },
    /**
     * Find out what changed in one folder since last time, without reading what is known already.
     * Returns { news: UIDs that are new, strays: older ones that should be here and are not, gone: how many messages left }.
     */
    async look(client, id, row, { deep = false, gm = null } = {}) {
      const box = await open(client, row.path, { fresh: true });
      if (row.dropped) return { news: [], strays: [], gone: 0 };
      if (!box.uidnext) box.uidnext = box.exists ? Math.max(0, ...(await fetch(client, '*', {})).map((m) => m.uid)) + 1 : 1; // a server that does not tell
      if ((row.uidvalidity && row.uidvalidity !== box.uidvalidity) || (row.uidnext && box.uidnext < row.uidnext)) await pull.forget(row);
      if (!row.uidnext) {
        await pull.compare(client, id, row, await allUids(row), gm); // moved here by us before we ever looked
        await update(row, { uidvalidity: box.uidvalidity, uidnext: box.uidnext, modseq: box.modseq, total: row.extra.all ? null : box.exists, unseen: row.now?.unseen ?? null, extra: { exists: box.exists, checked: row.extra.checked ?? Date.now() } });
        return { news: [], strays: [], gone: 0 };
      }
      const last = row.uidnext - 1, gone = new Set(), [{ low, below }] = await db.all('SELECT MIN(uid) AS low, COALESCE(SUM(uid <= ?), 0) AS below FROM places WHERE folder = ?', [last, row.id]);
      const ours = async (n) => (await db.all('SELECT uid FROM places WHERE folder = ? AND uid <= ? ORDER BY uid DESC LIMIT ?', [row.id, last, n])).map((r) => r.uid).reverse(); // only when they are compared one by one: a folder can hold 100,000
      const news = box.uidnext > row.uidnext && box.exists ? (await search(client, { uid: `${row.uidnext}:*` })).filter((u) => u >= row.uidnext) : [];
      // What we moved or uploaded here ourselves is new to the folder, but not to us. Somebody may have changed it since.
      const own = (await db.all('SELECT uid FROM places WHERE folder = ? AND uid > ?', [row.id, last])).map((r) => r.uid), lost = await pull.compare(client, id, row, own, gm);
      const heard = (e) => { if (e.uid && e.path === row.path) gone.add(e.uid); };
      let list = [], all = false;
      if (below && box.exists) {
        const what = { flags: true, ...(gm && { labels: true }) };
        if (box.modseq && row.modseq) {
          if (BigInt(box.modseq) > BigInt(row.modseq)) {
            client.on('expunge', heard); // with QRESYNC the same answer names the messages that are gone
            try { list = await fetch(client, `${low}:${last}`, what, { changedSince: BigInt(row.modseq) }); } finally { client.off('expunge', heard); }
          }
        } else if (deep || row.now?.unseen !== row.unseen || row.hint) {
          const part = await ours(deep ? 1e9 : 1000); // no change numbers: compare, the recent ones often and all of them now and then
          list = await fetch(client, part.length > 300 ? `${part[0]}:${last}` : part, what);
          all = part.length === below;
          if (all) { const there = new Set(list.map((m) => m.uid)); for (const u of part) if (!there.has(u)) gone.add(u); }
        }
      }
      if (gone.size) { const have = new Set((await known(row, gone)).map((r) => r.uid)); for (const u of [...gone]) if (!have.has(u)) gone.delete(u); }
      for (const u of await pull.flags(id, row, list, gm)) gone.add(u);
      // Do the numbers add up? If not, ask which of ours are still there.
      const rest = row.extra.rest, expect = below - gone.size + (rest ?? 0) + news.length;
      const doubt = !box.exists || (row.extra.filled ? rest == null || box.exists !== expect : !all && !client.enabled.has('QRESYNC') && (deep || row.hint || box.exists !== (row.extra.exists ?? -1) + news.length));
      let strays = [];
      if (doubt && (below || row.complete)) {
        const there = new Set(box.exists ? await search(client, { uid: `${row.complete ? 1 : low}:${Math.max(1, last)}`, deleted: false }) : []), mine = await ours(1e9);
        for (const u of mine) if (!there.has(u)) gone.add(u);
        if (row.complete) { const have = new Set(mine); strays = [...there].filter((u) => u <= last && !have.has(u)); } // everything was here once: these got lost on our side
      }
      const n = await pull.drop(row, gone), left = below - n;
      const patch = { modseq: box.modseq, extra: { exists: box.exists } };
      if (row.extra.filled) { patch.extra.rest = Math.max(0, box.exists - left - news.length); }
      if (!news.length) { patch.uidnext = Math.max(row.uidnext, box.uidnext); patch.extra.checked = Date.now(); }
      if (!row.extra.all) { patch.total = box.exists; if (row.now) patch.unseen = row.now.unseen; }
      await update(row, patch);
      row.hint = false;
      if (n || lost || news.length > own.length) await pull.finished(client, row);
      return { news, strays, gone: n + lost };
    },
    /** Gmail's inbox and labels are not read by themselves, so their numbers come from the server until everything is on the device. */
    async countViews(id, rows) {
      const gm = gmailOf(rows);
      if (!gm) return;
      const have = new Map((await db.all('SELECT folder, COUNT(*) AS n FROM messages WHERE account = ? AND deleted = 0 GROUP BY folder', [id])).map((r) => [r.folder, r.n]));
      for (const r of rows) if (r.extra.virtual && r.now) {
        const patch = { total: r.now.exists, unseen: r.now.unseen, complete: gm.all.complete || (have.get(r.ui) || 0) >= r.now.exists ? 1 : 0 };
        if (Object.entries(patch).some(([k, v]) => r[k] !== v)) await update(r, patch);
      }
    },
    /**
     * Gmail's labels are not the ones we knew. It does not have to report the messages as changed when a label is renamed
     * or deleted, so these are asked for: whatever wears a new label, and whatever is here in a folder that is gone.
     */
    async regroup(client, id, added) {
      const rows = await book.rows(id), gm = gmailOf(rows);
      if (!gm?.all.uidnext) return;
      const real = new Set([...rows.map((r) => r.ui), ...((await ctx.store.account(id))?.folders || []).map((f) => f.id)]), uids = new Set();
      for (const { folder } of await db.all('SELECT DISTINCT folder FROM messages WHERE account = ? AND deleted = 0', [id])) if (folder?.startsWith('f-') && !real.has(folder)) {
        for (const p of await db.all('SELECT p.uid FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ? AND m.account = ? AND m.folder = ? AND m.deleted = 0', [gm.all.id, id, folder])) uids.add(p.uid);
      }
      if (!uids.size && !added.length) return;
      await open(client, gm.all.path);
      for (const path of added) for (const part of chunks(await search(client, { uid: `1:${Math.max(1, gm.all.uidnext - 1)}`, labels: { has: [path] } }))) for (const r of await known(gm.all, part)) uids.add(r.uid);
      for (const part of chunks([...uids])) await pull.compare(client, id, gm.all, part, gm);
      // Messages that wore a label before we knew that it is a folder.
      for (const path of added) {
        const rows = await db.all('SELECT id, json, srv FROM messages WHERE account = ? AND deleted = 0 AND instr(srv, ?) > 0', [id, JSON.stringify(path)]), ops = [];
        for (const r of rows) {
          const json = JSON.parse(r.json), srv = JSON.parse(r.srv);
          if (!srv.labels?.includes(path) || ['trash', 'junk'].includes(srv.folder)) continue; // there the labels say nothing about where it is
          const facts = { folder: gmailFolder(srv.labels, gm.names, json.folder, srv.labels.filter((l) => !added.includes(l))) };
          if (facts.folder !== srv.folder) ops.push({ kind: 'set', c: 'messages', id: r.id, patch: follow(json, srv, facts), srv: facts });
        }
        for (const part of chunks(ops)) await change(part);
      }
    },
    /** The server's numbers for a folder that is not completely here, after something we did to it. */
    async count(row, { total = 0, unseen = 0 }) {
      if (row && !row.complete && row.total != null) await update(row, { total: Math.max(0, row.total + total), unseen: Math.max(0, (row.unseen || 0) + unseen) });
    },
    /** All news of a folder up to `uid` are stored. */
    async seen(row, uid) { await update(row, { uidnext: Math.max(row.uidnext || 0, uid + 1), extra: { checked: Date.now() } }); },

    /** Messages the server had and that are nowhere now: moved by somebody else and not found yet, or deleted. Map(id -> Message-ID). */
    async limbo(id) {
      return new Map((await db.all('SELECT id, msgid FROM messages WHERE account = ? AND srv IS NOT NULL AND NOT EXISTS (SELECT 1 FROM places WHERE places.message = messages.id)', [id])).map((r) => [r.id, bare(r.msgid)]));
    },
    /** Look for messages by their id in a folder that has not been read completely. */
    async seek(client, id, row, ids, gm) {
      const uids = new Set();
      await open(client, row.path);
      for (const part of chunks(ids, 10)) {
        const each = part.map((x) => ({ header: { 'message-id': x } }));
        for (const u of await search(client, { deleted: false, ...(each.length > 1 ? { or: each } : each[0]) })) if (u < (row.uidnext ?? Infinity)) uids.add(u);
      }
      if (uids.size) await pull.take(client, id, row, [...uids], { gm });
    },
    /**
     * Forget messages with nothing left on the server. `sure`: the ones that were missing already before all folders were
     * looked at. One that was copied and then deleted by another program is the copy now. Returns how many went.
     */
    async settle(id, sure) {
      const lost = [];
      for (const part of chunks([...sure])) lost.push(...(await db.all(`SELECT id, json, srv, deleted FROM messages WHERE id IN (${inside(part)}) AND account = ? AND srv IS NOT NULL AND NOT EXISTS (SELECT 1 FROM places WHERE places.message = messages.id)`, [...part, id])));
      const ops = [], purge = [];
      for (const r of lost) {
        const json = JSON.parse(r.json), srv = JSON.parse(r.srv);
        if (srv.pending) { // the server took it and does not show it yet: be patient
          const since = patience.get(r.id) || Date.now();
          patience.set(r.id, since);
          if (Date.now() - since < tuning.patience) continue;
          patience.delete(r.id);
        }
        if (r.deleted) { purge.push(r.id); continue; }
        const twin = ((await byMessageId(db, id, [json.msgid], 'id, msgid, json, srv, deleted')).get(json.msgid) || []).find((t) => t.id !== r.id && !t.deleted && t.srv && JSON.parse(t.srv).twin === r.id);
        if (twin) {
          const facts = { ...JSON.parse(twin.srv), twin: undefined };
          await db.run(['UPDATE places SET message = ? WHERE message = ?', [r.id, twin.id]]);
          ops.push({ kind: 'remove', c: 'messages', id: twin.id }, { kind: 'set', c: 'messages', id: r.id, patch: follow(json, srv, facts), srv: facts });
        } else ops.push({ kind: 'remove', c: 'messages', id: r.id });
      }
      await change(ops);
      await pull.purge(purge);
      return lost.length;
    },
    /** Statements that remember a copy which has been replaced. The push takes it off the server, after a check that it is still the same message. */
    async discard(id, place, row) {
      const uidvalidity = place.uidvalidity ?? (await book.byId(id, place.folder))?.uidvalidity, msgid = place.msgid ?? bare(row?.json.msgid);
      return [['DELETE FROM places WHERE folder = ? AND uid = ?', [place.folder, place.uid]], ['INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', [`discard:${id}:${place.folder}:${place.uid}`, JSON.stringify({ folder: place.folder, uid: place.uid, uidvalidity, msgid })]]];
    },
    /** Forget messages that were deleted for good. One that Undo has brought back meanwhile stays: `deleted` is asked in the same step. */
    async purge(ids) {
      for (const part of chunks(ids, 200)) {
        const q = inside(part);
        await db.run([`DELETE FROM messages WHERE deleted = 1 AND id IN (${q})`, part], ...['places', 'bodies', 'files'].map((t) => [`DELETE FROM ${t} WHERE message IN (${q}) AND message NOT IN (SELECT id FROM messages WHERE id IN (${q}))`, [...part, ...part]]));
      }
    },

    /** The UIDs of the first reading that are still missing, oldest first. Continues after an interruption, because it only counts what is there. */
    async plan(client, row, days, gm) {
      await open(client, row.path);
      const from = Math.min(days ? Date.now() - (days + 1) * DAY : 0, row.extra.refill != null ? row.extra.refill - 2 * DAY : Infinity);
      const range = { uid: `1:${Math.max(1, row.uidnext - 1)}`, deleted: false }, have = new Set(await allUids(row));
      const wanted = await search(client, from > 0 ? { ...range, since: new Date(from) } : range);
      // The inbox comes first, also at Gmail where it is only a label.
      const first = gm && row.extra.all ? new Set(await search(client, { ...range, gmraw: 'in:inbox' }).catch((e) => { if (e instanceof Refused) return []; throw e; })) : new Set();
      const within = new Set(wanted), recent = [...first].filter((u) => within.has(u) && !have.has(u)).slice(-200), early = new Set(recent);
      row.todo = [...wanted.filter((u) => !have.has(u) && !early.has(u)), ...recent].filter((u) => u < row.uidnext);
      return row.todo.length;
    },
    /** The first reading of this folder is done: from now on only changes are fetched. */
    async filled(client, row, days) { await update(row, { extra: { filled: true, days, refill: undefined } }); row.todo = null; await pull.finished(client, row); },
    /** The next older messages of a folder, beyond what is kept on the device. Returns true when there are still more. */
    async further(client, id, row, { limit = BATCH, gm = null } = {}) {
      const box = gm && !['trash', 'junk'].includes(row.role) ? gm.all : row, range = { uid: `1:${Math.max(1, (box.uidnext || 1) - 1)}`, deleted: false };
      if (!box.uidnext) { await pull.look(client, id, box, { gm }); return pull.further(client, id, row, { limit, gm }); }
      await open(client, box.path, { fresh: true });
      const only = box === row && !row.extra.all ? {} : row.extra.all ? { gmraw: 'has:nouserlabels -in:inbox -in:sent -in:drafts' } : row.role ? { gmraw: `in:${row.role}` } : { labels: { has: [row.path] } };
      const have = new Set(await allUids(box)), uids = (await search(client, { ...range, ...only })).filter((u) => !have.has(u) && u < box.uidnext);
      for (const part of chunks(uids.slice(-limit), BATCH)) await pull.take(client, id, box, part, { gm });
      await pull.finished(client, box);
      return uids.length > limit;
    },
    /** Is everything here? Then the device can count by itself. */
    async finished(client, row, { fresh = false } = {}) {
      if (!row.extra.filled) return;
      const box = await open(client, row.path, { fresh }), [{ n }] = await db.all('SELECT COUNT(*) AS n FROM places WHERE folder = ? AND uid < ?', [row.id, row.uidnext]);
      const news = box.uidnext > row.uidnext && box.exists ? (await search(client, { uid: `${row.uidnext}:*` })).filter((u) => u >= row.uidnext).length : 0;
      const rest = Math.max(0, box.exists - n - news), hidden = rest && rest <= 2000 ? (await search(client, { uid: `1:${Math.max(1, row.uidnext - 1)}`, deleted: true })).length : 0;
      const complete = rest <= hidden ? 1 : 0, patch = { complete, extra: { rest, exists: box.exists } };
      if (!row.extra.all) { patch.total = box.exists - hidden; if (!complete) patch.unseen = (await status(client, row.path)).unseen; }
      await update(row, patch);
    },
    /** Places whose message was never written, because the app stopped in between: they are fetched again. */
    async heal(id) {
      await db.run(['DELETE FROM places WHERE folder IN (SELECT id FROM folders WHERE account = ?) AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = places.message)', [id]]);
      for (const r of await book.rows(id)) if (r.extra.rest != null) await update(r, { extra: { rest: undefined } }); // count again
    },
  };
  return pull;
}

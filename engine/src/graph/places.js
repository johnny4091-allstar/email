// Which local message is which message at Microsoft.
//
// Graph names a message with a long text, `places.uid` is a number. So the place holds a number made from the id (52 bits,
// always the same for the same id), and the id itself lives in the message's `srv`, as `gids: { account: id }`: it is written
// in the same step as everything else the server told us, and it goes when the message goes. It is kept per account because
// a message on its way from one account to another has a copy in both for a moment.
// The ids are immutable: a message keeps its id when it moves to another folder, so it has one place per mailbox.
import { marks, chunks } from '../db.js';

/**
 * Writing what the server said. A row is read, compared and written back, and a change by the person must not fall in
 * between, so both take the same lock. Nothing inside `still` may wait for the network or call `change`; it gets `put`.
 */
export function writer(ctx) {
  const put = (ops) => (ops.length ? ctx.change(ops, { from: 'server' }) : []), still = (job) => ctx.lock('commit', () => job(put));
  return { still, change: (ops) => (ops.length ? still((write) => write(ops)) : []) };
}

export function uidOf(gid) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < gid.length; i++) { const c = gid.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 1 + 4294967296 * (b >>> 12) + (a >>> 0);
}
const SLOTS = 3; // two ids with the same number are next to impossible, but then the next number is used
const slots = (gid) => { const n = uidOf(gid); return Array.from({ length: SLOTS }, (_, i) => n + i); };

const COLUMNS = 'p.folder AS place, p.uid AS uid, m.n, m.id, m.account, m.folder, m.json, m.srv, m.dirty, m.deleted, m.wait, m.sending';
const open = (r) => ({ ...r, json: JSON.parse(r.json), srv: r.srv ? JSON.parse(r.srv) : null });
export const gidOf = (row, account) => row?.srv?.gids?.[account];

/** The local rows for Graph ids in the folders of one account: Map(gid -> row). */
export async function known(db, account, gids) {
  const out = new Map(), want = new Set(gids);
  for (const part of chunks([...want], 100)) {
    const uids = part.flatMap(slots);
    const rows = await db.all(`SELECT ${COLUMNS} FROM folders f CROSS JOIN places p ON p.folder = f.id JOIN messages m ON m.id = p.message WHERE f.account = ? AND p.uid IN (${marks(uids.length)})`, [account, ...uids]);
    for (const r of rows.map(open)) { const gid = gidOf(r, account); if (want.has(gid)) out.set(gid, r); }
  }
  return out;
}
/** Rows with a place in this account, picked by a condition on the message `m` or the place `p`. */
export async function placed(db, account, where, params = [], limit = 500, order = '') {
  return (await db.all(`SELECT ${COLUMNS} FROM messages m JOIN places p ON p.message = m.id JOIN folders f ON f.id = p.folder WHERE ${where} AND f.account = ?${order && ` ORDER BY ${order}`} LIMIT ${limit}`, [...params, account])).map(open);
}
/** Does the message have a copy in another account too? */
export const elsewhere = async (db, account, message) => !!(await db.get('SELECT 1 AS x FROM places p JOIN folders f ON f.id = p.folder WHERE p.message = ? AND f.account <> ? LIMIT 1', [message, account]));

/** Statements that put messages in a folder and nowhere else in this account: pairs [gid, message id]. */
export async function putPlaces(db, account, folder, pairs) {
  const taken = new Map(), sql = [];
  for (const part of chunks(pairs, 100)) {
    const uids = part.flatMap(([gid]) => slots(gid));
    for (const r of await db.all(`SELECT p.uid, p.message, m.srv FROM places p LEFT JOIN messages m ON m.id = p.message WHERE p.folder = ? AND p.uid IN (${marks(uids.length)})`, [folder, ...uids])) taken.set(r.uid, { message: r.message, gid: gidOf({ srv: r.srv ? JSON.parse(r.srv) : null }, account) });
  }
  for (const [gid, message] of pairs) {
    const uid = slots(gid).find((n) => { const t = taken.get(n); return !t || t.message === message || !t.gid || t.gid === gid; }) ?? uidOf(gid);
    taken.set(uid, { message, gid });
    sql.push(dropPlace(account, message), ['INSERT OR REPLACE INTO places (folder, uid, message) VALUES (?, ?, ?)', [folder, uid, message]]);
  }
  return sql;
}
export const dropPlace = (account, message) => ['DELETE FROM places WHERE message = ? AND folder IN (SELECT id FROM folders WHERE account = ?)', [message, account]];

/**
 * A draft at the server that has been replaced or sent. It is written down together with the change that replaced it, and
 * taken away afterwards (upload.js, not before `after`), so neither a crash nor a lost connection leaves two drafts or none.
 */
const DROP = 'graph:drop:';
export const discardSql = (account, gid, srv, after) => ['INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', [DROP + gid, JSON.stringify({ account, gid, sum: srv?.sum, mod: srv?.mod, after })]];
export const discards = async (db, account) => (await db.all("SELECT v FROM meta WHERE k LIKE 'graph:drop:%'")).map((r) => JSON.parse(r.v)).filter((d) => d.account === account);
export const discarded = (gid) => ['DELETE FROM meta WHERE k = ?', [DROP + gid]];

/** Noted before a message is deleted for good. When Undo comes after that, it was us and not somebody else, see push.js. */
const ERASED = 'graph:erase:';
export const erasing = (id) => ERASED + id;
export const erasingSql = (account, message, gid) => ['INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', [erasing(message), JSON.stringify({ account, message, gid })]];
export const erasedSql = (message) => ['DELETE FROM meta WHERE k = ?', [erasing(message)]];
export const erasures = async (db, account) => (await db.all("SELECT v FROM meta WHERE k LIKE 'graph:erase:%'")).map((r) => JSON.parse(r.v)).filter((n) => n.account === account);

/** Forget a message whose copy at the server is gone and that was only hidden here. False when Undo brought it back meanwhile. */
export async function purge(db, id) {
  const out = await db.run(
    ['DELETE FROM words WHERE rowid = (SELECT n FROM messages WHERE id = ? AND deleted = 1)', [id]],
    ...['bodies', 'files', 'places'].map((t) => [`DELETE FROM ${t} WHERE message = (SELECT id FROM messages WHERE id = ? AND deleted = 1)`, [id]]),
    ['DELETE FROM messages WHERE id = ? AND deleted = 1', [id]]);
  return out.at(-1).changes > 0;
}

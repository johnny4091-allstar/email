// The engine's copy of the mailbox. apply() is the only way data changes, whether the change came from the
// interface or from a server, so the database, the search index and the interface always agree.
import { marks, chunks } from './db.js';
import { keyedLock, same } from './util.js';
import { toText } from './mime/html.js';

export const DOCS = ['categories', 'contacts', 'calendars', 'events', 'taskLists', 'tasks', 'rules', 'templates', 'blocked', 'buckets'];
export const ROLES = ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'];
/** Folders that exist only on this device. */
export const LOCAL = ['outbox', 'scheduled'];
/** Message fields the server also keeps. A difference between them and `srv` is work for the sync. */
export const SHARED = ['folder', 'unread', 'flagged', 'answered'];
const HEAVY = ['html', 'text', 'headers']; // kept in `bodies`, never in a list entry
export const FIRST = 200; // messages per folder handed to the interface at start

const DEFAULTS = {
  settings: { look: 'dark', density: 'cosy', readingPane: 'right', inboxStyle: 'focused', conversations: true, previewLines: 1, undoSend: 10, images: 'ask', keys: 'outlook', swipeRight: 'archive', swipeLeft: 'trash', notifications: true, weekStart: 1, dayStart: 8, dayEnd: 18, defaultAccount: null, afterMove: 'next', sideCollapsed: false, attachmentCheck: true },
  categories: [{ id: 'c-red', name: 'Urgent', color: '#c8202f' }, { id: 'c-green', name: 'Money', color: '#17693a' }, { id: 'c-blue', name: 'Work', color: '#1d56c4' }, { id: 'c-teal', name: 'Travel', color: '#0e7c9c' }, { id: 'c-rose', name: 'Family', color: '#b02a6b' }],
  taskLists: [{ id: 'l-tasks', name: 'Tasks', color: '#0b7458' }],
  calendars: [{ id: 'cal-device', account: null, name: 'On this device', color: '#0b7458', visible: true }],
};

export function createStore({ db, emit, log = () => {} }) {
  const lock = keyedLock();
  const column = (m) => [m.account, m.folder, m.thread ?? null, m.date || Date.now(), m.unread ? 1 : 0, m.flagged ? 1 : 0, m.pinned ? 1 : 0, m.snoozedUntil || null, m.sendAt || null, m.msgid ?? null];
  const light = (m) => { const x = { ...m }; for (const k of HEAVY) delete x[k]; return x; };
  const open = ({ private: _, ...patch }) => patch; // what the interface may see of an account
  const peopleText = (m) => [m.from, ...(m.to || []), ...(m.cc || []), ...(m.bcc || [])].filter(Boolean).map((p) => `${p.name || ''} ${p.email || ''}`).join(' ');
  const filesText = (m) => (m.attachments || []).map((a) => a.name).join(' ');
  /** Is the wanted state different from what the server has? Mail that lives only here has nothing to match. */
  const differs = (m, srv) => (srv ? SHARED.some((k) => !same(k === 'folder' ? m[k] : !!m[k], k === 'folder' ? srv[k] : !!srv[k])) : !LOCAL.includes(m.folder) && m.folder !== 'sent' && !m.local);

  const store = {
    // --- reading ----------------------------------------------------------------------------------
    async message(id) { const r = await db.get('SELECT json FROM messages WHERE id = ? AND deleted = 0', [id]); return r && JSON.parse(r.json); },
    async messages(ids) { const out = []; for (const part of chunks([...ids])) out.push(...(await db.all(`SELECT json FROM messages WHERE deleted = 0 AND id IN (${marks(part.length)})`, part)).map((r) => JSON.parse(r.json))); return out; },
    /** The database row with what the server has: { json, srv, dirty, deleted, wait, sending, … } */
    async row(id) { const r = await db.get('SELECT * FROM messages WHERE id = ?', [id]); return r && { ...r, json: JSON.parse(r.json), srv: r.srv ? JSON.parse(r.srv) : null }; },
    body: (id) => db.get('SELECT html, text, designed, extra FROM bodies WHERE message = ?', [id]),
    async docs(c) { return (await db.all('SELECT json FROM docs WHERE c = ? AND deleted = 0 ORDER BY pos, id', [c])).map((r) => JSON.parse(r.json)); },
    async doc(c, id) { const r = await db.get('SELECT * FROM docs WHERE c = ? AND id = ?', [c, id]); return r && { ...r, json: JSON.parse(r.json), remote: r.remote ? JSON.parse(r.remote) : null }; },
    async accounts() { return (await db.all('SELECT json, private FROM accounts ORDER BY pos')).map((r) => ({ ...JSON.parse(r.json), private: JSON.parse(r.private) })); },
    async account(id) { const r = await db.get('SELECT json, private FROM accounts WHERE id = ?', [id]); return r && { ...JSON.parse(r.json), private: JSON.parse(r.private) }; },
    async settings() { return { ...DEFAULTS.settings, ...(await db.meta('settings')) }; },
    /** Unread and total per folder, counted from the device and corrected by the server's own numbers for older mail. */
    async counts() {
      const out = {};
      const put = (a, f, unread, total) => { (out[a] ??= {})[f] = { ...out[a][f], unread, total }; };
      for (const r of await db.all('SELECT account, folder, SUM(unread) AS u, COUNT(*) AS t FROM messages WHERE deleted = 0 GROUP BY account, folder')) put(r.account, r.folder, r.u, r.t);
      for (const r of await db.all("SELECT account, COALESCE(json_extract(json, '$.bucket'), 'focused') AS bucket, COALESCE(json_extract(json, '$.tab'), 'primary') AS tab, COUNT(*) AS u FROM messages WHERE folder = 'inbox' AND unread = 1 AND deleted = 0 GROUP BY 1, 2, 3")) { // for the tabs above the inbox
        const parts = (out[r.account].inbox.parts ??= {});
        for (const k of [r.bucket, r.tab]) parts[k] = (parts[k] || 0) + r.u;
      }
      for (const f of await db.all('SELECT account, ui, total, unseen FROM folders WHERE complete = 0 AND total IS NOT NULL')) {
        const have = out[f.account]?.[f.ui];
        put(f.account, f.ui, Math.max(have?.unread || 0, f.unseen || 0), Math.max(have?.total || 0, f.total || 0));
      }
      return out;
    },

    /** Everything the interface needs to start. */
    async snapshot() {
      const accounts = (await store.accounts()).map(({ private: _, ...a }) => a), ids = new Map();
      const add = (rows) => rows.forEach((r) => ids.set(r.id, r));
      add(await db.all(`SELECT id, thread, json FROM (SELECT id, thread, json, ROW_NUMBER() OVER (PARTITION BY account, folder ORDER BY date DESC) AS r FROM messages WHERE deleted = 0) WHERE r <= ?`, [FIRST]));
      add(await db.all("SELECT id, thread, json FROM messages WHERE deleted = 0 AND (flagged = 1 OR pinned = 1 OR snoozed IS NOT NULL OR folder IN ('drafts', 'outbox', 'scheduled')) LIMIT 2000"));
      for (const part of chunks([...new Set([...ids.values()].map((r) => r.thread).filter(Boolean))])) add(await db.all(`SELECT id, thread, json FROM messages WHERE deleted = 0 AND thread IN (${marks(part.length)})`, part));
      const state = { accounts, messages: [...ids.values()].map((r) => JSON.parse(r.json)), settings: await store.settings(), counts: await store.counts() };
      for (const c of DOCS) state[c] = await store.docs(c);
      return state;
    },
    async firstRun() {
      if (await db.meta('created')) return;
      const all = Object.entries(DEFAULTS).filter(([c]) => c !== 'settings').flatMap(([c, list]) => list.map((x, i) => ['INSERT OR IGNORE INTO docs (c, id, pos, json) VALUES (?, ?, ?, ?)', [c, x.id, i, JSON.stringify(x)]]));
      await db.run(...all, ['INSERT INTO meta (k, v) VALUES (?, ?)', ['created', String(Date.now())]]);
    },

    // --- changing ---------------------------------------------------------------------------------
    /**
     * Apply ops ({ kind: 'set'|'add'|'remove', c, id, patch | item }) in one transaction.
     * from 'ui':     a wish. It is marked for the server where the server keeps it too.
     * from 'server': a fact. Give `srv` on message ops to record what the server has. The interface gets a patch.
     * from 'engine': a local change by the engine itself (a snooze that ended, a rule). Marked like 'ui', sent to the interface like 'server'.
     * Returns [{ op, before, after }] for the ops that did something.
     */
    apply: (ops, options) => lock('apply', () => applyNow(ops, options)), // reads, then writes: one at a time, or a change could be lost
    /** Change the private part of an account: servers, sync choices, state. */
    setPrivate: (id, patch) => lock(`private:${id}`, async () => {
      const a = await store.account(id);
      if (a) await db.run(['UPDATE accounts SET private = ? WHERE id = ?', [JSON.stringify({ ...a.private, ...patch }), id]]);
    }),
  };
  async function applyNow(ops, { from = 'ui', wait = 0 } = {}) {
    const done = [], sql = [], fresh = new Map(); // fresh: rows changed earlier in this batch
    const wish = from !== 'server';
    const load = async (id) => (fresh.has(id) ? fresh.get(id) : store.row(id));
    const words = (m, body) => { // rewrite the search entry of one message
      sql.push(['DELETE FROM words WHERE rowid = (SELECT n FROM messages WHERE id = ?)', [m.id]], ['INSERT INTO words (rowid, subject, people, text, files) SELECT n, ?, ?, COALESCE(?, (SELECT text FROM bodies WHERE message = ?), ?), ? FROM messages WHERE id = ?', [m.subject || '', peopleText(m), body ?? null, m.id, m.preview || '', filesText(m), m.id]]);
    };
    /** Somebody is still writing in a message that disappeared meanwhile. The text must not disappear with it. */
    const kept = async (op) => {
      const old = await load(op.id);
      if (old && !(old.deleted && wish)) return op;
      if (op.patch.account && op.patch.folder) return { kind: 'add', c: 'messages', item: { date: Date.now(), ...op.patch, id: op.id }, ...(op.srv !== undefined && { srv: op.srv }) };
      log('warn', 'store: a text came for a message that is not there');
      return op;
    };
    for (const asked of ops) {
      let op = asked;
      if (op.c === 'messages' && op.kind === 'set' && (op.patch.html ?? op.patch.text) != null) op = await kept(op);
      const { kind, c } = op;
      if (c === 'messages') {
        const id = op.id ?? op.item.id, old = await load(id);
        if (kind === 'remove') {
          if (!old || old.deleted) continue;
          const known = old.srv || old.dirty;
          if (wish && known) sql.push(['UPDATE messages SET deleted = 1, dirty = 1, wait = ? WHERE id = ?', [Date.now() + wait, id]]);
          else for (const t of [['places', 'message'], ['bodies', 'message'], ['files', 'message']]) sql.push([`DELETE FROM ${t[0]} WHERE ${t[1]} = ?`, [id]]);
          sql.push(['DELETE FROM words WHERE rowid = (SELECT n FROM messages WHERE id = ?)', [id]]);
          if (!(wish && known)) sql.push(['DELETE FROM messages WHERE id = ?', [id]]);
          fresh.set(id, wish && known ? { ...old, deleted: 1, dirty: 1 } : undefined);
          done.push({ op, before: old.json, after: null });
          continue;
        }
        if (kind === 'set' && (!old || old.deleted)) continue;
        // An `add` of an id that waits to be deleted is an Undo: the message simply stays.
        const given = kind === 'add' ? op.item : op.patch, before = old?.json ?? null;
        const after = light({ ...(before || {}), ...given, id });
        const srv = op.srv !== undefined ? (op.srv && { ...(old?.srv || {}), ...op.srv }) : old?.srv ?? null;
        const dirty = differs(after, srv) ? 1 : 0;
        sql.push(['INSERT INTO messages (id, account, folder, thread, date, unread, flagged, pinned, snoozed, sendat, msgid, json, srv, dirty, deleted, wait) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0) ON CONFLICT (id) DO UPDATE SET account = excluded.account, folder = excluded.folder, thread = excluded.thread, date = excluded.date, unread = excluded.unread, flagged = excluded.flagged, pinned = excluded.pinned, snoozed = excluded.snoozed, sendat = excluded.sendat, msgid = excluded.msgid, json = excluded.json, srv = excluded.srv, dirty = excluded.dirty, deleted = 0, wait = 0', [id, ...column(after), JSON.stringify(after), srv && JSON.stringify(srv), dirty]]);
        const text = given.html !== undefined || given.text !== undefined;
        if (text) sql.push(['INSERT INTO bodies (message, html, text, designed) VALUES (?, ?, ?, ?) ON CONFLICT (message) DO UPDATE SET html = excluded.html, text = excluded.text, designed = excluded.designed', [id, given.html ?? null, given.text ?? null, after.designed ? 1 : 0]]);
        if (text || !old || old.deleted || ['subject', 'from', 'to', 'cc', 'bcc', 'attachments', 'preview'].some((k) => k in given && !same(given[k], before[k]))) words(after, given.text ?? (given.html ? toText(given.html) : undefined));
        fresh.set(id, { ...(old || {}), json: after, srv, dirty, deleted: 0 });
        done.push({ op, before: old?.deleted ? null : before, after });
      } else if (c === 'accounts') {
        const id = op.id ?? op.item.id, old = await db.get('SELECT json FROM accounts WHERE id = ?', [id]);
        if (kind === 'remove') { sql.push(['DELETE FROM accounts WHERE id = ?', [id]]); done.push({ op, before: old && JSON.parse(old.json), after: null }); continue; }
        if (kind === 'set' && !old) continue;
        const earlier = done.findLast((d) => d.op.c === 'accounts' && d.after?.id === id)?.after, before = earlier || (old ? JSON.parse(old.json) : null);
        const { private: secret, ...after } = { ...(before || {}), ...(kind === 'add' ? op.item : op.patch), id };
        sql.push(['INSERT INTO accounts (id, pos, json, private) VALUES (?, (SELECT COALESCE(MAX(pos), 0) + 1 FROM accounts), ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json', [id, JSON.stringify(after), JSON.stringify(secret || {})]]);
        done.push({ op, before, after });
      } else if (c === 'settings') {
        const before = await store.settings(), after = { ...before, ...op.patch };
        sql.push(['INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', ['settings', JSON.stringify(after)]]);
        done.push({ op, before, after });
      } else {
        if (!DOCS.includes(c)) throw new Error(`No collection "${c}"`);
        const id = op.id ?? op.item.id, key = `${c}/${id}`, old = fresh.has(key) ? fresh.get(key) : await store.doc(c, id);
        if (kind === 'remove') {
          if (!old || old.deleted) continue;
          if (wish && old.remote) sql.push(['UPDATE docs SET deleted = 1, dirty = 1 WHERE c = ? AND id = ?', [c, id]]);
          else sql.push(['DELETE FROM docs WHERE c = ? AND id = ?', [c, id]]);
          fresh.set(key, wish && old.remote ? { ...old, deleted: 1 } : undefined);
          done.push({ op, before: old.json, after: null });
          continue;
        }
        if (kind === 'set' && (!old || old.deleted) && c !== 'buckets') continue; // Undo may set a choice for a sender that was forgotten
        const before = old?.json ?? null, after = { ...(before || {}), ...(kind === 'add' ? op.item : op.patch), id };
        const remote = op.remote !== undefined ? op.remote : old?.remote ?? null, dirty = wish ? 1 : 0;
        sql.push(['INSERT INTO docs (c, id, pos, json, remote, dirty, deleted) VALUES (?, ?, (SELECT COALESCE(MAX(pos), 0) + 1 FROM docs WHERE c = ?), ?, ?, ?, 0) ON CONFLICT (c, id) DO UPDATE SET json = excluded.json, remote = excluded.remote, dirty = excluded.dirty, deleted = 0', [c, id, c, JSON.stringify(after), remote && JSON.stringify(remote), dirty]]);
        fresh.set(key, { ...(old || {}), json: after, remote, deleted: 0 });
        done.push({ op, before: old?.deleted ? null : before, after });
      }
    }
    if (sql.length) await db.run(...sql);
    if (from !== 'ui' && done.length) emit('patch', { ops: done.map(({ op, after }) => (op.kind === 'remove' ? { kind: 'remove', c: op.c, id: op.id } : op.kind === 'add' ? { kind: 'add', c: op.c, item: after } : { kind: 'set', c: op.c, id: op.id, patch: op.c === 'messages' ? light(op.patch) : op.c === 'accounts' ? open(op.patch) : op.patch })) });
    return done;
  }
  return store;
}

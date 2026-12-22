// The files of messages on this device: where they are, whose they are, and when they may go.
// `files` rows belong to a message ("message/attachment"). `cache` rows belong to the bytes, so nothing is ever left behind.
import { MailError, newId } from '../util.js';
import { safeName, typeFor } from './names.js';

const DAY = 86400000;
export const HELD = "('drafts', 'outbox', 'scheduled')"; // here a file may be the only copy there is
const TABLE = 'CREATE TABLE IF NOT EXISTS cache (file TEXT PRIMARY KEY, att TEXT, kind TEXT NOT NULL, name TEXT, type TEXT, size INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID';

export function createFiles(ctx, { limit = ctx.host.platform === 'android' ? 250e6 : 1000e6 } = {}) {
  const { host, db } = ctx;
  let made = null;
  const ready = () => (made ??= db.run(TABLE, 'CREATE INDEX IF NOT EXISTS cache_att ON cache (att)').catch((e) => { made = null; throw e; }));
  const rowId = (message, att) => `${message}/${att}`;
  const touch = (file) => db.run(['UPDATE cache SET used = ? WHERE file = ?', [Date.now(), file]]);

  const files = {
    ready,
    /** Write bytes down. The entry comes first, so a crash leaves nothing that is not known. */
    async put(bytes, { kind, att = null, name = null, type = null, file = newId('f') }) {
      await ready();
      await db.run(['INSERT OR REPLACE INTO cache (file, att, kind, name, type, size, used) VALUES (?, ?, ?, ?, ?, ?, ?)', [file, att, kind, name, type, bytes.length, Date.now()]]);
      try { await host.files.write(file, bytes); } catch (e) {
        await db.run(['DELETE FROM cache WHERE file = ?', [file]]);
        throw new MailError('server', 'The file could not be saved on this device. Check that there is enough free space.', { cause: e, retry: false });
      }
      return file;
    },
    /** A file the person chose, already in the app's storage under `file`. */
    async chosen({ file, name, type, size }) {
      await ready();
      const id = newId('a'), clean = safeName(name, type), kind = typeFor(clean, type);
      await db.run(['INSERT OR REPLACE INTO cache (file, att, kind, name, type, size, used) VALUES (?, ?, ?, ?, ?, ?, ?)', [file, id, 'attach', clean, kind, size || 0, Date.now()]]);
      return { id, name: clean, type: kind, size: size || 0 };
    },
    async read(file) {
      try { const bytes = await host.files.read(file); await touch(file); return bytes; } catch { return null; }
    },
    async drop(file) {
      await ready();
      await host.files.remove(file).catch(() => {}); // in use right now: the entry stays gone, the next write takes a new name
      await db.run(['DELETE FROM cache WHERE file = ?', [file]], ['UPDATE files SET file = NULL WHERE file = ?', [file]]);
    },
    /** Tie bytes to a file of a message. */
    async keep(message, meta, bytes) {
      const file = await files.put(bytes, { kind: 'mail', name: meta.name, type: meta.type });
      await db.run(['INSERT OR REPLACE INTO files (id, message, name, type, size, cid, part, inline, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [rowId(message, meta.id), message, meta.name, meta.type, bytes.length, meta.cid || null, meta.part || null, meta.inline ? 1 : 0, file]]);
      return file;
    },
    row: (message, att) => db.get('SELECT * FROM files WHERE id = ?', [rowId(message, att)]),
    /** The host file with this attachment, or null: under this message, or just chosen and not saved with a draft yet. */
    async find(message, att) {
      await ready();
      const r = message && (await files.row(message, att));
      if (r?.file) return r.file;
      return (await db.get("SELECT file FROM cache WHERE att = ? AND kind = 'attach'", [att]))?.file || null;
    },
    /**
     * Make a draft the owner of the files it names. `origin` is the message it forwards.
     * Returns the attachments whose bytes are still on the server only.
     */
    async claim(message, attachments, origin) {
      await ready();
      const missing = [];
      for (const a of attachments || []) {
        if (!a?.id || a.dataUrl) continue;
        const own = await files.row(message, a.id);
        if (own?.file) continue;
        const from = own?.part?.startsWith('@') ? own.part.slice(1) : origin, chosen = await db.get("SELECT * FROM cache WHERE att = ? AND kind = 'attach'", [a.id]);
        const other = !chosen && from && from !== message ? await files.row(from, a.id) : null, file = chosen?.file || other?.file || null;
        if (own && !file) { missing.push(a); continue; }
        await db.run(['INSERT OR REPLACE INTO files (id, message, name, type, size, cid, part, inline, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [rowId(message, a.id), message, a.name || null, a.type || null, a.size || 0, a.cid || null, file || !from ? a.part || null : `@${from}`, a.inline ? 1 : 0, file]]);
        if (!file) missing.push(a);
      }
      return missing;
    },
    /** Which message still has the bytes a draft was given by forwarding? */
    async originOf(message, att) { const r = await files.row(message, att); return r?.part?.startsWith('@') ? r.part.slice(1) : null; },

    /** Remove what nobody needs, then the least recently used until the limit is kept. Never the only copy of something. */
    async sweep(now = Date.now()) {
      await ready();
      const loose = 'NOT EXISTS (SELECT 1 FROM files f WHERE f.file = cache.file)';
      const gone = await db.all(`SELECT file FROM cache WHERE (kind = 'attach' AND used < ? AND ${loose}) OR (kind = 'mail' AND used < ? AND ${loose}) OR (kind = 'picture' AND used < ?)`, [now - 2 * DAY, now - DAY / 24, now - 14 * DAY]);
      for (const { file } of gone) await files.drop(file);
      let size = (await db.get("SELECT SUM(size) AS n FROM cache WHERE kind != 'raw'")).n || 0;
      if (size <= limit) return gone.length;
      const old = await db.all(`SELECT file, size FROM cache WHERE kind != 'raw' AND used < ? AND NOT (kind = 'attach' AND ${loose}) AND NOT EXISTS (SELECT 1 FROM files f LEFT JOIN messages m ON m.id = f.message WHERE f.file = cache.file AND (m.srv IS NULL OR f.part IS NULL OR m.folder IN ${HELD})) ORDER BY used LIMIT 5000`, [now - 600000]);
      for (const { file, size: n } of old) { if (size <= limit * 0.8) break; await files.drop(file); size -= n; }
      return gone.length;
    },
    /** An account goes: its files go before the rows that lead to them. */
    async forget(account) {
      await ready();
      const mine = await db.all('SELECT f.file FROM files f JOIN messages m ON m.id = f.message WHERE m.account = ? AND f.file IS NOT NULL', [account]);
      const others = new Set((await db.all('SELECT f.file FROM files f JOIN messages m ON m.id = f.message WHERE m.account != ? AND f.file IS NOT NULL', [account])).map((r) => r.file));
      for (const file of new Set(mine.map((r) => r.file))) if (!others.has(file)) await files.drop(file);
    },
  };
  return files;
}

// The database: one SQLite file in the data folder.
import { DatabaseSync } from 'node:sqlite';

// Each entry brings the database one version further. Never change one that has been released, add another.
const STEPS = [`
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE people (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
    password TEXT NOT NULL, second TEXT, pending TEXT, step INTEGER NOT NULL DEFAULT 0, codes TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL, seen INTEGER);
  CREATE TABLE sessions (hash TEXT PRIMARY KEY, person INTEGER NOT NULL REFERENCES people ON DELETE CASCADE, created INTEGER NOT NULL, seen INTEGER NOT NULL);
  CREATE TABLE devices (hash TEXT PRIMARY KEY, person INTEGER NOT NULL REFERENCES people ON DELETE CASCADE, seen INTEGER NOT NULL);
  CREATE TABLE links (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL, role TEXT, person INTEGER REFERENCES people ON DELETE CASCADE,
    by TEXT NOT NULL, created INTEGER NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE keys (id TEXT PRIMARY KEY, raw TEXT NOT NULL, name TEXT NOT NULL, added INTEGER NOT NULL, by TEXT NOT NULL);
  CREATE TABLE releases (id INTEGER PRIMARY KEY, platform TEXT NOT NULL, version TEXT NOT NULL, code INTEGER NOT NULL, channel TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'live', 'paused', 'withdrawn')), percent INTEGER NOT NULL, plan INTEGER, next INTEGER,
    important INTEGER NOT NULL DEFAULT 0, minimum TEXT, notes TEXT NOT NULL,
    manifest TEXT NOT NULL, signature TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, sha512 TEXT NOT NULL,
    system TEXT NOT NULL, made TEXT NOT NULL, url TEXT, stored INTEGER NOT NULL, added INTEGER NOT NULL, by TEXT NOT NULL, out INTEGER, UNIQUE (platform, code));
  CREATE TABLE uploads (id TEXT PRIMARY KEY, person INTEGER NOT NULL REFERENCES people ON DELETE CASCADE, release TEXT NOT NULL, sha512 TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE counts (day TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL, version TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, platform, channel, version)) WITHOUT ROWID;
  CREATE TABLE activity (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, what TEXT NOT NULL, release INTEGER, target TEXT NOT NULL, before TEXT, after TEXT);
  CREATE INDEX activity_release ON activity (release);
  CREATE TRIGGER activity_fixed BEFORE UPDATE ON activity BEGIN SELECT RAISE(ABORT, 'the activity log cannot be changed'); END;
  CREATE TRIGGER activity_kept BEFORE DELETE ON activity BEGIN SELECT RAISE(ABORT, 'the activity log cannot be changed'); END;
`, `
  ALTER TABLE links ADD COLUMN maker INTEGER REFERENCES people ON DELETE CASCADE;
  ALTER TABLE activity ADD COLUMN person INTEGER;
  ALTER TABLE activity ADD COLUMN email TEXT;
  ALTER TABLE releases ADD COLUMN tested INTEGER; -- how many of 100 testers had it on offer when it was moved to everyone
  ALTER TABLE releases ADD COLUMN checked INTEGER; -- when a file elsewhere was last read
  ALTER TABLE releases ADD COLUMN trouble TEXT; -- and what was wrong with it
`];

export const isFull = (error) => error?.errcode === 13 || ['ENOSPC', 'EDQUOT'].includes(error?.code);

/** makeRoom: called when the disk is full. Gives back what was kept for this moment and says whether there was any. */
export function openDb(file, { makeRoom = () => false, log = () => {} } = {}) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  const ready = new Map();
  const make = (sql) => { let s = ready.get(sql); if (!s) ready.set(sql, s = db.prepare(sql)); return s; };
  const twice = (work) => { try { return work(); } catch (error) { if (!isFull(error) || !makeRoom()) throw error; return work(); } };
  let inside = false;
  const self = {
    raw: db,
    all: (sql, ...values) => make(sql).all(...values),
    get: (sql, ...values) => make(sql).get(...values),
    run: (sql, ...values) => (inside ? make(sql).run(...values) : twice(() => make(sql).run(...values))),
    /** For what may be left out when it cannot be written: counts, and when somebody was here last. An answer never depends on it. */
    maybe(sql, ...values) { try { make(sql).run(...values); } catch (error) { log(error); } },
    /** All of it or nothing. The function must not wait for anything. Inside another one it becomes a part of that. */
    tx(work) {
      if (inside) return work();
      return twice(() => {
        db.exec('BEGIN IMMEDIATE');
        inside = true;
        // A full disk ends the transaction by itself; then there is nothing left to take back.
        try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; } finally { inside = false; }
      });
    },
    close: () => db.close(),
  };
  const at = self.get('PRAGMA user_version').user_version;
  if (at > STEPS.length) throw new Error('This data folder was written by a newer version of the update server.');
  STEPS.slice(at).forEach((sql, i) => self.tx(() => db.exec(`${sql}; PRAGMA user_version = ${at + i + 1}`)));
  return self;
}

export const meta = (db, key, fallback = null) => { const row = db.get('SELECT value FROM meta WHERE key = ?', key); return row ? JSON.parse(row.value) : fallback; };
export const setMeta = (db, key, value) => (value === null ? db.run('DELETE FROM meta WHERE key = ?', key)
  : db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value)));

/** Who did what, when, and what it was before and after. by: { id, name, email }, or only a name for what the server does itself. */
export const note = (db, { at, by, what, target = '', release = null, before = null, after = null }) =>
  db.run('INSERT INTO activity (at, who, person, email, what, release, target, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', at, by.name, by.id ?? null, by.email ?? null, what, release, target, before && JSON.stringify(before), after && JSON.stringify(after));

// The host for Windows and for tests: Node's own database, sockets and files.
// The desktop shell passes in what only Electron can do (secrets, dialogs, notifications, the browser).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promises as dns } from 'node:dns';
import { MailError } from '../src/util.js';
import { wakeTimes } from './wake.js';

const safeId = (id) => { if (!/^[\w-]{1,120}$/.test(id)) throw new Error('Bad file id'); return id; };

export function nodeHost({ dir, platform = 'test', version = '0', services = {}, shell = {} }) {
  mkdirSync(join(dir, 'files'), { recursive: true });
  const sqlite = new DatabaseSync(join(dir, 'mail.db'));
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000');
  const prepared = new Map();
  const prepare = (sql) => {
    let s = prepared.get(sql);
    if (!s) { s = sqlite.prepare(sql); if (prepared.size > 300) prepared.clear(); prepared.set(sql, s); }
    return s;
  };
  const listeners = {};
  const memory = new Map();
  const host = {
    platform, version, dir, services,
    db: {
      async run(statements) {
        const one = ({ sql, params = [] }) => {
          const s = prepare(sql);
          if (s.columns().length) return { rows: s.all(...params), changes: 0, lastId: 0 };
          const r = s.run(...params);
          return { rows: [], changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
        };
        if (statements.length === 1) return [one(statements[0])];
        sqlite.exec('BEGIN IMMEDIATE');
        try { const out = statements.map(one); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      },
      close: () => { wake.close(); sqlite.close(); },
    },
    async http(url, { method = 'GET', headers = {}, body, timeout = 30000, redirect = 'follow' } = {}) {
      const u = new URL(url);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw new MailError('refused', 'This address does not use a secure connection.');
      try {
        const r = await fetch(url, { method, headers, body, redirect, signal: AbortSignal.timeout(timeout) });
        return { status: r.status, headers: Object.fromEntries(r.headers), body: new Uint8Array(await r.arrayBuffer()) };
      } catch (e) {
        if (e.name === 'TimeoutError') throw new MailError('timeout', `${u.hostname} did not answer in time.`, { cause: e });
        if (/CERT|SELF_SIGNED|ALTNAME/i.test(e.cause?.code || '')) throw new MailError('tls', `The certificate of ${u.hostname} is not valid.`, { cause: e, retry: false });
        throw new MailError('offline', `Could not reach ${u.hostname}.`, { cause: e });
      }
    },
    secrets: shell.secrets || { get: async (k) => memory.get(k) ?? null, set: async (k, v) => { memory.set(k, v); }, remove: async (k) => { memory.delete(k); } },
    files: {
      write: (id, bytes) => writeFile(join(dir, 'files', safeId(id)), bytes),
      read: async (id) => new Uint8Array(await readFile(join(dir, 'files', safeId(id)))),
      remove: (id) => rm(join(dir, 'files', safeId(id)), { force: true }),
      path: (id) => join(dir, 'files', safeId(id)),
      ...shell.files,
    },
    resolve: async (name, type) => { try { return await dns.resolve(name, type); } catch { return []; } },
    signIn: shell.signIn || (async () => { throw new MailError('unsupported', 'Signing in is not available here.'); }),
    redirectFor: shell.redirectFor || (() => 'http://127.0.0.1/'),
    notify: shell.notify || (async () => {}), dismiss: shell.dismiss || (async () => {}), badge: shell.badge || (async () => {}),
    openExternal: shell.openExternal || (async () => {}),
    online: shell.online || (() => true),
    on: (event, fn) => { (listeners[event] ??= new Set()).add(fn); if (event === 'wake') setTimeout(() => wake.due().catch(() => {}), 0); return () => listeners[event].delete(fn); },
    fire: (event, data) => Promise.all([...(listeners[event] || [])].map(async (fn) => fn(data))),
    wakeAt: (key, at) => wake.wakeAt(key, at), // see wake.js: due times arrive as the event 'wake'
    log: shell.log || (() => {}),
  };
  const wake = wakeTimes({ db: host.db, fire: host.fire });
  return host;
}

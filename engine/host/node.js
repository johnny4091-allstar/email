// The host for Windows and for tests: Node's own database, sockets and files.
// The desktop shell passes in what only Electron can do (secrets, dialogs, notifications, the browser).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { lookup as lookUp, promises as dns } from 'node:dns';
import { Agent, request } from 'node:https';
import { MailError } from '../src/util.js';
import { isPrivate } from '../src/mime/net.js';
import { wakeTimes } from './wake.js';

const safeId = (id) => { if (!/^[\w-]{1,120}$/.test(id)) throw new Error('Bad file id'); return id; };

// --- web requests -------------------------------------------------------------------------------------------
/** The whole answer. With a limit reading stops as soon as more has come: a server need not say how much it sends, and may lie. */
async function take(from, length, limit, name) {
  const parts = [], tooBig = () => new MailError('toobig', `The answer of ${name} is too large.`);
  let size = 0;
  if (+length > limit) { if (from?.cancel) await from.cancel(); else from?.destroy(); throw tooBig(); }
  for await (const p of from || []) { size += p.length; if (size > limit) throw tooBig(); parts.push(p); } // leaving the loop closes the line
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}
function webError(e, name, late) {
  if (e instanceof MailError) return e;
  if (late || e.name === 'TimeoutError') return new MailError('timeout', `${name} did not answer in time.`, { cause: e });
  if (/CERT|SELF_SIGNED|ALTNAME|SIGNATURE/i.test(e.cause?.code || e.code || '')) return new MailError('tls', `The certificate of ${name} is not valid.`, { cause: e, retry: false });
  return new MailError('offline', `Could not reach ${name}.`, { cause: e });
}
const lines = new Agent({ keepAlive: true, timeout: 15000 }); // of its own: every line in it was opened with the check below
/**
 * A request that reaches public addresses only. The address is checked while the line is opened, because a name can lead
 * somewhere else a moment after it was asked for. Redirects are not followed. The last argument is for tests.
 */
export async function publicRequest(u, { method = 'GET', headers = {}, body, timeout = 30000, limit = Infinity } = {}, { lookup = lookUp, refuse = isPrivate } = {}) {
  const no = () => new MailError('refused', 'The app does not open addresses in your own network for a message.'), name = u.hostname, signal = AbortSignal.timeout(timeout);
  if (u.protocol !== 'https:' || (/^(\[|[\d.]+$)/.test(name) && refuse(name))) throw no(); // no name, so there is no question to check
  const checked = (asked, options, done) => lookup(asked, { ...options, all: true }, (e, list) => {
    if (e || list.some((x) => refuse(x.address))) return done(e || no());
    return options.all ? done(null, list) : done(null, list[0].address, list[0].family);
  });
  try {
    const answer = await new Promise((resolve, reject) => {
      const r = request(u, { method, agent: lines, lookup: checked, signal, headers: { ...headers, 'Accept-Encoding': 'identity' } }, resolve);
      r.on('error', reject);
      r.end(body);
    });
    return { status: answer.statusCode, headers: Object.fromEntries(Object.entries(answer.headers).map(([k, v]) => [k, [].concat(v).join(', ')])), body: await take(answer, answer.headers['content-length'], limit, name) };
  } catch (e) { throw webError(e, name, signal.aborted); }
}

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
    async http(url, { method = 'GET', headers = {}, body, timeout = 30000, redirect = 'follow', limit = Infinity, publicOnly = false } = {}) {
      const u = new URL(url);
      if (publicOnly) return publicRequest(u, { method, headers, body, timeout, limit });
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw new MailError('refused', 'This address does not use a secure connection.');
      try {
        const r = await fetch(url, { method, headers, body, redirect, signal: AbortSignal.timeout(timeout) });
        return { status: r.status, headers: Object.fromEntries(r.headers), body: await take(r.body, r.headers.get('content-length'), limit, u.hostname) };
      } catch (e) { throw webError(e, u.hostname); }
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

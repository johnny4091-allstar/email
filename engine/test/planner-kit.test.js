// What the planner's tests share: a device without the rest of the engine, a test provider, and small conveniences.
// There are no tests in this file.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { keyedLock, MailError } from '../src/util.js';
import { createPlanner } from '../src/planner/index.js';

process.env.TZ ||= 'Europe/Berlin'; // a zone with summer time finds more mistakes than UTC
export const PASS = 'app-password-1', HOUR = 36e5, DAY = 864e5, MIN = 6e4;
export const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Tomorrow at an hour, or later. */
export const at = (days, hour = 10, minute = 0) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, hour, minute).getTime(); };
export const event = (x) => ({ id: `e-${Math.random().toString(36).slice(2)}`, title: 'Meeting', start: at(1), end: at(1, 11), allDay: false, location: '', online: false, notes: '', guests: [], organizer: null, response: null, reminder: 10, repeat: null, ...x });

const dirs = [];
process.on('exit', () => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
/**
 * One device. `accounts`: [{ id, email, private, … }]. `http(next)` may wrap the way out, `dir` continues an earlier device.
 * outbox: messages given to sendRaw. Returns { planner, store, db, ui(ops), sync(), … }.
 */
export async function device({ accounts = [], http, dir = mkdtempSync(join(tmpdir(), 'aero-plan-')), services = {}, login, sendRaw, parts: more = {} } = {}) {
  dirs.push(dir);
  const events = [], logs = [], notes = [], sent = [], state = { online: true };
  const host = nodeHost({ dir, services, shell: { log: (l, t) => logs.push(`${l} ${t}`), notify: async (n) => { notes.push(n); }, online: () => state.online } });
  if (http) { const own = host.http; host.http = (url, o = {}) => http(url, o, own); }
  const plain = host.http;
  host.http = async (url, o) => { if (!state.online) throw new MailError('offline', 'No connection.'); return plain(url, o); };
  const db = await openDb(host), emit = (e, d) => { events.push([e, structuredClone(d)]); }, store = createStore({ db, emit }), lock = keyedLock();
  await store.firstRun();
  const parts = {
    accounts: { login: async (id, service) => (login ? login(id, service) : { user: accounts.find((a) => a.id === id).email, pass: PASS }), token: async (id, service) => `token-${id}-${service}`, rejected: async () => false },
    outbox: { sendRaw: async (account, m) => { sent.push({ account: account.id ?? account, ...m }); return sendRaw?.(m); } }, ...more,
  };
  const ctx = { host, db, store, emit, lock, parts, log: host.log, status: () => {}, async change(ops, o = {}) { const c = await store.apply(ops, { from: 'server', ...o }); if (o.from === 'engine') planner.onCommit(c); return c; } };
  for (const [i, a] of accounts.entries()) { const { private: p, ...json } = a; await db.run(['INSERT OR REPLACE INTO accounts (id, pos, json, private) VALUES (?, ?, ?, ?)', [a.id, i, JSON.stringify({ name: a.email.split('@')[0], ...json }), JSON.stringify(p)]]); }
  const planner = parts.planner = createPlanner(ctx);
  const d = {
    planner, store, db, ctx, host, events, logs, notes, sent, state, dir, ledger: planner.ledger,
    /** A change made in the interface. */
    ui: (...ops) => lock('commit', async () => { const c = await store.apply(ops, { from: 'ui' }); await planner.onCommit?.(c); }),
    add: (c, item) => d.ui({ kind: 'add', c, item }), set: (c, id, patch) => d.ui({ kind: 'set', c, id, patch }), remove: (c, id) => d.ui({ kind: 'remove', c, id }),
    async sync(reason = 'asked') { for (const a of await store.accounts()) await planner.syncAccount(a, { reason }); },
    list: (c) => store.docs(c),
    async one(c, test) { const l = (await store.docs(c)).filter(typeof test === 'string' ? (x) => (x.name ?? x.title) === test : test); if (l.length !== 1) throw new Error(`${l.length} found for ${test}: ${JSON.stringify((await store.docs(c)).map((x) => x.name ?? x.title)).slice(0, 300)}`); return l[0]; },
    calendar: async (name) => d.one('calendars', (x) => (name ? x.name === name : !!x.account)),
    dirty: async () => (await db.all('SELECT c, id, json, deleted FROM docs WHERE dirty = 1')),
    toasts: () => events.filter(([e]) => e === 'toast').map(([, x]) => x.text),
    /** Undo is over for everything that was deleted so far. */
    later() { for (const k of planner.ledger.since.keys()) planner.ledger.since.set(k, 0); },
    async close() { await planner.stop(); host.db.close(); },
  };
  return d;
}

// --- the test provider ------------------------------------------------------------------------------
export const skip = existsSync('/usr/sbin/dovecot') ? false : 'dovecot is not installed';
const free = (p) => new Promise((done) => { const s = net.createServer().once('error', () => done(false)).listen(p, '127.0.0.1', () => s.close(() => done(true))); });
/** Start the provider on free ports, or use one that runs already: { ports, dir, stop() } */
export async function provider(name = 'planner') {
  const root = join(import.meta.dirname, '../..');
  let base;
  for (const b of [22000, 24000, 26500, 31000, 41000]) if ((await Promise.all([993, 143, 465, 587, 5232, 8080].map((p) => free(b + p)))).every(Boolean)) { base = b; break; }
  if (!base) throw new Error('No free ports');
  const server = spawn(process.execPath, ['--no-warnings', 'tools/testserver/server.mjs', '--fresh', '--dir', `/var/lib/aerogram-test-${name}`, '--base', String(base)], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = await new Promise((done, fail) => { let s = ''; server.stdout.on('data', (d) => { s += d; if (s.includes('"ready"')) done(JSON.parse(s.slice(s.indexOf('{')))); }); server.once('exit', () => fail(new Error('The test provider did not start'))); });
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(ready.ca, 'utf8')]);
  return { ports: ready.ports, dav: `https://localhost:${ready.ports.dav}`, async stop() { if (server.exitCode === null) { const gone = new Promise((r) => { server.once('exit', r); }); server.kill('SIGTERM'); await gone; } } };
}
/** Talk to the DAV server directly, as another device would. */
export const davAs = (base, email) => async (method, path, body, headers = {}) => {
  const r = await fetch(base + path, { method, body, headers: { Authorization: `Basic ${btoa(`${email}:${PASS}`)}`, 'Content-Type': method === 'PUT' ? 'text/calendar' : 'application/xml', ...headers } });
  return { status: r.status, text: await r.text(), etag: r.headers.get('etag') };
};
export const davAccount = (id, email, base, more = {}) => ({ id, email, provider: 'imap', sync: { calendar: true, contacts: true }, private: { user: email, auth: 'password', imap: { host: 'localhost' }, smtp: { host: 'localhost' }, dav: { calendar: `${base}/`, contacts: `${base}/` }, sync: { days: 90, calendar: true, contacts: true } }, ...more });

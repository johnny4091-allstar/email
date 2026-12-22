// Helpers for the tests of content and outbox: an engine with the real database, content and outbox, a mail server that
// can be told to misbehave at any point, and a Sent folder made of a list. No tests in here.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SMTPServer } from 'smtp-server';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { MailError, keyedLock, sleep } from '../src/util.js';
import { createContent } from '../src/content.js';
import { createOutbox, pace } from '../src/outbox.js';
import { headersOf, bare } from '../src/mime/message.js';
import { explain } from '../src/auth/check.js';

export const until = async (ok, what = 'something', ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end;) { const r = await ok(); if (r) return r; await sleep(10); } throw new Error(`Waited too long for ${what}`); };
const cert = (() => { let made; return () => { if (made) return made; const dir = mkdtempSync(join(tmpdir(), 'aero-cert-')); execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=127.0.0.1', '-keyout', `${dir}/k`, '-out', `${dir}/c`], { stdio: 'ignore' }); made = { key: readFileSync(`${dir}/k`), cert: readFileSync(`${dir}/c`, 'utf8') }; rmSync(dir, { recursive: true }); return made; }; })();

/** A mail server on this computer. `box.mail` is what it accepted; the other fields change what it does. */
export async function smtp(options = {}) {
  const box = { mail: [], tries: 0, from: null, rcpt: null, data: null, drop: null, auth: null, hold: null, ...options };
  const no = (code, text) => Object.assign(new Error(text), { responseCode: code });
  const server = new SMTPServer({
    ...cert(), secure: true, authOptional: false, size: options.size || 0, logger: false, closeTimeout: 100, disableReverseLookup: true,
    onAuth: (auth, s, done) => { const bad = box.auth?.(auth); return bad ? done(no(535, bad)) : done(null, { user: auth.username }); },
    onMailFrom: (a, s, done) => { const e = box.from?.(a.address); done(e ? no(...e) : null); },
    onRcptTo: (a, s, done) => { const e = box.rcpt?.(a.address); done(e ? no(...e) : null); },
    onData: (stream, s, done) => {
      const parts = [];
      box.tries++;
      stream.on('data', (d) => { parts.push(d); if (box.drop === 'middle') kill(s); });
      stream.on('end', async () => {
        const raw = Buffer.concat(parts), mail = { raw, text: raw.toString('latin1'), from: s.envelope.mailFrom.address, to: s.envelope.rcptTo.map((r) => r.address) };
        if (box.hold) await box.hold;
        if (box.drop === 'refused') return kill(s);              // the line breaks and the message was not taken
        const e = box.data?.(mail);
        if (e) return done(no(...e));
        box.mail.push(mail);
        if (box.drop === 'taken') return kill(s);                // the message was taken, but the answer gets lost
        done(null, 'Message accepted');
      });
    },
  });
  const kill = (s) => { for (const c of server.connections) if (c.session === s || c.id === s.id) c._socket.destroy(); };
  server.on('error', () => {});
  await new Promise((r) => { server.listen(options.port || 0, '127.0.0.1', r); });
  return Object.assign(box, { port: server.server.address().port, close: () => new Promise((r) => { server.close(r); }), settings: { host: '127.0.0.1', port: server.server.address().port, security: 'SSL/TLS', ca: cert().cert } });
}

export const quick = () => Object.assign(pace, { retry: [60, 120, 200], refused: [60, 120, 200], limit: 300, quiet: 60, most: 300, tick: 40, look: 0, again: 30, lease: { android: 400, other: 200 } });

const dirs = new Set();
process.on('exit', () => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
/** An engine without network parts. `sent` stands for the server's folders: [{ folder, raw, message, … }]. */
export async function setup({ box, dir = mkdtempSync(join(tmpdir(), 'aero-out-')), savesSent = false, platform = 'test', now = {}, sync = {} } = {}) {
  quick();
  dirs.add(dir);
  const notes = [], events = [], logs = [], state = { online: true, login: { user: 'alice', pass: 'secret' }, append: null, find: null, ...now };
  const host = nodeHost({ dir, platform, shell: { notify: async (n) => { notes.push(n); } } });
  host.online = () => state.online;
  host.log = (level, text) => { logs.push(`${level} ${text}`); };
  const db = await openDb(host), emit = (event, data) => events.push([event, structuredClone(data)]), store = createStore({ db, emit }), lock = keyedLock(), parts = {}, server = [];
  await store.firstRun();
  const tell = async (changes) => { for (const p of Object.values(parts)) await p.onCommit?.(changes); };
  const ctx = {
    host, db, store, emit, lock, parts, log: host.log, status: (...a) => events.push(['status', a]), fail: (id, e) => events.push(['fail', { id, code: e.code, message: e.message }]),
    async change(ops, { from = 'server', wait } = {}) { const changes = await store.apply(ops, { from, wait }); if (from === 'engine' && changes.length) await tell(changes); return changes; },
  };
  parts.accounts = { login: async () => { if (state.login instanceof Error) throw state.login; return state.login; }, rejected: async () => !!state.renew && !!(state.login = state.renew) && !(state.renew = null), explain: async (id, e) => { const why = explain(e, { kind: 'smtp', server: box?.settings }); return new MailError(why.code, why.message, { cause: e }); } };
  parts.content = createContent(ctx);
  parts.outbox = createOutbox(ctx);
  let uid = 100;
  parts.sync = {
    sender: () => state.sender || null,
    async append(account, folder, raw, { flags, date, message } = {}) {
      if (state.append) await state.append(folder, raw);
      const msgid = bare(headersOf(raw).get('message-id')?.[0]), row = message && (await store.row(message));
      server.push({ folder, raw, text: new TextDecoder('latin1').decode(raw), flags, date, message, msgid, uid: ++uid });
      if (row && !row.deleted) { // as the real one does: the older copy goes after the new one is there
        for (const old of server.filter((x) => x.message === message && x.uid !== uid)) server.splice(server.indexOf(old), 1);
        await lock('commit', () => ctx.change([{ kind: 'set', c: 'messages', id: message, patch: { msgid }, srv: { folder, unread: false, flagged: false, answered: false } }], { from: 'server' }));
      }
      return { uid };
    },
    raw: async (id) => { const m = await store.row(id), hit = server.findLast((x) => x.message === id || (m?.json.msgid && x.msgid === m.json.msgid)); return hit?.raw ?? null; },
    part: async () => null,
    find: async () => ({ ids: [], more: false }),
    async syncAccount(account) { state.passes = (state.passes || 0) + 1; await state.find?.(account); },
    ...sync,
  };
  const known = await store.account('a1');
  if (!known) await store.apply([
    { kind: 'add', c: 'accounts', item: { id: 'a1', email: 'alice@aurora.test', name: 'Alice Ämter', folders: [], private: { smtp: box?.settings, savesSent } } },
    { kind: 'add', c: 'accounts', item: { id: 'a2', email: 'second@aurora.test', name: 'Second', folders: [], private: { smtp: box?.settings, savesSent } } },
  ], { from: 'server' });
  const engine = {
    ctx, host, db, store, parts, state, server, notes, events, logs, dir, outbox: parts.outbox, content: parts.content,
    commit: (ops) => lock('commit', async () => { const changes = await store.apply([].concat(ops), { from: 'ui', wait: 30000 }); await tell(changes); }),
    set: (id, patch) => engine.commit({ kind: 'set', c: 'messages', id, patch }),
    /** What the interface saves when somebody presses Send. */
    async write(id, more = {}) {
      const m = { id, account: 'a1', folder: 'outbox', thread: `t-${id}`, from: { name: 'Alice Ämter', email: 'alice@aurora.test' }, to: [{ name: 'Bob', email: 'bob@aurora.test' }], cc: [], bcc: [], subject: `Subject ${id}`, html: `<p>Hello from ${id}</p>`, preview: 'Hello', date: Date.now(), sendAt: Date.now(), unread: false, attachments: [], categories: [], importance: 'normal', kind: 'new', ...more };
      await engine.commit({ kind: 'add', c: 'messages', item: m });
      return m;
    },
    row: (id) => store.row(id),
    toasts: () => events.filter(([e]) => e === 'toast').map(([, d]) => d.text),
    folder: async (id) => (await store.row(id))?.json.folder,
    sent: (id) => until(async () => { const r = await store.row(id); return r?.json.folder === 'sent' && r.sending === null && r; }, `${id} to be sent (${JSON.stringify(logs)})`),
    status: (id, name) => until(async () => { const r = await store.row(id); return r?.json.sendStatus?.state === name && r; }, `${id} to be ${name} (${JSON.stringify(logs)})`),
    async stop() { await parts.outbox.stop(); await parts.content.stop(); },
  };
  return engine;
}

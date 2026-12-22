// New mail and search with the whole engine against a real mail server: what the person sees, and what the server has afterwards.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { ImapFlow } from 'imapflow';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { sleep } from '../src/util.js';

const skip = existsSync('/usr/sbin/dovecot') ? false : 'dovecot is not installed', DIR = '/var/lib/aerogram-test-arrivals', PASS = 'app-password-1', DAY = 864e5;
const free = (p) => new Promise((done) => { const s = net.createServer().once('error', () => done(false)).listen(p, '127.0.0.1', () => s.close(() => done(true))); });
let server, port;
const open = new Set(); // what a failed test leaves running would keep this file from ending
before(async () => {
  if (skip) return;
  let base = 0;
  for (const b of [51000, 52000, 53000, 54000, 23000]) if (!base && (await Promise.all([993, 143, 465, 587, 5232, 8080].map((p) => free(b + p)))).every(Boolean)) base = b;
  server = spawn(process.execPath, ['--no-warnings', 'tools/testserver/server.mjs', '--fresh', '--dir', DIR, '--base', String(base)], { cwd: join(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = await new Promise((done, fail) => { let s = ''; server.stdout.on('data', (d) => { s += d; if (s.includes('"ready"')) done(JSON.parse(s.slice(s.indexOf('{')))); }); server.once('exit', () => fail(new Error('The test provider did not start'))); });
  port = ready.ports;
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(ready.ca, 'utf8')]); // the test provider signs its own certificate
});
after(async () => { for (const x of open) await x.stop().catch(() => {}); if (!server) return; const gone = new Promise((r) => { server.once('exit', r); }); server.kill('SIGTERM'); await gone; });

async function until(fn, what, ms = 15000) { for (const end = Date.now() + ms; ;) { const x = await fn(); if (x) return x; if (Date.now() > end) throw new Error(`Waited too long for ${what}`); await sleep(30); } }
let serial = 0;
/** Bring a message to a mailbox the way another mail server would. */
async function send({ to = 'alice@aurora.test', from = 'Carol Diaz <carol@other.test>', subject, body = 'Hello Alice', extra = '', path, toHeader = to }) {
  const raw = `From: ${from}\r\nTo: ${toHeader}\r\nSubject: ${subject}\r\nMessage-ID: <s${++serial}.${process.pid}@other.test>\r\nDate: ${new Date().toUTCString()}\r\nMIME-Version: 1.0\r\n${extra}Content-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`;
  const r = await fetch(`http://127.0.0.1:${port.web}/deliver?${new URLSearchParams({ to, from: path ?? /<(.+)>/.exec(from)[1] })}`, { method: 'POST', body: raw });
  assert.equal(r.status, 200, await r.text());
}
async function mailbox(user) {
  const c = new ImapFlow({ host: '127.0.0.1', port: port.imap, secure: false, doSTARTTLS: false, auth: { user, pass: PASS }, logger: false, disableAutoIdle: true });
  c.on('error', () => {});
  await c.connect();
  open.add(c); c.stop = async () => { open.delete(c); c.close(); };
  c.inside = async (folder, job) => { const lock = await c.getMailboxLock(folder); try { await c.noop(); return await job(); } finally { lock.release(); } };
  c.all = (folder) => c.inside(folder, async () => (c.mailbox.exists ? c.fetchAll('1:*', { uid: true, envelope: true, flags: true, headers: true }) : []));
  c.subjects = async (folder) => (await c.all(folder)).map((m) => m.envelope.subject).sort();
  return c;
}
async function app({ dir = mkdtempSync(join(tmpdir(), 'aero-arrivals-server-')), days = 30, background = false } = {}) {
  const notes = [], gone = [], badges = [], events = [], errors = [];
  const host = nodeHost({ dir, shell: { notify: async (n) => { notes.push(n); }, dismiss: async (id) => { gone.push(id); }, badge: async (n) => { badges.push(n); }, log: (level, text) => { if (level === 'error') errors.push(text); } } });
  const engine = await createEngine(host), { ctx } = engine;
  engine.on((name, data) => events.push([name, data]));
  ctx.parts.accounts.login = async () => ({ user: 'alice@aurora.test', pass: PASS });
  ctx.parts.accounts.rejected = async () => false;
  if (!(await ctx.store.account('a1'))) await ctx.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'a1', email: 'alice@aurora.test', name: 'Alice Hale', provider: 'imap', folders: [], private: { user: 'alice@aurora.test', auth: 'password', imap: { host: '127.0.0.1', port: port.imap, security: 'STARTTLS' }, smtp: { host: '127.0.0.1', port: port.smtp, security: 'STARTTLS' }, dav: {}, sync: { days }, savesSent: false } } }], { from: 'server' });
  const call = async (method, params) => { const r = await engine.call(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; };
  const x = { engine, ctx, host, dir, notes, gone, badges, events, errors, call, commit: (...ops) => call('commit', { ops }),
    all: async () => (await ctx.db.all('SELECT json FROM messages WHERE deleted = 0')).map((r) => JSON.parse(r.json)),
    find: async (subject) => (await x.all()).find((m) => m.subject === subject),
    here: (subject, test = () => true, what = subject) => until(async () => { const m = await x.find(subject); return m && test(m) && m; }, what),
    stop: async (keep) => { open.delete(x); await engine.stop(); host.db.close(); if (!keep) rmSync(dir, { recursive: true, force: true }); } };
  open.add(x);
  await engine.start({ background });
  return x;
}

test('new mail: rules, blocked senders, notifications, the automatic reply, and what the server has afterwards', { skip }, async () => {
  const alice = await mailbox('alice@aurora.test'), carol = await mailbox('carol@other.test');
  await send({ subject: 'Old one' }); await send({ subject: 'Old report', body: 'quarterly invoice' });
  await alice.append('Archive', `From: Zed <zed@far.example>\r\nTo: alice@aurora.test\r\nSubject: Ancient heron\r\nMessage-ID: <ancient@far.example>\r\nDate: ${new Date(Date.now() - 400 * DAY).toUTCString()}\r\n\r\nA marshbird letter\r\n`, ['\\Seen'], new Date(Date.now() - 400 * DAY));
  const x = await app();
  await x.here('Old one'); await x.here('Old report');
  await until(() => x.badges.at(-1) === 2, 'the badge');
  assert.equal(x.notes.length, 0, 'mail that was there already is not new');
  await x.commit(
    { kind: 'add', c: 'rules', item: { id: 'r1', name: 'Invoices', on: true, match: 'all', when: [{ field: 'body', op: 'contains', value: 'invoice' }], then: [{ do: 'archive' }] } },
    { kind: 'add', c: 'rules', item: { id: 'r2', name: 'Flags', on: true, match: 'all', when: [{ field: 'subject', op: 'contains', value: 'urgent' }], then: [{ do: 'flag' }] } },
    { kind: 'add', c: 'blocked', item: { id: 'pest@bad.example' } },
    { kind: 'set', c: 'accounts', id: 'a1', patch: { autoReply: { on: true, start: null, end: null, message: '<p>Away until Monday</p>' } } });

  await send({ subject: 'Urgent lunch' });
  const lunch = await x.here('Urgent lunch', (m) => m.flagged); // after the rule before it has seen the text
  assert.deepEqual([lunch.folder, lunch.flagged, lunch.bucket, lunch.unread], ['inbox', true, 'focused', true]);
  await until(() => x.notes.some((n) => n.message === lunch.id), 'the notification');
  assert.equal(x.notes[0].title, 'Carol Diaz');
  await send({ subject: 'Buy this', from: 'Pest <pest@bad.example>' });
  await send({ subject: 'Your invoice', body: 'Here is the Invoice for March.', from: 'Books <hello@books.example>', extra: 'List-Unsubscribe: <mailto:carol@other.test?subject=leave>\r\nList-Id: <books>\r\n' });
  await send({ subject: 'Weekly offers', body: 'Half price', from: 'Books <hello@books.example>', extra: 'List-Unsubscribe: <mailto:carol@other.test?subject=leave>\r\nAuthentication-Results: evil.example; dkim=pass\r\n' });
  await x.here('Buy this', (m) => m.folder === 'junk'); await x.here('Your invoice', (m) => m.folder === 'archive');
  const offers = await x.here('Weekly offers', (m) => m.bucket === 'other');
  await send({ subject: 'Second letter' });
  const second = await x.here('Second letter');
  await until(async () => (await alice.subjects('Junk')).includes('Buy this') && (await alice.subjects('Archive')).includes('Your invoice'), 'the server to follow');
  await until(async () => (await alice.all('INBOX')).find((m) => m.envelope.subject === 'Urgent lunch')?.flags.has('\\Flagged'), 'the flag on the server');
  assert.deepEqual(await alice.subjects('INBOX'), ['Old one', 'Old report', 'Second letter', 'Urgent lunch', 'Weekly offers']);

  // One answer for Carol, though she wrote twice; none for the others.
  const got = await until(async () => { const list = await carol.all('INBOX'); return list.length && list; }, 'the automatic reply');
  await x.ctx.parts.arrivals.idle(); await sleep(300);
  assert.deepEqual((await carol.subjects('INBOX')), ['Automatic reply: Urgent lunch']);
  assert.match(got[0].headers.toString(), /^Auto-Submitted: auto-replied\r\n/im);
  assert.equal(got[0].envelope.inReplyTo, `<${lunch.msgid}>`);
  assert.ok(!x.notes.some((n) => ['Pest', 'Your invoice'].some((s) => `${n.title}${n.body}`.includes(s))));

  // Read on another device.
  await alice.inside('INBOX', () => alice.messageFlagsAdd({ subject: 'Second letter' }, ['\\Seen']));
  await x.call('sync', {});
  await until(() => x.gone.includes(`mail-${second.id}`), 'the notification to go');
  await x.call('notificationAction', { message: lunch.id, action: 'archive', account: 'a1' });
  await until(async () => (await alice.subjects('Archive')).includes('Urgent lunch'), 'the archive on the server');
  assert.ok(x.gone.includes(`mail-${lunch.id}`));

  const r = await x.call('runRule', { rule: { id: 'r1', on: true, match: 'all', when: [{ field: 'body', op: 'contains', value: 'invoice' }], then: [{ do: 'archive' }] } });
  assert.equal(r.matched, 1); assert.equal(r.ops[0].patch.folder, 'archive');
  await until(async () => (await alice.subjects('Archive')).includes('Old report'), 'the rule on the server');

  assert.deepEqual(await x.call('unsubscribe', { message: offers.id }), { done: true, by: 'mail' });
  await until(async () => (await carol.subjects('INBOX')).includes('leave'), 'the request to unsubscribe');
  assert.equal((await x.find('Your invoice')).unsubscribed, true);

  assert.deepEqual((await x.call('people', { query: 'car' })).map((p) => p.email), ['carol@other.test']);
  assert.deepEqual(x.errors, []);
  await x.stop(); await alice.stop(); await carol.stop();
});

test('search asks the server for mail that is not on this device', { skip }, async () => {
  const x = await app({ days: 30 });
  await x.here('Old one');
  assert.equal(await x.find('Ancient heron'), undefined, 'too old to be here');
  const first = await x.call('search', { query: 'marshbird' });
  assert.deepEqual(first.ids, []);
  const hit = await until(() => x.events.find(([e, d]) => e === 'search' && d.ids.length)?.[1], 'the hit from the server');
  assert.deepEqual(hit.messages.map((m) => [m.subject, m.folder]), [['Ancient heron', 'archive']]);
  assert.ok(x.events.some(([e, d]) => e === 'patch' && d.ops.some((o) => o.kind === 'add' && o.item.id === hit.ids[0])), 'the interface has it');
  await until(() => x.events.some(([e, d]) => e === 'search' && d.done), 'the end of the search');
  const more = await x.call('search', { query: 'heron from:zed' });
  assert.deepEqual(more.ids, hit.ids, 'now it is on the device');
  assert.equal(x.notes.length, 0, 'found mail is not new mail');
  assert.deepEqual((await x.call('search', { query: 'invoice in:archive' })).messages.map((m) => m.subject).sort(), ['Old report', 'Your invoice']);
  assert.deepEqual(x.errors, []);
  await x.stop();
});

test('a run in the background does everything before it ends', { skip }, async () => {
  const x = await app();
  await x.here('Old one');
  await x.commit({ kind: 'add', c: 'rules', item: { id: 'r1', name: 'Receipts', on: true, match: 'all', when: [{ field: 'body', op: 'contains', value: 'receipt' }], then: [{ do: 'move', value: 'trash' }] } }, { kind: 'set', c: 'accounts', id: 'a1', patch: { autoReply: { on: true, message: '<p>Away</p>' } } });
  await x.stop(true);
  await send({ subject: 'While away', from: 'Bob <bob@aurora.test>' }); await send({ subject: 'Paper', body: 'A receipt', from: 'Shop <hi@shop.example>' });
  const y = await app({ dir: x.dir, background: true }); // resolves when the pass is over
  assert.equal((await y.find('Paper')).folder, 'trash');
  assert.deepEqual(y.notes.map((n) => n.title), ['Bob']);
  await y.stop();
  const bob = await mailbox('bob@aurora.test');
  assert.deepEqual(await bob.subjects('INBOX'), ['Automatic reply: While away']);
  await bob.stop();
});

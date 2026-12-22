// Writing, sending, filing and reading with the whole engine against a real mail server, seen by a second mail program.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import PostalMime from 'postal-mime';
import { ImapFlow } from 'imapflow';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { sleep } from '../src/util.js';
import { toBase64, utf8 } from '../src/mime/bytes.js';
import { headersOf } from '../src/mime/message.js';
import { quick } from './outbox-kit.test.js';

const skip = existsSync('/usr/sbin/dovecot') ? false : 'dovecot is not installed', DIR = '/var/lib/aerogram-test-outbox', PASS = 'app-password-1', ALICE = 'alice@aurora.test', BOB = 'bob@aurora.test', CAROL = 'carol@other.test';
const free = (p) => new Promise((done) => { const s = net.createServer().once('error', () => done(false)).listen(p, '127.0.0.1', () => s.close(() => done(true))); });
let server, port;
const open = new Set(); // what a failed test leaves running would keep this file from ending
before(async () => {
  if (skip) return;
  let base = 0;
  for (const b of [7000, 9500, 11000, 14500, 18000, 22000, 24500]) if (!base && (await Promise.all([993, 143, 465, 587, 5232, 8080].map((p) => free(b + p)))).every(Boolean)) base = b;
  if (!base) throw new Error('No free ports for the test server');
  server = spawn(process.execPath, ['--no-warnings', 'tools/testserver/server.mjs', '--fresh', '--dir', DIR, '--base', String(base)], { cwd: join(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = await new Promise((done, fail) => { let s = ''; server.stdout.on('data', (d) => { s += d; if (s.includes('"ready"')) done(JSON.parse(s.slice(s.indexOf('{')))); }); server.once('exit', () => fail(new Error('The test server did not start'))); });
  port = ready.ports;
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(ready.ca, 'utf8')]); // the test provider signs its own certificate
  quick();
});
after(async () => { for (const x of [...open]) await x.stop().catch(() => {}); if (!server) return; const gone = new Promise((r) => { server.once('exit', r); }); server.kill('SIGTERM'); await gone; });
const story = (name, fn) => test(name, { skip, timeout: 40000 }, async () => {
  await fetch(`http://127.0.0.1:${port.web}/control`, { method: 'POST', body: JSON.stringify({ smtp: null }) });
  try { await fn(); } finally { for (const x of [...open].reverse()) await x.stop().catch(() => {}); }
});
async function until(fn, what, ms = 12000) { for (const end = Date.now() + ms; ;) { const x = await fn(); if (x) return x; if (Date.now() > end) throw new Error(`Waited too long for ${what}`); await sleep(30); } }
const refuseNext = (smtp) => fetch(`http://127.0.0.1:${port.web}/control`, { method: 'POST', body: JSON.stringify({ smtp }) });
/** What the server accepted for sending, by subject. */
const accepted = async (subject) => (await (await fetch(`http://127.0.0.1:${port.web}/log`)).json()).filter((x) => x.kind === 'smtp' && x.raw.includes(`Subject: ${subject}\r\n`));

/** Another mail program on a mailbox. */
async function mailbox(user) {
  const c = new ImapFlow({ host: '127.0.0.1', port: port.imaps, secure: true, auth: { user, pass: PASS }, logger: false, disableAutoIdle: true });
  c.on('error', () => {});
  await c.connect();
  open.add(c); c.stop = async () => { open.delete(c); c.close(); };
  c.inside = async (folder, job) => { const lock = await c.getMailboxLock(folder); try { await c.noop(); return await job(); } finally { lock.release(); } };
  c.all = (folder, subject) => c.inside(folder, async () => (c.mailbox.exists ? await c.fetchAll('1:*', { uid: true, envelope: true, flags: true, source: true }) : []).filter((m) => m.envelope && (!subject || m.envelope.subject === subject)));
  return c;
}
async function app({ user = ALICE, dir = mkdtempSync(join(tmpdir(), 'aero-outbox-server-')), smtpPort, savesSent = false, start = true, platform } = {}) {
  const notes = [], events = [], errors = [], host = nodeHost({ dir, ...(platform && { platform }), shell: { notify: async (n) => { notes.push(n); } } });
  host.log = (level, text) => { if (level === 'error') errors.push(text); };
  const engine = await createEngine(host), { ctx } = engine;
  engine.on((name, data) => events.push([name, structuredClone(data)]));
  const smtp = { host: '127.0.0.1', port: smtpPort || port.smtps, security: 'SSL/TLS' };
  await host.secrets.set('a1/password', PASS); // this host keeps passwords in memory only
  if (!(await ctx.store.account('a1'))) {
    await ctx.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'a1', email: user, name: 'Älice Hale', provider: 'imap', folders: [], private: { user, auth: 'password', imap: { host: '127.0.0.1', port: port.imaps, security: 'SSL/TLS' }, smtp, dav: {}, sync: { days: 30 }, savesSent } } }], { from: 'server' });
  }
  const call = async (method, params) => { const r = await engine.call(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; };
  const x = {
    engine, ctx, host, dir, notes, events, errors, call, commit: (...ops) => call('commit', { ops }),
    set: (id, patch) => x.commit({ kind: 'set', c: 'messages', id, patch }),
    async write(id, more = {}) {
      const m = { id, account: 'a1', folder: 'outbox', thread: `t-${id}`, from: { name: 'Älice Hale', email: user }, to: [{ name: 'Bob', email: BOB }], cc: [], bcc: [], subject: id, html: `<p>Hello from ${id}</p>`, preview: 'Hello', date: Date.now(), sendAt: Date.now(), unread: false, attachments: [], categories: [], importance: 'normal', kind: 'new', ...more };
      await x.commit({ kind: 'add', c: 'messages', item: m });
      return m;
    },
    all: async () => (await ctx.db.all('SELECT json FROM messages WHERE deleted = 0')).map((r) => JSON.parse(r.json)),
    find: async (subject, folder) => (await x.all()).filter((m) => m.subject === subject && (!folder || m.folder === folder)),
    here: (subject, folder, what = subject) => until(async () => (await x.find(subject, folder))[0], `${what} in ${folder}`).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify([(await x.all()).map((m) => [m.subject, m.folder, m.sendStatus]), errors])}`); }),
    row: (id) => ctx.store.row(id),
    filed: (id) => until(async () => { const r = await ctx.store.row(id); return r?.json.folder === 'sent' && r.sending === null && r; }, `${id} to be filed`).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify([await ctx.store.row(id), errors])}`); }),
    saved: (id) => until(async () => { const r = await ctx.store.row(id); return r?.json.folder === 'drafts' && r.sending === null && r.srv && r; }, `${id} to be saved`).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify([await ctx.store.row(id), errors])}`); }),
    toasts: () => events.filter(([n]) => n === 'toast').map(([, d]) => d.text),
    stop: async (keep) => { open.delete(x); await engine.stop(); host.db.close(); if (keep !== true) rmSync(dir, { recursive: true, force: true }); },
  };
  open.add(x);
  if (start) await engine.start();
  return x;
}
/** Between the app and the mail server: from `after` bytes on, the server's answers are held back until `cut`. */
async function line(target, after = Infinity) {
  const box = { after, cut: () => {}, silent: false, conns: new Set() }, srv = net.createServer((a) => {
    const b = net.connect(target, '127.0.0.1');
    let up = 0;
    const end = () => { a.destroy(); b.destroy(); box.conns.delete(end); };
    box.conns.add(end);
    for (const s of [a, b]) { s.on('error', () => {}); s.on('close', end); }
    a.on('data', (d) => { up += d.length; if (up > box.after) box.silent = true; b.write(d); });
    b.on('data', (d) => { if (up <= box.after) a.write(d); });
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const x = Object.assign(box, { port: srv.address().port, cut: () => [...box.conns].forEach((c) => c()), stop: async () => { open.delete(x); x.cut(); srv.close(); } });
  open.add(x);
  return x;
}

story('from one person to another and back, with everything a letter can have', async () => {
  const a = await app(), b = await app({ user: BOB }), alice = await mailbox(ALICE), png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const [file] = await a.call('attachData', [{ name: 'résumé 1.txt', type: 'text/plain', bytes: toBase64(utf8('Grüße')) }]);
  await a.write('Round trip', { attachments: [file], bcc: [{ name: '', email: CAROL }], html: `<p>Hi Bob, look: <img src="data:image/png;base64,${png}"></p><p><font data-ink="red">Red</font></p>` });
  await a.filed('Round trip');
  const got = await b.here('Round trip', 'inbox'), text = await b.call('body', { id: got.id });
  assert.deepEqual([got.from.name, got.unread, got.preview, got.bcc?.length || 0], ['Älice Hale', true, 'Hi Bob, look: Red', 0]);
  assert.match(text.html, /<img [^>]*src="cid:[^"]+"/);
  assert.match(text.html, /color/);
  assert.deepEqual(text.attachments.map((x) => x.name), ['résumé 1.txt']);
  assert.equal((await b.call('fileData', { message: got.id, attachment: text.attachments[0].id })).data, toBase64(utf8('Grüße')));
  const cid = /cid:([^"]+)/.exec(text.html)[1];
  assert.equal((await b.call('fileData', { message: got.id, attachment: cid })).data, png);
  assert.equal((await accepted('Round trip')).length, 1);
  assert.ok(!/^bcc:/im.test((await accepted('Round trip'))[0].raw));
  assert.deepEqual((await accepted('Round trip'))[0].rcpt.sort(), [BOB, CAROL]);
  const filed = await alice.all('Sent', 'Round trip');
  assert.equal(filed.length, 1);
  assert.deepEqual([(await PostalMime.parse(filed[0].source)).bcc?.[0].address, filed[0].flags.has('\\Seen')], [CAROL, true]);
  // The answer.
  await b.write('Re: Round trip', { to: [{ name: '', email: ALICE }], from: { name: 'Bob', email: BOB }, kind: 'reply', replyTo: got.id, thread: got.thread });
  await b.filed('Re: Round trip');
  assert.equal((await b.row(got.id)).json.answered, true);
  const back = await a.here('Re: Round trip', 'inbox'), first = (await a.find('Round trip', 'sent'))[0], heads = headersOf(utf8((await accepted('Re: Round trip'))[0].raw));
  assert.equal(back.thread, first.thread, 'both are one conversation');
  assert.equal(heads.get('in-reply-to')[0].replace(/[<>]/g, ''), first.msgid);
  await a.call('sync', {}); await a.call('sync', {});
  assert.equal((await a.find('Round trip')).length, 1, 'the copy in Sent is the same message');
  const bob = await mailbox(BOB);
  await until(async () => (await bob.all('INBOX', 'Round trip'))[0]?.flags.has('\\Answered'), 'the answered mark on the server');
  assert.deepEqual([a.errors, b.errors], [[], []]);
});

story('a draft: one copy on the server, opened and finished on another device', async () => {
  let a = await app();
  const again = async () => { const { dir } = a; await a.stop(true); a = await app({ dir }); },  alice = await mailbox(ALICE), [file] = await a.call('attachData', [{ name: 'plan.pdf', type: 'application/pdf', bytes: toBase64(utf8('%PDF-1.4 plan')) }]);
  await a.write('Plan', { folder: 'drafts', sendAt: null, attachments: [file], bcc: [{ name: '', email: CAROL }] });
  await a.saved('Plan');
  await a.set('Plan', { html: '<p>Second version</p>' });
  await until(async () => { const list = await alice.all('Drafts', 'Plan'); return list.length === 1 && list[0].source.includes('Second version'); }, 'the second version, alone');
  await a.saved('Plan');
  const b = await app(), there = await b.here('Plan', 'drafts'), text = await b.call('body', { id: there.id });
  assert.match(text.html, /Second version/);
  assert.deepEqual([(await b.row(there.id)).json.bcc[0]?.email, text.attachments.map((x) => x.name)], [CAROL, ['plan.pdf']]);
  await b.set(there.id, { html: '<p>Third version</p>' });
  await until(async () => { const list = await alice.all('Drafts', 'Plan'); return list.length === 1 && list[0].source.includes('Third version'); }, 'the third version, alone');
  await b.saved(there.id);
  await again(); // the next day
  const mine = await until(async () => { const list = await a.find('Plan'); return list.length === 1 && /Third/.test((await a.call('body', { id: list[0].id })).html) && list[0]; }, 'the third version on the first device');
  assert.equal(mine.folder, 'drafts');
  await b.set(there.id, { folder: 'outbox', sendAt: Date.now() });
  await b.filed(there.id);
  const [out] = await accepted('Plan');
  assert.deepEqual((await PostalMime.parse(utf8(out.raw))).attachments.map((x) => [x.filename, new TextDecoder().decode(x.content)]), [['plan.pdf', '%PDF-1.4 plan']]);
  await until(async () => !(await alice.all('Drafts', 'Plan')).length && (await alice.all('Sent', 'Plan')).length === 1, 'the draft to be gone');
  await again();
  await until(async () => { const l = await a.find('Plan'); return l.length === 1 && l[0].folder === 'sent'; }, 'the first device to see it');
  assert.deepEqual([a.errors, b.errors, (await accepted('Plan')).length], [[], [], 1]);
});

story('a planned message whose draft is deleted on another device still goes out, once', async () => {
  let a = await app();
  const alice = await mailbox(ALICE);
  await a.write('Planned', { folder: 'drafts', sendAt: null });
  await a.saved('Planned');
  const at = Date.now() + 4000;
  await a.set('Planned', { folder: 'scheduled', sendAt: at });
  const { dir } = a; await a.stop(true);
  a = await app({ dir }); await a.stop(true); // so that the app knows what is in the folder
  const [old] = await alice.all('Drafts', 'Planned');
  await alice.inside('Drafts', () => alice.messageDelete(String(old.uid), { uid: true }));
  a = await app({ dir });
  await a.call('sync', {});
  await until(async () => !(await alice.all('Drafts', 'Planned')).length && Date.now() > at - 1000, 'the moment before');
  assert.equal((await accepted('Planned')).length, 0, 'not before its time');
  await a.filed('Planned');
  assert.match((await a.call('body', { id: 'Planned' })).html, /Hello from Planned/);
  assert.deepEqual([(await accepted('Planned')).length, (await alice.all('Sent', 'Planned')).length, (await a.find('Planned')).length], [1, 1, 1]);
  assert.deepEqual(a.errors, []);
});

story('refusals: later, never, too large, wrong sender, one of two', async () => {
  const a = await app(), alice = await mailbox(ALICE);
  await refuseNext('451 Try later');
  await a.write('Later');
  await until(async () => (await a.row('Later')).json.sendStatus?.state === 'waiting' || (await a.row('Later')).json.folder === 'sent', 'the refusal');
  await a.filed('Later');
  assert.equal((await accepted('Later')).length, 1);
  await a.write('Nobody', { to: [{ name: '', email: 'nobody@aurora.test' }] });
  const nobody = await a.here('Nobody', 'drafts');
  assert.match(nobody.sendStatus.text, /nobody@aurora\.test/);
  await a.ctx.store.apply([{ kind: 'set', c: 'accounts', id: 'a1', patch: { aliases: ['alias@aurora.test'] } }], { from: 'server' });
  await a.write('Stranger', { from: { name: 'X', email: 'alias@aurora.test' } });
  const stranger = await a.here('Stranger', 'drafts');
  assert.equal(stranger.sendStatus.state, 'failed');
  await a.write('Half', { to: [{ name: '', email: BOB }, { name: '', email: 'nobody@aurora.test' }] });
  const half = (await a.filed('Half')).json;
  assert.equal(half.sendStatus.state, 'partial');
  assert.match(half.sendStatus.text, /nobody@aurora\.test/);
  const [big] = await a.call('attachData', [{ name: 'big.bin', type: 'application/octet-stream', bytes: toBase64(new Uint8Array(20e6).map((_, i) => i * 31)) }]);
  await a.write('Large', { attachments: [big] });
  const large = await a.here('Large', 'drafts');
  assert.match(large.sendStatus.text, /large|big/i);
  assert.match(large.sendStatus.text, /MB/);
  for (const s of ['Nobody', 'Stranger', 'Large']) assert.deepEqual([(await accepted(s)).length, (await alice.all('Sent', s)).length], [0, 0], s);
  assert.equal((await alice.all('Sent', 'Half')).length, 1);
  assert.ok(a.toasts().length >= 4);
  assert.deepEqual(a.errors, []);
});

story('the line breaks after the text: not sent again, asked, and filed when the person says so', async () => {
  const wire = await line(port.smtps, 60000), a = await app({ smtpPort: wire.port }), alice = await mailbox(ALICE), bob = await mailbox(BOB);
  await a.write('Torn', { html: `<p>${'Long words. '.repeat(9000)}</p>` });
  await until(async () => (await accepted('Torn')).length, 'the server to take it');
  wire.cut();
  await until(async () => (await a.row('Torn')).json.sendStatus?.state === 'unsure', 'the question');
  await a.call('sync', {}); await sleep(300);
  assert.equal((await a.row('Torn')).json.folder, 'outbox');
  assert.equal((await accepted('Torn')).length, 1, 'not sent a second time');
  wire.after = Infinity;
  await a.call('resolveSend', { id: 'Torn', answer: 'sent' });
  await a.filed('Torn');
  assert.deepEqual([(await alice.all('Sent', 'Torn')).length, (await bob.all('INBOX', 'Torn')).length, (await accepted('Torn')).length], [1, 1, 1]);
  await a.call('sync', {});
  assert.equal((await a.find('Torn')).length, 1);
  assert.deepEqual(a.errors, []);
});

story('the line breaks, and the provider had filed it in Sent itself: found by its Message-ID', async () => {
  const wire = await line(port.smtps, 60000), a = await app({ smtpPort: wire.port, savesSent: true }), alice = await mailbox(ALICE);
  await a.write('Found', { html: `<p>${'Long words. '.repeat(9000)}</p>` });
  const [mail] = await until(async () => { const l = await accepted('Found'); return l.length && l; }, 'the server to take it');
  await alice.append('Sent', Buffer.from(mail.raw, 'latin1'), ['\\Seen']);
  wire.cut();
  const row = await a.filed('Found');
  assert.equal(row.json.sendStatus, null);
  await a.call('sync', {}); await sleep(200); await a.call('sync', {});
  assert.deepEqual([(await a.find('Found')).length, (await alice.all('Sent', 'Found')).length, (await accepted('Found')).length], [1, 1, 1]);
  assert.match((await a.call('body', { id: 'Found' })).html, /Long words/);
  assert.deepEqual(a.errors, []);
});

story('the app is killed while sending: after the restart nothing goes out twice', async () => {
  const wire = await line(port.smtps, 60000), a = await app({ smtpPort: wire.port });
  await a.write('Killed', { html: `<p>${'Long words. '.repeat(9000)}</p>` });
  await until(async () => (await accepted('Killed')).length, 'the server to take it');
  // As if the process had ended here: the row says `sending`, and nobody is there any more to hear the answer.
  assert.match((await a.row('Killed')).sending, /^sending:/);
  const dir = `${a.dir}-later`;
  cpSync(a.dir, dir, { recursive: true });
  const stopped = a.stop();
  wire.cut(); await stopped;
  const b = await app({ dir });
  assert.match((await b.row('Killed')).sending, /^sending:|^unsure/);
  await until(async () => (await b.row('Killed')).json.sendStatus?.state === 'unsure', 'the question');
  assert.equal((await accepted('Killed')).length, 1);
  await b.call('resolveSend', { id: 'Killed', answer: 'edit' });
  assert.equal((await b.row('Killed')).json.folder, 'drafts');
  await b.set('Killed', { folder: 'outbox', sendAt: Date.now(), html: '<p>Again</p>' });
  await b.filed('Killed');
  const ids = (await accepted('Killed')).map((x) => /^Message-ID: (.*)$/im.exec(x.raw)[1]);
  assert.equal(new Set(ids).size, 2, 'a changed message is a new message');
  assert.deepEqual(b.errors, []);
});

story('a large file: read when it is opened, with progress, and complete', async () => {
  const b = await app({ user: BOB }), bytes = new Uint8Array(9e6).map((_, i) => (i * 7919) >> 3), bob = await mailbox(BOB);
  await bob.append('INBOX', Buffer.from(`From: Carol <${CAROL}>\r\nTo: ${BOB}\r\nSubject: Heavy\r\nMessage-ID: <heavy@other.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSee the file.\r\n--m\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=heavy.bin\r\nContent-Transfer-Encoding: base64\r\n\r\n${toBase64(bytes).replace(/.{76}/g, '$&\r\n')}\r\n--m--\r\n`), []);
  const m = await b.here('Heavy', 'inbox'), text = await b.call('body', { id: m.id });
  assert.match(text.html, /See the file/);
  assert.equal(b.events.filter(([n]) => n === 'file').length, 0, 'the file stayed where it was');
  const got = await b.call('fileData', { message: m.id, attachment: text.attachments[0].id });
  assert.ok(Buffer.from(got.data, 'base64').equals(Buffer.from(bytes)));
  const steps = b.events.filter(([n]) => n === 'file').map(([, d]) => d.done);
  assert.ok(steps.length > 3 && steps.every((x, i) => !i || x >= steps[i - 1]), JSON.stringify(steps));
  assert.deepEqual(b.errors, []);
});

story('a forwarded message takes the files along that were never opened, and a message as a file is complete', async () => {
  const b = await app({ user: BOB }), bob = await mailbox(BOB);
  await bob.append('INBOX', `From: Carol <${CAROL}>\r\nTo: ${BOB}\r\nSubject: Source\r\nMessage-ID: <source@other.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nBody\r\n--m\r\nContent-Type: text/csv; name=list.csv\r\nContent-Disposition: attachment; filename=list.csv\r\n\r\na;b\r\n--m--\r\n`, []);
  const m = await b.here('Source', 'inbox'), { attachments } = await b.call('body', { id: m.id });
  await b.write('Fw: Source', { from: { name: 'Bob', email: BOB }, to: [{ name: '', email: ALICE }], kind: 'forward', replyTo: m.id, attachments });
  await b.filed('Fw: Source');
  const [out] = await accepted('Fw: Source'), mail = await PostalMime.parse(utf8(out.raw));
  assert.deepEqual(mail.attachments.map((x) => [x.filename, new TextDecoder().decode(x.content).trim()]), [['list.csv', 'a;b']]);
  assert.ok(!(await b.row(m.id)).json.answered);
  assert.deepEqual(b.errors, []);
});

story('a message from another part goes out once, and a short run in the background sends what waits', async () => {
  const a = await app(), account = await a.ctx.store.account('a1'), raw = `From: Alice <${ALICE}>\r\nTo: ${BOB}\r\nBcc: ${CAROL}\r\nSubject: Accepted: Lunch\r\nContent-Type: text/plain\r\n\r\nYes\r\n`;
  assert.deepEqual(await a.ctx.parts.outbox.sendRaw(account, { envelope: { from: ALICE, to: [BOB] }, raw: utf8(raw) }), { state: 'sent' });
  const [out] = await accepted('Accepted: Lunch');
  assert.ok(!/^bcc/im.test(out.raw) && /^message-id: </im.test(out.raw) && /^date: /im.test(out.raw));
  await assert.rejects(a.ctx.parts.outbox.sendRaw(account, { envelope: { from: ALICE, to: ['nobody@aurora.test'] }, raw: utf8(raw) }), /nobody@aurora\.test/);
  a.host.online = () => false;
  await a.write('In the background'); await sleep(200);
  await a.stop(true);
  const b = await app({ dir: a.dir, start: false, platform: 'android' });
  await b.engine.start({ background: true });
  assert.equal((await b.row('In the background')).json.folder, 'sent');
  assert.equal((await accepted('In the background')).length, 1);
  assert.equal((await (await mailbox(ALICE)).all('Sent', 'In the background')).length, 1);
  assert.deepEqual([a.errors, b.errors], [[], []]);
});

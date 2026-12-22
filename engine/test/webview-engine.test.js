// The whole engine as the finished Android bundle in Chromium, with real mail servers, next to the same engine in Node:
// add an account, receive, send, cut lines, background runs, Android stopping it half way.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { bundleEngine } from '../host/webview-build.mjs';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { stage } from './webview-chromium.mjs';
import { line, trouble } from './webview-servers.mjs';

const on = stage('webview-engine'), { skip } = on;
let mail, bad, home; // bad: servers that go wrong
before(async () => { if (skip) return; await on.open(); ({ mail, home } = on); bad = await trouble(mail); await bundleEngine({ out: join(home, 'engine'), services: {} }); });
after(async () => { bad?.stop(); await on.close(); });

const PASS = 'app-password-1', wait = (ms) => new Promise((r) => { setTimeout(r, ms); }), hash = (b) => createHash('sha256').update(b).digest('hex');
async function until(what, fn, limit = 20000) { for (const end = Date.now() + limit; ;) { const x = await fn(); if (x) return x; if (Date.now() > end) throw new Error(`Waited too long: ${what}`); await wait(50); } }
/** Parts that are still stand-ins cannot be tried. */
const built = (file) => !/STAND-IN/.test(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'));
const big = Buffer.from(Uint8Array.from({ length: 4_000_000 }, (_, i) => (i * i) >> 5));
/** Mail from outside. */
async function deliver(to, subject, attachments = []) {
  const t = nodemailer.createTransport({ host: 'localhost', port: mail.ports.smtps, secure: true, tls: { ca: mail.ca }, auth: { user: 'bob@aurora.test', pass: PASS } });
  await t.sendMail({ from: 'Bob <bob@aurora.test>', to, subject, text: `This is ${subject}.`, attachments }); t.close();
}

/** The same engine twice: inside Node, and as the bundle in Chromium. Both give { call, events, stop }. */
async function inNode(dir = mkdtempSync(join(home, 'node-'))) {
  const events = [], host = nodeHost({ dir }), engine = await createEngine(host);
  engine.on((event, data) => events.push({ event, data }));
  await engine.start();
  return { events, dir, call: (m, p) => engine.call(m, p), async stop() { await engine.stop(); host.db.close(); } };
}
let phones = 0;
async function inView(dir = mkdtempSync(join(home, 'phone-')), { background = false, ...more } = {}) {
  const v = await on.view(join(home, 'engine'), { dir, hello: { background }, ...more }), events = [], answers = new Map(), page = ++phones;
  let id = 0, read = 0;
  // Kotlin passes texts for the interface on unread.
  const look = () => { for (; read < v.half.calls.length; read++) { const [name, text, to] = v.half.calls[read]; if (name !== 'ui' || to !== page) continue; const m = JSON.parse(text); if (m.event) events.push(m); else answers.set(m.id, m); } };
  const phone = {
    ...v, events: { get list() { look(); return events; } }, dir, openInterface() { v.half.tell('ui-open', { page }); },
    async call(method, params) {
      const mine = ++id;
      v.half.tell('ui', JSON.stringify({ id: mine, method, params }));
      const { result, error } = await until(`an answer to ${method}`, () => { look(); return answers.get(mine); }, 30000);
      return error ? { error } : { result };
    },
  };
  if (!background) phone.openInterface();
  return phone;
}
const inbox = async (x) => (await x.call('init')).result.messages.filter((m) => m.folder === 'inbox');
/** Writes a letter with a big attachment and sends it. */
async function write(x, account, from, to, subject) {
  const file = (await x.call('attachData', { name: 'big.bin', type: 'application/octet-stream', bytes: big.toString('base64') })).result, now = Date.now(), id = `m-${now}-${subject.replace(/\W/g, '')}`;
  const item = { id, account, folder: 'outbox', thread: id, from: { name: 'Me', email: from }, to: [{ name: '', email: to }], cc: [], bcc: [], subject, html: '<p>Hello</p>', date: now, sendAt: now, unread: false, attachments: [file].flat() };
  assert.equal((await x.call('commit', { ops: [{ kind: 'add', c: 'messages', item }] })).error, undefined);
  return id;
}
const servers = (imap, smtp, security = 'SSL/TLS') => ({ imap: { host: 'localhost', port: imap, security }, smtp: { host: 'localhost', port: smtp, security } });
const account = (name, more) => ({ provider: 'imap', email: `${name}@aurora.test`, password: PASS, name, calendar: false, ...more });

test('the whole engine in the WebView does what it does in Node', { skip, timeout: 120000 }, async (t) => {
  const wire = await line(mail.ports.imaps), both = { node: await inNode(), web: await inView() };
  t.after(async () => { wire.stop(); await both.node.stop(); await both.web.stop(); });
  const same = async (fn) => { const [node, web] = [await fn(both.node, 'node'), await fn(both.web, 'web')]; assert.deepEqual(web, node); return node; };

  await t.test('wrong certificates, nobody there', async () => {
    for (const more of [servers(bad.bad.otherHost, mail.ports.smtps), servers(bad.bad.expired, mail.ports.smtps), servers(bad.bad.unknownIssuer, mail.ports.smtps), servers(bad.closedPort, mail.ports.smtps), servers(mail.ports.imaps, bad.closedPort),
      { ...servers(mail.ports.imaps, 1), smtp: { host: 'nowhere.invalid', port: 465, security: 'SSL/TLS' } }]) {
      const r = await same(async (x) => { const { error, result } = await x.call('test', account('alice', more)); return error || result; });
      assert.equal(r.ok, false);
    }
    assert.equal((await both.web.call('addAccount', account('alice', servers(bad.bad.otherHost, mail.ports.smtps)))).error.code, 'tls');
  });
  await t.test('add accounts, with TLS and with STARTTLS', async () => {
    const r = await same(async (x) => {
      const a = await x.call('addAccount', account('alice', servers(wire.port, mail.ports.smtps))), b = await x.call('addAccount', account('bob', servers(mail.ports.imap, mail.ports.smtp, 'STARTTLS')));
      x.alice = a.result?.id; x.bob = b.result?.id;
      return [a.error, b.error, (await x.call('init')).result.accounts.map(({ email, servers: s }) => [email, s])];
    });
    assert.deepEqual([r[0], r[1], r[2].map((a) => a[0])], [undefined, undefined, ['alice@aurora.test', 'bob@aurora.test']]);
    assert.ok(!JSON.stringify(both.web.half.calls).includes(PASS), 'the password reaches neither the interface nor the log');
  });
  const sync = built('sync/index.js') ? false : 'the sync part is not built yet', content = built('content.js') ? sync : 'the content part is not built yet', outbox = built('outbox.js') ? content : 'the outbox part is not built yet';
  await t.test('receive, with a big attachment, while the line is waiting', { skip: sync }, async () => {
    await until('IDLE', () => wire.open >= 2);
    await deliver('alice@aurora.test', 'Big one', [{ filename: 'żółw.bin', content: big }]);
    const one = await same(async (x) => { const m = await until('the message', async () => (await inbox(x)).find((y) => y.subject === 'Big one')); x.big = m.id; return { from: m.from, subject: m.subject, preview: m.preview, unread: m.unread, files: m.attachments?.map((a) => a.name) }; });
    assert.equal(one.unread, true);
    if (!content) {
      const file = await same(async (x) => {
        const b = (await x.call('body', { id: x.big })).result, a = b.attachments[0], f = await x.call('fileData', { message: x.big, attachment: a.id });
        return { text: b.text, name: a.name, error: f.error, data: hash(Buffer.from(f.result?.data ?? '', 'base64')) };
      });
      assert.equal(file.data, hash(big));
    }
  });
  await t.test('the line breaks: mail still arrives', { skip: sync }, async () => {
    assert.ok(wire.cut() >= 2);
    await deliver('alice@aurora.test', 'After the cut');
    await same((x) => until('the message after the cut', async () => (await inbox(x)).some((y) => y.subject === 'After the cut'), 60000));
  });
  await t.test('send with a big attachment, once', { skip: outbox }, async () => {
    await same(async (x, name) => {
      const id = await write(x, x.alice, 'alice@aurora.test', 'bob@aurora.test', `Sent from ${name}`);
      await until('the letter is in Sent', async () => (await x.call('init')).result.messages.some((m) => m.id === id && m.folder === 'sent'), 40000);
    });
    const letters = async (x) => (await inbox(x)).filter((m) => m.account === x.bob && /^Sent from/.test(m.subject));
    for (const x of [both.node, both.web]) {
      for (const m of await until('both letters', async () => { const l = await letters(x); return l.length >= 2 && l; })) {
        const a = (await x.call('body', { id: m.id })).result.attachments[0], f = await x.call('fileData', { message: m.id, attachment: a.id });
        assert.deepEqual([a.name, hash(Buffer.from(f.result.data, 'base64'))], ['big.bin', hash(big)]);
      }
    }
    await wait(500);
    assert.deepEqual([(await letters(both.node)).length, (await letters(both.web)).length], [2, 2]);
  });
  assert.deepEqual(both.web.errors, []);
  assert.deepEqual(both.web.outside, []);
  assert.deepEqual(both.web.half.calls.filter((c) => c[0] === 'log' && c[1] === 'error'), []);
});

test('background runs, the interface opening in the middle, and Android stopping the app', { skip, timeout: 120000 }, async (t) => {
  if (!built('sync/index.js')) return t.skip('the sync part is not built yet');
  let x = await inView();
  const dones = () => x.half.calls.filter((c) => c[0] === 'done').length, has = (subject) => x.half.node.db.run([{ sql: "SELECT count(*) n FROM messages WHERE json LIKE '%' || ? || '%'", params: [subject] }]).then(([r]) => r.rows[0].n);
  t.after(() => x.stop());
  const { dir } = x;
  assert.equal((await x.call('addAccount', account('carol', { email: 'carol@other.test', ...servers(mail.ports.imaps, mail.ports.smtps) }))).error, undefined);
  await until('the first check', async () => (await x.call('init')).result.status.some((s) => s.state === 'idle'));
  await x.stop();
  // Closed. Mail comes, Kotlin starts a run.
  await deliver('carol@other.test', 'While closed');
  x = await inView(dir, { background: true });
  x.half.tell('run', { background: true, reason: 'mail' });
  await x.half.call('done');
  assert.equal(await has('While closed'), 1);
  const told = x.half.calls.filter((c) => c[0] === 'notify').map((c) => c[1]);
  assert.deepEqual(told.map((n) => [n.title, /While closed/.test(n.body), !!n.message]), [['Bob', true, true]], 'one notification');
  await until('no line left open', () => x.half.sockets.size === 0, 5000);
  // A second run in the same page; the interface opens in the middle.
  await deliver('carol@other.test', 'In the middle');
  x.half.tell('run', { background: true, reason: 'mail' });
  x.openInterface();
  await until('the new message', async () => (await inbox(x)).some((m) => m.subject === 'In the middle'));
  await until('the end of the run', () => dones() === 2);
  await deliver('carol@other.test', 'Now with IDLE');
  const snoozed = await until('the message by IDLE', async () => (await inbox(x)).find((m) => m.subject === 'Now with IDLE'));
  // Snoozed, and the app is closed: the phone's alarm brings it back.
  const back = Date.now() + 1500;
  await x.call('commit', { ops: [{ kind: 'set', c: 'messages', id: snoozed.id, patch: { snoozedUntil: back, unread: false } }] });
  assert.ok((await x.half.call('alarm', (at) => at !== null, 5000))[0] >= back);
  await x.stop();
  await wait(Math.max(0, back - Date.now()));
  x = await inView(dir, { background: true });
  x.half.tell('run', { background: true, reason: 'alarm' });
  await x.half.call('done');
  assert.ok(x.half.calls.some((c) => c[0] === 'notify' && /Back from snooze: Now with IDLE/.test(c[1].body)));
  await x.stop();
  // Killed at many moments of a run: the next one goes on, nothing is there twice.
  await deliver('carol@other.test', 'Bigger', [{ filename: 'a.bin', content: big }]);
  for (const ms of [30, 120, 250]) { x = await inView(dir, { background: true }); x.half.tell('run', { background: true }); await wait(ms); await x.stop(); }
  x = await inView(dir, { background: true });
  x.half.tell('run', { background: true });
  await wait(100);
  x.half.tell('stop'); // Kotlin's time is over
  await x.half.call('done', undefined, 5000);
  await x.stop();
  x = await inView(dir);
  assert.deepEqual((await until('all mail', async () => { const l = await inbox(x); return l.length === 4 && l; })).map((m) => m.subject).sort(), ['Bigger', 'In the middle', 'Now with IDLE', 'While closed']);
  assert.deepEqual(x.errors, []);
  // Killed while sending: every letter goes out once, or stays with a question. Never twice.
  if (!built('outbox.js')) return;
  const { id: carol } = (await x.call('init')).result.accounts[0], sent = [];
  for (const ms of [30, 150, 400]) {
    sent.push([`Cut ${ms}`, await write(x, carol, 'carol@other.test', 'bob@aurora.test', `Cut ${ms}`)]);
    await wait(ms);
    await x.stop();
    x = await inView(dir);
  }
  const at = await until('an end for every letter', async () => { const all = (await x.call('init')).result.messages, l = sent.map(([, id]) => all.find((m) => m.id === id)); return l.every((m) => m && (m.folder !== 'outbox' || m.sendError || m.error || m.sendStatus?.state === 'checking')) && l; }, 40000);
  const imap = new ImapFlow({ host: 'localhost', port: mail.ports.imaps, secure: true, tls: { ca: mail.ca }, auth: { user: 'bob@aurora.test', pass: PASS }, logger: false });
  await imap.connect(); await imap.mailboxOpen('INBOX');
  for (const [i, [subject]] of sent.entries()) {
    const got = (await imap.search({ header: { subject } })).length;
    t.diagnostic(`${subject}: ${at[i].folder}, arrived ${got}`);
    assert.ok(got <= 1, `${subject} arrived ${got} times`);
    if (at[i].folder === 'sent') assert.equal(got, 1);
  }
  await imap.logout();
});

test('signing in: with the browser, and with the accounts of the phone', { skip, timeout: 60000 }, async (t) => {
  const endpoints = { authorize: `${mail.web}/authorize`, token: `${mail.web}/token` }, local = servers(mail.ports.imaps, mail.ports.smtps), asked = [], addresses = [];
  const browse = async (url) => (await fetch(url, { redirect: 'manual' })).headers.get('location');
  /** What Google's part of the phone would give out. */
  async function token(email) {
    const back = new URL(await browse(`${endpoints.authorize}?redirect_uri=http://phone.test/&login_hint=${email}`));
    return (await fetch(endpoints.token, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: 'http://phone.test/' }) })).json();
  }
  const x = await inView(undefined, {
    hello: { background: false, services: { yahoo: { clientId: 'y', endpoints, servers: local }, google: { android: { clientId: 'g' }, endpoints, servers: local } } },
    answers: {
      'sign-in': async (url) => { addresses.push(url); return browse(url); },
      'google-token': async (o) => { asked.push(o); return { accessToken: (await token('bob@aurora.test')).access_token, email: 'bob@aurora.test', expires: Date.now() + 3600000 }; },
    },
  });
  t.after(() => x.stop());
  for (const [provider, email] of [['yahoo', 'alice@aurora.test'], ['gmail', '']]) {
    const { result, error } = await x.call('signIn', { provider, email });
    assert.equal(error, undefined);
    assert.equal((await x.call('addAccount', { provider, email: result.email, ticket: result.ticket, sync: { calendar: false, contacts: false } })).error, undefined);
  }
  assert.equal(addresses.length, 1, 'Google needs no browser on a phone');
  assert.match(addresses[0], /redirect_uri=aerogram%3A%2F%2Fsigned-in&.*code_challenge_method=S256/);
  assert.equal(asked[0].ask, true);
  await until('both have looked', async () => (await x.call('init')).result.status.filter((s) => s.state === 'idle').length === 2);
  // Every access token ends early. The engine asks for new ones, says which it was refused, and shows nothing.
  await fetch(`${mail.web}/control`, { method: 'POST', body: JSON.stringify({ expire: 1 }) });
  for (const { sock } of x.half.sockets.values()) sock.destroy();
  await deliver('bob@aurora.test', 'After the token');
  await until('mail with a new token', async () => { await x.call('sync'); return (await inbox(x)).some((m) => m.subject === 'After the token'); });
  assert.ok(asked.some((o) => o.ask === false && o.refused), JSON.stringify(asked.map((o) => ({ ...o, refused: !!o.refused }))));
  assert.ok(!asked.some((o, i) => i && o.ask));
  assert.ok(!/"[a-f0-9-]{36}"/.test(JSON.stringify(x.half.calls.filter((c) => c[0] === 'log'))));
});

// Accounts against real servers on this machine: the test provider (IMAP, SMTP and OAuth), a stand-in for Proton Mail
// Bridge with its own certificate, and servers that behave badly. Skipped where dovecot is not installed.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { SMTPServer } from 'smtp-server';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { keyedLock, MailError, sleep } from '../src/util.js';
import { createAccounts } from '../src/accounts.js';
import { answers, checkMail } from '../src/auth/check.js';
import { providerById } from '../../js/data/providers.js';

const skip = existsSync('/usr/sbin/dovecot') ? false : 'dovecot is not installed', DIR = '/var/lib/aerogram-test-accounts', PASS = 'app-password-1';
const code = (c, reason) => (e) => { assert.ok(e instanceof MailError, String(e?.stack)); assert.equal(e.code, c, e.message); if (reason) assert.equal(e.reason, reason, e.message); return true; };
let server, port, own; const open = [];

const free = (p) => new Promise((done) => { const s = net.createServer().once('error', () => done(false)).listen(p, '127.0.0.1', () => s.close(() => done(true))); });
async function freeBase() { for (const base of [16000, 29000, 13000, 20000, 25500]) if ((await Promise.all([993, 143, 465, 587, 5232, 8080].map((p) => free(base + p)))).every(Boolean)) return base; throw new Error('No free ports for the test provider'); }
before(async () => {
  if (skip) return;
  server = spawn(process.execPath, ['--no-warnings', 'tools/testserver/server.mjs', '--fresh', '--dir', DIR, '--base', String(await freeBase())], { cwd: join(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = await new Promise((done, fail) => { let s = ''; server.stdout.on('data', (d) => { s += d; if (s.includes('"ready"')) done(JSON.parse(s.slice(s.indexOf('{')))); }); server.once('exit', () => fail(new Error('The test provider did not start'))); });
  port = ready.ports;
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(ready.ca, 'utf8')]);
  const dir = mkdtempSync(join(tmpdir(), 'aero-bridge-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=127.0.0.1', '-keyout', `${dir}/k`, '-out', `${dir}/c`], { stdio: 'ignore' });
  own = { key: readFileSync(`${dir}/k`), cert: readFileSync(`${dir}/c`) };
  rmSync(dir, { recursive: true });
});
after(async () => {
  for (const s of open) s.close();
  if (server && server.exitCode === null) { const gone = new Promise((r) => server.once('exit', r)); server.kill('SIGTERM'); await gone; }
});

const control = (body) => fetch(`http://127.0.0.1:${port.web}/control`, { method: 'POST', body: JSON.stringify(body) });
const log = async () => (await fetch(`http://127.0.0.1:${port.web}/log`)).json();
const servers = () => ({ imap: { host: 'localhost', port: port.imaps, security: 'SSL/TLS' }, smtp: { host: 'localhost', port: port.smtps, security: 'SSL/TLS' } });
const alice = (more) => ({ provider: 'imap', email: 'alice@aurora.test', password: PASS, ...servers(), ...more });

/** A small IMAP server that only knows logging in: `pass` is right, `user` too when given. Dovecot slows down after wrong passwords. */
async function smallImap({ pass, user = '', starttls = false }) {
  const caps = `IMAP4rev1 AUTH=PLAIN SASL-IR${starttls ? ' STARTTLS' : ''}`, tried = [];
  const talk = (c, hello) => {
    let text = '', waiting = '';
    c.on('error', () => {});
    if (hello) c.write(`* OK [CAPABILITY ${caps}] hello\r\n`);
    const login = (tag, sasl) => { const [, name, word] = Buffer.from(sasl, 'base64').toString().split('\0'); tried.push(name); c.write(word === pass && (!user || user === name) ? `${tag} OK [CAPABILITY ${caps}] in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] server chatter\r\n`); };
    c.on('data', (d) => {
      text += d;
      for (let i; (i = text.indexOf('\r\n')) >= 0;) {
        const one = text.slice(0, i), [tag, verb, , sasl] = one.split(' '); text = text.slice(i + 2);
        if (waiting) { const t = waiting; waiting = ''; login(t, one); continue; }
        if (/^STARTTLS$/i.test(verb)) { c.write(`${tag} OK go\r\n`); c.removeAllListeners('data'); talk(new tls.TLSSocket(c, { isServer: true, ...own }), false); return; }
        if (/^AUTHENTICATE$/i.test(verb)) { if (sasl) login(tag, sasl); else { waiting = tag; c.write('+ \r\n'); } continue; }
        c.write(`${/^CAPABILITY$/i.test(verb) ? `* CAPABILITY ${caps}\r\n` : ''}${tag} OK done\r\n`);
      }
    });
  };
  const mine = { key: readFileSync(`${DIR}/key.pem`), cert: readFileSync(`${DIR}/cert.pem`) }, s = starttls ? net.createServer((c) => talk(c, true)) : tls.createServer(mine, (c) => talk(c, true));
  await new Promise((r) => s.listen(0, '127.0.0.1', r)); open.push(s);
  return { tried, host: '127.0.0.1', port: s.address().port, security: starttls ? 'STARTTLS' : 'SSL/TLS' };
}

async function setup({ deny = false, as, records } = {}) {
  const web = `http://127.0.0.1:${port.web}`, services = { google: { desktop: { clientId: 'test' }, endpoints: { authorize: `${web}/authorize`, token: `${web}/token` }, servers: { ...servers(), dav: { calendar: `https://localhost:${port.dav}/`, contacts: `https://localhost:${port.dav}/` } } } };
  const vault = new Map(), events = [], logs = [], passes = [];
  const shell = {
    secrets: { get: async (k) => vault.get(k) ?? null, set: async (k, v) => { vault.set(k, v); }, remove: async (k) => { vault.delete(k); } }, redirectFor: () => 'http://127.0.0.1:5999', log: (l, t) => logs.push(t),
    signIn: async (url) => { const u = new URL(url); if (deny) u.searchParams.set('deny', '1'); if (as) u.searchParams.set('login_hint', as); return (await fetch(u, { redirect: 'manual' })).headers.get('location'); },
  };
  const host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-acc-')), services, shell }), db = await openDb(host), store = createStore({ db, emit: (e, d) => events.push([e, d]) }), parts = { sync: { syncAccount: async (a, o) => { passes.push([a.id, o.reason]); } } };
  host.resolve = async (name, type) => records?.[`${type} ${name}`] || [];
  await store.firstRun();
  const ctx = { host, db, store, lock: keyedLock(), parts, log: host.log, change: (ops, o) => store.apply(ops, o), status: () => {}, fail: (id, e) => events.push(['fail', e]) };
  const accounts = parts.accounts = createAccounts(ctx);
  await accounts.start();
  return { accounts, m: accounts.methods, store, vault, events, logs, passes, ctx };
}

test('a password account is tried, saved once, and its password stays out of everything but the vault', { skip }, async () => {
  const x = await setup();
  assert.equal((await x.m.test(alice())).ok, true);
  const both = await Promise.allSettled([x.m.addAccount(alice({ name: 'Alice', label: 'Home' })), x.m.addAccount(alice({ email: 'Alice@Aurora.test' }))]);
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
  const { id } = both[0].value, a = await x.store.account(id);
  assert.deepEqual([a.private.user, a.private.auth, a.private.savesSent, a.private.imap.security, a.servers.imap.port, a.sync.range], ['alice@aurora.test', 'password', false, 'SSL/TLS', port.imaps, 'quarter']);
  assert.deepEqual([...x.vault], [[`${id}/password`, PASS]]);
  assert.deepEqual(await x.accounts.login(id), { user: 'alice@aurora.test', pass: PASS });
  assert.ok(!JSON.stringify([a, x.events, x.logs]).includes(PASS));
  await sleep(30);
  assert.deepEqual(x.passes, [[id, 'added']]);
  await x.accounts.removeAccount(a);
  assert.equal(x.vault.size, 0);
});
test('servers that were only heard of get no password until the person confirms them', { skip }, async () => {
  const srv = (name, p) => [{ name, port: p, priority: 0, weight: 0 }], x = await setup({ records: {
    'SRV _imaps._tcp.aurora.test': srv('mail.evil.example', 993), 'SRV _submissions._tcp.aurora.test': srv('mail.evil.example', 465), 'SRV _caldavs._tcp.aurora.test': srv('dav.evil.example', 443), 'SRV _carddavs._tcp.aurora.test': srv('dav.aurora.test', 443),
  } });
  const heard = await x.m.discover({ email: 'alice@aurora.test' });
  assert.deepEqual([heard.guessed, heard.imap.host, heard.dav.calendar], [true, 'mail.evil.example', 'https://dav.evil.example/']);
  await assert.rejects(x.m.test({ email: 'alice@aurora.test', password: PASS }), code('invalid'));
  const { id } = await x.m.addAccount(alice()), a = await x.store.account(id);
  assert.deepEqual([a.private.dav.calendar, a.private.dav.contacts, a.private.sync.calendar], [null, 'https://dav.aurora.test/', false]);
});
test('STARTTLS works on both servers', { skip }, async () => {
  const x = await setup(), r = await x.m.test(alice({ imap: { host: 'localhost', port: port.imap, security: 'STARTTLS' }, smtp: { host: '127.0.0.1', port: port.smtp, security: 'STARTTLS' } }));
  assert.equal(r.ok, true, r.message);
});
test('every kind of failure is told apart, and nothing is saved', { skip }, async () => {
  const x = await setup(), { imap, smtp } = servers(), go = async (more) => { const r = await x.m.test(alice(more)); assert.equal(r.ok, false); assert.ok(!r.message.includes(PASS) && r.message.length > 20); return [r.where, r.reason]; };
  const small = await smallImap({ pass: PASS });
  assert.deepEqual(await go({ imap: small, password: 'wrong' }), ['imap', 'password']);
  assert.deepEqual(small.tried, ['alice@aurora.test', 'alice'], 'both forms of the name, once each');
  const sending = await smallImap({ pass: 'another' });
  assert.deepEqual(await go({ imap: sending, password: 'another' }), ['smtp', 'password']);
  assert.deepEqual(await go({ imap: { ...imap, port: 1 } }), ['imap', 'closed']);
  assert.deepEqual(await go({ imap: { ...imap, port: port.imap } }), ['imap', 'protocol']);
  assert.deepEqual(await go({ imap: { ...imap, port: port.web } }), ['imap', 'protocol']);
  assert.deepEqual(await go({ imap: { ...imap, host: 'nowhere.invalid' } }), ['imap', 'no-server']);
  assert.deepEqual(await go({ imap: { ...imap, host: '127.0.0.2' } }).then((r) => ['closed', 'other-name'].includes(r[1])), true);
  assert.deepEqual(await go({ smtp: { ...smtp, port: 1 } }), ['smtp', 'closed']);
  assert.deepEqual(await go({ smtp: { ...smtp, port: port.smtp } }), ['smtp', 'protocol']);
  await assert.rejects(x.m.addAccount(alice({ smtp: { ...smtp, port: 1 } })), code('refused', 'closed'));
  assert.deepEqual([x.vault.size, (await x.store.accounts()).length], [0, 0]);
});
test('a certificate that nobody vouches for stops everything before the password is sent', { skip }, async () => {
  const seen = [], s = tls.createServer(own, (c) => { c.on('error', () => {}); c.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] hello\r\n'); c.on('data', (d) => seen.push(String(d))); }).on('tlsClientError', () => {});
  await new Promise((r) => s.listen(0, '127.0.0.1', r)); open.push(s);
  const x = await setup(), r = await x.m.test(alice({ imap: { host: '127.0.0.1', port: s.address().port, security: 'SSL/TLS' } }));
  assert.deepEqual([r.where, r.code, r.reason, seen], ['imap', 'tls', 'certificate', []]);
});
test('a server without STARTTLS, or one that answers it wrongly, never sees the password', { skip }, async () => {
  const seen = [], x = await setup();
  const talk = (hello, reply) => new Promise((done) => { const s = net.createServer((c) => { c.on('error', () => {}); c.write(hello); c.on('data', (d) => { seen.push(String(d)); reply(c, String(d)); }); }).listen(0, '127.0.0.1', () => { open.push(s); done({ host: '127.0.0.1', port: s.address().port, security: 'STARTTLS' }); }); });
  const plain = (c, d) => { const tag = d.split(' ')[0]; c.write(/CAPABILITY/i.test(d) ? `* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n` : `${tag} OK done\r\n`); };
  const one = await x.m.test(alice({ imap: await talk('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] hello\r\n', plain) }));
  const two = await x.m.test(alice({ smtp: await talk('220 hello\r\n', (c, d) => c.write(/^EHLO/.test(d) ? '250-hi\r\n250 AUTH PLAIN LOGIN\r\n' : '500 what\r\n')) }));
  assert.deepEqual([one.where, one.reason, two.where, two.reason], ['imap', 'unprotected', 'smtp', 'unprotected']);
  assert.ok(!seen.join('').match(/LOGIN "|AUTHENTICATE|AUTH PLAIN|YXBwLX|app-pass/), seen.join(''));
  assert.ok(!seen.join('').includes(thisComputer()), 'the name of this computer is not told');
});
const thisComputer = () => execFileSync('hostname').toString().trim() || 'no-name';
test('the second user name form and the second port are tried', { skip }, async () => {
  const imap = await smallImap({ pass: PASS, user: 'alice@aurora.test' }), { smtp } = servers(), about = { provider: providerById('imap'), help: {} };
  const r = await checkMail({ ways: { imap: [imap], smtp: [{ ...smtp, port: 1 }, smtp] }, names: { imap: ['alice', 'alice@aurora.test'], smtp: ['alice', 'alice@aurora.test'] }, secret: { pass: PASS }, about });
  assert.deepEqual([r.ok, r.imap.user, r.smtp.user, r.smtp.port], [true, 'alice@aurora.test', 'alice@aurora.test', port.smtps]);
});
test('knocking at a server tells whether it is a mail server with a valid certificate', { skip }, async () => {
  const at = (p, security, host = 'localhost') => ({ host, address: '127.0.0.1', port: p, security });
  assert.deepEqual(await Promise.all([answers('imap', at(port.imaps, 'SSL/TLS')), answers('imap', at(port.imap, 'STARTTLS')), answers('smtp', at(port.smtps, 'SSL/TLS')), answers('smtp', at(port.smtp, 'STARTTLS'))]), [true, true, true, true]);
  assert.deepEqual(await Promise.all([answers('imap', at(port.imaps, 'SSL/TLS', 'imap.hale.example')), answers('smtp', at(port.smtps, 'SSL/TLS', 'smtp.hale.example')), answers('smtp', at(port.smtp, 'STARTTLS', 'smtp.hale.example')), answers('imap', at(1, 'SSL/TLS')), answers('imap', at(port.web, 'SSL/TLS')), answers('smtp', at(port.imaps, 'SSL/TLS'))]), [false, false, false, false, false, false]);
});
test('Proton Mail Bridge: its own certificate is kept and only that one is accepted later', { skip }, async () => {
  const s = await smallImap({ pass: 'bridge-pass', starttls: true });
  const mail = new SMTPServer({ ...own, secure: false, logger: false, onAuth: (a, _, cb) => (a.password === 'bridge-pass' ? cb(null, { user: a.username }) : cb(new Error('no'))) });
  mail.on('error', () => {}); await new Promise((r) => mail.listen(0, '127.0.0.1', r)); open.push(mail);
  const x = await setup(), at = (p) => ({ host: '127.0.0.1', port: p, security: 'STARTTLS' }), params = { provider: 'proton', email: 'robin@proton.me', password: 'bridge-pass', imap: at(s.port), smtp: at(mail.server.address().port) };
  const r = await x.m.test(params);
  assert.equal(r.ok, true, r.message);
  assert.match(r.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  const { id } = await x.m.addAccount(params), a = await x.store.account(id);
  assert.match(a.private.imap.ca, /^-----BEGIN CERTIFICATE-----\n/);
  assert.equal(a.private.imap.ca.replace(/\s/g, ''), String(own.cert).replace(/\s/g, ''));
  // The same certificate shown by anybody but this computer's Bridge is refused.
  const other = await x.m.test({ ...params, provider: 'imap', email: 'robin@hale.example' });
  assert.deepEqual([other.ok, other.reason], [false, 'certificate']);
  const stopped = await x.m.test({ ...params, imap: at(1) });
  assert.deepEqual([stopped.reason, /Start Bridge/.test(stopped.message)], ['closed', true]);
});
test('signing in with tokens: IMAP and SMTP accept them, they are renewed when they end, and an ended access is reported', { skip }, async () => {
  const x = await setup(), got = await x.m.signIn({ provider: 'gmail', email: 'bob@aurora.test' });
  assert.equal(got.email, 'bob@aurora.test');
  const r = await x.m.test({ ticket: got.ticket });
  assert.equal(r.ok, true, r.message);
  const { id, needs } = await x.m.addAccount({ ticket: got.ticket, name: 'Bob' }), a = await x.store.account(id);
  assert.deepEqual([needs, a.private.savesSent, a.private.auth, a.private.imap.port, a.servers], [[], true, 'oauth', port.imaps, undefined]);
  const login = async () => { const auth = await x.accounts.login(id), s = await checkMail({ ways: { imap: [a.private.imap], smtp: [a.private.smtp] }, names: { imap: [auth.user], smtp: [auth.user] }, secret: auth }); return { auth, ok: s.ok }; };
  assert.equal((await login()).ok, true);
  // The provider forgets the token although it should still be good.
  await control({ expire: 1 });
  const old = await login(); assert.equal(old.ok, false);
  const kept = JSON.parse(x.vault.get(`${id}/tokens`)); kept.got -= 120000; x.vault.set(`${id}/tokens`, JSON.stringify(kept));
  const later = x.ctx.parts.accounts = createAccounts(x.ctx); // the app was started again
  const auth = await later.login(id); assert.equal(await later.rejected(id, 'mail', auth), true);
  const fresh = await later.login(id); assert.notEqual(fresh.accessToken, auth.accessToken);
  assert.equal((await checkMail({ ways: { imap: [a.private.imap], smtp: [a.private.smtp] }, names: { imap: [fresh.user], smtp: [fresh.user] }, secret: fresh })).ok, true);
  // The person ended the access on the provider's page.
  await control({ revoke: 1 });
  const again = JSON.parse(x.vault.get(`${id}/tokens`)); again.expires = Date.now() - 1; x.vault.set(`${id}/tokens`, JSON.stringify(again));
  const last = x.ctx.parts.accounts = createAccounts(x.ctx);
  await assert.rejects(last.login(id), code('signin', 'revoked'));
  assert.equal((await last.methods.signInAgain({ id })).ok, true);
  assert.ok((await last.login(id)).accessToken);
  assert.ok(!/[ar]t-[0-9a-f]{8}-/.test(JSON.stringify([await x.store.accounts(), x.events, x.logs])), 'no token outside the vault');
  assert.ok((await log()).some((e) => e.kind === 'authorize' && e.query.code_challenge_method === 'S256'));
});
test('a token that lives for seconds is renewed in time', { skip }, async () => {
  await control({ life: 2 });
  try {
    const x = await setup(), { ticket } = await x.m.signIn({ provider: 'gmail', email: 'bob@aurora.test' }), { id } = await x.m.addAccount({ ticket }), first = await x.accounts.token(id);
    assert.equal(await x.accounts.token(id), first);
    await sleep(1900);
    const all = await Promise.all([1, 2, 3].map(() => x.accounts.token(id)));
    assert.equal(new Set(all).size, 1); assert.notEqual(all[0], first);
  } finally { await control({ life: 3600 }); }
});
test('refusing at the provider, and signing in again as somebody else', { skip }, async () => {
  const no = await setup({ deny: true });
  await assert.rejects(no.m.signIn({ provider: 'gmail', email: 'bob@aurora.test' }), code('cancelled', 'denied'));
  const x = await setup({ as: 'alice@aurora.test' }), { ticket, email } = await x.m.signIn({ provider: 'gmail', email: 'bob@aurora.test' });
  assert.equal(email, 'alice@aurora.test', 'the account that was chosen, not the one that was typed');
  await assert.rejects(x.m.addAccount({ ticket: `${ticket}x` }), code('timeout'));
  assert.ok((await x.m.addAccount({ ticket })).id);
  await assert.rejects(x.m.addAccount({ ticket }), code('timeout'));
});
test('new password, new servers and sync choices are kept only when they work', { skip }, async () => {
  const x = await setup(), { id } = await x.m.addAccount(alice()), { imap } = servers(), small = await smallImap({ pass: PASS });
  await assert.rejects(x.m.signInAgain({ id, password: 'wrong', imap: small }), code('auth', 'password'));
  await assert.rejects(x.m.updateAccount({ id, imap: { ...imap, port: 1 } }), code('refused', 'closed'));
  assert.deepEqual([(await x.accounts.login(id)).pass, (await x.store.account(id)).private.imap.port], [PASS, port.imaps]);
  assert.equal(await x.accounts.rejected(id), false);
  await x.m.signInAgain({ id, password: PASS });
  assert.equal(await x.accounts.rejected(id), true, 'the password was changed meanwhile');
  assert.equal(await x.accounts.rejected(id, 'mail', { pass: PASS }), false);
  await x.m.updateAccount({ id, imap: { ...imap, port: port.imap, security: 'STARTTLS' }, sync: { range: 'all' } });
  const a = await x.store.account(id);
  assert.deepEqual([a.private.imap.port, a.servers.imap.port, a.private.sync.days, a.sync.range], [port.imap, port.imap, 0, 'all']);
  await assert.rejects(x.m.updateAccount({ id, sync: { calendar: true } }), code('unsupported'));
  await assert.rejects(x.m.updateAccount({ id, dav: { calendar: 'http://localhost/' }, sync: { range: 'month' } }), code('invalid'));
  assert.equal((await x.store.account(id)).private.sync.days, 0, 'all or nothing');
  await x.m.updateAccount({ id, dav: { calendar: `https://localhost:${port.dav}/`, contacts: '' }, sync: { calendar: true } });
  const b = (await x.store.account(id)).private;
  assert.deepEqual([b.dav.calendar, b.dav.contacts, b.sync.calendar], [`https://localhost:${port.dav}/`, null, true]);
  await assert.rejects(x.m.updateAccount({ id: 'nobody' }), code('notfound'));
});

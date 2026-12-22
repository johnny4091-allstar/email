// Signing in while Android stops the app: a first app in a process of its own is killed while the browser is open,
// a second one gets the address. With the local provider of tools/testserver. Skipped where dovecot is not installed.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { checkMail } from '../src/auth/check.js';
import { runEngine } from '../host/webview-page.js';
import { kotlin } from './webview-kotlin.mjs';

/** The app: everything it may remember is in `dir`. */
async function app({ dir, services, signIn }) {
  const file = join(dir, 'secrets.json'), vault = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}), write = (v) => writeFileSync(file, JSON.stringify(v)), logs = [], events = [];
  const secrets = { get: async (k) => vault()[k] ?? null, set: async (k, v) => write({ ...vault(), [k]: v }), remove: async (k) => { const { [k]: _, ...rest } = vault(); write(rest); } };
  const engine = await createEngine(nodeHost({ dir, services, platform: 'android', shell: { secrets, signIn, redirectFor: (p) => `app.aerogram.mail:/oauth/${p}`, log: (level, text) => logs.push(text) } }));
  engine.on((event, data) => events.push([event, data]));
  return { engine, call: (...a) => engine.call(...a), vault, logs, events };
}
if (process.argv[2] === 'first') {
  const { dir, services, method, params } = JSON.parse(process.argv[3]);
  const first = await app({ dir, services, signIn: (url) => { process.stdout.write(`${url}\n`); return new Promise(() => {}); } });
  first.call(method, params);
} else tests();

function tests() {
  const skip = existsSync('/usr/sbin/dovecot') ? false : 'dovecot is not installed', DIR = '/var/lib/aerogram-signin';
  let server, port, services;
  const free = (p) => new Promise((done) => { const s = net.createServer().once('error', () => done(false)).listen(p, '127.0.0.1', () => s.close(() => done(true))); });
  async function freeBase() { for (const base of [12000, 12100, 12200]) if ((await Promise.all([993, 143, 465, 587, 5232, 8080].map((p) => free(base + p)))).every(Boolean)) return base; throw new Error('No free ports for the test provider'); }
  before(async () => {
    if (skip) return;
    server = spawn(process.execPath, ['--no-warnings', 'tools/testserver/server.mjs', '--fresh', '--dir', DIR, '--base', String(await freeBase())], { cwd: join(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'ignore'] });
    const ready = await new Promise((done, fail) => { let s = ''; server.stdout.on('data', (d) => { s += d; if (s.includes('"ready"')) done(JSON.parse(s.slice(s.indexOf('{')))); }); server.once('exit', () => fail(new Error('The test provider did not start'))); });
    port = ready.ports;
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(ready.ca, 'utf8')]);
    const web = `http://127.0.0.1:${port.web}`;
    services = { yahoo: { clientId: 'test', endpoints: { authorize: `${web}/authorize`, token: `${web}/token` }, servers: { imap: { host: 'localhost', port: port.imaps, security: 'SSL/TLS' }, smtp: { host: 'localhost', port: port.smtps, security: 'SSL/TLS' }, dav: {} } } };
  });
  after(async () => { if (server && server.exitCode === null) { const gone = new Promise((r) => server.once('exit', r)); server.kill('SIGTERM'); await gone; } });

  /** Start the app, let it open the browser, and kill it. -> the address the browser comes back with */
  async function killed(dir, method, params, change = (u) => u) {
    const kid = spawn(process.execPath, ['--no-warnings', import.meta.filename, 'first', JSON.stringify({ dir, services, method, params })], { stdio: ['ignore', 'pipe', 'inherit'] });
    const url = await new Promise((done, fail) => { let s = ''; kid.stdout.on('data', (d) => { s += d; if (s.includes('\n')) done(s.trim()); }); kid.once('exit', () => fail(new Error('The first app ended by itself'))); });
    const gone = new Promise((r) => { kid.removeAllListeners('exit').once('exit', (_, signal) => r(signal)); }); kid.kill('SIGKILL');
    assert.equal(await gone, 'SIGKILL');
    return (await fetch(change(new URL(url)), { redirect: 'manual' })).headers.get('location');
  }
  const works = async (x, id) => { const p = (await x.engine.ctx.store.account(id)).private, auth = await x.engine.ctx.parts.accounts.login(id); return (await checkMail({ ways: { imap: [p.imap], smtp: [p.smtp] }, names: { imap: [auth.user], smtp: [auth.user] }, secret: auth })).ok; };
  const exchanges = async () => (await (await fetch(`http://127.0.0.1:${port.web}/log`)).json()).filter((e) => e.kind === 'token' && e.form.grant_type === 'authorization_code').length;

  test('adding an account, and signing in again, go on in an app that was killed meanwhile', { skip, timeout: 40000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aero-signin-')), url = await killed(dir, 'signIn', { provider: 'yahoo', email: 'alice@aurora.test' });
    assert.match(url, /^app\.aerogram\.mail:\/oauth\/yahoo\?/);
    const x = await app({ dir, services });
    await x.engine.start();
    const forged = await x.call('signedIn', { url: url.replace(/state=[^&]+/, 'state=forged') });
    assert.deepEqual([forged.error.code, forged.error.reason, await exchanges()], ['refused', 'state', 0]);
    const { result } = await x.call('signedIn', { url });
    assert.deepEqual(result, { for: 'add', provider: 'yahoo', ticket: result.ticket, email: 'alice@aurora.test', name: 'alice' });
    assert.deepEqual(x.events.filter((e) => e[0] === 'signedIn').map((e) => e[1].error?.code || e[1]), ['refused', result]);
    assert.deepEqual((await x.call('signedIn', {})).result, result);
    assert.equal((await x.call('signedIn', { url })).error.code, 'refused', 'used once');
    assert.equal(await exchanges(), 1);
    const added = await x.call('addAccount', { provider: 'yahoo', email: result.email, ticket: result.ticket, sync: { calendar: false, contacts: false } }), { id } = added.result;
    assert.equal(await works(x, id), true);
    await x.engine.stop();

    const again = await killed(dir, 'signInAgain', { id }), y = await app({ dir, services }), old = y.vault()[`${id}/tokens`];
    assert.deepEqual((await y.call('signedIn', { url: again })).result, { for: 'again', id, ok: true, needs: [] });
    assert.notEqual(y.vault()[`${id}/tokens`], old);
    assert.deepEqual([await works(y, id), Object.keys(y.vault())], [true, [`${id}/tokens`]]);
    await y.engine.stop();
    const seen = JSON.stringify([result, x.events, x.logs, y.events, y.logs, (await y.call('init')).result]);
    assert.ok(!/[ar]t-[0-9a-f]{8}-/.test(seen) && !seen.includes(new URL(url).searchParams.get('code')) && !seen.includes(new URL(again).searchParams.get('state')), 'no token, code or state for the interface and the log');
  });
  test('refusing at the provider is told by the next start, and nothing stays behind', { skip, timeout: 20000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aero-signin-')), url = await killed(dir, 'signIn', { provider: 'yahoo', email: 'alice@aurora.test' }, (u) => { u.searchParams.set('deny', '1'); return u; }), x = await app({ dir, services });
    assert.equal(Object.keys(x.vault()).length, 1);
    assert.deepEqual([(await x.call('signedIn', { url })).error.reason, (await x.call('signedIn')).result.error.code, x.vault()], ['denied', 'cancelled', {}]);
    await x.engine.stop();
  });

  /** One life of the Android app: the engine's page and Kotlin's half (docs/ANDROID-BRIDGE.md), each message a task of its own. */
  function phone(dir, answers = {}) {
    const link = { onmessage: null, postMessage: (m) => setImmediate(() => half.receive(m)) }, half = kotlin({ dir, answers, hello: { services }, post: (data) => setImmediate(() => link.onmessage?.({ data })) });
    const ask = (id, method, params) => half.tell('ui', JSON.stringify({ id, method, params })), said = (fits) => half.call('ui', (text) => fits(JSON.parse(text)), 8000).then(([text]) => JSON.parse(text));
    const running = runEngine({ link, createEngine });
    /** Android ends the process. In this one the engine still has a clock to stop; nothing it says is heard any more. */
    const kill = async () => { half.kill(); (await running).engine.ctx.parts.accounts.stop(); };
    return { half, ask, said, kill };
  }
  test('the same over the bridge of the Android app, where the interface is there before the answer or after it', { skip, timeout: 40000 }, async () => {
    for (const early of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'aero-signin-')), one = phone(dir, { 'sign-in': (url) => { opened(url); return new Promise(() => {}); } });
      let opened; const page = new Promise((r) => { opened = r; });
      one.half.tell('ui-open', { page: 1 }); one.ask(1, 'signIn', { provider: 'yahoo', email: 'bob@aurora.test' });
      const url = (await fetch(await page, { redirect: 'manual' })).headers.get('location');
      await one.kill();
      const two = phone(dir);
      if (early) two.half.tell('ui-open', { page: 1 });
      two.half.tell('signed-in', { url });
      let got;
      if (early) got = (await two.said((m) => m.event === 'signedIn')).data;
      else { while (Object.keys(two.half.secrets).length) await new Promise((r) => { setTimeout(r, 5); }); two.half.tell('ui-open', { page: 1 }); await new Promise((r) => { setTimeout(r, 200); }); }
      two.ask(1, 'signedIn', {});
      const { result } = await two.said((m) => m.id === 1);
      assert.deepEqual({ ...result, ticket: 0 }, { for: 'add', provider: 'yahoo', ticket: 0, email: 'bob@aurora.test', name: 'bob' });
      if (early) assert.deepEqual(result, got);
      const all = JSON.stringify([one.half.calls, two.half.calls]);
      assert.ok(!/[ar]t-[0-9a-f]{8}-/.test(all) && !all.includes(new URL(url).searchParams.get('code')));
      two.half.tell('stop'); await two.half.call('done'); await two.kill();
    }
  });
}

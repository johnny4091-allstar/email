// The Android host and its bridge, against Kotlin's half played by Node (webview-kotlin.mjs), without a browser.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBridge, webviewHost, toBase64, fromBase64 } from '../host/webview.js';
import { wakeTimes } from '../host/wake.js';
import { runEngine } from '../host/webview-page.js';
import { useNet } from '../host/shims/socket.js';
import { connect } from '../host/shims/net.js';
import * as nodeNet from '../host/shims/net.js';
import { openDb } from '../src/db.js';
import { forPhone } from '../host/webview-build.mjs';
import { kotlin } from './webview-kotlin.mjs';

const dirs = [], closers = [];
after(() => { closers.forEach((fn) => fn()); dirs.forEach((d) => rmSync(d, { recursive: true, force: true })); });
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'aerogram-webview-')); dirs.push(d); return d; };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (fn, limit = 4000) => { for (const end = Date.now() + limit; !(await fn());) { if (Date.now() > end) throw new Error(`Waited too long for ${fn}`); await wait(5); } };

/** Both halves in one process. Every message is a task of its own, as in a WebView. */
function pair(options = {}) {
  const dir = options.dir || folder(), said = [];
  const link = { onmessage: null, postMessage(m) { said.push(m); const copy = typeof m === 'string' ? m : Buffer.from(m.slice(0)); setImmediate(() => half.receive(copy)); } };
  const half = kotlin({ dir, ...options, post: (m) => setImmediate(() => link.onmessage?.({ data: typeof m === 'string' ? m : new Uint8Array(m).buffer })) });
  let killed = false;
  const kill = () => { if (killed) return; killed = true; link.onmessage = null; half.kill(); };
  closers.push(kill);
  return { dir, link, half, said, kill };
}
function hostOf(options) { const p = pair(options), bridge = openBridge(p.link); return { ...p, bridge, host: webviewHost(bridge, { version: '1', online: true }, {}) }; }
const server = (onSocket) => new Promise((resolve) => { const s = net.createServer({ allowHalfOpen: true }, (c) => { c.on('error', () => {}); onSocket(c); }).listen(0, '127.0.0.1', () => { closers.push(() => s.close()); resolve(s.address().port); }); });

test('bytes survive the way through JSON', () => {
  const all = Uint8Array.from({ length: 100001 }, (_, i) => i * 7);
  assert.deepEqual(fromBase64(toBase64(all)), all);
  assert.equal(toBase64(new Uint8Array()), '');
  assert.equal(fromBase64('').length, 0);
});

test('the database gives back what it got, and refuses what SQLite would refuse', async () => {
  const { host } = hostOf();
  await host.db.run([{ sql: 'CREATE TABLE t (a, b, c, d)', params: [] }]);
  const bytes = Uint8Array.from([0, 255, 128]);
  const [r] = await host.db.run([{ sql: 'INSERT INTO t VALUES (?, ?, ?, ?)', params: ['ż🌌', 1766400000000, null, bytes] }]);
  assert.equal(r.changes, 1);
  const [{ rows }] = await host.db.run([{ sql: 'SELECT * FROM t', params: [] }]);
  assert.deepEqual(rows, [{ a: 'ż🌌', b: 1766400000000, c: null, d: bytes }]);
  await assert.rejects(host.db.run([{ sql: 'INSERT INTO t (a) VALUES (?)', params: [true] }]), TypeError);
  await assert.rejects(host.db.run([{ sql: 'INSERT INTO t (a) VALUES (1)', params: [] }, { sql: 'INSERT INTO missing VALUES (1)', params: [] }]), /no such table/);
  assert.equal((await host.db.run([{ sql: 'SELECT count(*) n FROM t', params: [] }]))[0].rows[0].n, 1, 'one call is one transaction');
});

test('files of any size, written whole or not at all', async () => {
  const { host, half, dir } = hostOf();
  for (const size of [0, 10, 65536, 65537, 5_000_000]) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => i * 31 + (i >> 8));
    await host.files.write(`f-${size}`, bytes);
    assert.deepEqual(readFileSync(join(dir, 'files', `f-${size}`)).equals(Buffer.from(bytes)), true);
    assert.deepEqual(Buffer.from(await host.files.read(`f-${size}`)).equals(Buffer.from(bytes)), true, `${size}`);
  }
  assert.ok(half.count.mostWaiting <= 1024 * 1024, 'Kotlin never had more than 1 MB waiting in the page');
  await assert.rejects(host.files.read('missing'), { code: 'ENOENT' });
  await assert.rejects(host.files.write('../up', new Uint8Array(100)));
  await host.files.remove('f-10');
  await assert.rejects(host.files.read('f-10'), { code: 'ENOENT' });
});

test('a full disk ends the writing with an error, and leaves nothing behind', async () => {
  const { host, dir } = hostOf({ answers: { fullDisk: true } });
  await assert.rejects(host.files.write('big', new Uint8Array(3_000_000)), { code: 'quota' });
  assert.deepEqual(readdirSync(join(dir, 'files')), []);
});

test('web requests: redirects, methods, secrets and limits', async () => {
  const seen = [];
  const other = http.createServer((q, s) => { seen.push(['other', q.method, q.headers.authorization]); s.end('there'); });
  await new Promise((r) => { other.listen(0, '127.0.0.1', r); });
  const web = http.createServer((q, s) => {
    let body = '';
    q.on('data', (d) => { body += d; }); q.on('end', () => {
      seen.push([q.url, q.method, body, q.headers.authorization, q.headers['content-type']]);
      if (q.url === '/dav') { s.writeHead(301, { location: '/dav/' }); return s.end(); }
      if (q.url === '/form') { s.writeHead(302, { location: '/after' }); return s.end(); }
      if (q.url === '/away') { s.writeHead(307, { location: `http://127.0.0.1:${other.address().port}/` }); return s.end(); }
      if (q.url === '/plain') { s.writeHead(302, { location: 'http://example.test/' }); return s.end(); }
      if (q.url === '/loop') { s.writeHead(302, { location: '/loop' }); return s.end(); }
      if (q.url === '/slow') return;
      if (q.url === '/big') { return s.end(Buffer.alloc(3_000_000, 7)); }
      s.writeHead(207, { 'X-Thing': 'Yes' }); s.end('ok');
    });
  });
  await new Promise((r) => { web.listen(0, '127.0.0.1', r); });
  closers.push(() => { web.closeAllConnections(); web.close(); other.close(); });
  const at = `http://127.0.0.1:${web.address().port}`, { host, half } = hostOf();
  const r = await host.http(`${at}/dav`, { method: 'PROPFIND', body: '<x/>', headers: { Authorization: 'Basic x', 'Content-Type': 'application/xml' } });
  assert.deepEqual([r.status, r.headers['x-thing'], new TextDecoder().decode(r.body)], [207, 'Yes', 'ok']);
  assert.deepEqual(seen.splice(0), [['/dav', 'PROPFIND', '<x/>', 'Basic x', 'application/xml'], ['/dav/', 'PROPFIND', '<x/>', 'Basic x', 'application/xml']]);
  await host.http(`${at}/form`, { method: 'POST', body: 'a=1' });
  assert.deepEqual(seen.splice(0).map((x) => x.slice(0, 3)), [['/form', 'POST', 'a=1'], ['/after', 'GET', '']]);
  await host.http(`${at}/away`, { headers: { Authorization: 'secret' } });
  assert.deepEqual(seen.splice(0).at(-1), ['other', 'GET', undefined], 'the token stays with the first host');
  assert.equal((await host.http(`${at}/dav`, { redirect: 'manual' })).status, 301);
  const big = await host.http(`${at}/big`);
  assert.ok(big.body.length === 3_000_000 && big.body.every((b) => b === 7));
  assert.ok(half.count.mostWaiting > 0 && half.count.mostWaiting <= 1024 * 1024, 'a big answer comes in pieces');
  await assert.rejects(host.http(`${at}/plain`), { code: 'refused' });
  await assert.rejects(host.http('http://example.test/'), { code: 'refused' });
  await assert.rejects(host.http(`${at}/loop`), { code: 'offline' });
  await assert.rejects(host.http(`${at}/dav`, { redirect: 'error' }), { code: 'offline' });
  await assert.rejects(host.http(`${at}/slow`, { timeout: 100 }), { code: 'timeout' });
  await assert.rejects(host.http('http://127.0.0.1:1/'), { code: 'offline' });
});

test('a slow line holds the writer back, and a slow reader holds the server back', async () => {
  let peer;
  const port = await server((c) => { peer = c; c.pause(); }), { half, host } = hostOf();
  useNet(host.net);
  const s = connect({ port, host: '127.0.0.1' });
  await new Promise((r) => { s.once('connect', r); });
  let done = false;
  s.write(Buffer.alloc(40_000_000), () => { done = true; });
  await wait(300);
  assert.equal(done, false);
  assert.ok(half.count.mostOnTheWay <= 1024 * 1024 + 65536, `${half.count.mostOnTheWay} bytes were on the way`);
  let got = 0;
  peer.on('data', (d) => { got += d.length; });
  peer.resume();
  await until(() => done && got === 40_000_000);
  // The other way: nobody reads here.
  let sent = 0;
  const push = () => { while (sent < 30_000_000) { sent += 100_000; if (!peer.write(Buffer.alloc(100_000))) { peer.once('drain', push); return; } } peer.end(); };
  push();
  await wait(300);
  assert.ok(half.count.mostWaiting < 1024 * 1024 + 65536, `${half.count.mostWaiting} bytes were waiting`);
  assert.ok(sent < 30_000_000);
  let read = 0;
  s.on('data', (d) => { read += d.length; });
  await new Promise((r) => { s.once('end', r); });
  assert.equal(read, 30_000_000);
});

test('sockets behave like those of Node', async () => {
  const run = async (netLike) => {
    const seen = [], log = (name) => (e) => seen.push(e?.code ? `${name} ${e.code}` : name);
    const watch = (s, tag) => { for (const n of ['connect', 'ready', 'end', 'finish', 'close', 'timeout', 'error']) s.on(n, log(`${tag} ${n}`)); return new Promise((r) => { s.once('close', r); }); };
    // The server says goodbye first: our side closes too, and what we wrote still arrives.
    let heard = '';
    const bye = await server((c) => { c.on('data', (d) => { heard += d; }); c.on('end', () => c.end()); c.end('bye'); });
    let s = netLike.connect(bye, '127.0.0.1'), closed = watch(s, 'bye');
    s.write('early'); // before the connection is there
    s.on('data', (d) => seen.push(`bye data ${d}`));
    await closed;
    await until(() => heard);
    seen.push(heard, `destroyed ${s.destroyed} ${s.readyState}`);
    // end() lets the answer in.
    const echo = await server((c) => { let all = ''; c.on('data', (d) => { all += d; }); c.on('end', () => c.end(`got ${all}`)); });
    s = netLike.connect({ port: echo, host: '127.0.0.1' }); closed = watch(s, 'half');
    s.on('data', (d) => seen.push(`half data ${d}`));
    s.end('question');
    await closed;
    // Quiet: 'timeout' comes once and closes nothing.
    const quiet = await server((c) => { c.on('data', () => {}); });
    s = netLike.connect({ port: quiet, host: '127.0.0.1' }); closed = watch(s, 'quiet');
    s.setTimeout(60, () => seen.push('quiet called'));
    await wait(200);
    seen.push(`open ${!s.destroyed}`);
    s.write('x'); await wait(120); // starts the clock again
    s.setTimeout(0); s.write('x'); await wait(100);
    s.destroy(); await closed;
    // Cut off, and refused.
    const rude = await server((c) => { c.write('x'); setTimeout(() => c.resetAndDestroy(), 30); });
    s = netLike.connect({ port: rude, host: '127.0.0.1' }); closed = watch(s, 'rude'); s.resume(); await closed;
    s = netLike.connect({ port: 1, host: '127.0.0.1' }); await watch(s, 'refused');
    // Destroyed with a reason, and before the connection was there.
    s = netLike.connect({ port: quiet, host: '127.0.0.1' }); closed = watch(s, 'early'); s.destroy(); await closed;
    s = netLike.connect({ port: quiet, host: '127.0.0.1' }); closed = watch(s, 'reason'); s.once('connect', () => s.destroy(Object.assign(new Error('x'), { code: 'OURS' }))); await closed;
    s = netLike.connect({ port: quiet, host: '127.0.0.1' }); closed = watch(s, 'soon'); s.write('last'); s.destroySoon(); await closed;
    seen.push(await new Promise((r) => { s.write('more', (e) => r(`late write ${!!e}`)); }));
    return seen;
  };
  const { host, half } = hostOf();
  useNet(host.net);
  assert.deepEqual(await run(nodeNet), await run(net));
  await until(() => half.sockets.size === 0);
});

test('a connection closed before Kotlin has answered is closed when it answers', async () => {
  let open = 0, all = 0;
  const port = await server((c) => { open++; all++; c.on('close', () => { open--; }); c.on('end', () => c.end()); });
  const { half, host } = hostOf({ late: (name) => (name === 'connect' ? 150 : 0) });
  useNet(host.net);
  const s = connect({ port, host: '127.0.0.1' });
  s.destroy();
  await until(() => all === 1);
  await until(() => open === 0 && half.sockets.size === 0);
});

test('telling addresses from names', () => {
  for (const a of ['127.0.0.1', '255.255.255.255', '1.2.3', '01.2.3.4', '256.1.1.1', '1.2.3.4.', '1.2.3.4.5', '::1', 'fe80::1%eth0', '2001:db8::ff00:42:8329', '::ffff:1.2.3.4', ':::1', '1::2::3', '[::1]', 'localhost', '', 'a:b']) assert.equal(nodeNet.isIP(a), net.isIP(a), a);
});

test('wake-up times: one alarm for all, kept over a restart, late ones come at once', async () => {
  const p = hostOf(), db = await openDb(p.host), woken = [];
  p.host.on('wake', async ({ keys }) => { await wait(30); woken.push(...keys); });
  const day = Date.now() + 86400000;
  await p.host.wakeAt('snooze', day + 5000);
  await p.host.wakeAt('outbox', day);
  await p.host.wakeAt('outbox', day);
  assert.deepEqual((await p.half.call('alarm', (at) => at === day)), [day]);
  await p.host.wakeAt('outbox', null);
  await p.half.call('alarm', () => p.half.calls.filter((c) => c[0] === 'alarm').at(-1)[1] === day + 5000);
  assert.deepEqual(woken, []);
  await p.host.wakeAt('planner', Date.now() + 40);
  await until(() => woken.length);
  assert.deepEqual(woken, ['planner']);
  assert.deepEqual(await db.meta('wake').then(Object.keys), ['snooze', 'planner'], 'a due time stays until its part sets another');
  // The app was stopped before the part could: the next start wakes it again, and the caller can wait for that.
  const again = [], next = wakeTimes({ db: p.host.db, fire: async (event, { keys }) => { await wait(20); again.push(...keys); } });
  await next.due(); next.close();
  assert.deepEqual(again, ['planner']);
});

// --- the page: engine, interface and runs ---------------------------------------------------------------
/** An engine that only remembers what it was asked. */
const pretend = (log, more = {}) => async (host) => {
  await openDb(host).then((db) => { host.testDb = db; });
  let tell = () => {};
  const engine = {
    ctx: { db: host.testDb, parts: more.parts || {} }, on(fn) { tell = fn; }, emit: (...a) => tell(...a),
    async call(method, params) { log.push([method, params]); if (more[method]) return { result: await more[method](params) }; return { result: method }; },
    async start({ background = false } = {}) { log.push(['start', background]); await more.start?.(background, host); }, async stop() { log.push(['stop']); await more.stop?.(); },
  };
  more.made?.(engine, host);
  return engine;
};
const page = (half, text, n) => half.tell('ui', JSON.stringify({ id: n, method: text, params: {} }));
const answers = (half) => half.calls.filter((c) => c[0] === 'ui').map((c) => [JSON.parse(c[1]), c[2]]);

test('interface: answers reach only the page that asked, events wait for the interface', async () => {
  const log = [], { half, link } = pair();
  let slow, engine;
  const files = { chosen: async (f) => ({ id: `known-${f.file}`, name: f.name, type: f.type, size: f.size }) }; // a file another app shares gets a number the engine knows
  runEngine({ link, createEngine: pretend(log, { parts: { content: { files } }, slow: () => new Promise((r) => { slow = r; }), made: (e) => { engine = e; } }) });
  half.tell('open', { message: 'm-1' });
  half.tell('compose', { to: ['a@b.test'], files: [{ id: 'f', name: 'x.txt', type: 'text/plain', size: 3 }] });
  half.tell('ui-open', { page: 1 });
  page(half, 'init', 1); page(half, 'slow', 2);
  await until(() => answers(half).length === 3 && slow);
  assert.deepEqual(answers(half).map(([m]) => m.event || m.result).sort(), ['compose', 'init', 'open']);
  assert.deepEqual(answers(half).find(([m]) => m.event === 'compose')[0].data, { to: ['a@b.test'], attachments: [{ id: 'known-f', name: 'x.txt', type: 'text/plain', size: 3 }] });
  half.tell('ui-open', { page: 2 }); // loaded again while an answer is on its way
  page(half, 'init', 1);
  await until(() => answers(half).length === 4);
  slow('old');
  engine.emit('toast', { text: 'hello' });
  await until(() => answers(half).length === 5);
  assert.deepEqual(answers(half).slice(3), [[{ id: 1, result: 'init' }, 2], [{ event: 'toast', data: { text: 'hello' } }, 2]]);
  half.tell('ui-closed');
  await wait(20);
  engine.emit('toast', { text: 'nobody' });
  await wait(20);
  assert.equal(answers(half).length, 5);
  assert.deepEqual(log.filter((x) => x[0] === 'start'), [['start', false]], 'started once');
});

test('a background run ends with one done, after everything that was started', async () => {
  const log = [], { half, link } = pair({ hello: { background: true }, late: (name) => (name === 'db' ? 15 : 0) }), dones = () => half.calls.filter((c) => c[0] === 'done').length;
  let saved = 0;
  runEngine({ link, createEngine: pretend(log, {
    parts: { arrivals: { idle: async () => { await wait(50); saved += 10; } }, search: {} },
    start: async (background, host) => { host.db.run([{ sql: 'SELECT 1', params: [] }]).then(() => host.db.run([{ sql: 'SELECT 2', params: [] }])).then(() => { saved++; }); }, // nobody waits for this one
  }) });
  await wait(150);
  assert.deepEqual([log, dones()], [[], 0], 'it waits for the word');
  half.tell('run', { background: true, reason: 'mail' });
  await half.call('done');
  assert.deepEqual([log.splice(0), saved], [[['start', true]], 11]);
  half.tell('notification', { message: 'm-1', account: 'a', action: 'reply', text: 'Yes', key: 'k1' });
  half.tell('notification', { message: 'm-1', account: 'a', action: 'reply', text: 'Yes', key: 'k1' });
  half.tell('run', { background: true, reason: 'notification' });
  await until(() => dones() === 2);
  assert.deepEqual(log.map((x) => x[0]), ['notificationAction', 'start'], 'the same tap is done once, before the check');
  await wait(50);
  assert.equal(dones(), 2);
});

test('a due wake-up is handled within the background run', async () => {
  const dir = folder(), log = [], start = (more) => { const p = pair({ dir, hello: { background: true } }); return { ...p, running: runEngine({ link: p.link, createEngine: pretend(log, more) }) }; };
  const first = start({}), { host } = await first.running;
  await host.wakeAt('outbox', Date.now() + 60);
  first.kill(); // Android stops the app before the time has come
  await wait(80);
  const second = start({ made: (e, h) => { h.on('wake', async ({ keys }) => { await wait(60); log.push(['woken', ...keys]); }); } });
  second.half.tell('run', { background: true, reason: 'alarm' });
  await second.half.call('done');
  assert.deepEqual(log, [['woken', 'outbox'], ['start', true]]);
});

test('a run that fails still ends, and says so in the log only', async () => {
  const { half, link } = pair({ hello: { background: true } });
  runEngine({ link, createEngine: async () => { throw new Error('The database is broken'); } }).catch(() => {});
  half.tell('run', { background: true });
  await half.call('done');
  assert.ok(half.calls.some((c) => c[0] === 'log' && /broken/.test(c[2])));
  half.tell('ui-open', { page: 1 }); page(half, 'init', 1);
  await half.call('ui');
  assert.match(answers(half)[0][0].error.message, /could not be opened/);
});

test('the interface opens during a background run; then Kotlin stops the engine', async () => {
  const log = [], { half, link } = pair({ hello: { background: true } });
  let finish;
  runEngine({ link, createEngine: pretend(log, { start: (background) => (background ? new Promise((r) => { finish = r; }) : null) }) });
  half.tell('run', { background: true });
  await until(() => finish);
  half.tell('ui-open', { page: 7 }); page(half, 'init', 1);
  await half.call('ui');
  await until(() => log.length === 3);
  assert.deepEqual(new Set(log.map((x) => `${x[0]} ${x[1] === true}`)), new Set(['start true', 'init false', 'start false']), 'it goes on with lasting connections without waiting for the run');
  half.tell('stop');
  await half.call('done');
  assert.ok(log.some((x) => x[0] === 'stop'));
  finish();
  await wait(30);
  assert.equal(half.calls.filter((c) => c[0] === 'done').length, 1);
});

test('stop is answered in time even when the engine hangs', { timeout: 8000 }, async () => {
  const { half, link } = pair({ hello: { background: true } });
  runEngine({ link, createEngine: pretend([], { start: () => new Promise(() => {}), stop: () => new Promise(() => {}) }), patience: 300 });
  await wait(50);
  const from = Date.now();
  half.tell('stop');
  await half.call('done');
  assert.ok(Date.now() - from < 2000);
});

test('signing in: the address comes back, a second try ends the first, stopping is passed on', async () => {
  let answer;
  const { host, half } = hostOf({ answers: { 'sign-in': (url) => (url.includes('wait') ? new Promise((r) => { answer = r; }) : 'aerogram://signed-in?code=1') } });
  assert.equal(await host.signIn('https://login.test/', await host.redirectFor('microsoft')), 'aerogram://signed-in?code=1');
  const first = host.signIn('https://login.test/wait', 'x');
  await until(() => answer);
  host.cancelSignIn();
  await assert.rejects(first, { code: 'cancelled' });
  await half.call('sign-in-cancel');
  await assert.rejects(host.googleToken({ email: 'a@b.test', scopes: [], ask: false }), { code: 'unsupported' });
});

test('the package for the phone holds the client ids for the phone, and no others', () => {
  const all = { google: { desktop: { clientId: 'd', clientSecret: 's' }, android: { clientId: 'a' } }, microsoft: { clientId: 'm' } }, phone = { google: { android: { clientId: 'a' } }, microsoft: { clientId: 'm' } };
  assert.deepEqual(forPhone(all), phone);
  assert.deepEqual(forPhone({ ...all, google: all.google.android }), phone, 'as tools/build.mjs gives them');
  assert.deepEqual(forPhone({ google: undefined }), {});
  assert.deepEqual(forPhone(), {});
});

test('new versions: what is half loaded stays, and Kotlin says why a server was not reached', async () => {
  const said = [], link = { postMessage(text) {
    const m = JSON.parse(text);
    said.push([m.name, ...(m.args || [])]);
    if (m.id && m.name === 'http') queueMicrotask(() => link.onmessage({ data: JSON.stringify({ id: m.id, error: { code: 'ENOTFOUND', message: 'This phone could not find mail.example.' } }) }));
    if (m.id && m.name === 'update-download') queueMicrotask(() => { link.onmessage({ data: '{"event":"update-progress","data":{"bytes":5}}' }); link.onmessage({ data: JSON.stringify({ id: m.id, result: { file: 'a.apk' } }) }); });
  } };
  const host = webviewHost(openBridge(link), { version: '1', online: true, update: { how: 'self', system: '35', arch: 'arm64-v8a' } }, {}, { url: 'https://updates.example' });
  await host.update.hold({ file: null, version: '2.0.0' });
  assert.deepEqual(said, [], 'the beginning of a package is not thrown away at every start');
  await host.update.hold({ file: 'a.apk', version: '2.0.0' }); await host.update.hold(null);
  assert.deepEqual(said.splice(0), [['update-hold', 'a.apk'], ['update-hold', null]]);
  const heard = [];
  assert.equal(await host.update.download('https://x.example/a', { name: 'a.apk', size: 9, sha512: 'x', progress: (n) => heard.push(n), signal: new AbortController().signal }), 'a.apk');
  assert.deepEqual(heard, [5]);
  await assert.rejects(host.http('https://mail.example/'), (e) => e.code === 'offline' && e.message === 'This phone could not find mail.example.' && e.cause.code === 'ENOTFOUND');
});

// Updates: what the app accepts, when it asks, and what it does with the answer. A small server stands in for admin/, with a key made for the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { keyedLock, MailError, sleep } from '../src/util.js';
import { APP, askServer, compareVersions, createUpdates, fits, inShare, isVersion, keyId, readConfig, readRelease, SIGNED } from '../src/updates.js';

const DAY = 864e5, QUARTER = 9e5;
const pair = () => { const { publicKey, privateKey } = generateKeyPairSync('ed25519'), raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32); return { raw, id: createHash('sha256').update(raw).digest('hex').slice(0, 16), privateKey }; };
const KEY = pair(), OTHER = pair(), config = { url: 'https://updates.example', keys: [KEY.raw.toString('base64')], page: 'https://www.example/get' };
const manifest = (version = '0.2.0', more = {}) => ({ format: 1, app: APP, platform: 'windows', arch: 'x64', version, code: 2000, file: { name: `Aerogram-Setup-${version}.exe`, size: 1000, sha512: createHash('sha512').update(version).digest('base64') }, system: '10.0', date: '2026-12-22T20:00:00Z', notes: 'From the manifest', ...more });
function signed(m, { key = KEY, before = SIGNED, id = key.id } = {}) {
  const bytes = Buffer.from(typeof m === 'string' ? m : JSON.stringify(m));
  return { manifest: bytes.toString('base64'), signature: sign(null, Buffer.concat([Buffer.from(before), bytes]), key.privateKey).toString('base64'), key: id };
}
const offer = (m, more = {}) => ({ ...signed(m), file: 'https://files.example/a.exe', percent: 100, important: false, minimum: null, notes: 'What is new', ...more });

/** An app of version 0.1.0 with a server that answers whatever `x.answer` is, and a shell that writes down what it is asked. */
async function setup({ version = '0.1.0', shell = {}, answer = null, dir = mkdtempSync(join(tmpdir(), 'aero-updates-')), online = true, clock = 0, pace } = {}) {
  const x = { answer, asked: [], events: [], did: [], logs: [], online, clock, status: null, dir };
  const server = http.createServer((q, s) => {
    x.asked.push(q.url);
    x.headers = q.headers;
    if (x.wait) return void x.wait.then(() => reply(s));
    if (x.endless) { const more = () => { while (!s.destroyed && s.write('x'.repeat(65536)) && (x.sent += 65536)); }; x.sent = 0; s.on('drain', more).on('close', () => { x.closed = true; }); return void more(); }
    if (x.leads) return void s.writeHead(302, { location: x.leads }).end();
    reply(s);
  });
  const reply = (s) => { const body = x.answer && (typeof x.answer === 'string' ? x.answer : JSON.stringify(x.answer)); s.writeHead(x.status || (body ? 200 : 204)); s.end(body || undefined); };
  await new Promise((r) => { server.listen(0, '127.0.0.1', r).unref(); });
  const host = nodeHost({ dir, platform: 'windows', version, shell: { online: () => x.online, openExternal: async (url) => { x.did.push(['open', url]); }, log: (level, text) => x.logs.push(`${level}: ${text}`) } });
  if (shell) host.update = {
    config: { ...config, url: `http://127.0.0.1:${server.address().port}` }, how: 'self', system: '10.0.19045', arch: 'x64', busy: () => !!x.busy, metered: async () => !!x.metered,
    download: async (url, o) => { x.did.push(['load', url, o.name]); o.progress(500); await x.loading; if (x.broken) throw x.broken; return `/updates/${o.name}`; },
    install: async (file, m) => { x.did.push(['install', file, m.version]); if (x.refuses) throw x.refuses; },
    hold: async (job) => { x.held = job; return !!job?.alone; }, failed: async () => x.failure ?? null, ...shell,
  };
  const db = await openDb(host), ctx = { host, db, lock: keyedLock(), emit: (event, data) => x.events.push([event, data]), log: (level, text) => host.log(level, text) };
  const part = createUpdates(ctx, { now: () => Date.now() + x.clock, random: () => 0, pace: { first: 5, poll: 5, patience: 4, open: 40, ...pace } });
  const states = () => x.events.map(([, d]) => d.state).filter((s, i, all) => s !== all[i - 1]);
  const until = async (state) => { for (let i = 0; i < 400; i++) { const v = await part.methods.update(); if (v.state === state) return v; await sleep(5); } assert.fail(`never ${state}, but ${(await part.methods.update()).state}: ${(await part.methods.update()).error}`); };
  return Object.assign(x, { part, host, db, config: host.update?.config, states, until, ...part.methods, saved: () => db.meta('updates'), async stop() { await part.stop(); await sleep(5); host.db.close(); server.close(); server.closeAllConnections(); } });
}

test('versions are ordered as semver.org says', () => {
  const order = ['0.9.9', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.10', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.2.0', '1.10.0', '10.0.0'];
  for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++) assert.equal(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  assert.equal(compareVersions('nonsense', '0.0.1') < 0, true, 'an unknown version is older than any');
  for (const v of ['1.2', '1.2.3.4', '1.2.3-', '1.2.3-a..b', 'v1.2.3', '1.2.3 ', '', null, 1.2]) assert.equal(isVersion(v), false, String(v));
});

test('only the exact bytes signed with a known key are accepted', () => {
  const keys = readConfig(config).keys, m = manifest(), good = signed(m);
  assert.equal(keyId(KEY.raw), KEY.id);
  assert.deepEqual(readRelease(good, keys), m);
  const no = (r, why = /without Aerogram's signature/) => assert.throws(() => readRelease(r, keys), why);
  no(signed(m, { key: OTHER })); no(signed(m, { key: OTHER, id: KEY.id })); no(signed(m, { before: '' })); no({ ...good, manifest: signed(manifest('0.3.0')).manifest });
  no({ ...good, signature: good.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }); no({ ...good, signature: '' }); no({}); no(undefined);
  assert.throws(() => readRelease(good, []), /signature/);
  no(signed('not json'), /by hand/); no(signed(manifest('0.2.0', { format: 2 })), /by hand/);
  for (const file of [undefined, { name: '../a.exe', size: 1, sha512: m.file.sha512 }, { ...m.file, size: 0 }, { ...m.file, size: 2e9 }, { ...m.file, size: '1000' }, { ...m.file, sha512: 'abcd' }]) no(signed(manifest('0.2.0', { file })), /not complete/);
  no(signed(manifest('0.2')), /not complete/);
  // Two keys at once: how a new one comes in.
  assert.equal(readRelease(signed(m, { key: OTHER }), readConfig({ ...config, keys: [...config.keys, OTHER.raw.toString('base64')] }).keys).version, '0.2.0');
  for (const c of [null, {}, { ...config, url: 'http://updates.example' }, { ...config, keys: [] }, { ...config, keys: ['c2hvcnQ='] }]) assert.equal(readConfig(c), null);
});

test('a release fits this device or not', () => {
  const me = { platform: 'windows', arch: 'x64', system: '10.0.19045', version: '0.1.0' };
  assert.equal(fits(manifest(), me), true);
  assert.equal(fits(manifest('0.1.0'), me), false); assert.equal(fits(manifest('0.0.9'), me), false);
  assert.equal(fits(manifest('0.2.0', { system: '10.0.19045' }), me), true);
  assert.throws(() => fits(manifest('0.2.0', { system: '10.0.22000' }), me), /needs a newer Windows/);
  for (const more of [{ app: 'app.other.mail' }, { platform: 'android' }, { arch: 'arm64' }]) assert.throws(() => fits(manifest('0.2.0', more), me), /another kind of device/);
  const phone = { platform: 'android', arch: 'any', system: '34', version: '0.1.0' }, apk = manifest('0.2.0', { platform: 'android', arch: 'any', system: '29' });
  assert.equal(fits(apk, phone), true);
  assert.throws(() => fits({ ...apk, system: '35' }, phone), /needs a newer Android/);
});

test('the share of people: the same answer every time, and about as many as asked for', () => {
  const first = createHash('sha256').update('abc:0.2.0').digest().readUInt32BE(0) % 100;
  assert.equal(inShare('abc', '0.2.0', first), false); assert.equal(inShare('abc', '0.2.0', first + 1), true);
  let n = 0;
  for (let i = 0; i < 5000; i++) { if (inShare(`n${i}`, '0.2.0', 20)) n++; assert.equal(inShare(`n${i}`, '0.2.0', 0), false); assert.equal(inShare(`n${i}`, '0.2.0', 100), true); }
  assert.ok(n > 900 && n < 1100, String(n));
});

test('without an address, or with a store, there are no updates and the app says so', async () => {
  for (const shell of [null, { config: null }, { how: 'store' }]) {
    const x = await setup({ shell });
    await x.part.start(); await sleep(20);
    assert.deepEqual([(await x.update()).state, (await x.checkUpdate()).state, (await x.installUpdate()).state, x.asked.length], ['off', 'off', 'off', 0]);
    await x.stop();
  }
});

test('by itself: asks after the start, loads, waits for the next start, and is gone once installed', async () => {
  const x = await setup({ answer: offer(manifest()) });
  assert.equal((await x.update()).state, 'idle');
  await x.part.start();
  const v = await x.until('ready');
  assert.deepEqual(x.states(), ['idle', 'checking', 'available', 'loading', 'ready']);
  assert.deepEqual(v, { state: 'ready', version: '0.2.0', notes: 'What is new', important: false, stay: false, progress: 0, checked: v.checked, error: '', page: config.page, automatic: true, channel: 'stable', how: 'self', itself: true });
  assert.ok(x.events.some(([, d]) => d.state === 'loading' && d.progress === 0.5));
  assert.deepEqual(x.asked, ['/v1/windows/stable?v=0.1.0&day=1']);
  assert.deepEqual(x.held, { file: '/updates/Aerogram-Setup-0.2.0.exe', version: '0.2.0', channel: 'stable', alone: true });
  await x.checkUpdate();
  assert.equal(x.asked[1], '/v1/windows/stable?v=0.1.0', 'counted once a day');
  assert.equal(x.did.filter(([a]) => a === 'load').length, 1, 'not loaded again');
  await x.stop();

  const again = await setup({ dir: x.dir });
  assert.equal((await again.update()).state, 'ready', 'known after a restart');
  await again.stop();
  const later = await setup({ dir: x.dir, version: '0.2.0' });
  assert.deepEqual([(await later.update()).state, (await later.update()).version, later.held], ['idle', null, null], 'the shell may delete the package');
  await later.stop();
});

test('by hand: told, loaded and installed one step at a time', async () => {
  const x = await setup({ answer: offer(manifest('0.2.0'), { important: true, notes: null }) });
  await x.setUpdates({ automatic: false });
  const v = await x.checkUpdate();
  assert.deepEqual([v.state, v.version, v.important, v.notes, v.automatic], ['available', '0.2.0', true, 'From the manifest', false]);
  await sleep(20); assert.deepEqual(x.did, []);
  assert.equal((await x.installUpdate()).state, 'loading');
  await x.until('ready');
  assert.equal(x.held.alone, false);
  assert.equal((await x.installUpdate()).state, 'installing');
  assert.deepEqual(x.did.map(([a]) => a), ['load', 'install']);
  await x.until('ready'); // the app was not ended after all
  await x.setUpdates({ automatic: true });
  assert.equal(x.held.alone, true);
  await x.stop();
});

test('a share of people, unless the person asks', async () => {
  const x = await setup({ answer: offer(manifest(), { percent: 0 }) });
  await x.part.start();
  for (let i = 0; i < 200 && !x.asked.length; i++) await sleep(5);
  assert.deepEqual([(await x.until('idle')).version, x.did], [null, []]);
  await x.checkUpdate(); await x.until('ready');
  x.clock = DAY; x.host.fire('online'); // the next question comes by itself, and does not take the version away again
  for (let i = 0; i < 200 && x.asked.length < 3; i++) await sleep(5);
  await sleep(20);
  assert.deepEqual([x.asked.length, (await x.update()).state], [3, 'ready']);
  await x.stop();
});

test('too old: the line stays, and the share does not count', async () => {
  const x = await setup({ answer: offer(manifest('0.3.0'), { percent: 0, minimum: '0.2.0' }) });
  await x.part.start();
  assert.equal((await x.until('ready')).stay, true);
  x.answer = offer(manifest('0.3.0'), { minimum: '0.4.0' });
  assert.equal((await x.checkUpdate()).stay, false, 'a line that no update could take away');
  await x.stop();
});

test('taken back: what was loaded is not installed any more', async () => {
  const x = await setup({ answer: offer(manifest()) });
  await x.checkUpdate(); await x.until('ready');
  x.answer = offer(manifest('0.1.9'));
  await x.checkUpdate(); await x.until('ready');
  assert.equal((await x.update()).version, '0.1.9', 'the one on offer counts, not the highest ever seen');
  x.answer = null;
  assert.deepEqual([(await x.checkUpdate()).state, x.held], ['idle', null]);
  await x.stop();
});

test('nothing is installed while a message goes out or a sign-in is open', async () => {
  const x = await setup({ answer: offer(manifest()) });
  await x.checkUpdate(); await x.until('ready');
  await x.db.run(["INSERT INTO messages (id, account, folder, date, json, sending) VALUES ('m1', 'a1', 'outbox', 1, '{}', 'sending:me:1')"]);
  assert.match((await x.installUpdate()).error, /still being sent/);
  assert.equal(x.did.some(([a]) => a === 'install'), false);
  const going = x.installUpdate();
  assert.equal((await x.update()).state, 'installing');
  await x.db.run(["UPDATE messages SET sending = 'sent'"]);
  assert.equal((await going).state, 'installing');
  await x.until('ready');
  await x.db.setMeta('raw:r1', { state: 'sending:me:1' });
  assert.equal((await x.installUpdate()).state, 'failed', 'an automatic answer');
  await x.db.run("DELETE FROM meta WHERE k = 'raw:r1'"); x.busy = true;
  assert.equal((await x.installUpdate()).state, 'failed', 'signing in');
  x.busy = false;
  assert.equal((await x.installUpdate()).state, 'installing');
  assert.equal(x.did.filter(([a]) => a === 'install').length, 2);
  await x.stop();
});

test('an installation that did not work is told, and not tried again and again', async () => {
  const x = await setup({ answer: offer(manifest()) });
  await x.checkUpdate(); await x.until('ready'); await x.stop();
  const now = Date.now();
  for (const [failure, clock, state, alone] of [[{ version: '0.2.0', times: 1, at: now }, 0, 'failed', false], [{ version: '0.2.0', times: 1, at: now }, 2 * DAY, 'failed', true], [{ version: '0.2.0', times: 3, at: now }, 9 * DAY, 'failed', false], [{ version: '0.1.5', times: 1, at: now }, 0, 'ready', true]]) {
    const y = await setup({ dir: x.dir, clock, shell: { failed: async () => failure } }), v = await y.update();
    assert.deepEqual([v.state, y.held.alone], [state, alone], JSON.stringify(failure));
    if (state === 'failed') assert.equal(v.error, 'Version 0.2.0 could not be installed. Version 0.1.0 goes on working, and nothing is lost.');
    await y.stop();
  }
  const y = await setup({ dir: x.dir, answer: offer(manifest()) });
  y.refuses = new MailError('refused', 'The downloaded version was damaged. Aerogram loads it again.', { retry: true });
  assert.deepEqual([(await y.installUpdate()).state, y.held.file], ['failed', null]);
  y.refuses = null;
  await y.installUpdate(); await y.until('ready');
  y.refuses = new MailError('cancelled', '');
  assert.equal((await y.installUpdate()).state, 'ready', 'the person said no');
  await y.stop();
});

test('Android asks the person, who may say no', async () => {
  const x = await setup({ answer: offer(manifest()), pace: { open: 60000 } });
  await x.part.start(); await x.until('ready');
  assert.equal((await x.installUpdate()).state, 'installing');
  await x.host.fire('update-ended', { code: 'cancelled' }); await x.until('ready');
  await x.installUpdate(); await x.host.fire('update-ended', { code: 'refused', message: 'Android did not accept it.' });
  assert.equal((await x.until('failed')).error, 'Android did not accept it.');
  await x.host.fire('update-ended', { code: 'cancelled' }); assert.equal((await x.update()).state, 'failed', 'only while installing');
  await x.stop();
});

test('in trouble: says so, and asks later and later', async () => {
  const x = await setup(), gaps = [];
  for (x.status = 500; gaps.length < 7;) { const at = Date.now(); assert.equal((await x.checkUpdate()).state, 'failed'); gaps.push(Math.round(((await x.saved()).next - at) / QUARTER)); }
  assert.deepEqual(gaps, [1, 2, 4, 8, 16, 24, 24], 'quarters of an hour');
  assert.match((await x.update()).error, /problem right now/);
  x.status = null;
  assert.deepEqual([(await x.checkUpdate()).state, (await x.saved()).fails], ['idle', 0]);
  const wrong = [['<html>', /does not understand/], [{ ...offer(manifest()), file: 'http://files.example/a.exe' }, /does not understand/], [{ ...offer(manifest()), ...signed(manifest(), { key: OTHER }) }, /without Aerogram's signature/], [offer(manifest('0.2.0', { platform: 'android' })), /another kind/], ['x'.repeat(300000), /does not understand/]];
  for (const [answer, why] of wrong) { x.answer = answer; const v = await x.checkUpdate(); assert.deepEqual([v.state, v.version], ['failed', null]); assert.match(v.error, why); }
  assert.deepEqual(x.did, []);
  x.answer = offer(manifest()); x.broken = new MailError('refused', 'The file on the server is not the one that was signed.', { retry: false });
  await x.checkUpdate(); await x.until('failed');
  assert.ok((await x.saved()).next - Date.now() > 0.9 * DAY, 'a wrong file is not loaded every quarter of an hour');
  x.broken = null; await x.installUpdate(); await x.until('ready');
  x.answer = null; x.status = 500;
  assert.equal((await x.checkUpdate()).state, 'ready', 'a server in trouble does not take away what is here');
  await x.stop();
});

test('an answer without an end is not read to its end, and nobody is sent elsewhere', async () => {
  const x = await setup(), other = await setup();
  x.endless = true;
  const t = Date.now(), v = await x.checkUpdate();
  assert.deepEqual([v.state, /does not understand/.test(v.error), Date.now() - t < 5000, x.sent < 2e7], ['failed', true, true, true]);
  assert.equal(x.headers['accept-encoding'], 'identity', 'a small answer that unpacks to a large one is not asked for');
  x.endless = false; x.leads = `${other.config.url}/apply?dns=evil`;
  assert.equal((await x.checkUpdate()).state, 'failed');
  assert.deepEqual(other.asked, [], 'a redirect is not followed: it could lead into the home network');
  await x.stop(); await other.stop();
});

test('the package may lie on this computer only when the server does', async () => {
  const me = { platform: 'windows', channel: 'stable', arch: 'x64', system: '10.0', version: '0.1.0' }, says = (file, url) => askServer(async () => ({ status: 200, body: Buffer.from(JSON.stringify({ ...offer(manifest()), file })) }), readConfig({ ...config, url }), me);
  assert.equal((await says('http://127.0.0.1:9/a.exe', 'http://127.0.0.1:8')).release.version, '0.2.0');
  for (const file of ['http://127.0.0.1:9/a.exe', 'http://192.168.1.1/a.exe', 'file:///a.exe', null]) await assert.rejects(says(file, 'https://updates.example'), /does not understand/);
});

test('signed for testers, or taken back: a server that was taken over cannot give it to everybody', async () => {
  const x = await setup({ answer: offer(manifest('0.3.0', { channel: 'beta' })) });
  assert.match((await x.checkUpdate()).error, /test version/);
  await x.setUpdates({ channel: 'beta' }); await x.until('ready');
  await x.setUpdates({ channel: 'stable' }); await x.until('failed');
  // 0.4.0 says that 0.3.1 was taken back. This device is not in the share, but it has read that, and keeps it in mind.
  x.answer = offer(manifest('0.4.0', { withdrawn: ['0.3.1', 7] }), { percent: 0 }); x.did.length = 0;
  x.clock = DAY; x.host.fire('online'); await x.part.start(); await x.until('idle');
  await x.stop();
  const y = await setup({ dir: x.dir, answer: offer(manifest('0.3.1')) });
  assert.deepEqual([(await y.checkUpdate()).state, (await y.update()).version, y.did], ['idle', null, []]);
  y.answer = offer(manifest('0.4.1', { withdrawn: ['0.3.1', '0.4.0'] }), { percent: 0, before: offer(manifest('0.4.0'), { before: offer(manifest('0.3.2')) }) });
  y.clock = 2 * DAY; await y.part.start();
  assert.equal((await y.until('ready')).version, '0.3.2', 'the newer manifest speaks about the older ones in the same answer');
  await y.stop();
});

test('while a new version goes to a few, all others get the one before', async () => {
  const old = (more) => offer(manifest('0.2.0'), { notes: 'The one before', ...more }), next = (more) => offer(manifest('0.3.0'), { percent: 0, before: old(), ...more });
  const x = await setup({ answer: old() });
  await x.part.start(); await x.until('ready');
  const later = async () => { const n = x.asked.length; x.clock += DAY; x.host.fire('online'); for (let i = 0; i < 200 && x.asked.length === n; i++) await sleep(5); await sleep(20); return x.update(); };
  x.answer = next();
  let v = await later();
  assert.deepEqual([v.state, v.version, v.notes, x.did.length, x.held.version], ['ready', '0.2.0', 'The one before', 1, '0.2.0'], 'what was loaded stays');
  assert.equal('before' in (await x.saved()).offer, false);
  x.answer = next({ percent: 100, before: undefined }); await later();
  assert.equal((await x.until('ready')).version, '0.3.0');
  await x.stop();

  // Nothing loaded yet; the second one is not for all either; and a version nobody is offered any more goes.
  const y = await setup({ answer: next({ before: old({ percent: 0, before: offer(manifest('0.1.5')) }) }) });
  await y.part.start();
  assert.equal((await y.until('ready')).version, '0.1.5');
  y.answer = next({ before: undefined }); y.clock = DAY; y.host.fire('online');
  v = await y.until('idle'); assert.deepEqual([v.version, y.held], [null, null]);
  y.answer = next(); assert.equal((await y.checkUpdate()).version, '0.3.0', 'who asks gets the newest'); await y.until('ready');
  y.clock = 2 * DAY; y.host.fire('online'); await sleep(40); assert.equal((await y.update()).version, '0.3.0', 'and keeps it');
  await y.stop();

  // Each offer is checked by itself: one that does not fit does not spoil the others.
  const z = await setup({ version: '0.2.0', answer: next({ before: undefined }) });
  z.answer = { ...next(), signature: '' }; assert.match((await z.checkUpdate()).error, /signature/, 'the one before is not newer than this one');
  await z.stop();
  const w = await setup({ answer: { ...next(), signature: '' } }); assert.equal((await w.checkUpdate()).version, '0.2.0'); await w.until('ready');
  let deep = old(); for (let i = 0; i < 40; i++) deep = next({ before: deep }); w.answer = deep; w.did.length = 0;
  assert.equal((await w.checkUpdate()).version, '0.3.0'); await w.stop();
});

test('a package that is gone is loaded again', async () => {
  const x = await setup({ answer: offer(manifest()) });
  await x.checkUpdate(); await x.until('ready'); await x.stop();
  const y = await setup({ dir: x.dir, shell: { has: async () => false, failed: async () => ({ version: '0.2.0', times: 1, at: Date.now() }) } });
  assert.deepEqual([(await y.update()).state, y.held.file], ['failed', null]);
  await y.installUpdate(); assert.equal((await y.until('ready')).error, '', 'the fresh one can be tried');
  assert.equal(y.held.alone, false);
  await y.stop();
  const z = await setup({ dir: x.dir, answer: offer(manifest()), clock: 0.5 * DAY, shell: { has: async () => false } });
  await z.part.start(); await sleep(60);
  assert.deepEqual([(await z.update()).state, z.asked, z.did], ['available', [], []], 'not at every start of the app');
  z.clock = 1.6 * DAY; z.host.fire('online'); await z.until('ready');
  await z.stop();
});

test('never more than one question in a quarter of an hour, also over restarts', async () => {
  const x = await setup({ answer: null });
  await x.part.start(); await sleep(120);
  assert.equal(x.asked.length, 1);
  await x.stop();
  const y = await setup({ dir: x.dir });
  await y.part.start(); await sleep(120);
  assert.equal(y.asked.length, 0);
  await y.stop();
  const z = await setup({ dir: x.dir, clock: 7.1 * 36e5 });
  await z.part.start(); await sleep(120);
  assert.equal(z.asked.length, 1);
  await z.stop();
  const back = await setup({ dir: x.dir, clock: -400 * DAY });
  await back.part.start(); await sleep(120);
  assert.equal(back.asked.length, 1, 'a clock that was put back');
  await back.stop();
});

test('offline or on a connection that costs money it waits, unless the person asks', async () => {
  const x = await setup({ answer: offer(manifest()), online: false });
  await x.part.start(); await sleep(100);
  assert.equal(x.asked.length, 0);
  x.online = true; x.metered = true; x.host.fire('online');
  await x.until('available'); await sleep(30);
  assert.deepEqual(x.did, []);
  assert.equal((await x.checkUpdate()).state, 'available');
  await x.installUpdate(); await x.until('ready');
  await x.stop();
  const y = await setup({ answer: offer(manifest()) });
  y.metered = true; await y.part.start(); await y.until('available');
  y.metered = false; y.host.fire('resume');
  await y.until('ready');
  await y.stop();
});

test('the other channel: what was loaded goes, and it asks at once', async () => {
  const x = await setup({ answer: offer(manifest()) });
  await x.part.start(); await x.until('ready');
  x.answer = null;
  assert.equal((await x.setUpdates({ channel: 'beta' })).channel, 'beta');
  for (let i = 0; i < 200 && x.asked.length < 2; i++) await sleep(5);
  assert.match(x.asked[1], /^\/v1\/windows\/beta\?v=0\.1\.0$/);
  assert.deepEqual([(await x.until('idle')).version, x.held], [null, null]);
  await x.setUpdates({ channel: 'nightly', automatic: 'yes' });
  assert.deepEqual([(await x.update()).channel, (await x.update()).automatic], ['beta', true]);
  await x.stop();
});

test('one job at a time', async () => {
  const x = await setup({ answer: offer(manifest()) });
  let go, loaded;
  x.wait = new Promise((r) => { go = r; }); x.loading = new Promise((r) => { loaded = r; });
  const both = [x.checkUpdate(), x.checkUpdate()];
  await sleep(20); go();
  assert.deepEqual((await Promise.all(both)).map((v) => v.version), ['0.2.0', '0.2.0']);
  assert.equal((await x.until('loading')).version, '0.2.0');
  await x.checkUpdate(); await x.installUpdate(); await x.installUpdate();
  loaded(); await x.until('ready');
  assert.deepEqual([x.asked.length, x.did.length], [1, 1]);
  await x.stop();
});

test('the portable program is told, and leads to the page', async () => {
  const x = await setup({ answer: offer(manifest()), shell: { how: 'page', hold: undefined, failed: undefined, download: undefined, install: undefined } });
  await x.part.start(); await x.until('available'); await sleep(20);
  assert.deepEqual([(await x.installUpdate()).state, x.did], ['available', [['open', config.page]]]);
  await x.stop();
});

test('it bundles for the browser without anything from Node', async () => {
  const out = await build({ entryPoints: [new URL('../src/updates.js', import.meta.url).pathname], bundle: true, write: false, minify: true, platform: 'browser', format: 'esm', target: 'chrome123', logLevel: 'silent' });
  assert.equal(/\brequire\(|from\s*"node:/.test(out.outputFiles[0].text), false);
  assert.ok(out.outputFiles[0].contents.length < 60000, String(out.outputFiles[0].contents.length));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ask, browser, line, makeRelease, OWNER, out, pause, ready } from './help.js';
import { isFull, openDb } from '../src/db.js';
import { addressOf, rangeOf } from '../src/http.js';

test('files: ranges, long caching, attachment, the right type', async () => {
  const { s, key, owner } = await ready();
  try {
    await out(owner, key, { version: '0.2.0' });
    await out(owner, key, { version: '0.2.0', platform: 'android' });
    const at = async (platform) => s.at + new URL((await ask(s, platform)).body.file).pathname, url = await at('windows');
    const whole = await fetch(url), all = Buffer.from(await whole.arrayBuffer()), h = (r, n) => r.headers.get(n);
    assert.equal(h(whole, 'content-type'), 'application/vnd.microsoft.portable-executable');
    assert.equal(h(await fetch(await at('android')), 'content-type'), 'application/vnd.android.package-archive');
    assert.equal(h(whole, 'content-disposition'), 'attachment; filename="Aerogram-Setup-0.2.0.exe"');
    assert.equal(h(whole, 'cache-control'), 'public, max-age=31536000, immutable');
    assert.deepEqual([h(whole, 'x-content-type-options'), h(whole, 'accept-ranges'), h(whole, 'content-length')], ['nosniff', 'bytes', '5000']);
    const get = (headers, method = 'GET') => fetch(url, { headers, method });
    const part = await get({ range: 'bytes=4000-' });
    assert.deepEqual([part.status, h(part, 'content-range')], [206, 'bytes 4000-4999/5000']);
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(all.subarray(4000)));
    const last = await get({ range: 'bytes=-10' });
    assert.ok(Buffer.from(await last.arrayBuffer()).equals(all.subarray(-10)));
    const beyond = await get({ range: 'bytes=5000-' });
    assert.deepEqual([beyond.status, h(beyond, 'content-range')], [416, 'bytes */5000']);
    assert.equal((await get({ range: 'bytes=0-9', 'if-range': '"other"' })).status, 200);
    assert.equal((await get({ range: 'bytes=0-9', 'if-range': h(whole, 'etag') })).status, 206);
    assert.equal((await get({ 'if-none-match': h(whole, 'etag') })).status, 304);
    const head = await get({}, 'HEAD');
    assert.deepEqual([head.status, h(head, 'content-length'), (await head.text()).length], [200, '5000', 0]);
    assert.equal((await fetch(url.replace('Setup', 'Setap'))).status, 404);
    assert.equal((await fetch(`${s.at}/files/${'0'.repeat(32)}/Aerogram-Setup-0.2.0.exe`)).status, 404);
  } finally { await s.close(); }
});

test('ranges as the standard writes them', () => {
  assert.deepEqual(rangeOf('bytes=0-0', 10), { start: 0, end: 0 });
  assert.deepEqual(rangeOf('bytes=5-99', 10), { start: 5, end: 9 });
  assert.deepEqual(rangeOf('bytes=-99', 10), { start: 0, end: 9 });
  assert.equal(rangeOf('bytes=-0', 10), false);
  assert.equal(rangeOf('bytes=10-', 10), false);
  for (const odd of [undefined, 'bytes=-', 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1']) assert.equal(rangeOf(odd, 10), null, odd);
});

test('counting: the first question of a day, sums only', async () => {
  const { s, key, owner } = await ready();
  try {
    await out(owner, key, { version: '0.2.0' });
    for (let i = 0; i < 3; i++) await ask(s, 'windows', 'stable', 'v=0.1.0&day=1');
    await ask(s, 'windows', 'beta', 'v=0.2.0&day=1');
    await ask(s, 'windows', 'stable', 'v=0.1.0'); // a later question of the same day
    await ask(s, 'windows', 'stable', 'v=<script>&day=1');
    await ask(s, 'windows', 'stable', 'v=0.9.0&day=1'); // was never here
    for (let i = 0; i < 80; i++) await ask(s, 'android', 'stable', `v=9.0.${i}&day=1`);
    for (let i = 0; i < 5; i++) await ask(s, 'android', 'stable', 'v=9.0.3&day=1');
    const { platforms } = (await owner.get('/overview')).body, today = (id) => platforms.find((p) => p.id === id).days.at(-1);
    assert.deepEqual(today('windows'), { day: '2026-12-22', all: 5, versions: { '0.1.0': 3, '0.2.0': 1, other: 1 } });
    assert.equal(today('android').all, 85);
    assert.deepEqual([today('android').versions['9.0.3'], today('android').versions.other], [6, 72]); // before the first version a few names count, not all
    // Nothing in the database looks like an address of a visitor.
    const tables = s.app.db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => s.app.db.all(`SELECT * FROM ${t.name}`));
    assert.ok(!/127\.0\.0\.1|::1/.test(JSON.stringify(tables).replaceAll(s.url, '')));
  } finally { await s.close(); }
});

test('addresses nobody knows, methods nobody needs, and too many questions', async () => {
  const { s } = await ready();
  try {
    for (const path of ['/v1/ios/stable', '/v1/windows/nightly', '/v1/constructor/stable', '/nothing', '/files/', '/assets/../server.mjs', '/assets/%2e%2e/server.mjs', '/admin/index.html', '/updates.db']) assert.equal((await fetch(s.at + path)).status, 404, path);
    assert.equal((await fetch(`${s.at}/`, { method: 'POST' })).status, 405);
    assert.deepEqual(await (await fetch(`${s.at}/health`)).json(), { ok: true });
    let last;
    for (let i = 0; i < 601; i++) last = await ask(s);
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) > 0);
    s.clock.t += 6e5;
    assert.equal((await ask(s)).status, 204);
  } finally { await s.close(); }
});

test('pages: a strict policy, no inline script, no address elsewhere', async () => {
  const { s, key, owner } = await ready();
  try {
    assert.match(await (await fetch(`${s.at}/`)).text(), /nothing to download yet/);
    await out(owner, key, { version: '0.2.0', notes: '' }, { notes: 'Faster <search> & "more"' });
    await out(owner, key, { version: '0.3.0' }, { channel: 'beta' });
    for (const path of ['/', '/privacy', '/admin/']) {
      const res = await fetch(s.at + path), text = await res.text(), policy = res.headers.get('content-security-policy');
      assert.match(policy, /default-src 'none'.*frame-ancestors 'none'/);
      assert.ok(!/unsafe|\*|https?:/.test(policy));
      assert.ok(!/<script(?![^>]*\ssrc=)|<style|\sstyle=|\son\w+=/i.test(text), path);
      for (const [, to] of text.matchAll(/(?:src|href)="([^"]+)"/g)) { assert.ok(to.startsWith('/') || to.startsWith(s.url), to); if (to.startsWith('/')) assert.equal((await fetch(s.at + to)).status, 200, to); }
    }
    const text = await (await fetch(`${s.at}/`)).text();
    assert.ok(text.includes('Version 0.2.0') && !text.includes('0.3.0')); // the download page never shows a version for testers
    assert.ok(text.includes('Faster &#60;search&#62; &#38; &#34;more&#34;'));
    assert.match(text, /Windows 10 or later/);
  } finally { await s.close(); }
});

test('the visitor address: only the entry the own proxy added, IPv6 by its /64', () => {
  const req = (remote, told) => ({ socket: { remoteAddress: remote }, headers: { 'x-forwarded-for': told } });
  assert.equal(addressOf(req('::ffff:192.0.2.1', '203.0.113.9')), '192.0.2.1');
  assert.equal(addressOf(req('172.18.0.2', '6.6.6.6, 203.0.113.9'), 'x-forwarded-for'), '203.0.113.9');
  assert.equal(addressOf({ ...req('172.18.0.2', '6.6.6.6'), headers: { 'x-real-ip': '203.0.113.9' } }, 'x-real-ip'), '203.0.113.9');
  assert.equal(addressOf(req('172.18.0.2', 'nonsense'), 'x-forwarded-for'), '172.18.0.2');
  assert.equal(addressOf(req('2001:db8:1:2:aaaa::1')), '2001:db8:1:2::');
  assert.equal(addressOf(req('2001:db8:1:2:ffff:1:2:3')), '2001:db8:1:2::');
  assert.equal(addressOf(req('::1')), '0:0:0:0::');
});

test('a signed-in page keeps working while strangers use up their share', async () => {
  const { s, owner } = await ready({ proxy: 'x-forwarded-for' });
  try {
    const crowd = browser(s, { ip: '203.0.113.5' });
    for (let i = 0; i < 1200; i++) if ((await crowd.get('/state')).status !== 200) assert.fail('too early');
    assert.equal((await crowd.get('/state')).status, 429);
    assert.equal((await owner.get('/state')).body.me.name, OWNER.name);
  } finally { await s.close(); }
});

test('paths are taken as they were sent, so a rule of the proxy in front cannot be walked around', async () => {
  const { s } = await ready(), get = async (path) => (await line(s, `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`).answer()).slice(9, 12);
  try {
    assert.deepEqual([await get('/admin/api/state'), await get('/admin/'), await get('/v1/windows/stable?v=0.1.0&next=//x/../y')], ['200', '200', '204']);
    for (const path of ['//x/admin/', '//x/admin/api/state', '///x/admin/api/state', '/x/..\\admin/api/state', '/\\x/admin/api/state', '/x/%2e%2e/admin/api/state', '/x/../admin/api/state', '/./admin/api/state', '/admin//api/state', '/%61dmin/api/state', 'http://x/admin/api/state', '/admin/api/state#x', '*']) assert.equal(await get(path), '400', path);
  } finally { await s.close(); }
});

test('downloads nobody reads end, and one address has only so many at the same time', async () => {
  const { s, key, owner } = await ready({ stall: 300 });
  try {
    const { release } = (await owner.upload(makeRelease(key, { bytes: 30e6 }), { piece: 8e6 })).body;
    await owner.post(`/releases/${release}/publish`, { percent: 5, password: OWNER.password });
    const path = new URL((await ask(s)).body.file).pathname, ask1 = `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;
    const idle = Array.from({ length: 20 }, () => { const l = line(s, ask1); l.stop(); return l; });
    await pause(150);
    const more = await fetch(s.at + path);
    assert.deepEqual([more.status, more.headers.get('retry-after')], [429, '60']);
    await pause(1200);
    const whole = await fetch(s.at + path);
    assert.equal(whole.status, 200);
    assert.equal((await whole.arrayBuffer()).byteLength, 30e6);
    idle.forEach((l) => l.end());
  } finally { await s.close(); }
});

test('counting that fails does not keep a device from its answer', async () => {
  const { s, key, owner } = await ready();
  try {
    await out(owner, key, { version: '0.2.0' });
    for (const what of ['INSERT ON counts', 'UPDATE ON sessions']) s.app.db.raw.exec(`CREATE TRIGGER no_${what.length} BEFORE ${what} BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    s.clock.t += 120000;
    assert.equal((await ask(s, 'windows', 'stable', 'v=0.1.0&day=1')).status, 200);
    assert.equal((await owner.get('/overview')).status, 200);
    assert.equal(s.logged.length, 1); // said once, not at each question
  } finally { await s.close(); }
});

test('a full disk: the room kept for it lets the owner act, then a plain answer', async () => {
  const { s, key, owner } = await ready({ spare: 1e6 }), kept = join(s.folder, 'reserve'), { raw } = s.app.db, words = (n) => ({ notes: String(n).repeat(4900), password: OWNER.password });
  try {
    const { id } = await out(owner, key, { version: '0.2.0' });
    assert.ok(existsSync(kept));
    raw.exec(`PRAGMA max_page_count = ${raw.prepare('PRAGMA page_count').get().page_count}`); // as if not one byte more could be written
    let last;
    for (let n = 1; n < 9; n++) last = await owner.post(`/releases/${id}/change`, words(n));
    assert.deepEqual([last.status, last.code, existsSync(kept)], [507, 'full', false]);
    assert.equal((await ask(s)).status, 200);
    assert.equal((await fetch(`${s.at}/health`)).status, 200); // a hosting service would restart it otherwise
    raw.exec('PRAGMA max_page_count = 100000');
    await s.app.sweep();
    assert.ok(existsSync(kept));
    assert.equal((await owner.post(`/releases/${id}/change`, words('x'))).status, 200);
  } finally { await s.close(); }
});

test('the database after a full disk: what was begun is taken back, and tried again when there is room', () => {
  let room = 0;
  const db = openDb(':memory:', { makeRoom: () => { if (!room) return false; db.raw.exec(`PRAGMA max_page_count = ${room}`); return true; } }), big = (key) => () => { for (let i = 0; i < 20; i++) db.run('INSERT INTO meta VALUES (?, ?)', `${key}${i}`, 'x'.repeat(4000)); };
  db.raw.exec(`PRAGMA max_page_count = ${db.raw.prepare('PRAGMA page_count').get().page_count + 5}`);
  assert.throws(() => db.tx(big('a')), (error) => isFull(error));
  assert.equal(db.get('SELECT count(*) AS n FROM meta').n, 0);
  room = 1000;
  db.tx(() => { db.tx(big('b')); db.run("INSERT INTO meta VALUES ('c', 'x')"); });
  assert.equal(db.get('SELECT count(*) AS n FROM meta').n, 21);
  assert.throws(() => db.tx(() => { db.tx(() => db.run("INSERT INTO meta VALUES ('d', 'x')")); throw new Error('no'); }), /no/);
  assert.equal(db.get("SELECT count(*) AS n FROM meta WHERE key = 'd'").n, 0); // the inner one is a part of the outer one
  db.close();
});

test('the server says when it cannot tell visitors apart', async () => {
  const seen = async (options, headers, visit = () => {}) => { const { s, owner } = await ready(options); try { await visit(s); return (await (await owner.raw('GET', '/admin/api/settings', { headers })).json()).proxy; } finally { await s.close(); } };
  assert.equal(await seen({}, {}), null);
  assert.equal(await seen({}, { 'x-forwarded-for': '203.0.113.5' }), 'unset');
  assert.equal(await seen({ proxy: 'cf-connecting-ip' }, {}), 'missing');
  assert.equal(await seen({ proxy: 'cf-connecting-ip' }, { 'cf-connecting-ip': '203.0.113.5' }), null);
  assert.equal(await seen({ proxy: 'x-forwarded-for' }, { 'x-forwarded-for': '203.0.113.5' }, async (s) => { for (let i = 0; i < 60; i++) await fetch(`${s.at}/v1/windows/stable?v=0.1.0&day=1`, { headers: { 'x-forwarded-for': `203.0.113.${i}, 10.0.0.7` } }); }), 'one');
});

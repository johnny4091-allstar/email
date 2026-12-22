import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ask, joined, makeRelease, OWNER, pause, ready } from './help.js';
import { isInside } from '../src/fetch.js';

test('private addresses in every spelling are inside, public ones are not', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nonsense']) assert.equal(isInside(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111']) assert.equal(isInside(ip), false, ip);
});

const password = OWNER.password;
const wait = async (owner, id) => { for (;;) { const r = await owner.get(`/uploads/${id}`); if (r.status !== 200 || r.body.release) return r; await new Promise((go) => { setTimeout(go, 20); }); } };

test('an address inside the own network is refused', async () => {
  const { s, key, owner } = await ready();
  try {
    const { json } = makeRelease(key);
    for (const url of ['https://127.0.0.1/a.exe', 'https://0x7f.1/a.exe', 'https://[::1]/a.exe', 'https://localhost/a.exe', 'https://169.254.169.254/latest']) {
      const r = await wait(owner, (await owner.post('/uploads/elsewhere', { release: json, url, password })).body.id);
      assert.equal(r.code, 'inside', url);
    }
    for (const url of ['http://files.example/a.exe', 'ftp://files.example/a.exe', 'https://me:secret@files.example/a.exe', 'hello', '']) assert.equal((await owner.post('/uploads/elsewhere', { release: json, url, password })).code, 'url', url);
  } finally { await s.close(); }
});

let made = true;
const dir = mkdtempSync(join(tmpdir(), 'aerogram-cert-'));
try { execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' }); } catch { made = false; }
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('a file elsewhere: read once, compared, and the apps get its address', { skip: !made && 'openssl is not installed' }, async () => {
  const cert = readFileSync(join(dir, 'cert.pem')), files = new Map(), asked = [];
  const far = https.createServer({ cert, key: readFileSync(join(dir, 'key.pem')) }, (req, res) => {
    asked.push(req.url);
    const f = files.get(req.url);
    if (typeof f === 'string') { res.writeHead(302, { location: f }); return res.end(); }
    res.writeHead(f ? 200 : 404); // no length given: the server has to count
    return res.end(f);
  });
  await new Promise((go) => { far.listen(0, '127.0.0.1', go); });
  const base = `https://localhost:${far.address().port}`, { s, key, owner } = await ready({ fetchOptions: { private: true, ca: cert } });
  const check = async (release, path) => wait(owner, (await owner.post('/uploads/elsewhere', { release, url: base + path, password })).body.id);
  try {
    const { json, body } = makeRelease(key, { bytes: 50000 });
    files.set('/good.exe', body); files.set('/moved', '/good.exe'); files.set('/round', '/round'); files.set('/plain', 'http://localhost/good.exe');
    files.set('/other.exe', Buffer.from(body).fill(1, 0, 5)); files.set('/long.exe', Buffer.concat([body, body])); files.set('/short.exe', body.subarray(1));
    for (const path of ['/other.exe', '/long.exe', '/short.exe']) assert.equal((await check(json, path)).code, 'hash', path);
    assert.equal((await check(json, '/none')).code, 'answer');
    assert.equal((await check(json, '/round')).code, 'url');
    assert.equal((await check(json, '/plain')).code, 'url');
    asked.length = 0;
    const { release } = (await check(json, '/moved')).body;
    assert.deepEqual(asked, ['/moved', '/good.exe']);
    await owner.post(`/releases/${release}/publish`, { percent: 20, password });
    assert.equal((await ask(s)).body.file, `${base}/moved`);
    assert.match(await (await fetch(`${s.at}/`)).text(), new RegExp(`href="${base}/moved"`));
    assert.equal((await owner.get(`/releases/${release}`)).body.release.elsewhere, 'localhost');
  } finally { far.closeAllConnections(); far.close(); await s.close(); }
});

test('a file elsewhere that changes later: only owners name one, and the server looks again', { skip: !made && 'openssl is not installed' }, async () => {
  const cert = readFileSync(join(dir, 'cert.pem')), { s, key, owner } = await ready({ fetchOptions: { private: true, ca: cert } });
  let served, reads = 0;
  const far = https.createServer({ cert, key: readFileSync(join(dir, 'key.pem')) }, (req, res) => { reads++; res.writeHead(served ? 200 : 404); res.end(served || ''); });
  await new Promise((go) => { far.listen(0, '127.0.0.1', go); });
  const url = `https://localhost:${far.address().port}/a.exe`, { json, body } = makeRelease(key), row = () => s.app.db.get("SELECT * FROM releases WHERE version = '0.2.0'");
  const until = async (test) => { for (let i = 0; i < 200 && !test(); i++) await pause(10); assert.ok(test()); }, day = async (test) => { s.clock.t += 864e5; s.app.tick(); await until(test); };
  try {
    const ed = await joined(s, owner, { email: 'ed@aurora.example', name: 'Ed', password: 'three green boats' });
    assert.equal((await ed.post('/uploads/elsewhere', { release: json, url, password: 'three green boats' })).code, 'role');
    assert.equal((await owner.post('/uploads/elsewhere', { release: json, url })).code, 'password');
    served = body;
    const { release: id } = (await wait(owner, (await owner.post('/uploads/elsewhere', { release: json, url, password })).body.id)).body;
    assert.equal((await owner.post(`/releases/${id}/publish`, { percent: 5, password })).status, 200);
    await until(() => reads === 2); // and once more when people begin to get it
    assert.match(await (await fetch(`${s.at}/`)).text(), /From localhost/);
    s.app.tick(); await pause(50);
    assert.equal(reads, 2);

    served = null; // away for a moment: said, but not taken for a changed file
    await day(() => row().trouble === 'away');
    assert.equal(row().state, 'live');
    served = Buffer.from('MZ something else entirely');
    s.clock.t += 36e5; s.app.tick();
    await until(() => row().trouble === 'changed');
    assert.equal(row().state, 'paused');
    assert.equal((await ask(s)).status, 204);
    assert.match(await (await fetch(`${s.at}/`)).text(), /nothing to download yet/);
    await owner.post('/signin', { email: OWNER.email, password });
    const [entry] = (await owner.get('/activity')).body.entries;
    assert.deepEqual([entry.who, entry.what], ['The server', 'release.changed']);
    assert.equal((await owner.post(`/releases/${id}/resume`)).code, 'changed');
    served = body;
    assert.equal((await owner.post(`/releases/${id}/resume`)).status, 200);
    assert.deepEqual([row().trouble, (await ask(s)).status], [null, 200]);
  } finally { far.closeAllConnections(); far.close(); await s.close(); }
});

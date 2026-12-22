// Web requests of both hosts: an answer never grows past what was asked for, and an address from a stranger's message
// never leads into the person's own network, whatever its name says a moment later.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost, publicRequest } from '../host/node.js';
import { openBridge, webviewHost } from '../host/webview.js';
import { fetchPicture } from '../src/mime/net.js';
import { kotlin } from './webview-kotlin.mjs';

const dirs = [], closers = [], folder = () => { const d = mkdtempSync(join(tmpdir(), 'aero-http-')); dirs.push(d); return d; };
after(() => { closers.forEach((f) => f()); dirs.forEach((d) => rmSync(d, { recursive: true, force: true })); });
const onNode = () => { const host = nodeHost({ dir: folder() }); closers.push(() => host.db.close()); return host; };
function onPhone(change = (m) => m) {
  const said = [], link = { onmessage: null, postMessage(m) { said.push(m); setImmediate(() => half.receive(typeof m === 'string' ? change(m) : Buffer.from(m.slice(0)))); } };
  const half = kotlin({ dir: folder(), post: (m) => setImmediate(() => link.onmessage?.({ data: typeof m === 'string' ? m : new Uint8Array(m).buffer })) });
  closers.push(() => { link.onmessage = null; half.kill(); });
  return { said, host: webviewHost(openBridge(link), { version: '1', online: true }, {}) };
}
const listen = async (server) => { await new Promise((r) => { server.listen(0, '127.0.0.1', r); }); closers.push(() => { server.closeAllConnections(); server.close(); }); return server.address().port; };

test('a limit ends the answer as soon as more has arrived, also without a length or with a wrong one', async () => {
  let written = 0;
  const port = await listen(http.createServer((q, s) => {
    s.on('error', () => {});
    if (q.url === '/fits') return s.end(Buffer.alloc(1000, 1));
    if (q.url === '/says') { s.writeHead(200, { 'content-length': 5e6 }); return s.end(Buffer.alloc(5e6)); }
    s.writeHead(200); // in pieces, without a length, and it never ends
    const go = () => { if (s.destroyed) return; written += 65536; if (s.write(Buffer.alloc(65536))) setImmediate(go); else s.once('drain', go); };
    go();
  })), at = `http://127.0.0.1:${port}`;
  const host = onNode();
  assert.equal((await host.http(`${at}/fits`, { limit: 1000 })).body.length, 1000);
  for (const path of ['/fits', '/says']) await assert.rejects(host.http(at + path, { limit: 999 }), { name: 'MailError', code: 'toobig', retry: false }, path);
  await assert.rejects(host.http(`${at}/endless`, { limit: 200000, timeout: 5000 }), { code: 'toobig' });
  assert.ok(written < 20e6, `${written} bytes were read`);
  assert.equal((await host.http(`${at}/says`)).body.length, 5e6, 'no limit, no end');
});

test('the phone passes both wishes on, and counts for itself when the answer is too long all the same', async () => {
  const port = await listen(http.createServer((q, s) => s.end(Buffer.alloc(2000)))), { said, host } = onPhone(), sent = () => said.map((m) => JSON.parse(m)).findLast((m) => m.do === 'http' || m.name === 'http' || m.what === 'http' || JSON.stringify(m).includes('"url"'));
  assert.equal((await host.http(`http://127.0.0.1:${port}/`, { limit: 2000 })).body.length, 2000);
  assert.match(JSON.stringify(sent()), /"limit":2000/); assert.doesNotMatch(JSON.stringify(sent()), /publicOnly/);
  await assert.rejects(host.http(`http://127.0.0.1:${port}/`, { limit: 1999 }), { code: 'toobig', retry: false });
  await host.http(`http://127.0.0.1:${port}/`, {});
  assert.doesNotMatch(JSON.stringify(sent()), /"limit"/);
  await assert.rejects(host.http(`http://127.0.0.1:${port}/`, { publicOnly: true }), { code: 'refused' }, 'this device itself is not public');
  await assert.rejects(host.http('https://name.test/', { publicOnly: true, timeout: 2000 }), (e) => e.name === 'MailError');
  assert.match(JSON.stringify(sent()), /"publicOnly":true/);
});

test('publicOnly: the address that is connected to is the one that is checked', async () => {
  const dir = folder();
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=pictures.test', '-addext', 'subjectAltName=DNS:pictures.test,DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'c.pem'), 'utf8'), seen = [];
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), cert]);
  const web = https.createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (q, s) => {
    seen.push([q.method, q.url, q.headers.host, q.headers['x-a']]);
    if (q.url === '/away') { s.writeHead(302, { location: 'https://localhost/' }); return s.end(); }
    if (q.url === '/slow') return;
    let body = ''; q.on('data', (d) => { body += d; }); q.on('end', () => s.end(q.url === '/big' ? Buffer.alloc(5000) : `got ${body}`));
  });
  let lines = 0; web.on('connection', () => { lines++; });
  const port = await listen(web), host = onNode();
  // This device by name, by address, and in other spellings.
  for (const at of [`https://localhost:${port}/`, `https://127.0.0.1:${port}/`, `https://[::1]:${port}/`, `https://[::ffff:127.0.0.1]:${port}/`, `https://2130706433:${port}/`, 'https://192.168.0.1/', 'https://169.254.169.254/']) {
    await assert.rejects(host.http(at, { publicOnly: true, timeout: 3000 }), { name: 'MailError', code: 'refused', retry: false }, at);
  }
  assert.equal(lines, 0, 'nobody was called');
  assert.equal((await host.http(`https://localhost:${port}/`)).status, 200, 'mail servers at home go on working');
  // A name that is public when it is asked for and private when it is used, which is what the check beforehand cannot see.
  const names = [], lookup = (name, options, done) => { names.push(name); const list = [{ address: '127.0.0.1', family: 4 }]; if (options.all) done(null, list); else done(null, list[0].address, 4); };
  const turned = { ...host, resolve: async (name, type) => (type === 'A' ? ['93.184.216.34'] : []), http: (url, o) => publicRequest(new URL(url), o, { lookup }) };
  lines = 0;
  await assert.rejects(fetchPicture(turned, 'https://pictures.example/a.png'), { code: 'refused' });
  assert.deepEqual([names, lines], [['pictures.example'], 0]);
  // And what a public address gets, with this server in the part of one.
  const get = (path, o = {}) => publicRequest(new URL(`https://pictures.test:${port}${path}`), { timeout: 5000, ...o }, { lookup, refuse: () => false });
  const r = await get('/a?b=1', { method: 'POST', body: 'x=1', headers: { 'X-A': 'y' } });
  assert.deepEqual([r.status, new TextDecoder().decode(r.body), r.body instanceof Uint8Array], [200, 'got x=1', true]);
  assert.deepEqual(seen.at(-1), ['POST', '/a?b=1', `pictures.test:${port}`, 'y']);
  const away = await get('/away');
  assert.deepEqual([away.status, away.headers.location], [302, 'https://localhost/'], 'a redirect is never followed, the caller checks it');
  await assert.rejects(get('/big', { limit: 4999 }), { code: 'toobig' });
  await assert.rejects(get('/slow', { timeout: 150 }), { code: 'timeout' });
  await assert.rejects(publicRequest(new URL(`https://other.test:${port}/`), {}, { lookup, refuse: () => false }), { code: 'tls' });
  await assert.rejects(publicRequest(new URL('https://nowhere.test/'), {}, { lookup: (n, o, done) => done(Object.assign(new Error('no'), { code: 'ENOTFOUND' })) }), { code: 'offline' });
});

test('a picture is asked for with both wishes', async () => {
  let asked;
  const host = { resolve: async () => [], http: async (url, o) => { asked = o; return { status: 404, headers: {}, body: new Uint8Array() }; } };
  await assert.rejects(fetchPicture(host, 'https://pictures.example/a.png', { limit: 77 }), { code: 'notfound' });
  assert.deepEqual([asked.publicOnly, asked.limit, asked.redirect], [true, 77, 'manual']);
});

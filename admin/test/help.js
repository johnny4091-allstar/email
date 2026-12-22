// For the tests: releases signed with a throwaway key, a running server, and a small browser.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { totp, unbase32 } from '../src/totp.js';

export function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'), raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, raw: raw.toString('base64'), id: createHash('sha256').update(raw).digest('hex').slice(0, 16) };
}
/** What tools/release.mjs makes: the file and release.json. `patch` changes the manifest before it is signed. */
export function makeRelease(key, { platform = 'windows', version = '0.2.0', bytes = 5000, notes = 'What is new', patch = {} } = {}) {
  const body = randomBytes(bytes), [a, b, c] = version.split('.').map(Number);
  const manifest = Buffer.from(JSON.stringify({ format: 1, app: 'app.aerogram.mail', platform, arch: platform === 'windows' ? 'x64' : 'any', version, code: a * 1e6 + b * 1e3 + c,
    file: { name: platform === 'windows' ? `Aerogram-Setup-${version}.exe` : `Aerogram-${version}.apk`, size: body.length, sha512: createHash('sha512').update(body).digest('base64') },
    system: platform === 'windows' ? '10.0' : '26', date: '2026-12-22T20:00:00Z', notes, ...patch }));
  const signature = sign(null, Buffer.concat([Buffer.from('aerogram-release-1\n'), manifest]), key.privateKey);
  return { body, name: JSON.parse(manifest).file.name, json: { manifest: manifest.toString('base64'), signature: signature.toString('base64'), key: key.id } };
}

/** A server on a free port, with its clock in the test's hands and quick passwords. */
export async function serve({ folder = mkdtempSync(join(tmpdir(), 'aerogram-updates-')), start = Date.UTC(2026, 11, 22, 10), ...options } = {}) {
  const clock = { t: start }, logged = [];
  let app;
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((go) => { server.listen(0, '127.0.0.1', go).unref(); }); // a test that fails does not hang
  const url = `http://localhost:${server.address().port}`, at = `http://127.0.0.1:${server.address().port}`;
  app = createApp({ folder, url, now: () => clock.t, log: (e) => logged.push(e), cost: { N: 1024, r: 8, p: 1 }, spare: 0, ...options });
  return {
    app, url, at, clock, folder, logged,
    async close(keep) { server.closeAllConnections(); await new Promise((go) => { server.close(go); }); app.close(); if (!keep) rmSync(folder, { recursive: true, force: true }); },
  };
}

/** Keeps cookies and the token like the page does. call() returns { status, body, headers }. */
export function browser(s, { ip } = {}) {
  const jar = new Map();
  const self = {
    jar, csrf: '',
    async raw(method, path, { body, headers = {} } = {}) {
      const res = await fetch(s.at + path, { method, body, redirect: 'manual', headers: { ...(method !== 'GET' && { origin: s.url }), ...(self.csrf && { 'x-csrf': self.csrf }), ...(ip && { 'x-forwarded-for': ip }), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers } });
      for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (v) jar.set(k, v); else jar.delete(k); }
      return res;
    },
    async call(method, path, body, headers = {}) {
      const res = await self.raw(method, `/admin/api${path}`, method === 'GET' ? {} : { body: JSON.stringify(body || {}), headers: { 'content-type': 'application/json', ...headers } });
      const text = await res.text(), value = text ? JSON.parse(text) : null;
      if (value?.csrf) self.csrf = value.csrf;
      return { status: res.status, body: value, code: value?.error?.code, headers: res.headers };
    },
    get: (path) => self.call('GET', path), post: (path, body, headers) => self.call('POST', path, body, headers), del: (path) => self.call('DELETE', path),
    async upload(release, { piece = 2000 } = {}) {
      const begun = await self.post('/uploads', { release: release.json, name: release.name, size: release.body.length });
      if (begun.status !== 200) return begun;
      for (let at = begun.body.got; at < release.body.length; at += piece) {
        const res = await self.raw('PUT', `/admin/api/uploads/${begun.body.id}?at=${at}`, { body: release.body.subarray(at, at + piece) });
        if (!res.ok) return { status: res.status, body: await res.json() };
      }
      return self.post(`/uploads/${begun.body.id}/finish`);
    },
  };
  return self;
}

export const OWNER = { email: 'mara@aurora.example', name: 'Mara Lind', password: 'seven quiet lanterns' };
/** A server with its first owner signed in and one signing key entered. */
export async function ready(options) {
  const s = await serve(options), key = newKey(), owner = browser(s);
  await owner.post('/setup', { code: s.app.setupCode, ...OWNER });
  await owner.post('/settings/keys', { key: key.raw, name: 'Main key', password: OWNER.password });
  return { s, key, owner };
}
export const codeNow = (s, secret, ahead = 0) => totp(unbase32(secret), s.clock.t + ahead * 30000);
/** Uploads and brings out one version. */
export async function out(owner, key, release, change = {}) {
  const made = await owner.upload(makeRelease(key, release));
  if (!made.body?.release) return made;
  const res = await owner.post(`/releases/${made.body.release}/publish`, { channel: 'stable', percent: 20, password: OWNER.password, ...change });
  return { ...res, id: made.body.release };
}
export const ask = async (s, platform = 'windows', channel = 'stable', query = 'v=0.1.0') => { const res = await fetch(`${s.at}/v1/${platform}/${channel}?${query}`); return { status: res.status, body: res.status === 200 ? await res.json() : null, headers: res.headers }; };

/** A request written by hand. send(text) goes on with it, answer() waits for the end of the line. */
export function line(s, text) {
  const c = net.connect(Number(new URL(s.at).port), '127.0.0.1'), parts = [];
  c.on('data', (d) => parts.push(d)); c.on('error', () => {});
  const ended = new Promise((go) => { c.on('close', go); });
  c.write(text);
  return { send: (more) => c.write(more), stop: () => c.pause(), end: () => c.destroy(), answer: async () => { await ended; return Buffer.concat(parts).toString('latin1'); } };
}
/** A request of the admin page that is held open after its first bytes. */
export function held(s, b, path, body) {
  const text = JSON.stringify(body), h = line(s, `POST /admin/api${path} HTTP/1.1\r\nHost: x\r\nOrigin: ${s.url}\r\nX-Csrf: ${b.csrf}\r\nCookie: __Host-session=${b.jar.get('__Host-session')}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${text.length}\r\n\r\n${text.slice(0, 5)}`);
  return { ...h, finish: () => { h.send(text.slice(5)); return h.answer(); } };
}
/** Invites somebody and lets them join. */
export async function joined(s, owner, { email, name, role = 'editor', password, ip }) {
  const { link } = (await owner.post('/people/invite', { email, role, password: OWNER.password })).body, b = browser(s, { ip });
  await b.post('/join', { link: link.split('#join=')[1], name, password });
  return b;
}
export const pause = (ms) => new Promise((go) => { setTimeout(go, ms); });

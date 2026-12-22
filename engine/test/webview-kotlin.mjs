// Kotlin's half of docs/ANDROID-BRIDGE.md played by Node: real sockets, a real database, real files. For the tests of engine/host/webview.js.
import net from 'node:net';
import tls from 'node:tls';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';

const PIECE = 64 * 1024, WINDOW = 1024 * 1024;
const TRUST = /SELF_SIGNED|UNABLE_TO|DEPTH_ZERO|UNTRUSTED/;
const code = (e) => (TRUST.test(e.code) ? 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' : e.code === 'EAI_AGAIN' ? 'ENOTFOUND' : /^(ERR_SSL|EPROTO)/.test(e.code || '') ? 'ERR_SSL_PROTOCOL_ERROR' : e.code || 'ECONNRESET');
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/**
 * `post(message)` sends text or bytes to the page; `receive(message)` takes what the page sends.
 * late(name) -> ms: how long an answer to this request takes.
 */
export function kotlin({ dir, post, ca, hello = {}, late = () => 0, answers = {} }) {
  mkdirSync(join(dir, 'files'), { recursive: true });
  const node = nodeHost({ dir, platform: 'android' });
  const secretsFile = join(dir, 'secrets.json'), secrets = existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, 'utf8')) : {};
  const sockets = new Map(), transfers = new Map(), waiters = [];
  const calls = []; // everything without an answer: notify, alarm, done, log ...
  const count = { requests: 0, frames: 0, mostOnTheWay: 0, mostWaiting: 0 };
  let number = 0, closed = false;
  const say = (message) => { if (!closed) post(message); };
  const tell = (event, data) => say(JSON.stringify({ event, data }));
  const frame = (n, kind, bytes) => { const head = Buffer.alloc(5); head.writeUInt32LE(n); head[4] = kind; say(Buffer.concat([head, bytes])); };
  const file = (id) => { if (!/^[\w-]{1,120}$/.test(id)) throw Object.assign(new Error('Bad file id'), { code: 'invalid' }); return join(dir, 'files', id); };

  function read(n, s) { // the reader of one socket
    s.sock.removeAllListeners('data');
    s.sock.on('data', (d) => {
      for (let i = 0; i < d.length; i += PIECE) { frame(n, 0, d.subarray(i, i + PIECE)); }
      s.waiting += d.length;
      count.mostWaiting = Math.max(count.mostWaiting, s.waiting);
      if (s.waiting >= WINDOW) s.sock.pause();
    });
    s.sock.on('end', () => { if (sockets.get(n) === s) tell('socket-end', { socket: n }); });
    s.sock.on('error', (e) => { if (sockets.get(n) !== s) return; sockets.delete(n); tell('socket-error', { socket: n, code: code(e), message: e.message }); });
    s.sock.on('close', () => { if (sockets.get(n) === s && s.sock.readableEnded === false) { sockets.delete(n); tell('socket-error', { socket: n, code: 'ECONNRESET', message: 'closed' }); } });
  }
  const secureOptions = (host) => ({ servername: net.isIP(host) ? '' : host, host, ca, allowHalfOpen: true });
  const until = (sock, event) => new Promise((resolve, reject) => { sock.once(event, resolve); sock.once('error', reject); sock.once('close', () => reject(Object.assign(new Error('closed'), { code: 'ECONNRESET' }))); });

  /** Bytes in an answer. Big ones follow as file parts, after the answer. */
  const bytesOf = (bytes, after) => {
    if (bytes.length <= WINDOW) return { $b: b64(bytes) };
    const n = ++number, t = { mode: 'read', waiting: 0 };
    transfers.set(n, t);
    after.push(() => pour(n, t, bytes));
    return { $t: n };
  };
  async function pour(n, t, bytes) {
    for (let i = 0; i < bytes.length; i += PIECE) {
      while (t.waiting >= WINDOW) await new Promise((r) => { t.wake = r; });
      const piece = bytes.subarray(i, i + PIECE);
      t.waiting += piece.length;
      count.mostWaiting = Math.max(count.mostWaiting, t.waiting);
      frame(n, 1, piece);
    }
    frame(n, 2, Buffer.alloc(0));
    transfers.delete(n);
  }

  const does = {
    hello: () => { for (const s of sockets.values()) s.sock.destroy(); sockets.clear(); transfers.clear(); return { version: '1.0', online: true, background: false, ...hello }; },
    async db(after, statements) {
      const results = await node.db.run(statements.map(({ sql, params }) => ({ sql, params: params.map((v) => (v && typeof v === 'object' ? Buffer.from(v.$b, 'base64') : v)) })));
      return results.map((r) => ({ ...r, rows: r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? { $b: b64(v) } : v]))) }));
    },
    async connect(after, { host, port, tls: secure, servername }) {
      const sock = secure ? tls.connect({ ...secureOptions(servername || host), host, port }) : net.connect({ host, port, allowHalfOpen: true });
      try { await until(sock, secure ? 'secureConnect' : 'connect'); } catch (e) { sock.on('error', () => {}); sock.destroy(); throw Object.assign(e, { code: code(e) }); }
      sock.removeAllListeners();
      const n = ++number, s = { sock, waiting: 0 };
      sockets.set(n, s);
      after.push(() => read(n, s));
      return { socket: n, address: sock.remoteAddress, ...(secure && { protocol: sock.getProtocol(), cipher: sock.getCipher().standardName }) };
    },
    async 'start-tls'(after, n, servername) {
      const s = sockets.get(n);
      if (!s) throw Object.assign(new Error('closed'), { code: 'ECONNRESET' });
      s.sock.removeAllListeners();
      const sock = tls.connect({ ...secureOptions(servername), socket: s.sock });
      s.sock.on('error', () => {});
      try { await until(sock, 'secureConnect'); } catch (e) { sock.on('error', () => {}); sock.destroy(); s.sock.destroy(); sockets.delete(n); throw Object.assign(e, { code: code(e) }); }
      sock.removeAllListeners();
      s.sock = sock;
      after.push(() => read(n, s));
      return { protocol: sock.getProtocol(), cipher: sock.getCipher().standardName };
    },
    end: (after, n) => { sockets.get(n)?.sock.end(); },
    destroy: (after, n) => { const s = sockets.get(n); sockets.delete(n); s?.sock.destroy(); },
    seen: (after, n, bytes) => {
      const s = sockets.get(n) || transfers.get(n);
      if (!s) return;
      s.waiting -= bytes;
      if (s.waiting < 0) throw new Error('More was confirmed than sent');
      if (s.sock && s.waiting < WINDOW) s.sock.resume();
      s.wake?.();
    },
    async http(after, { url, method, headers, body, timeout, redirect }) {
      try {
        const r = await fetch(url, { method, headers, body: body && typeof body === 'object' ? Buffer.from(body.$b, 'base64') : body ?? undefined, redirect, signal: AbortSignal.timeout(timeout) });
        return { status: r.status, headers: Object.fromEntries(r.headers), body: bytesOf(new Uint8Array(await r.arrayBuffer()), after) };
      } catch (e) { throw Object.assign(new Error(e.message), { code: e.name === 'TimeoutError' ? 'timeout' : /CERT|SELF_SIGNED|ALTNAME/i.test(e.cause?.code || '') ? 'tls' : 'offline' }); }
    },
    'secret-get': (after, k) => secrets[k] ?? null,
    'secret-set': (after, k, v) => { secrets[k] = v; writeFileSync(secretsFile, JSON.stringify(secrets)); },
    'secret-remove': (after, k) => { delete secrets[k]; writeFileSync(secretsFile, JSON.stringify(secrets)); },
    'file-write': (after, id, { $b }) => writeFile(file(id), Buffer.from($b, 'base64')),
    'file-read': async (after, id) => bytesOf(await readFile(file(id)).catch(() => { throw Object.assign(new Error('No such file'), { code: 'notfound' }); }), after),
    'file-remove': (after, id) => rm(file(id), { force: true }),
    async 'file-stream'(after, id, mode) {
      const path = file(id), n = ++number;
      if (mode === 'read') {
        const bytes = await readFile(path).catch(() => { throw Object.assign(new Error('No such file'), { code: 'notfound' }); }), t = { mode, waiting: 0 };
        transfers.set(n, t);
        after.push(() => pour(n, t, bytes));
      } else transfers.set(n, { mode, path, part: `${path}.part`, handle: await open(`${path}.part`, 'w'), work: Promise.resolve() });
      return { transfer: n };
    },
    resolve: (after, name, type) => node.resolve(name, type),
    'redirect-for': () => 'aerogram://signed-in',
  };

  function bytes(message) {
    const n = message.readUInt32LE(0), kind = message[4], data = message.subarray(5);
    count.frames++;
    if (kind === 0) {
      const s = sockets.get(n);
      if (!s) return;
      s.away = (s.away || 0) + data.length;
      count.mostOnTheWay = Math.max(count.mostOnTheWay, s.away);
      s.sock.write(data, (e) => { s.away -= data.length; if (!e && sockets.get(n) === s) tell('sent', { socket: n, bytes: data.length }); });
      return;
    }
    const t = transfers.get(n);
    if (!t) return;
    t.work = t.work.then(async () => {
      if (answers.fullDisk) { transfers.delete(n); await t.handle.close(); await rm(t.part, { force: true }); tell('file-done', { transfer: n, error: { code: 'quota', message: 'There is no room left on this phone.' } }); return; }
      if (data.length) { await t.handle.write(data); tell('sent', { socket: n, bytes: data.length }); }
      if (kind === 2) { transfers.delete(n); await t.handle.close(); await rename(t.part, t.path); tell('file-done', { transfer: n }); }
    }).catch(() => {});
  }

  async function receive(message) {
    if (closed) return;
    if (typeof message !== 'string') return bytes(message);
    const { id, name, args = [] } = JSON.parse(message);
    count.requests++;
    const answer = (data) => { if (id) say(JSON.stringify({ id, ...data })); };
    const after = []; // what may only start once the answer is on its way
    try {
      const wait = late(name);
      if (wait) await new Promise((r) => { setTimeout(r, wait); });
      const job = answers[name] ? () => answers[name](...args) : does[name] && (() => does[name](after, ...args));
      if (!job) { if (id) throw Object.assign(new Error(`No ${name}`), { code: 'unsupported' }); calls.push([name, ...args]); waiters.slice().forEach((w) => w()); return; }
      const result = id && name !== 'seen' ? await job() : job();
      answer({ result: result ?? null });
      after.forEach((fn) => fn());
    } catch (e) { answer({ error: { code: e.code || 'server', message: e.message } }); }
  }
  return {
    receive, tell, calls, count, sockets, transfers, secrets, node,
    /** The next (or an earlier) call by this name that fits. */
    call: (name, fits = () => true, limit = 20000) => new Promise((resolve, reject) => {
      const look = () => { const c = calls.find((x) => x[0] === name && fits(...x.slice(1))); if (c) { stop(); resolve(c.slice(1)); } };
      const timer = setTimeout(() => { stop(); reject(new Error(`No "${name}" from the engine within ${limit} ms`)); }, limit);
      const stop = () => { clearTimeout(timer); const i = waiters.indexOf(look); if (i >= 0) waiters.splice(i, 1); };
      waiters.push(look);
      look();
    }),
    /** The process ends: everything stops at once, as when Android kills the app. */
    kill() { closed = true; for (const s of sockets.values()) { s.sock.on('error', () => {}); s.sock.destroy(); } sockets.clear(); transfers.clear(); node.db.close(); },
  };
}

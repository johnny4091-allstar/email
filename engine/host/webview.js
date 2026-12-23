// The host for Android: the engine runs in a hidden WebView and asks Kotlin for everything the platform has.
// The messages are described in docs/ANDROID-BRIDGE.md. No other file needs to know them.
import { MailError } from '../src/util.js';
import { wakeTimes } from './wake.js';

const PIECE = 64 * 1024, WINDOW = 1024 * 1024; // of socket and file data: size of one message, most that may be on the way
const SMALL = 64 * 1024; // files up to this size travel as text
const DATA = 0, PART = 1, LAST = 2;

// --- bytes in JSON ------------------------------------------------------------------------------------
const fast = typeof Uint8Array.prototype.toBase64 === 'function' && typeof Uint8Array.fromBase64 === 'function';
export function toBase64(bytes) {
  if (fast) return Uint8Array.prototype.toBase64.call(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 24576) out += btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + 24576)));
  return out;
}
export function fromBase64(text) {
  if (fast) return Uint8Array.fromBase64(text);
  const raw = atob(text), out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
const asBytes = (v) => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new TextEncoder().encode(String(v)));

// --- sending with a limit -------------------------------------------------------------------------------
/** Sends bytes piece by piece and waits while too much is on the way. `sent(n)` is Kotlin's confirmation. */
function outlet(post) {
  let away = 0, broken = null, wake = null;
  const change = () => { const w = wake; wake = null; w?.(); };
  const settle = async (limit) => { while (!broken && away > limit) await new Promise((r) => { const before = wake; wake = () => { before?.(); r(); }; }); if (broken) throw broken; };
  return {
    async write(bytes) {
      if (broken) throw broken;
      for (let i = 0; i < bytes.length; i += PIECE) {
        if (away >= WINDOW) await settle(WINDOW - 1);
        const piece = bytes.subarray(i, i + PIECE);
        away += piece.length;
        post(piece);
      }
      // Half of it may still be on the way: enough to keep a fast line busy.
      await settle(WINDOW / 2);
    },
    empty: () => settle(0),
    sent(n) { away = Math.max(0, away - n); change(); },
    close(error) { broken ??= error; change(); },
  };
}

// --- the bridge -----------------------------------------------------------------------------------------
/** `link` is window.AerogramHost. Returns { ask, tell, on, connect, readFile, writeFile, quiet }. */
export function openBridge(link) {
  const waiting = new Map(), listeners = new Map(), ends = new Map(); // ends: socket or transfer number -> who takes its frames and events
  let next = 1;
  const post = (message) => link.postMessage(JSON.stringify(message));
  const tell = (name, ...args) => post({ name, args });
  const ask = (name, ...args) => new Promise((resolve, reject) => { const id = next++; waiting.set(id, { name, resolve, reject }); post({ id, name, args }); });
  const frame = (number, kind, bytes) => {
    const out = new Uint8Array(5 + bytes.length);
    new DataView(out.buffer).setUint32(0, number, true);
    out[4] = kind;
    out.set(bytes, 5);
    link.postMessage(out.buffer);
  };

  link.onmessage = ({ data }) => {
    if (typeof data !== 'string') {
      const number = new DataView(data).getUint32(0, true), kind = new Uint8Array(data, 4, 1)[0];
      ends.get(number)?.frame(kind, new Uint8Array(data, 5)); // frames for something already closed are dropped
      return;
    }
    const m = JSON.parse(data);
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (!w) return;
      if (m.error) w.reject(Object.assign(new Error(m.error.message || m.error.code), { code: m.error.code })); else w.resolve(m.result);
      return;
    }
    const d = m.data || {};
    if (m.event === 'sent') ends.get(d.socket)?.sent(d.bytes);
    else if (m.event === 'socket-end') ends.get(d.socket)?.end();
    else if (m.event === 'socket-error') ends.get(d.socket)?.error(d);
    else if (m.event === 'file-done') ends.get(d.transfer)?.done(d.error);
    else listeners.get(m.event)?.(m.data);
  };

  /** A connection as shims/socket.js wants it. It may be closed before Kotlin has answered. */
  function connect(options, handlers) {
    let number = 0, gone = false, on = handlers;
    const out = outlet((piece) => frame(number, DATA, piece));
    const close = (error) => { gone = true; ends.delete(number); out.close(error); };
    const opened = ask('connect', options).then((info) => {
      number = info.socket;
      if (gone) { tell('destroy', number); return info; }
      ends.set(number, {
        frame: (kind, bytes) => on.data(bytes),
        sent: (n) => { out.sent(n); on.sent(n); },
        end: () => on.end(),
        error: (e) => { close(e); tell('destroy', number); on.error(e); },
      });
      return info;
    });
    return {
      opened,
      listen(handlersNow) { on = handlersNow; },
      write: (bytes) => out.write(bytes),
      async startTls(servername) { await out.empty(); return ask('start-tls', number, servername); },
      seen: (bytes) => { if (!gone) tell('seen', number, bytes); },
      // Waits until everything has left, so that closing afterwards cannot cut off the last words.
      async end() { await out.empty(); if (!gone) tell('end', number); },
      destroy() { if (gone) return; const known = number; close(Object.assign(new Error('The connection was closed'), { code: 'EPIPE' })); if (known) tell('destroy', known); },
    };
  }

  /** Collects the file parts of a transfer into one Uint8Array. */
  const receive = (number) => new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    ends.set(number, {
      frame(kind, bytes) {
        parts.push(bytes); size += bytes.length;
        if (bytes.length) tell('seen', number, bytes.length);
        if (kind !== LAST) return;
        ends.delete(number);
        if (parts.length === 1) return resolve(bytes.slice());
        const all = new Uint8Array(size);
        let at = 0;
        for (const p of parts) { all.set(p, at); at += p.length; }
        resolve(all);
      },
      sent() {}, end() {}, error() {},
      done(error) { if (!error) return; ends.delete(number); reject(Object.assign(new Error(error.message || 'The file could not be read'), { code: error.code })); },
    });
  });
  /** Bytes in an answer: base64 in the text, or a transfer that follows. */
  const bytesOf = (value) => (value == null ? new Uint8Array() : typeof value === 'string' ? new TextEncoder().encode(value) : value.$t ? receive(value.$t) : fromBase64(value.$b || ''));

  async function writeFile(id, bytes) {
    if (bytes.length <= SMALL) { await ask('file-write', id, { $b: toBase64(bytes) }); return; }
    const { transfer } = await ask('file-stream', id, 'write'), out = outlet((piece) => frame(transfer, PART, piece));
    const done = new Promise((resolve, reject) => {
      const failed = (e) => { const x = Object.assign(new Error(e?.message || 'The file could not be saved'), { code: e?.code }); out.close(x); reject(x); };
      ends.set(transfer, { frame() {}, sent: (n) => out.sent(n), end() {}, error: failed, done: (e) => (e ? failed(e) : resolve()) });
    });
    try {
      await Promise.race([out.write(bytes), done]);
      frame(transfer, LAST, new Uint8Array());
      await done;
    } finally { done.catch(() => {}); ends.delete(transfer); }
  }
  return {
    ask, tell, connect, bytesOf, writeFile,
    readFile: async (id) => bytesOf({ $t: (await ask('file-stream', id, 'read')).transfer }),
    on(event, fn) { listeners.set(event, fn); },
    /** Resolves when Kotlin has answered everything it was asked, or after `limit`. */
    async quiet(limit = 5000) {
      const end = Date.now() + limit;
      for (let calm = 0; calm < 3 && Date.now() < end; calm = waiting.size ? 0 : calm + 1) await new Promise((r) => { setTimeout(r, waiting.size ? 20 : 0); });
    },
  };
}

// --- the host -------------------------------------------------------------------------------------------
const isLocal = (u) => u.protocol === 'http:' && u.hostname === '127.0.0.1';
const known = ['offline', 'timeout', 'tls', 'auth', 'signin', 'refused', 'notfound', 'toobig', 'quota', 'unsupported', 'invalid', 'busy', 'server', 'cancelled'];
const value = (v) => {
  if (v === null || typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Uint8Array) return { $b: toBase64(v) };
  if (typeof v === 'bigint' && Number.isSafeInteger(Number(v))) return Number(v);
  throw new TypeError(`A value of type ${typeof v} cannot be saved`); // as node:sqlite does, so that mistakes show up on both
};

/** `hello` is Kotlin's first answer, `services` the client ids that were built in, `updates` config/updates.json. */
export function webviewHost(bridge, hello = {}, services = {}, updates = null) {
  const { ask, tell } = bridge, listeners = {};
  let online = hello.online !== false, signingIn = null;
  const fire = (event, data) => Promise.all([...(listeners[event] || [])].map(async (fn) => fn(data)));
  /** Ask, and turn a refusal into an error that can be shown. */
  const please = (name, ...args) => ask(name, ...args).catch((e) => { throw new MailError(known.includes(e.code) ? e.code : 'server', known.includes(e.code) && e.message !== e.code ? e.message : 'Something went wrong on this device. Please try again.', { cause: e }); });

  /** The phone's own trouble, a full or damaged storage, is something the person can act on. All else is for the log. */
  const storage = (e) => { throw e.code === 'quota' ? new MailError('quota', e.message, { cause: e }) : e.code === 'broken' ? new MailError('server', e.message, { cause: e, retry: false }) : e; };

  const db = {
    async run(statements) {
      const results = await ask('db', statements.map(({ sql, params = [] }) => ({ sql, params: params.map(value) }))).catch(storage);
      for (const r of results) for (const row of r.rows) for (const k in row) if (row[k] !== null && typeof row[k] === 'object') row[k] = fromBase64(row[k].$b);
      return results;
    },
    close() {},
  };
  const wake = wakeTimes({ db, fire, alarm: (at) => tell('alarm', at) });

  /** One request, without following a redirect. */
  async function request(u, { method, headers, body, timeout, limit, publicOnly }) {
    if (u.protocol !== 'https:' && !isLocal(u)) throw new MailError('refused', 'This address does not use a secure connection.');
    if (publicOnly && isLocal(u)) throw new MailError('refused', 'The app does not open addresses in your own network for a message.');
    const text = body == null || typeof body === 'string' || body instanceof URLSearchParams ? body?.toString() ?? null : null;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject({ code: 'timeout' }), timeout + 15000); }); // Kotlin keeps the time; this is for the case that it cannot answer
    try {
      const r = await Promise.race([ask('http', { url: u.href, method, headers, body: body == null || text !== null ? text : { $b: toBase64(asBytes(body)) }, timeout, redirect: 'manual', ...(limit !== undefined && { limit }), ...(publicOnly && { publicOnly }) }), late]);
      const answer = { status: r.status, headers: Object.fromEntries(Object.entries(r.headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)])), body: await Promise.race([bridge.bytesOf(r.body), late]) };
      if (answer.body.length > limit) throw { code: 'toobig' }; // eslint-disable-line no-throw-literal
      return answer;
    } catch (e) {
      if (e.code === 'timeout' || e.code === 'ETIMEDOUT') throw new MailError('timeout', `${u.hostname} did not answer in time.`, { cause: e });
      if (e.code === 'tls' || /CERT|SIGNATURE|SSL/.test(e.code || '')) throw new MailError('tls', `The certificate of ${u.hostname} is not valid.`, { cause: e, retry: false });
      if (e.code === 'invalid') throw new MailError('invalid', `The request to ${u.hostname} could not be sent.`, { cause: e });
      if (e.code === 'toobig') throw new MailError('toobig', `The answer of ${u.hostname} is too large.`, { cause: e });
      if (e.code === 'refused') throw new MailError('refused', e.message, { cause: e });
      throw new MailError('offline', ['offline', 'ENOTFOUND', 'ENETUNREACH'].includes(e.code) && e.message !== e.code && e.message ? e.message : `Could not reach ${u.hostname}.`, { cause: e }); // Kotlin knows why
    } finally { clearTimeout(timer); late.catch(() => {}); }
  }

  // New versions: engine/src/updates.js decides, Kotlin loads the package and hands it to Android.
  let heard = null;
  bridge.on('update-progress', (d) => heard?.(d.bytes));
  bridge.on('update-ended', (d) => { fire('update-ended', d); });
  const update = hello.update && {
    ...hello.update, config: updates, busy: () => !!signingIn, metered: () => ask('metered').catch(() => false),
    async download(url, { name, size, sha512, progress, signal }) {
      const stop = () => tell('update-stop');
      heard = progress; signal.addEventListener('abort', stop, { once: true });
      try { return (await please('update-download', { url, name, size, sha512 })).file; } finally { heard = null; signal.removeEventListener('abort', stop); }
    },
    install: (file, { version, code, file: { size, sha512 } }) => please('update-install', { file, version, code, size, sha512 }),
    async hold(job) { if (!job || job.file) tell('update-hold', job?.file ?? null); },
  };

  const host = {
    ...(update && { update }),
    platform: 'android', version: hello.version || '0', services: { ...services, ...hello.services }, db,
    net: { connect: bridge.connect },
    /** Redirects are followed here, with the rules a browser has, so that Kotlin's web library makes no difference. */
    async http(url, { method = 'GET', headers = {}, body, timeout = 30000, redirect = 'follow', limit, publicOnly } = {}) {
      let u = new URL(url), send = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      if (typeof body === 'string' && !send['content-type']) send['content-type'] = 'text/plain;charset=UTF-8';
      if (body instanceof URLSearchParams && !send['content-type']) send['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      const end = Date.now() + timeout;
      for (let hops = 0; ; hops++) {
        const r = await request(u, { method, headers: send, body, timeout: Math.max(1, end - Date.now()), limit, publicOnly });
        const to = [301, 302, 303, 307, 308].includes(r.status) && r.headers.location;
        if (!to || redirect === 'manual' || publicOnly) return r;
        if (redirect === 'error' || hops >= 20) throw new MailError('offline', `Could not reach ${u.hostname}.`);
        let target;
        try { target = new URL(to, u); } catch { throw new MailError('offline', `Could not reach ${u.hostname}.`); }
        if (r.status === 303 ? !['GET', 'HEAD'].includes(method) : [301, 302].includes(r.status) && method === 'POST') { method = 'GET'; body = undefined; send = Object.fromEntries(Object.entries(send).filter(([k]) => !/^content-/.test(k))); }
        if (target.origin !== u.origin) { const { authorization: _a, cookie: _c, 'proxy-authorization': _p, ...rest } = send; send = rest; }
        u = target;
      }
    },
    secrets: { get: async (k) => (await please('secret-get', k)) ?? null, set: async (k, v) => { await please('secret-set', k, v); }, remove: async (k) => { await please('secret-remove', k); } },
    files: {
      write: (id, bytes) => bridge.writeFile(id, asBytes(bytes)).catch(storage),
      read: (id) => bridge.readFile(id).catch((e) => { throw e.code === 'notfound' ? Object.assign(e, { code: 'ENOENT' }) : e; }), // the code Node gives
      remove: async (id) => { await ask('file-remove', id); },
      pick: (options = {}) => please('file-pick', options),
      save: (id, name, type) => please('file-save', id, name, type),
      open: (id, name, type) => please('file-open', id, name, type),
      share: (id, name, type) => please('file-share', id, name, type),
    },
    async resolve(name, type) { try { return (await Promise.race([ask('resolve', name, type), new Promise((r) => { setTimeout(r, 10000, []); })])) || []; } catch { return []; } },
    signIn(url, redirect) {
      host.cancelSignIn();
      return new Promise((resolve, reject) => { signingIn = reject; please('sign-in', url, redirect).then(resolve, reject).finally(() => { if (signingIn === reject) signingIn = null; }); });
    },
    cancelSignIn() { if (!signingIn) return; signingIn(new MailError('cancelled', 'Signing in was stopped.')); signingIn = null; tell('sign-in-cancel'); },
    redirectFor: (provider) => please('redirect-for', provider),
    googleToken: ({ drop, refused = drop, ...options } = {}) => please('google-token', { ...options, ...(refused && { refused }) }),
    notify: async (n) => tell('notify', n), dismiss: async (id) => tell('dismiss', id), badge: async (count) => tell('badge', count),
    openExternal: async (url) => { if (/^(https|mailto):/i.test(url)) tell('browse', url); },
    online: () => online,
    on: (event, fn) => { (listeners[event] ??= new Set()).add(fn); return () => listeners[event].delete(fn); },
    fire,
    wakeAt: wake.wakeAt,
    /** Wake the parts whose time has come, and wait for them. For background runs. */
    wakeDue: wake.due,
    log: (level, text) => tell('log', level, String(text).slice(0, 4000)),
    close: wake.close,
  };
  bridge.on('online', () => { if (!online) { online = true; fire('online'); } });
  bridge.on('offline', () => { if (online) { online = false; fire('offline'); } });
  bridge.on('resume', () => fire('resume'));
  return host;
}

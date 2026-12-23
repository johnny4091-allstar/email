// Runs the mail engine in its own process, away from the window. Talks to the interface over a message port,
// and asks the main process for what only it can do: encrypted secrets, dialogs, notifications, the browser.
import http from 'node:http';
import tls from 'node:tls';
import { nodeHost } from '../engine/host/node.js';
import { createEngine } from '../engine/src/index.js';
import { MailError } from '../engine/src/util.js';
import { windowsUpdates } from './updates.mjs';

const { dir, version, extraCa, update } = JSON.parse(process.argv[2]);
// Companies often add their own certificates to Windows, so trust what the computer trusts.
tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('bundled'), ...tls.getCACertificates('system'), ...(extraCa ? [extraCa] : [])])]);

// --- questions to the main process ------------------------------------------------------------------
const waiting = new Map();
let next = 1;
const ask = (name, ...args) => new Promise((resolve, reject) => { const id = next++; waiting.set(id, { resolve, reject }); process.parentPort.postMessage({ id, name, args }); });
const tell = (name, ...args) => { process.parentPort.postMessage({ name, args }); return Promise.resolve(); };

// --- signing in: the browser comes back to an address on this computer ----------------------------------
const DONE = (ok) => `<!doctype html><meta charset="utf-8"><title>Aerogram</title><meta name="viewport" content="width=device-width"><style>body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;background:#0a1430;color:#e8f1f6;font:17px/1.5 system-ui}b{display:block;font-size:24px;color:#63f0b4}</style><p><b>${ok ? 'You are signed in' : 'Not signed in'}</b>${ok ? 'You can close this page and go back to Aerogram.' : 'Go back to Aerogram and try again.'}</p>`;
let door = null; // one sign-in at a time
function closeDoor(error) { if (!door) return; const d = door; door = null; clearTimeout(d.timer); d.servers.forEach((s) => s.close()); if (error) d.reject?.(error); }
async function openDoor(name) {
  closeDoor(new MailError('cancelled', 'Signing in was started again.'));
  const d = { servers: [] };
  const answer = (req, res) => {
    const url = new URL(req.url, d.base);
    if (req.method !== 'GET' || (!url.searchParams.has('code') && !url.searchParams.has('error'))) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", connection: 'close' });
    res.end(DONE(url.searchParams.has('code')), () => { d.resolve?.(url.href); closeDoor(); });
    ask('focus').catch(() => {});
  };
  const listen = (address, port) => new Promise((resolve, reject) => { const s = http.createServer(answer); s.once('error', reject); s.listen(port, address, () => { d.servers.push(s); resolve(s.address().port); }); });
  const port = await listen('127.0.0.1', 0);
  await listen('::1', port).catch(() => {}); // Windows may look up localhost as ::1 first
  d.base = `http://${name}:${port}`;
  door = d;
  return d.base;
}

const host = nodeHost({
  dir, version, platform: 'windows', services: SERVICES, // eslint-disable-line no-undef -- filled in by tools/build.mjs
  shell: {
    secrets: { get: (k) => ask('secret-get', k), set: (k, v) => ask('secret-set', k, v), remove: (k) => ask('secret-remove', k) },
    files: { pick: (o) => ask('file-pick', o), save: (id, name, type) => ask('file-save', id, name, type), open: (id, name, type) => ask('file-open', id, name, type), share: (id, name, type) => ask('file-save', id, name, type) },
    redirectFor: (provider) => openDoor(provider === 'microsoft' ? 'localhost' : '127.0.0.1'),
    signIn: (url) => new Promise((resolve, reject) => {
      if (!door) return reject(new MailError('cancelled', 'Signing in was stopped.'));
      Object.assign(door, { resolve, reject, timer: setTimeout(() => closeDoor(new MailError('timeout', 'Signing in took too long. Please try again.', { retry: false })), 10 * 60 * 1000) });
      tell('browse', url);
    }),
    cancelSignIn: () => closeDoor(new MailError('cancelled', 'Signing in was stopped.')),
    notify: (n) => tell('notify', n), dismiss: (id) => tell('dismiss', id), badge: (count) => tell('badge', count),
    openExternal: (url) => tell('browse', url),
    online: () => online,
    log: (level, text) => tell('log', level, text),
  },
});
host.cancelSignIn = () => closeDoor(new MailError('cancelled', 'Signing in was stopped.'));
host.update = windowsUpdates({ ...update, version, config: UPDATES, busy: () => !!door, ask: (...job) => ask('update-install', ...job) }); // eslint-disable-line no-undef -- filled in by tools/build.mjs

// --- the interface --------------------------------------------------------------------------------------
let online = true, ui = null, engine = null;
const queued = []; // events that happened before the interface was there: a tapped notification, a mailto link
const send = (event, data) => { if (ui) ui.postMessage(JSON.stringify({ event, data })); else if (event === 'open' || event === 'compose') queued.push([event, data]); };
const ready = createEngine(host).then((e) => { engine = e; e.on(send); e.start().catch((x) => host.log('error', `start: ${x?.stack || x}`)); return e; });
ready.catch((e) => { host.log('error', `engine: ${e?.stack || e}`); tell('broken', e.message); });

process.parentPort.on('message', async ({ data, ports }) => {
  if (data.id) { const w = waiting.get(data.id); waiting.delete(data.id); if (w) { if (data.error) w.reject(new MailError(data.error.code || 'server', data.error.message, { retry: data.error.code === 'busy' })); else w.resolve(data.result); } return; }
  if (data.kind === 'port') {
    ui?.close();
    ui = ports[0];
    ui.on('message', async ({ data: text }) => { const from = ui, { id, method, params } = JSON.parse(text); const answer = await ready.then((e) => e.call(method, params), () => ({ error: { code: 'server', message: 'The mailbox on this computer cannot be opened.' } })); from.postMessage(JSON.stringify({ id, ...answer })); });
    ui.start();
    queued.splice(0).forEach(([e, d]) => send(e, d));
  }
  if (data.kind === 'event') send(data.event, data.data);
  if (data.kind === 'call') ready.then((e) => e.call(data.method, data.params), () => {});
  if (data.kind === 'online') { if (online !== data.online) { online = data.online; host.fire(online ? 'online' : 'offline'); } }
  if (data.kind === 'resume') host.fire('resume');
  if (data.kind === 'stop') { await Promise.race([ready.then((e) => e.stop(), () => {}), new Promise((r) => { setTimeout(r, 16000); })]); host.db.close(); process.exit(0); }
});

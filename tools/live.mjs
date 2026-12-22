// The app in an ordinary browser window, joined to the real engine: for development and for tests on this machine only.
//
//   NODE_EXTRA_CA_CERTS=/var/lib/aerogram-test/ca.pem node tools/live.mjs [--port 4300] [--data folder] [--services file.json] [--pick folder] [--platform windows|android]
//
// Open http://127.0.0.1:4300. Without --data everything is forgotten at the end.
//   --pick       "Attach files" takes every file in this folder, as if the person had chosen them
//   --services   client ids and test addresses, in the form of config/services.json
// Tests can look and act: GET /told (what the app asked the system to do), POST /act {"event":"open","data":{…}} or {"fire":"offline"} or {"call":"notificationAction","params":{…}}.
// The secrets are kept in plain text beside the data here. The real apps encrypt them.
import http from 'node:http';
import { copyFile, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, normalize, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nodeHost } from '../engine/host/node.js';
import { createEngine } from '../engine/src/index.js';
import { POLICY, appPage } from './build.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const ROOT = normalize(fileURLToPath(new URL('..', import.meta.url))), PORT = Number(arg('port', 4300));
const DATA = arg('data') || await mkdtemp(join(tmpdir(), 'aerogram-live-')), PICK = arg('pick'), platform = arg('platform', 'windows');
mkdirSync(join(DATA, 'files'), { recursive: true });

// --- the system, played by a list ----------------------------------------------------------------------
const told = [], note = (what) => (...args) => { told.push({ at: Date.now(), what, args }); if (told.length > 1000) told.shift(); };
let online = true;
const secretsFile = join(DATA, 'secrets.json'), secrets = existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, 'utf8')) : {};
const keep = () => writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
const host = nodeHost({
  dir: DATA, platform, version: 'live', services: arg('services') ? JSON.parse(await readFile(arg('services'), 'utf8')) : {},
  shell: {
    secrets: { get: async (k) => secrets[k] ?? null, set: async (k, v) => { secrets[k] = v; keep(); }, remove: async (k) => { delete secrets[k]; keep(); } },
    files: {
      async pick({ multiple = true } = {}) {
        note('pick')();
        const names = PICK ? (await readdir(PICK)).slice(0, multiple ? 50 : 1) : [];
        return Promise.all(names.map(async (name) => { const id = `f-${randomUUID()}`; await copyFile(join(PICK, name), join(DATA, 'files', id)); return { id, name, type: '', size: (await stat(join(PICK, name))).size }; }));
      },
      save: async (id, name, type) => { note('save')(id, name, type); return { saved: true, name: basename(name) }; },
      open: async (id, name, type) => { note('open')(id, name, type); return { opened: true }; },
      share: async (id, name, type) => { note('share')(id, name, type); return { saved: true }; },
    },
    redirectFor: () => 'http://127.0.0.1:1/',
    // The test provider signs in at once and answers with the address to return to.
    signIn: async (url) => { note('signIn')(url.split('?')[0]); return (await fetch(url, { redirect: 'manual' })).headers.get('location'); },
    notify: async (n) => note('notify')(n), dismiss: async (id) => note('dismiss')(id), badge: async (n) => note('badge')(n), openExternal: async (url) => note('openExternal')(url),
    online: () => online,
    log: (level, text) => { note('log')(level, text); if (level !== 'debug') console.log(level, text); },
  },
});
const engine = await createEngine(host), pages = new Set();
engine.on((event, data) => pages.forEach((res) => res.write(`data: ${JSON.stringify(JSON.stringify({ event, data }))}\n\n`)));
engine.start().catch((e) => console.log('error', `start: ${e.stack}`));

// --- the page ----------------------------------------------------------------------------------------------
const BRIDGE = `(() => { // stands in for the preload script of the Windows app
  let listener = null; const unread = [], self = Math.random().toString(36).slice(2), give = (t) => { if (listener) listener(t); else unread.push(t); };
  const line = new EventSource('/line?' + self); const ready = new Promise((r) => { line.onopen = r; }); line.onmessage = (e) => give(JSON.parse(e.data));
  let last = ready; const settings = { tray: true, startWithWindows: false, defaultMail: false, version: 'live' };
  window.aerogram = { platform: ${JSON.stringify(platform)}, post: (text) => { last = last.then(() => fetch('/post?' + self, { method: 'POST', body: text })); }, listen: (fn) => { listener = fn; unread.splice(0).forEach(fn); },
    shell: { look() {}, get: async () => ({ ...settings }), set: async (p) => ({ ...Object.assign(settings, p) }), print: async (html, title) => { await fetch('/print', { method: 'POST', body: JSON.stringify({ html, title }) }); return true; } } };
})();`;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const lines = new Map();
const read = async (req) => { const parts = []; for await (const p of req) parts.push(p); return Buffer.concat(parts).toString(); };
http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`), json = (x) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(x)); };
  if (req.headers.host !== `127.0.0.1:${PORT}` && req.headers.host !== `localhost:${PORT}`) return res.writeHead(403).end();
  if (req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(req.headers.origin)) return res.writeHead(403).end();
  const self = url.search.slice(1);
  try {
    if (url.pathname === '/line') { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }); res.write(':\n\n'); pages.add(res); lines.set(self, res); return req.on('close', () => { pages.delete(res); lines.delete(self); }); }
    if (url.pathname === '/post') {
      const { id, method, params } = JSON.parse(await read(req));
      res.end();
      const answer = await engine.call(method, params);
      return lines.get(self)?.write(`data: ${JSON.stringify(JSON.stringify({ id, ...answer }))}\n\n`);
    }
    if (url.pathname === '/print') { note('print')(JSON.parse(await read(req))); return res.end(); }
    if (url.pathname === '/told') return json(told);
    if (url.pathname === '/act' && req.method === 'POST') {
      const a = JSON.parse(await read(req));
      if (a.fire) { if (a.fire !== 'resume') online = a.fire === 'online'; host.fire(a.fire); }
      if (a.event) pages.forEach((p) => p.write(`data: ${JSON.stringify(JSON.stringify({ event: a.event, data: a.data }))}\n\n`));
      return json(a.call ? await engine.call(a.call, a.params) : { ok: true });
    }
    if (url.pathname === '/bridge.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(BRIDGE);
    const path = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname), file = normalize(join(ROOT, path));
    if (!/^\/(index\.html|js\/|css\/|vendor\/)/.test(path) || !file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep) || !existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    if (path !== '/index.html') return res.end(await readFile(file));
    return res.end(appPage(await readFile(file, 'utf8'), POLICY.replace("connect-src 'none'", "connect-src 'self'")).replace(/<script /, '<script src="/bridge.js"></script>\n<script '));
  } catch (e) { console.log('error', e.stack); if (!res.headersSent) res.writeHead(500); res.end(); }
}).listen(PORT, '127.0.0.1', () => console.log(`Aerogram live on http://127.0.0.1:${PORT} (data in ${DATA})`));
const end = async () => { await Promise.race([engine.stop(), new Promise((r) => { setTimeout(r, 3000); })]); process.exit(0); };
process.on('SIGINT', end); process.on('SIGTERM', end);
await writeFile(join(DATA, 'live.pid'), String(process.pid));

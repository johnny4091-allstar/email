// The update server: what the apps ask, the download page, and the admin page with its requests.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createAuth, DEVICE, SESSION } from './auth.js';
import { createCounts } from './counts.js';
import { isFull, note, openDb } from './db.js';
import { addressOf, cookie, cookies, pathOf, rangeOf, readJson, refuse, Refusal, SAFE, sendJson } from './http.js';
import { crowd, limits } from './limits.js';
import { downloadPage } from './page.js';
import { privacyPage } from './privacy.js';
import { createReleases, keyId, keysIn } from './releases.js';
import { CHANNELS, PLATFORMS } from '../public/js/words.js';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  windows: 'application/vnd.microsoft.portable-executable', android: 'application/vnd.android.package-archive' };
const PIECE = 32e6; // the page sends pieces of 8 MB, small enough for the proxies people put in front
const OPEN = { one: 20, all: 300 }; // downloads at the same time: from one address, and in all
const LOW = 1e9; // less room than this is worth a word

/** All of the page in memory, so no address from outside ever becomes a file name. */
function assets(root) {
  const found = new Map();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !TYPES[extname(entry.name)]) continue;
    const path = join(entry.parentPath, entry.name), body = readFileSync(path);
    found.set(relative(root, path).split(sep).join('/'), { body, type: TYPES[extname(entry.name)], tag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 20)}"` });
  }
  return found;
}

/**
 * folder: where everything is kept. url: the public address, without a slash at the end. proxy: the header in which a proxy in front tells the visitor's address.
 * patience: how long a sender may take for a request, and stall: how long a download may stand still, in ms. spare: bytes kept free for a full disk.
 * Returns { handle(req, res), setupCode, tick(), sweep(), close() }.
 */
export function createApp({ folder, url, proxy = '', now = Date.now, log = console.error, cost, fetchOptions, patience = 20000, stall = 60000, spare = 16e6 }) {
  for (const f of ['files', 'uploads']) mkdirSync(join(folder, f), { recursive: true, mode: 0o700 });
  // A file that only takes up room. When the disk is full it goes, so that the owner can still sign in, pause a version and delete files.
  const reserve = join(folder, 'reserve'), free = () => { const disk = statfsSync(folder); return disk.bavail * disk.bsize; };
  const keepRoom = () => { if (spare && !existsSync(reserve) && free() > spare * 4) writeFileSync(reserve, Buffer.alloc(spare), { mode: 0o600 }); };
  const makeRoom = () => { if (!existsSync(reserve)) return false; rmSync(reserve); log('The disk is full. The room kept for this moment is used now.'); return true; };
  let quiet = 0; // a full disk is said once a minute, not at every question
  const complain = (error) => { if (Math.abs(Date.now() - quiet) > 60000) { quiet = Date.now(); log(error); } };
  const db = openDb(join(folder, 'updates.db'), { makeRoom, log: complain }), limit = limits(now), files = assets(fileURLToPath(new URL('../public/', import.meta.url)));
  const auth = createAuth({ db, now, limit, cost }), releases = createReleases({ db, now, folder, log, fetchOptions }), counts = createCounts({ db, now }), many = crowd();
  const origin = new URL(url).origin, secure = origin.startsWith('https:');

  releases.wake();
  try { keepRoom(); } catch (error) { log(error); }

  // --- requests of the admin page ---
  const routes = [];
  /** who: 'any', 'new' (signed in, second step may still be missing), 'editor' or 'owner'. `raw` leaves the body alone. */
  const on = (method, path, who, run, { raw } = {}) => routes.push({ method, match: new RegExp(`^/admin/api${path.replace(/:(\w+)/g, '(?<$1>[\\w-]+)')}$`), who, run, raw });
  const enter = (c, { session, device, left }) => {
    c.set.push(cookie('session', session, SESSION.whole / 1000), cookie('device', device, DEVICE / 1000));
    c.token = session; c.me = auth.who(session);
    return { ...state(c), left };
  };
  const person = (me) => ({ id: me.id, email: me.email, name: me.name, role: me.role, second: !!me.second, codes: JSON.parse(me.codes).length });
  const state = (c) => ({ setup: auth.needsSetup(), me: c.me && person(c.me), csrf: c.me && auth.csrf(c.token), demanded: auth.demanded(), url, fresh: !!c.me && now() - c.me.since < 6e5 });
  const linkFor = ({ link, until }) => ({ link: `${url}/admin/#join=${link}`, until });

  on('GET', '/state', 'any', state);
  on('POST', '/setup', 'any', async (c) => enter(c, await auth.setup(c.body, c)));
  on('POST', '/signin', 'any', async (c) => enter(c, await auth.signIn(c.body, c)));
  on('POST', '/link', 'any', (c) => { const { kind, email, name, role, until } = auth.look(c.body.link); return { kind, email, name, role, until }; });
  on('POST', '/join', 'any', async (c) => { const box = await auth.join(c.body); return box.session ? enter(c, box) : { ...state(c), signin: true }; });
  on('POST', '/signout', 'new', (c) => { auth.signOut(c.me); c.set.push(cookie('session', '', 0)); });

  on('POST', '/me/name', 'new', (c) => auth.rename(c.me, c.body));
  on('POST', '/me/password', 'new', async (c) => enter(c, await auth.setPassword(c.me, c.body)));
  on('POST', '/me/second/start', 'new', (c) => auth.startSecond(c.me, c.body));
  on('POST', '/me/second/finish', 'new', (c) => auth.finishSecond(c.me, c.body));
  on('POST', '/me/second/off', 'editor', (c) => auth.dropSecond(c.me, c.body));
  on('POST', '/me/codes', 'editor', (c) => auth.moreCodes(c.me, c.body));
  on('POST', '/me/others', 'new', (c) => { auth.others(c.me); });

  const view = (r, set) => r && releases.view(r, url, set);
  on('GET', '/overview', 'editor', (c) => ({
    keys: db.get('SELECT count(*) AS n FROM keys').n, anyOut: releases.anyOut(), space: room(), proxy: c.me.role === 'owner' ? proxyTrouble(c.req) : null, restored: releases.restored(url), drafts: releases.all().filter((r) => r.state === 'draft').map((r) => view(r)),
    platforms: Object.keys(PLATFORMS).map((id) => {
      const line = (channel) => view(releases.current(id, channel) || null), rest = (channel) => releases.chain(id, channel).slice(1).map((r) => view(r));
      const held = releases.all().filter((r) => r.platform === id && r.state === 'paused').map((r) => view(r));
      return { id, stable: line('stable'), beta: line('beta'), then: { stable: rest('stable'), beta: rest('beta') }, held, days: counts.month(id) };
    }),
  }));
  const room = () => { const n = free(); return { free: n, low: n < LOW }; };
  /** Can the server tell visitors apart? Otherwise somebody who guesses passwords slows down everybody. 'missing': the header it was told is not there. 'unset': there is a proxy it was not told about. 'one': nearly all devices have one address. */
  const proxyTrouble = (req) => {
    if (proxy && !isIP(String(req.headers[proxy] || '').split(',').at(-1).trim())) return 'missing';
    return !proxy && (req.headers['x-forwarded-for'] || req.headers.forwarded) ? 'unset' : many.one() ? 'one' : null;
  };
  on('GET', '/releases', 'editor', () => ({ releases: releases.all().map((r) => view(r)), used: devicesNow() }));
  on('GET', '/releases/:id', 'editor', (c) => ({ release: view(releases.byId(Number(c.params.id))), used: devicesNow(), front: releases.forNew(releases.byId(Number(c.params.id)).platform)?.version || null, activity: log30(db.all('SELECT * FROM activity WHERE release = ? ORDER BY id DESC LIMIT 100', Number(c.params.id))) }));
  on('DELETE', '/releases/:id', 'editor', (c) => releases.discard(c.me, Number(c.params.id)));
  on('POST', '/releases/:id/clear', 'editor', (c) => releases.clear(c.me, Number(c.params.id)));
  /** The password first, then the step, at once and only when this person still may. */
  const withPassword = (run) => async (c) => { await auth.confirm(c.me, c.body.password); return db.tx(() => { c.me = auth.still(c.me); return run(c, Number(c.params.id)); }); };
  on('POST', '/releases/:id/forget', 'owner', withPassword((c, id) => releases.forget(c.me, id)));
  on('POST', '/releases/:id/:step', 'editor', async (c) => {
    const id = Number(c.params.id);
    await releases.act(c.me, id, c.params.step, c.body, { ask: () => auth.confirm(c.me, c.body.password), still: () => auth.still(c.me) });
    return { release: view(releases.byId(id)) };
  });
  on('POST', '/restored', 'editor', withPassword((c) => releases.goOn(c.me)));
  on('POST', '/uploads', 'editor', (c) => releases.begin(c.me, c.body));
  on('POST', '/uploads/elsewhere', 'owner', withPassword((c) => releases.elsewhere(c.me, c.body, () => auth.still(c.me))));
  on('GET', '/uploads/:id', 'editor', (c) => releases.progress(c.me, c.params.id));
  on('PUT', '/uploads/:id', 'editor', (c) => {
    const length = Number(c.req.headers['content-length'] ?? NaN);
    if (!(length <= PIECE)) refuse(413, 'size', 'Send the file in smaller pieces.');
    return releases.piece(c.me, c.params.id, Number(c.query.get('at')), length, c.req);
  }, { raw: true });
  on('POST', '/uploads/:id/finish', 'editor', (c) => releases.finish(c.me, c.params.id));
  on('DELETE', '/uploads/:id', 'editor', (c) => releases.cancel(c.me, c.params.id));

  // New versions brought by whoever holds the signing key, without an account here: the signature says that they may.
  // They only lie ready. Bringing them out stays with the people of this page.
  on('POST', '/deliveries', 'any', (c) => releases.begin(releases.courier(), c.body));
  on('PUT', '/deliveries/:id', 'any', (c) => {
    const length = Number(c.req.headers['content-length'] ?? NaN);
    if (!(length <= PIECE)) refuse(413, 'size', 'Send the file in smaller pieces.');
    return releases.piece(releases.courier(), c.params.id, Number(c.query.get('at')), length, c.req);
  }, { raw: true });
  on('POST', '/deliveries/:id/finish', 'any', (c) => releases.finish(releases.courier(), c.params.id));

  on('GET', '/people', 'owner', () => ({ people: auth.people(), links: auth.links(), demanded: auth.demanded() }));
  on('POST', '/people/invite', 'owner', withPassword((c) => linkFor(auth.invite(c.me, c.body))));
  on('DELETE', '/people/links/:link', 'owner', (c) => auth.uninvite(c.me, c.params.link));
  on('POST', '/people/:id/role', 'owner', withPassword((c, id) => auth.setRole(c.me, id, c.body.role)));
  on('POST', '/people/:id/remove', 'owner', withPassword((c, id) => auth.remove(c.me, id)));
  on('POST', '/people/:id/link', 'owner', withPassword((c, id) => linkFor(auth.passwordLink(c.me, id))));
  on('POST', '/people/:id/second-off', 'owner', withPassword((c, id) => auth.removeSecond(c.me, id)));

  const log30 = (rows) => rows.map((r) => ({ ...r, before: r.before && JSON.parse(r.before), after: r.after && JSON.parse(r.after) }));
  on('GET', '/activity', 'editor', (c) => {
    const before = Number(c.query.get('before')) || Number.MAX_SAFE_INTEGER, kind = new Map([['releases', 'release.*'], ['people', '*']]).get(c.query.get('kind'));
    const rows = db.all(`SELECT * FROM activity WHERE id < ? AND (?2 IS NULL OR (what GLOB 'release.*') = ?3) ORDER BY id DESC LIMIT 51`, before, kind ?? null, kind === 'release.*' ? 1 : 0);
    return { entries: log30(rows.slice(0, 50)), more: rows.length > 50 };
  });

  on('GET', '/settings', 'editor', (c) => {
    const used = db.get('SELECT coalesce(sum(size), 0) AS n FROM releases WHERE stored = 1').n;
    return { url, keys: db.all('SELECT * FROM keys ORDER BY added'), demanded: auth.demanded(), space: { used, ...room() }, you: c.ip, proxy: c.me.role === 'owner' ? proxyTrouble(c.req) : null };
  });
  on('POST', '/settings/keys', 'owner', withPassword((c) => {
    const found = keysIn(c.body.key), name = String(c.body.name || '').trim().slice(0, 60) || 'Signing key';
    if (!found.length) refuse(400, 'publickey', 'There is no public key in this text.', 'It is a line of 44 letters and digits that ends with =. Never enter the private key here.');
    for (const raw of found) {
      const id = keyId(raw);
      if (db.get('SELECT 1 AS yes FROM keys WHERE id = ?', id)) { if (found.length === 1) refuse(409, 'there', 'This key is already here.'); continue; }
      db.run('INSERT INTO keys (id, raw, name, added, by) VALUES (?, ?, ?, ?, ?)', id, raw.toString('base64'), name, now(), c.me.name);
      note(db, { at: now(), by: c.me, what: 'settings.key.add', target: name, after: { id } });
    }
  }));
  on('POST', '/settings/keys/:key/remove', 'owner', withPassword((c) => {
    const key = db.get('SELECT * FROM keys WHERE id = ?', c.params.key);
    if (key) { db.run('DELETE FROM keys WHERE id = ?', key.id); note(db, { at: now(), by: c.me, what: 'settings.key.remove', target: key.name, before: { id: key.id } }); }
  }));
  on('POST', '/settings/second', 'owner', withPassword((c) => auth.demand(c.me, c.body.on === true)));

  /** Devices per platform on the last whole day, or today when there is none. */
  const devicesNow = () => Object.fromEntries(Object.keys(PLATFORMS).map((id) => { const days = counts.month(id); return [id, (days.at(-2).all ? days.at(-2) : days.at(-1))]; }));

  async function api(req, res, path, query, ip) {
    const slow = limit.take(`api:${ip}`, 1200, 6e5);
    if (slow) refuse(429, 'wait', 'Too many requests.', 'Wait a few minutes.', { wait: slow });
    const route = routes.find((r) => r.method === req.method && r.match.test(path)) || refuse(404, 'address', 'There is nothing at this address.');
    const jar = cookies(req), c = { req, ip, query, params: route.match.exec(path).groups || {}, token: jar['__Host-session'], device: jar['__Host-device'], set: [], body: {} };
    // Only this page itself may change something: the browser says where a request comes from, and the token is known to nobody else.
    if (req.method !== 'GET' && req.headers.origin !== origin) refuse(403, 'origin', `This page only works at ${url}/admin/`, 'Open it there.');
    if (!route.raw && req.method === 'POST') c.body = await readJson(req, { ms: patience });
    // Who this is and what they may do is looked at only now: a request that was held open does not keep the rights it began with.
    c.me = auth.who(c.token);
    if (req.method !== 'GET' && c.me && !['/admin/api/signin', '/admin/api/join', '/admin/api/link'].includes(path) && req.headers['x-csrf'] !== auth.csrf(c.token)) refuse(403, 'csrf', 'This page is out of date.', 'Load it again.');
    if (route.who !== 'any') {
      if (!c.me) refuse(401, 'signin', 'You are signed out.', 'Sign in again.');
      if (route.who !== 'new' && auth.demanded() && !c.me.second) refuse(403, 'needs-second', 'The second step is needed here.', 'Set it up first.');
      if (route.who === 'owner' && c.me.role !== 'owner') refuse(403, 'role', 'Only an owner can do this.', 'Ask one of the owners.');
    }
    const value = await route.run(c);
    sendJson(res, value === undefined ? 204 : 200, value, c.set.length ? { 'set-cookie': c.set } : {});
  }

  // --- for everybody ---
  function ask(res, query, platform, channel, ip) {
    if (!Object.hasOwn(PLATFORMS, platform) || !Object.hasOwn(CHANNELS, channel)) refuse(404, 'address', 'There is nothing at this address.');
    const slow = limit.take(`ask:${ip}`, 600, 6e5);
    if (slow) refuse(429, 'wait', 'Too many questions.', null, { wait: slow });
    const version = query.get('v') || '';
    if (query.get('day') === '1') { many.add(ip); counts.add(platform, channel, version); }
    const answer = releases.answer(platform, channel, version, url);
    sendJson(res, answer ? 200 : 204, answer || undefined);
  }
  const loading = new Map(); // address -> how many downloads it has open
  let loads = 0;
  async function download(req, res, id, name, ip) {
    const slow = limit.take(`file:${ip}`, 600, 6e5);
    if (slow) refuse(429, 'wait', 'Too many downloads.', null, { wait: slow });
    const f = releases.file(id, name);
    if (!f || (await stat(f.path).catch(() => null))?.size !== f.size) refuse(404, 'address', 'This file is not here.');
    const tag = `"${id}"`, head = { 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'content-type': TYPES[f.platform], 'content-disposition': `attachment; filename="${f.name}"`,
      'cache-control': 'public, max-age=31536000, immutable', 'accept-ranges': 'bytes', etag: tag, 'cross-origin-resource-policy': 'cross-origin' };
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, head); res.end(); return; }
    const range = req.method === 'GET' && (!req.headers['if-range'] || req.headers['if-range'] === tag) ? rangeOf(req.headers.range, f.size) : null;
    if (range === false) { res.writeHead(416, { ...head, 'content-range': `bytes */${f.size}`, 'content-length': 0 }); res.end(); return; }
    const { start, end } = range || { start: 0, end: f.size - 1 }, open = loading.get(ip) || 0;
    if (req.method === 'GET' && (open >= OPEN.one || loads >= OPEN.all)) refuse(open >= OPEN.one ? 429 : 503, 'busy', 'Too many downloads at the same time.', null, { wait: 60 });
    res.writeHead(range ? 206 : 200, { ...head, 'content-length': end - start + 1, ...(range && { 'content-range': `bytes ${start}-${end}/${f.size}` }) });
    if (req.method === 'HEAD') { res.end(); return; }
    loads++; loading.set(ip, open + 1);
    res.setTimeout(stall, () => res.destroy()); // nobody takes it any more. The apps go on where they were
    try { await pipeline(createReadStream(f.path, { start, end }), res); } finally { loads--; if (loading.get(ip) > 1) loading.set(ip, loading.get(ip) - 1); else loading.delete(ip); }
  }
  function asset(req, res, name, found = files.get(name)) {
    if (!found) refuse(404, 'address', 'There is nothing at this address.');
    const head = { ...SAFE, ...(secure && { 'strict-transport-security': 'max-age=31536000' }), 'cache-control': 'no-cache', etag: found.tag };
    if (req.headers['if-none-match'] === found.tag) { res.writeHead(304, head); res.end(); return; }
    res.writeHead(200, { ...head, 'content-type': found.type, 'content-length': found.body.length });
    res.end(req.method === 'HEAD' ? '' : found.body);
  }
  function front(req, res) {
    const newest = (id) => { const r = releases.forNew(id); return r && { ...r, address: releases.address(r, url), host: r.url && new URL(r.url).hostname }; };
    page(req, res, downloadPage({ windows: newest('windows'), android: newest('android') }));
  }
  function page(req, res, text) {
    const body = Buffer.from(text);
    asset(req, res, '', { body, type: TYPES['.html'], tag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 20)}"` });
  }

  async function route(req, res) {
    const { path, query } = pathOf(req), ip = addressOf(req, proxy);
    if (path.startsWith('/admin/api/')) return api(req, res, path, query, ip);
    if (req.method !== 'GET' && req.method !== 'HEAD') refuse(405, 'method', 'This address can only be read.');
    // Stays 200 on a full disk: hosting services restart what does not answer well here, and the apps still get their answers. /health/room is for a watcher.
    if (path === '/health') { db.get('SELECT 1 AS ok'); return sendJson(res, 200, { ok: true }); }
    if (path === '/health/room') { const { low } = room(); return sendJson(res, low ? 503 : 200, { ok: !low }); }
    let m = /^\/v1\/(\w+)\/(\w+)$/.exec(path);
    if (m) return ask(res, query, m[1], m[2], ip);
    m = /^\/files\/([0-9a-f]{32})\/([A-Za-z0-9._-]+)$/.exec(path);
    if (m) return download(req, res, m[1], m[2], ip);
    if (path === '/') return front(req, res);
    if (path === '/privacy') return page(req, res, privacyPage());
    if (path === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /admin\nDisallow: /files\n'); }
    if (path === '/admin') { res.writeHead(308, { location: '/admin/' }); return res.end(); }
    if (path === '/admin/') return asset(req, res, 'index.html');
    return asset(req, res, path.startsWith('/assets/') ? path.slice(8) : '');
  }
  async function handle(req, res) {
    try { await route(req, res); } catch (error) {
      if (res.headersSent || req.destroyed && !res.writable) { res.destroy(); return; }
      if (!(error instanceof Refusal) && !['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'].includes(error.code)) (isFull(error) ? complain : log)(error);
      const known = error instanceof Refusal ? error : isFull(error) ? new Refusal(507, 'full', 'The disk of the server is full.', 'Nothing was changed. Delete the files of old versions under Releases, or give the server more room.') : new Refusal(500, 'server', 'Something went wrong on the server.', 'Try again. If it stays, look at the output of the server.');
      // A browser reads the answer only after it has sent everything. So a refused piece is taken and thrown away, anything longer is cut off.
      const rest = !req.complete, short = Number(req.headers['content-length']) <= PIECE;
      if (rest && short) req.resume();
      sendJson(res, known.status, { error: { code: known.code, message: known.message, help: known.help || undefined, ...known.more } }, { ...(known.more?.wait && { 'retry-after': known.more.wait }), ...(rest && !short && { connection: 'close' }) });
    }
  }

  return {
    handle, db, auth, releases, counts, setupCode: auth.startSetup(),
    tick: () => releases.tick(),
    async sweep() { auth.sweep(); counts.sweep(); limit.sweep(); await releases.sweep(); keepRoom(); },
    close() { releases.stop(); db.close(); },
  };
}

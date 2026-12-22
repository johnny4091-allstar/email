// Helpers for the sync tests: a mail server with its own user per test, an engine on it, a second mail program, and a
// proxy between them that can take abilities away from the server and cut the connection in the middle of anything.
import { spawn } from 'node:child_process';
import { appendFileSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { ImapFlow } from 'imapflow';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';

export const skip = existsSync('/usr/sbin/dovecot') ? false : 'dovecot is not installed';
export const PASS = 'app-password-1', DAY = 864e5;
export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Wait until fn() gives something, or fail with what it gave last. */
export async function until(fn, what = 'something', ms = 15000) {
  const end = Date.now() + ms;
  for (let last; ;) {
    last = await fn();
    if (last) return last;
    if (Date.now() > end) throw new Error(`Waited too long for ${what}`);
    await sleep(25);
  }
}

// --- the server ---------------------------------------------------------------------------------------------
const free = (p) => new Promise((done) => { const s = net.createServer().once('error', () => done(false)).listen(p, '127.0.0.1', () => s.close(() => done(true))); });
let server = null, own = null, users = 0;
const userName = (n) => `u${process.pid}x${n}@aurora.test`;
/** Dovecot reads its list of users again only when a second has passed, so all of them are made before anybody signs in. */
const makeUsers = () => appendFileSync(`${server.dir}/users`, Array.from({ length: 240 }, (_, i) => `${userName(i + 1)}:{PLAIN}${PASS}::::::\n`).join(''));
export async function startServer(area) {
  if (process.env.AEROGRAM_TEST_DIR) {
    const dir = process.env.AEROGRAM_TEST_DIR, port = Number(/port = (\d+)\s/.exec(readFileSync(`${dir}/dovecot.conf`, 'utf8'))[1]);
    server = { dir, port };
    await sleep(1100); makeUsers(); await sleep(1100);
    return server;
  }
  let base = 0;
  const all = [30000, 32500, 35000, 37500, 40000, 42500, 45000, 47500], first = [...area].reduce((n, c) => n + c.charCodeAt(0), 0) % all.length; // test files run side by side
  for (const b of [...all.slice(first), ...all.slice(0, first)]) if ((await Promise.all([993, 143, 465, 587, 5232, 8080].map((p) => free(b + p)))).every(Boolean)) { base = b; break; }
  if (!base) throw new Error('No free ports for the test server');
  const dir = `/var/lib/aerogram-test-${area}`;
  own = spawn(process.execPath, ['--no-warnings', 'tools/testserver/server.mjs', '--fresh', '--dir', dir, '--base', String(base)], { cwd: join(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((done, fail) => { let s = ''; own.stdout.on('data', (d) => { s += d; if (s.includes('"ready"')) done(); }); own.once('exit', () => fail(new Error('The test server did not start'))); });
  server = { dir, port: base + 143 };
  makeUsers();
  return server;
}
export async function stopServer() {
  if (!own || own.exitCode !== null) return;
  const gone = new Promise((r) => { own.once('exit', r); });
  own.kill('SIGTERM');
  await gone;
}
/** A new, empty mailbox. */
export const newUser = () => userName(++users);
/** For a process that shares the server of another one. */
export const useServer = (port) => { server = { port }; };
export const serverPort = () => server.port;
export const pathOf = (user, folder = 'INBOX') => (folder === 'INBOX' ? `${server.dir}/mail/${user}/INBOX` : `${server.dir}/mail/${user}/.${folder.replaceAll('/', '.')}`);

/** Close whatever a test opened: apps, other mail programs, proxies. */
export async function closeAll(list) { for (const x of list.splice(0).reverse()) await (x.stop ? x.stop() : x.logout ? x.logout().catch(() => {}) : x.close()); }

let serial = 0;
/** A message as text. */
export function letter({ from = 'Ada <ada@example.test>', to = 'me@aurora.test', subject = `Letter ${++serial}`, id = `l${++serial}.${process.pid}@example.test`, date = Date.now(), body = `Body of ${subject}`, refs = [], extra = '', html } = {}) {
  const head = [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, id && `Message-ID: <${id}>`, `Date: ${new Date(date).toUTCString()}`, refs.length && `References: ${refs.map((r) => `<${r}>`).join(' ')}`, refs.length && `In-Reply-To: <${refs.at(-1)}>`, 'MIME-Version: 1.0', extra && extra.trim(), `Content-Type: text/${html ? 'html' : 'plain'}; charset=utf-8`];
  return `${head.filter(Boolean).join('\r\n')}\r\n\r\n${html || body}\r\n`;
}
/** Put messages straight into the mailbox on disk: [{ raw, date, flags }]. `flags` like 'S' (seen), 'F' (flagged). Fast enough for thousands. */
export function store(user, folder, list) {
  const dir = pathOf(user, folder), made = [];
  for (const d of [`${server.dir}/mail/${user}`, dir, `${dir}/cur`, `${dir}/new`, `${dir}/tmp`]) if (!existsSync(d)) { mkdirSync(d, { recursive: true }); made.push(d); }
  if (folder !== 'INBOX' && made.includes(dir)) { writeFileSync(`${dir}/maildirfolder`, ''); made.push(`${dir}/maildirfolder`); }
  const { uid, gid } = mailUser();
  list.forEach(({ raw, date = Date.now(), flags = '' }) => {
    const file = `${dir}/cur/${Math.floor(date / 1000)}.M${String(++serial).padStart(8, '0')}P${process.pid}.test:2,${flags}`;
    writeFileSync(file, raw); utimesSync(file, date / 1000, date / 1000); chownSync(file, uid, gid);
  });
  made.forEach((d) => chownSync(d, uid, gid));
}
let ids = null;
function mailUser() { if (!ids) { const [, , uid, gid] = readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith('mail:')).split(':'); ids = { uid: Number(uid), gid: Number(gid) }; } return ids; }

/** Another mail program on the same mailbox. */
export async function other(user, { port = server.port, ...more } = {}) {
  const c = new ImapFlow({ host: '127.0.0.1', port, secure: false, doSTARTTLS: false, auth: { user, pass: PASS }, logger: false, disableAutoIdle: true, ...more });
  c.on('error', () => {});
  await c.connect();
  c.inside = async (folder, job) => { const lock = await c.getMailboxLock(folder); try { return await job(c); } finally { lock.release(); } };
  /** Subjects in a folder, sorted, with flags when asked. */
  c.subjects = (folder, flags) => c.inside(folder, async () => { await c.noop(); return (c.mailbox.exists ? await c.fetchAll('1:*', { envelope: true, flags: true }) : []).filter((m) => m.envelope).map((m) => m.envelope.subject + (flags ? ` ${[...m.flags].filter((f) => f !== '\\Recent').sort().join(' ')}`.trimEnd() : '')).sort(); });
  c.uidOf = (folder, subject) => c.inside(folder, async () => (await c.search({ subject }, { uid: true }))[0]);
  return c;
}

// --- between the app and the server ---------------------------------------------------------------------------
/**
 * strip: abilities the server shall not have. rules: [{ on: /regex on a command/, do, times }] with do:
 *   'cut-before'  the connection breaks before the server sees the command
 *   'cut-after'   the server does it, the connection breaks before the answer arrives
 *   'cut-half'    the server gets the first half of the upload
 *   'silent'      nothing goes through any more, and nobody says so
 *   a text        this answer instead, e.g. 'NO [OVERQUOTA] full' ('{tag}' is added)
 */
export async function proxy({ port = server.port, strip = [] } = {}) {
  const p = { rules: [], log: [], conns: new Set(), strip, open: true, count: 0 };
  const without = (s) => s.replace(/(\[CAPABILITY |\* CAPABILITY )([^\]\r\n]*)/g, (_, a, list) => a + list.split(' ').filter((c) => !['STARTTLS', 'LITERAL+', 'LITERAL-', ...p.strip].some((x) => c === x || c.startsWith(`${x}=`))).join(' '));
  const srv = net.createServer((app) => {
    if (!p.open) { app.destroy(); return; }
    p.count++;
    const mail = net.connect(port, '127.0.0.1');
    let literal = 0, waiting = null, dead = false, text = '', half = 0;
    const cut = () => { dead = true; app.destroy(); mail.destroy(); p.conns.delete(cut); };
    p.conns.add(cut);
    for (const s of [app, mail]) { s.on('error', () => {}); s.on('close', cut); s.setNoDelay(true); }
    mail.on('data', (d) => {
      if (dead === 'silent') return;
      let s = d.toString('latin1');
      if (waiting) { // hold back everything until the command is done, then cut
        waiting.got += s;
        if (new RegExp(`(^|\\n)${waiting.tag} (OK|NO|BAD)`).test(waiting.got)) cut(); else if (!waiting.quiet && s.startsWith('+')) app.write(d);
        return;
      }
      if (s.includes('CAPABILITY')) s = without(s);
      app.write(Buffer.from(s, 'latin1'));
    });
    app.on('data', (d) => {
      if (dead) return;
      text += d.toString('latin1');
      while (text) {
        if (literal) {
          const part = text.slice(0, half ? Math.min(literal, half) : literal);
          mail.write(Buffer.from(part, 'latin1')); literal -= part.length; text = text.slice(part.length);
          if (half && (half -= part.length) <= 0) { setTimeout(cut, 20); dead = true; return; }
          continue;
        }
        const end = text.indexOf('\r\n');
        if (end < 0) return;
        const line = text.slice(0, end); text = text.slice(end + 2);
        p.log.push(line.replace(/^\S+ /, ''));
        const rule = p.rules.find((r) => r.times !== 0 && r.on.test(line)), lit = /\{(\d+)\+?\}$/.exec(line), tag = line.split(' ')[0];
        if (rule) {
          rule.times = (rule.times ?? 1) - 1; rule.hit = (rule.hit || 0) + 1; rule.then?.();
          if (rule.do === 'cut-before') return cut();
          if (rule.do === 'silent') { dead = 'silent'; return; }
          if (rule.do === 'cut-after') waiting = { tag, got: '' };
          else if (rule.do === 'cut-half') half = Math.ceil(Number(lit?.[1] || 2) / 2);
          else if (rule.do) { app.write(`${tag} ${rule.do}\r\n`); continue; }
        }
        if (lit) literal = Number(lit[1]);
        mail.write(Buffer.from(`${line}\r\n`, 'latin1'));
      }
    });
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  p.port = srv.address().port;
  p.cut = () => [...p.conns].forEach((c) => c());
  p.close = () => { p.cut(); srv.close(); };
  p.rule = (on, act, times = 1, then) => { const r = { on, do: act, times, then }; p.rules.push(r); return r; };
  return p;
}

// --- the app --------------------------------------------------------------------------------------------------
/** An engine with one account per user: users [{ user, port, days, private }]. */
export async function app(list, { dir, start = true, background = false, arrivals } = {}) {
  const home = dir || mkdtempSync(join(tmpdir(), 'aero-sync-')), events = [], host = nodeHost({ dir: home, shell: {} });
  const e = await createEngine(host), { ctx } = e, accounts = [].concat(list).map((u) => (typeof u === 'string' ? { user: u } : u));
  host.log = (level, text) => { if (level === 'error') events.push(['log', text]); };
  ctx.log = host.log;
  e.on((name, data) => events.push([name, data]));
  ctx.parts.accounts.login = async (id) => { const a = accounts.find((x) => x.user === id); return { user: id, pass: a.pass ?? PASS }; };
  ctx.parts.accounts.rejected = async () => false;
  if (arrivals) Object.assign(ctx.parts.arrivals, arrivals);
  for (const a of accounts) if (!(await ctx.store.account(a.user))) await ctx.store.apply([{ kind: 'add', c: 'accounts', item: { id: a.user, email: a.user, name: a.user, folders: [], private: { user: a.user, imap: { host: '127.0.0.1', port: a.port || server.port, security: 'STARTTLS' }, smtp: {}, sync: { days: a.days ?? 90 }, savesSent: false, ...a.private } } }], { from: 'server' });
  const id = accounts[0].user, { store: db } = ctx;
  const x = {
    engine: e, ctx, id, events, dir: home, sync: ctx.parts.sync,
    call: async (method, params) => { const r = await e.call(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; },
    commit: (...ops) => x.call('commit', { ops: ops.map((o) => ({ c: 'messages', kind: 'set', ...o })) }),
    pass: async ({ fail = false } = {}) => { const { ok } = await x.call('sync', { reason: 'asked' }); if (!ok && !fail) throw new Error(`The pass failed: ${JSON.stringify([events.filter(([n]) => n === 'status').at(-1), x.errors()])}`); return ok; },
    /** Everything read, nothing left to do. */
    idle: (ms = 20000) => until(async () => {
      const status = events.filter(([n]) => n === 'status').at(-1)?.[1], left = await ctx.db.get("SELECT 1 FROM messages WHERE dirty > 0 AND wait <= ? AND folder NOT IN ('outbox', 'scheduled') LIMIT 1", [Date.now()]);
      const unread = await ctx.db.get("SELECT 1 FROM folders WHERE json NOT LIKE '%\"filled\":true%' AND json NOT LIKE '%\"virtual\":true%' AND json NOT LIKE '%\"noselect\":true%' LIMIT 1");
      return status?.state === 'idle' && !left && !unread;
    }, 'the app to be done', ms).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify([events.filter(([n]) => n === 'status').at(-1), await ctx.db.all('SELECT path, json FROM folders'), await ctx.db.all('SELECT * FROM messages WHERE dirty > 0'), x.errors()])}`); }),
    all: async (folder, account = id) => (await ctx.db.all('SELECT json FROM messages WHERE deleted = 0 AND account = ? AND (? IS NULL OR folder = ?) ORDER BY date DESC', [account, folder ?? null, folder ?? null])).map((r) => JSON.parse(r.json)),
    subjects: async (folder, account) => (await x.all(folder, account)).map((m) => m.subject).sort(),
    find: async (subject, account) => (await x.all(undefined, account)).find((m) => m.subject === subject),
    folder: async (name) => (await db.account(id)).folders.find((f) => f.name === name),
    toasts: () => events.filter(([n]) => n === 'toast').map(([, d]) => d.text),
    errors: () => events.filter(([n]) => n === 'log').map(([, d]) => d),
    /** The database must make sense whatever happened. */
    check: async () => {
      const dup = await ctx.db.all('SELECT message, COUNT(*) AS n FROM places GROUP BY message HAVING n > 1'), orphans = await ctx.db.all('SELECT * FROM places WHERE message NOT IN (SELECT id FROM messages)'), lost = await ctx.db.all('SELECT id FROM messages WHERE srv IS NOT NULL AND id NOT IN (SELECT message FROM places)');
      return { dup: dup.length, orphans: orphans.length, lost: lost.length };
    },
    stop: async ({ keep = false } = {}) => { await e.stop(); host.db.close(); if (!keep) rmSync(home, { recursive: true, force: true }); },
    /** The app is killed: nothing is closed properly. Returns an app on the same data. */
    crash: async (options) => { await e.stop(); host.db.close(); return app(list, { dir: home, start, ...options }); },
  };
  if (start) { x.started = e.start({ background }); await x.started; }
  return x;
}
/** Both sides have the same messages in the same folders with the same flags. Returns the differences. */
export async function differences(x, client, account = x.id) {
  const server_ = [], here = [], names = new Map((await x.ctx.db.all('SELECT ui, path FROM folders WHERE account = ?', [account])).map((r) => [r.ui, r.path]));
  for (const f of await client.list()) if (!f.flags.has('\\Noselect')) for (const s of await client.subjects(f.path, true)) if (!s.includes('\\Deleted')) server_.push(`${f.path}: ${s.replace(' \\Draft', '')}`); // the app sets that flag, but does not show it
  for (const m of await x.all(undefined, account)) here.push(`${names.get(m.folder) || m.folder}: ${[m.subject, m.answered && '\\Answered', m.flagged && '\\Flagged', !m.unread && '\\Seen'].filter(Boolean).join(' ')}`);
  const count = (list) => { const c = new Map(); list.forEach((s) => c.set(s, (c.get(s) || 0) + 1)); return c; }, a = count(server_), b = count(here);
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => (a.get(k) || 0) !== (b.get(k) || 0)).sort().map((k) => `${k} (server ${a.get(k) || 0}, app ${b.get(k) || 0})`);
}
export const files = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

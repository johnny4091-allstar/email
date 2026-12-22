// Starts the update server. Settings come from the environment, see docs/ADMIN.md.
//   node server.mjs                    runs it
//   node server.mjs backup <folder>    copies everything into a new folder, also while it runs
//   node server.mjs reset <address>    prints a link with which this person sets a new password
import { chmodSync, copyFileSync, existsSync, lchownSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join, resolve } from 'node:path';
import { backup } from 'node:sqlite';
import { createApp } from './src/app.js';
import { createAuth } from './src/auth.js';
import { isFull, openDb, setMeta } from './src/db.js';
import { limits } from './src/limits.js';
import { size } from './public/js/words.js';

const env = process.env, stop = (text) => { console.error(text); process.exit(1); };
process.umask(0o077); // what is written here is nobody else's business
const folder = resolve(env.AEROGRAM_ADMIN_DATA || stop('Set AEROGRAM_ADMIN_DATA to the folder where the update server keeps its data.'));
const port = Number(env.PORT || 8080), host = env.HOST || '127.0.0.1', url = (env.AEROGRAM_ADMIN_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, '');
let to;
try { to = new URL(url); } catch { stop(`AEROGRAM_ADMIN_URL is not an address: ${url}`); }
if (to.origin !== url) stop('AEROGRAM_ADMIN_URL must be like https://updates.example, without anything behind the name.');
const proxy = (env.AEROGRAM_ADMIN_PROXY || '').replace(/^0$/, '').toLowerCase();
if (!/^[a-z0-9-]*$/.test(proxy)) stop('AEROGRAM_ADMIN_PROXY must be 1 or the name of a header like x-real-ip.');
if (to.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(to.hostname)) stop('AEROGRAM_ADMIN_URL must begin with https://. Without it, passwords would travel readable for others.');

// In a container it begins as root, because a fresh volume belongs to root. It makes the folder its own and is an ordinary user from then on.
if (env.AEROGRAM_ADMIN_USER && process.getuid?.() === 0) {
  const [uid, gid] = /^\d+:\d+$/.test(env.AEROGRAM_ADMIN_USER) ? env.AEROGRAM_ADMIN_USER.split(':').map(Number) : stop('AEROGRAM_ADMIN_USER must be two numbers like 1000:1000.');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Looked at as that user, without touching anything: a second process in the container may be at work in the same folder.
  process.seteuid(uid);
  let fine = false;
  try { fine = allOf(folder, uid); } catch { /* something in it is closed to this user */ } finally { process.seteuid(0); }
  if (!fine) hand(folder, uid, gid);
  process.setgroups([gid]); process.setgid(gid); process.setuid(uid);
}

function allOf(path, uid) {
  const at = lstatSync(path, { throwIfNoEntry: false }); // a piece of an upload may go while we look
  return !at || (at.uid === uid && (!at.isDirectory() || readdirSync(path).every((name) => allOf(join(path, name), uid))));
}
/** Hands everything to the user. This root may change owners but not look into the folders of others, so each folder is root's until all in it is done. */
function hand(path, uid, gid) {
  if (lstatSync(path).isDirectory()) { lchownSync(path, 0, 0); for (const name of readdirSync(path)) hand(join(path, name), uid, gid); }
  lchownSync(path, uid, gid);
}

const [command, what] = process.argv.slice(2);
if (command === 'backup') await copy(what);
else if (command === 'reset') reset(what);
else if (command) stop(`There is no command "${command}". Use backup or reset, or none to start the server.`);
else start();

async function copy(target) {
  if (!target) stop('Name a new folder: node server.mjs backup <folder>');
  if (existsSync(target)) stop(`${target} is already there. Name a new folder.`);
  if (!existsSync(join(folder, 'updates.db'))) stop(`There is no update server in ${folder}.`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const from = join(folder, 'files'), to = join(target, 'files'), sizeOf = (path) => statSync(path, { throwIfNoEntry: false })?.size || 0;
  const need = (bytes) => { const disk = statfsSync(target), free = disk.bavail * disk.bsize; if (free < bytes + 50e6) throw new Error(`There is not enough room: the copy needs ${size(bytes)}, and ${size(free)} are free. Name a folder on another disk.`); };
  try {
    need(sizeOf(join(folder, 'updates.db')) + sizeOf(join(folder, 'updates.db-wal')));
    const db = openDb(join(folder, 'updates.db'));
    await backup(db.raw, join(target, 'updates.db')); // the database first: a file it does not know yet does no harm
    db.close();
    const made = openDb(join(target, 'updates.db'));
    setMeta(made, 'copied', Date.now()); // a server that starts from it waits until somebody has looked
    made.close();
    mkdirSync(to, { mode: 0o700 });
    // On the same disk a package gets a second name and takes no room. It is never written to again, so both stay as they are.
    const rest = readdirSync(from).filter((name) => { try { linkSync(join(from, name), join(to, name)); return false; } catch (error) { return error.code !== 'ENOENT'; } });
    need(rest.reduce((sum, name) => sum + sizeOf(join(from, name)), 0));
    for (const name of rest) copyFileSync(join(from, name), join(to, name));
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    stop(isFull(error) ? 'The disk is full. Nothing was copied. Name a folder on another disk.' : `Nothing was copied. ${error.message}`);
  }
  console.log(`Copied to ${resolve(target)}. It holds the password hashes and second steps: keep it where only you can read it, and not on this disk alone.`);
}

function reset(email) {
  if (!email) stop('Name the person: node server.mjs reset name@company.example');
  const db = openDb(join(folder, 'updates.db'));
  const box = createAuth({ db, now: Date.now, limit: limits(Date.now) }).resetLink(email);
  db.close();
  if (!box) stop(`Nobody signs in with ${email}.`);
  console.log(`Open this address within an hour to set a new password. The second step is switched off with it, turn it on again afterwards.\n\n  ${url}/admin/#join=${box.link}\n`);
}

function start() {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try { chmodSync(folder, 0o700); } catch { /* a mounted folder may belong to somebody else */ }
  const app = createApp({ folder, url, proxy: proxy === '1' ? 'x-forwarded-for' : proxy });
  const cert = env.AEROGRAM_ADMIN_CERT, key = env.AEROGRAM_ADMIN_KEY, own = cert && key && (() => ({ cert: readFileSync(cert), key: readFileSync(key) }));
  const server = own ? https.createServer(own(), app.handle) : http.createServer(app.handle);
  server.requestTimeout = 600000; // one piece of an upload over a slow line
  server.headersTimeout = 20000;
  server.on('clientError', (error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  server.on('error', (error) => stop(`The server cannot start: ${error.message}`));

  const run = (name, work) => async () => { try { await work(); } catch (error) { console.error(`${name}: ${error.message}`); } };
  const every = [setInterval(run('plan', app.tick), 60000), setInterval(run('tidy', app.sweep), 3600000)];
  if (own) { // a renewed certificate is taken without a restart
    let seen = statSync(cert).mtimeMs;
    every.push(setInterval(run('certificate', () => { const at = statSync(cert).mtimeMs; if (at !== seen) { server.setSecureContext(own()); seen = at; } }), 3600000));
  }
  run('plan', app.tick)(); run('tidy', app.sweep)();

  server.listen(port, host, () => {
    console.log(`Aerogram updates: ${url}/admin/ (listening on ${host}:${port}, data in ${folder})`);
    if (app.setupCode) console.log(`\nFirst start. Open the address above and type this setup code:\n\n  ${app.setupCode}\n`);
  });

  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    every.forEach(clearInterval);
    const last = setTimeout(() => server.closeAllConnections(), 8000); // a cut download goes on where it was
    server.close(() => { clearTimeout(last); app.close(); console.log('Stopped.'); process.exit(0); });
    server.closeIdleConnections();
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}

// The program itself: starting, refusing a bad setup, copying while it runs, the way back in, stopping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, chownSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, browser, newKey, out, OWNER, ready, serve } from './help.js';

const main = fileURLToPath(new URL('../server.mjs', import.meta.url));
const run = (args, env) => new Promise((done) => { execFile(process.execPath, ['--no-warnings', main, ...args], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr })); });
const freePort = () => new Promise((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });

test('it does not start without a folder or with an address that is not safe', async () => {
  assert.match((await run([], {})).text, /AEROGRAM_ADMIN_DATA/);
  const env = { AEROGRAM_ADMIN_DATA: join(tmpdir(), 'aerogram-never-made') };
  for (const url of ['http://updates.example', 'https://updates.example/path', 'updates.example']) { const r = await run([], { ...env, AEROGRAM_ADMIN_URL: url }); assert.equal(r.code, 1); assert.match(r.text, /AEROGRAM_ADMIN_URL/); }
  assert.match((await run([], { ...env, AEROGRAM_ADMIN_PROXY: 'not a header' })).text, /AEROGRAM_ADMIN_PROXY/);
});

test('start, first owner, copy while running, reset link, stop', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'aerogram-updates-')), port = await freePort(), env = { AEROGRAM_ADMIN_DATA: join(folder, 'data'), PORT: String(port) };
  const child = spawn(process.execPath, ['--no-warnings', main], { env: { PATH: process.env.PATH, ...env } });
  let text = '';
  child.stdout.on('data', (d) => { text += d; }); child.stderr.on('data', (d) => { text += d; });
  try {
    for (let i = 0; i < 200 && !/setup code/.test(text); i++) await new Promise((go) => { setTimeout(go, 25); });
    const code = /([A-Z2-7]{4}-){2}[A-Z2-7]{4}/.exec(text)[0], s = { url: `http://localhost:${port}`, at: `http://127.0.0.1:${port}` }, owner = browser(s), key = newKey();
    assert.equal((await owner.post('/setup', { code, ...OWNER })).status, 200);
    await owner.post('/settings/keys', { key: key.raw, password: OWNER.password });
    await out(owner, key, { version: '0.2.0' });

    const copy = await run(['backup', join(folder, 'copy')], env);
    assert.equal(copy.code, 0, copy.text);
    const [name] = readdirSync(join(folder, 'copy', 'files'));
    assert.equal(statSync(join(folder, 'copy', 'files', name)).ino, statSync(join(folder, 'data', 'files', name)).ino); // takes no second room on the same disk
    assert.match((await run(['backup', join(folder, 'copy')], env)).text, /already there/);
    // The copy is a whole data folder: the commands work on it as on the first one.
    const reset = await run(['reset', OWNER.email], { ...env, AEROGRAM_ADMIN_DATA: join(folder, 'copy') });
    assert.match(reset.text, new RegExp(`http://localhost:${port}/admin/#join=[\\w-]{43}`));
    const link = /#join=([\w-]+)/.exec((await run(['reset', OWNER.email], env)).text)[1], back = browser(s);
    assert.equal((await back.post('/join', { link, password: 'nine small islands' })).body.me.name, OWNER.name);
    assert.match((await run(['reset', 'nobody@aurora.example'], env)).text, /Nobody signs in/);

    const ended = new Promise((done) => { child.on('exit', (exit) => done(exit)); });
    child.kill('SIGTERM');
    assert.equal(await ended, 0);
    assert.match(text, /Stopped\./);
    assert.ok(!/198\.|127\.0\.0\.1 -/.test(text));
    assert.deepEqual(readdirSync(join(folder, 'data')).sort(), ['files', 'reserve', 'updates.db', 'uploads']); // nothing is left open
  } finally { child.kill('SIGKILL'); rmSync(folder, { recursive: true, force: true }); }
});

test('the address a hosting service gives counts for the link as well', async () => {
  const { s } = await ready();
  await s.close(true);
  const env = { AEROGRAM_ADMIN_DATA: s.folder, RENDER_EXTERNAL_URL: 'https://aurora-updates.example' };
  try {
    assert.match((await run(['reset', OWNER.email], env)).text, /https:\/\/aurora-updates\.example\/admin\/#join=/);
    assert.match((await run(['reset', OWNER.email], { ...env, AEROGRAM_ADMIN_URL: 'https://updates.example' })).text, /https:\/\/updates\.example\/admin\/#join=/);
  } finally { rmSync(s.folder, { recursive: true, force: true }); }
});

test('a copy that fails leaves nothing behind', async () => {
  const { s, key, owner } = await ready(), copy = join(s.folder, 'copy');
  await out(owner, key, {});
  await s.close(true);
  try {
    mkdirSync(join(s.folder, 'files', 'odd')); // can be neither linked nor copied
    const r = await run(['backup', copy], { AEROGRAM_ADMIN_DATA: s.folder });
    assert.deepEqual([r.code, existsSync(copy)], [1, false]);
    assert.match(r.text, /^Nothing was copied\. [^\n]+\n$/);
  } finally { rmSync(s.folder, { recursive: true, force: true }); }
});

test('a server brought back from a copy offers nothing before somebody has looked', async () => {
  const { s, key, owner } = await ready(), { password } = OWNER;
  const good = await out(owner, key, { version: '0.2.0' }, { percent: 100 }), bad = await out(owner, key, { version: '0.3.0' }, { percent: 100 }), copy = `${s.folder}-copy`;
  await out(owner, key, { version: '0.2.0', platform: 'android' }, { percent: 30, plan: 20 });
  assert.equal((await run(['backup', copy], { AEROGRAM_ADMIN_DATA: s.folder })).code, 0);
  await owner.post(`/releases/${bad.id}/withdraw`); // decided after the copy
  await s.close();
  const back = await serve({ folder: copy }), mara = browser(back);
  try {
    for (const platform of ['windows', 'android']) assert.equal((await ask(back, platform)).status, 204);
    await mara.post('/signin', { email: OWNER.email, password });
    const { restored } = (await mara.get('/overview')).body;
    assert.ok(Math.abs(restored.at - Date.now()) < 60000);
    assert.deepEqual(restored.releases.map((r) => `${r.version} ${r.platform}`).sort(), ['0.2.0 android', '0.2.0 windows', '0.3.0 windows']);
    await mara.post(`/releases/${bad.id}/withdraw`);
    assert.equal((await mara.post('/restored')).code, 'password');
    assert.equal((await mara.post('/restored', { password })).status, 204);
    assert.equal((await mara.get('/overview')).body.restored, null);
    assert.deepEqual([(await ask(back)).body.percent, (await ask(back, 'android')).body.percent], [100, 30]);
    assert.equal(back.app.releases.byId(good.id).state, 'live');
    await back.close(true);
    const later = await serve({ folder: copy }); // only the first start asks
    assert.equal((await ask(later)).status, 200);
    await later.close();
  } finally { rmSync(copy, { recursive: true, force: true }); }
});

// Root in the container may change owners and become somebody else, nothing more: compose.yaml.
const bounded = (() => { try { return process.getuid?.() === 0 && execFileSync('setpriv', ['--version']) && true; } catch { return false; } })();
const box = ['--bounding-set=-all,+chown,+setgid,+setuid', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs'];
const CASES = {
  'a new volume': () => {},
  'a copy brought back, all of it root\'s': (data) => { mkdirSync(join(data, 'files'), { mode: 0o700 }); writeFileSync(join(data, 'files', 'old'), 'x', { mode: 0o600 }); },
  'a copy that kept its owner': (data) => { mkdirSync(join(data, 'files'), { mode: 0o700 }); writeFileSync(join(data, 'files', 'old'), 'x', { mode: 0o600 }); for (const p of ['files/old', 'files']) chownSync(join(data, p), 65534, 65534); },
  'the folder is handed over, its contents are not': (data) => { mkdirSync(join(data, 'files'), { mode: 0o700 }); writeFileSync(join(data, 'files', 'old'), 'x', { mode: 0o600 }); for (const p of ['files', '.']) chownSync(join(data, p), 65534, 65534); },
};
for (const [name, prepare] of Object.entries(CASES)) test(`in a container, ${name}: root only until all belongs to the ordinary user`, { skip: !bounded && 'needs root and setpriv' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'aerogram-updates-')), port = await freePort(), data = join(folder, 'data');
  chmodSync(folder, 0o711); mkdirSync(data, { mode: 0o700 }); prepare(data);
  // This root cannot read what is closed to others, so node and the code lie where everybody may read.
  const node = join(folder, 'node'), app = join(folder, 'app');
  try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
  cpSync(join(dirname(main)), app, { recursive: true, filter: (p) => !/[/\\](test|data|node_modules)$/.test(p) });
  for (const p of [app, ...readdirSync(app, { recursive: true }).map((n) => join(app, n))]) chmodSync(p, 0o755);
  const child = spawn('setpriv', [...box, node, '--no-warnings', join(app, 'server.mjs')], { env: { PATH: process.env.PATH, AEROGRAM_ADMIN_DATA: data, PORT: String(port), AEROGRAM_ADMIN_USER: '65534:65534' } });
  let text = '';
  child.stdout.on('data', (d) => { text += d; }); child.stderr.on('data', (d) => { text += d; });
  try {
    for (let i = 0; i < 400 && !/setup code/.test(text) && child.exitCode === null; i++) await new Promise((go) => { setTimeout(go, 25); });
    assert.match(text, /setup code/);
    for (const p of ['', 'files', 'updates.db', ...(name === 'a new volume' ? [] : ['files/old'])]) assert.equal(statSync(join(data, p)).uid, 65534, p);
    assert.match(readFileSync(`/proc/${child.pid}/status`, 'utf8'), /Uid:\t65534\t65534\t65534\t65534[^]*Groups:\t65534 \n/);
  } finally { child.kill('SIGKILL'); rmSync(folder, { recursive: true, force: true }); }
});

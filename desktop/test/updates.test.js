// The Windows side of updates, as far as it can be tried without Windows: loading, checking, and what is handed to cmd.exe.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../../engine/host/node.js';
import { openDb } from '../../engine/src/db.js';
import { APP, createUpdates, keyId, SIGNED } from '../../engine/src/updates.js';
import { keyedLock, sleep } from '../../engine/src/util.js';
import { checkPublisher, folderFor, installedFor, isMetered, needRoom, updater, wayOf, windowsUpdates } from '../updates.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519'), raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const PACKAGE = randomBytes(700000), sha = (b) => createHash('sha512').update(b).digest('base64'), NAME = 'Aerogram-Setup-0.2.0.exe';

/** Stands in for admin/: answers /v1 and hands out one file, with whatever trouble the test wants. */
async function setup() {
  const x = { file: PACKAGE, asked: [], offered: true, percent: 100, dir: mkdtempSync(join(tmpdir(), 'aero-win-')) };
  const server = http.createServer((q, s) => {
    x.asked.push([q.url, q.headers.range || null]);
    if (q.url.startsWith('/v1/')) {
      x.headers = q.headers;
      if (x.endless) { const more = () => { while (!s.destroyed && s.write('x'.repeat(65536))); }; s.on('drain', more); return void more(); }
      if (x.leads) return void s.writeHead(302, { location: x.leads }).end();
      if (x.down) return void s.writeHead(500).end();
      if (!x.offered) return void s.writeHead(204).end();
      const offer = (version, more) => {
        const m = Buffer.from(JSON.stringify({ format: 1, app: APP, platform: 'windows', arch: 'x64', version, code: 2000, file: { name: NAME, size: PACKAGE.length, sha512: sha(PACKAGE) }, system: '10.0', date: '2026-12-22T20:00:00Z', notes: 'New' }));
        return { manifest: m.toString('base64'), signature: sign(null, Buffer.concat([Buffer.from(SIGNED), m]), privateKey).toString('base64'), key: keyId(raw), file: `${x.url}/files/x`, percent: x.percent, important: false, minimum: null, ...more };
      };
      return void s.end(JSON.stringify(x.newer ? offer('0.3.0', { percent: 5, before: offer('0.2.0') }) : offer('0.2.0')));
    }
    if (x.hops) { x.hops--; return void s.writeHead(302, { location: x.leads || q.url }).end('moved'); }
    if (x.status) return void s.writeHead(x.status).end();
    const from = x.whole ? 0 : Number(/bytes=(\d+)-/.exec(q.headers.range || '')?.[1] || 0), body = x.file.subarray(from);
    s.writeHead(from ? 206 : 200, from ? { 'content-range': `bytes ${from}-${x.file.length - 1}/${x.file.length}` } : {});
    if (x.cut) { const n = x.cut; x.cut = 0; s.write(body.subarray(0, n), () => setTimeout(() => s.destroy(), 30)); } else s.end(body);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r).unref(); });
  x.url = `http://127.0.0.1:${server.address().port}`;
  x.config = { url: x.url, keys: [raw.toString('base64')], page: 'https://www.example/get' };
  x.folder = join(x.dir, 'updates'); x.exe = join(x.dir, 'Program', 'Aerogram.exe');
  mkdirSync(join(x.dir, 'Program')); writeFileSync(x.exe, 'old');
  x.told = [];
  x.make = (more = {}) => windowsUpdates({ folder: x.folder, version: '0.1.0', exe: x.exe, how: 'self', mode: 'CurrentUser', system: '10.0.19045', arch: 'x64', config: x.config, ask: async (...a) => { x.told.push(a); }, run: (file, args, options, done) => done(new Error('no PowerShell here')), ...more });
  x.started = [];
  x.main = (more = {}) => updater({ folder: x.folder, version: '0.1.0', exe: x.exe, mode: 'CurrentUser', system: '10.0.19045', arch: 'x64', config: x.config, env: { SystemRoot: 'C:\\Windows' }, start: (...a) => { x.started.push(a); return { pid: x.pid ?? 999999, on() {}, unref() {} }; }, ...more });
  x.load = (up, more) => up.download(`${x.url}/files/x`, { name: NAME, size: PACKAGE.length, sha512: sha(PACKAGE), ...more });
  x.here = () => (existsSync(x.folder) ? readdirSync(x.folder).sort() : []);
  return x;
}

test('installed, portable, or neither', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aero-way-')), exe = join(dir, 'Aerogram.exe'), is = (more) => wayOf({ packaged: true, exe, env: {}, platform: 'win32', ...more });
  assert.equal(is(), 'page', 'unpacked by hand');
  writeFileSync(join(dir, 'Uninstall Aerogram.exe'), '');
  assert.equal(is(), 'self');
  assert.deepEqual([is({ env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Aerogram-Portable.exe' } }), is({ packaged: false }), is({ platform: 'linux' })], ['page', 'page', 'page']);
  assert.equal(installedFor(exe), ''); writeFileSync(join(dir, 'installed-for.txt'), 'all'); assert.equal(installedFor(exe), 'all');
  assert.equal(folderFor({ env: { LOCALAPPDATA: '/local' }, data: '/data' }), '/local/aerogram-mail-updater');
  assert.equal(folderFor({ env: { LOCALAPPDATA: '/local', AEROGRAM_DATA: '/test' }, data: '/test' }), '/test/updates');
});

test('loads, goes on where it stopped, and finds what is there already', async () => {
  const x = await setup(), up = x.make(), seen = [];
  mkdirSync(x.folder); writeFileSync(join(x.folder, 'installer.exe'), 'left by the installer'); writeFileSync(join(x.folder, 'Aerogram-Setup-0.1.5.exe'), 'older');
  x.cut = 300000;
  await assert.rejects(x.load(up), (e) => e.code === 'offline' && /goes on with it later/.test(e.message));
  assert.deepEqual(x.here(), [`${NAME}.part`]);
  const begun = readFileSync(join(x.folder, `${NAME}.part`)).length;
  assert.ok(begun > 0);
  assert.equal(await x.load(up, { progress: (n) => seen.push(n) }), join(x.folder, NAME));
  assert.deepEqual([x.asked.at(-1)[1], seen[0], seen.at(-1)], [`bytes=${begun}-`, begun, PACKAGE.length]);
  assert.deepEqual([x.here(), readFileSync(join(x.folder, NAME)).equals(PACKAGE)], [[NAME], true]);
  const n = x.asked.length; await x.load(up);
  assert.equal(x.asked.length, n, 'nothing is loaded twice');
  writeFileSync(join(x.folder, NAME), 'damaged'); await x.load(up);
  assert.ok(readFileSync(join(x.folder, NAME)).equals(PACKAGE));
  // A complete file that was not renamed yet, and a server that cannot continue a file.
  await up.hold(null); assert.deepEqual(x.here(), []);
  writeFileSync(join(x.folder, `${NAME}.part`), PACKAGE); const m = x.asked.length; await x.load(up); assert.equal(x.asked.length, m);
  await up.hold(null); writeFileSync(join(x.folder, `${NAME}.part`), PACKAGE.subarray(0, 100)); x.whole = true; await x.load(up);
  assert.deepEqual(x.here(), [NAME]);
});

test('a file that is not the signed one never stays', async () => {
  const x = await setup(), up = x.make();
  x.file = Buffer.concat([PACKAGE, Buffer.alloc(9000)]);
  await assert.rejects(x.load(up), /not the one that was signed/); assert.deepEqual(x.here(), []);
  x.file = randomBytes(PACKAGE.length);
  await assert.rejects(x.load(up), (e) => e.code === 'refused' && !e.retry); assert.deepEqual(x.here(), []);
  x.file = PACKAGE; writeFileSync(join(x.folder, `${NAME}.part`), randomBytes(5000)); // the beginning of something else
  await x.load(up); assert.deepEqual(x.here(), [NAME]);
  await up.hold(null); x.status = 404;
  await assert.rejects(x.load(up), (e) => e.code === 'server' && e.retry);
  for (const name of ['../evil.exe', 'a.bat', 'C:\\a.exe', '-a.exe']) await assert.rejects(x.load(up, { name }), /not a Windows program/);
  const stop = new AbortController(); stop.abort(); x.status = null;
  await assert.rejects(x.load(up, { signal: stop.signal }));
});

test('where a file host leads is looked at before anybody is asked there', async () => {
  const x = await setup(), up = x.make(), router = await setup();
  x.hops = 5; await x.load(up);
  await up.hold(null); x.hops = 6; await assert.rejects(x.load(up), (e) => e.code === 'server'); x.hops = 0;
  x.cut = 300000; await assert.rejects(x.load(up)); x.hops = 1; await x.load(up);
  assert.match(x.asked.at(-1)[1], /^bytes=\d+-$/, 'goes on where it stopped, also behind a redirect');
  await up.hold(null); x.hops = 1; x.leads = router.url.replace('127.0.0.1', 'localhost'); // plain http to another place
  await assert.rejects(x.load(up), (e) => e.code === 'refused' && /not secure/.test(e.message)); assert.deepEqual(router.asked, []);
  // From https there is no way to plain http, not even on this computer.
  const asked = [], leads = (to) => x.make({ get: async (url, o) => { asked.push([url, o.redirect]); return url === 'https://files.example/x' ? new Response('', { status: 302, headers: { location: to } }) : new Response(PACKAGE); } });
  const from = (up2) => up2.download('https://files.example/x', { name: NAME, size: PACKAGE.length, sha512: sha(PACKAGE) });
  for (const to of ['http://192.168.1.1/reboot', `${router.url}/reboot`, 'file:///C:/x.exe']) await assert.rejects(from(leads(to)), /not secure/);
  assert.equal(asked.length, 3); assert.equal(asked[0][1], 'manual');
  await from(leads('https://cdn.example/y')); assert.equal(asked.at(-1)[0], 'https://cdn.example/y');
  await assert.rejects(x.make().download('http://192.168.1.1/x', { name: NAME, size: 1, sha512: '' }), /not secure/);
});

test('right before the start the file is compared again', async () => {
  const x = await setup(), up = x.make(), file = await x.load(up), release = { version: '0.2.0', file: { size: PACKAGE.length, sha512: sha(PACKAGE) } };
  await up.install(file, release); assert.deepEqual(x.told, [[file, '0.2.0', release.file]]);
  writeFileSync(file, Buffer.concat([PACKAGE.subarray(1), Buffer.from('x')]));
  await assert.rejects(up.install(file, release), (e) => e.code === 'refused');
  await assert.rejects(up.install(join(x.folder, 'gone.exe'), release), (e) => e.code === 'notfound');
  assert.equal(x.told.length, 1);
  await assert.rejects(needRoom([x.dir], 6e13), (e) => e.code === 'quota' && /60000 GB/.test(e.message)); // unpacking needs room as well
});

test('while the app closes the file may be exchanged: then nothing is started, and it is told', async () => {
  const x = await setup(), up = x.make(), file = await x.load(up), size = PACKAGE.length, sha512 = sha(PACKAGE), other = Buffer.from(PACKAGE);
  other[9] ^= 1;
  for (const [body, more] of [[other], [PACKAGE.subarray(1)], [Buffer.concat([PACKAGE, other])], [PACKAGE, { sha512: undefined, size: undefined }], [null]]) {
    if (body) writeFileSync(file, body);
    assert.equal(x.main().begin({ file, version: '0.2.0', size, sha512, ...more }), false);
    assert.deepEqual([x.started, await up.has(file)], [[], false], 'the wrong file does not stay');
  }
  const failed = await up.failed(); assert.deepEqual([failed.version, failed.times], ['0.2.0', 5]);
  writeFileSync(file, PACKAGE); assert.equal(await up.has(file), true);
  assert.equal(x.main().begin({ file, version: '0.2.0', size, sha512 }), true); assert.equal(x.started.length, 1);
});

test('the installer is started so that the app comes back whatever happens', async () => {
  const x = await setup(), main = x.main({ env: { SystemRoot: 'C:\\Windows', Path: 'x' } }), file = join(x.dir, "Tom & Ann 100% a^b.exe"), signed = { file, version: '0.2.0', size: PACKAGE.length, sha512: sha(PACKAGE) };
  writeFileSync(file, PACKAGE);
  assert.equal(main.begin({ ...signed, hidden: true }), true);
  const [[program, args, options]] = x.started;
  assert.match(program, /^C:\\Windows.System32.cmd\.exe$/);
  assert.deepEqual(args, ['/d', '/v:off', '/s', '/c', '"start "" /wait "%AEROGRAM_SETUP%" /S --updated /currentuser & if exist "%AEROGRAM_APP%" (start "" "%AEROGRAM_APP%" --updated --hidden) else (%SystemRoot%\\System32\\certutil.exe -hashfile "%AEROGRAM_SETUP%" SHA512 | %SystemRoot%\\System32\\findstr.exe /i "%AEROGRAM_SHA512%" >nul && start "" "%AEROGRAM_SETUP%" || start "" "%AEROGRAM_PAGE%")"']);
  assert.deepEqual([options.detached, options.stdio, options.windowsHide, options.windowsVerbatimArguments, options.cwd, options.env.AEROGRAM_SETUP, options.env.AEROGRAM_APP, options.env.Path], [true, 'ignore', true, true, 'C:\\Windows', file, x.exe, 'x']);
  assert.deepEqual([options.env.AEROGRAM_SHA512, options.env.AEROGRAM_PAGE], [createHash('sha512').update(PACKAGE).digest('hex'), 'https://www.example/get']);
  x.main({ mode: 'all' }).begin(signed); assert.match(x.started[1][1][4], /\/S --updated \/allusers & .*--updated\) else/);
  x.main({ mode: '', config: { ...x.config, page: undefined } }).begin(signed); assert.match(x.started[2][1][4], /\/S --updated & if .*&& start "" "%AEROGRAM_SETUP%"\)"$/);
  const failed = await x.make().failed();
  assert.deepEqual([failed.version, failed.times], ['0.2.0', 3]);
  assert.equal(await x.make({ version: '0.2.0' }).failed(), null, 'it worked');
});

test('at the start of the app: only what is still on offer and still the signed file', async () => {
  const x = await setup(), up = x.make(), main = x.main(), file = await x.load(up), job = { file, version: '0.2.0', channel: 'beta', alone: true };
  assert.equal(await main.atStart([]), 'no', 'nothing prepared');
  await up.hold(job);
  assert.deepEqual(await main.atStart(['--hidden']), { file, version: '0.2.0', hidden: true, size: PACKAGE.length, sha512: sha(PACKAGE) });
  assert.equal(x.asked.at(-1)[0], '/v1/windows/beta?v=0.1.0', 'not counted as a new day');
  assert.equal(await main.atStart(['mailto:a@b.example']), 'no'); assert.equal(await main.atStart(['--updated']), 'no');
  x.offered = false; assert.equal(await main.atStart([]), 'no', 'taken back');
  x.offered = true; x.down = true; assert.equal(await main.atStart([]), 'no', 'no answer'); x.down = false;
  const t = Date.now(); x.endless = true; assert.equal(await main.atStart([]), 'no'); assert.ok(Date.now() - t < 2000, 'an answer without an end'); x.endless = false;
  const router = await setup(); x.leads = `${router.url}/apply`; assert.equal(await main.atStart([]), 'no'); assert.deepEqual([router.asked, x.headers['accept-encoding']], [[], 'identity']); x.leads = null;
  x.newer = true; assert.equal((await main.atStart([])).version, '0.2.0', 'a newer one goes to a few, this one to all others'); x.newer = false;
  const damaged = Buffer.from(PACKAGE); damaged[5] ^= 1; writeFileSync(file, damaged); assert.equal(await main.atStart([]), 'no'); assert.equal(await up.has(file), false, 'so that it is loaded again'); writeFileSync(file, PACKAGE);
  assert.equal(await x.main({ version: '0.2.0' }).atStart([]), 'no', 'installed meanwhile'); assert.equal(await x.main({ config: null }).atStart([]), 'no');
  // One try; while its installer is at work a second start ends at once, afterwards the app starts as usual.
  x.pid = process.pid; main.begin(await main.atStart([]));
  assert.equal(await main.atStart([]), 'wait'); assert.equal(await main.atStart(['--updated']), 'no');
  writeFileSync(join(x.folder, 'job.json'), JSON.stringify({ version: '0.2.0', times: 1, at: Date.now(), pid: 999999 }));
  assert.equal(await main.atStart([]), 'no', 'the installer has ended');
  await up.hold(job); await up.hold({ ...job, alone: false }); assert.equal(await main.atStart([]), 'no');
  assert.equal(await up.hold(job), true); assert.notEqual(await x.make({ mode: 'all' }).hold(job), true); assert.equal(await main.atStart([]), 'no', 'for all users only when the person presses the button');
});

test('the publisher and paid connections, as PowerShell tells them', async () => {
  const says = (out, seen = []) => ({ env: { PSModulePath: 'C:\\pwsh', A: '1' }, run: (file, args, options, done) => { seen.push([file, args, options]); done(null, `${out}\r\n`); }, seen });
  const names = ['Aerogram Example, Inc.'];
  await checkPublisher('C:\\it\'s.exe', undefined, says('')); await checkPublisher('x', [], says('NotSigned|'));
  const good = says('Valid|CN="Aerogram Example, Inc.", O="Aerogram Example, Inc.", C=US'); await checkPublisher('C:\\it\'s.exe', names, good);
  assert.deepEqual([good.seen[0][2].env, good.seen[0][1].join().includes('it\'s')], [{ A: '1', AEROGRAM_FILE: 'C:\\it\'s.exe' }, false]);
  for (const out of ['NotSigned|', 'HashMismatch|CN="Aerogram Example, Inc."', 'Valid|CN=Somebody Else, O="CN=Aerogram Example, Inc."']) await assert.rejects(checkPublisher('x', names, says(out)), /Windows signature/);
  await checkPublisher('x', names, says('')); // no PowerShell: our own signature has decided
  for (const [out, is] of [['Unrestricted|False|False', false], ['Fixed|False|False', true], ['Variable|False|False', true], ['Unrestricted|True|False', true], ['Unrestricted|False|True', true], ['', false], ['Unknown||', false]]) assert.equal(await isMetered(says(out)), is, out);
});

test('engine and Windows side together: found, loaded, installed at the next start, and cleaned up', async () => {
  const x = await setup(), host = nodeHost({ dir: join(x.dir, 'mail'), platform: 'windows', version: '0.1.0' }), events = [];
  host.update = x.make();
  const ctx = { host, db: await openDb(host), lock: keyedLock(), emit: (e, d) => events.push(d.state), log: () => {} }, part = createUpdates(ctx, { pace: { first: 5 } });
  await part.start();
  const until = async (state) => { for (let i = 0; i < 300; i++) { if ((await part.methods.update()).state === state) return; await sleep(5); } assert.fail(`never ${state}: ${JSON.stringify(await part.methods.update())}`); };
  await until('ready');
  assert.equal((await part.methods.update()).itself, true);
  assert.deepEqual([events.filter((s, i) => s !== events[i - 1]), x.here()], [['idle', 'checking', 'available', 'loading', 'ready'], [NAME, 'next.json']]);
  assert.equal((await part.methods.installUpdate()).state, 'installing'); assert.equal(x.told.length, 1);
  await part.stop();
  const job = await x.main().atStart([]); x.main().begin(job);
  assert.deepEqual(x.here(), [NAME, 'job.json']);

  // The installer failed: told, kept, not tried again today.
  const after = async (version) => { host.version = version; host.update = x.make({ version }); const p = createUpdates(ctx); const v = await p.methods.update(); await p.stop(); return v; };
  assert.match((await after('0.1.0')).error, /could not be installed/); assert.deepEqual(x.here(), [NAME, 'job.json']);
  // It worked: nothing is left.
  assert.deepEqual([(await after('0.2.0')).state, x.here()], ['idle', []]);
  host.db.close();
});

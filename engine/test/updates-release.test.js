// The owner's tool: making a key, signing a package, and refusing what would strand people. Runs in a copy of the project's layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { readConfig, readRelease } from '../src/updates.js';

const HERE = new URL('../..', import.meta.url).pathname, root = mkdtempSync(join(tmpdir(), 'aero-release-')), outside = mkdtempSync(join(tmpdir(), 'aero-key-'));
for (const f of ['tools/release.mjs', 'engine/src/updates.js', 'engine/src/util.js', 'engine/src/mime/bytes.js']) cpSync(join(HERE, f), join(root, f));
symlinkSync(join(HERE, 'node_modules'), join(root, 'node_modules'));
mkdirSync(join(root, 'config'));
const version = (v) => writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version: v }));
version('0.2.0');
const KEY = join(outside, 'release-key.pem'), PASS = 'four quiet green lamps';
const run = (args, { pass = PASS } = {}) => new Promise((done) => {
  execFile(process.execPath, ['--no-warnings', join(root, 'tools/release.mjs'), ...args], { env: { PATH: process.env.PATH, HOME: outside, ...(pass && { AEROGRAM_RELEASE_PASSPHRASE: pass }) } }, (e, out, err) => done({ code: e?.code ?? 0, out, err }));
});
const refused = async (args, why, options) => { const r = await run(args, options); assert.equal(r.code, 1, r.out); assert.match(r.err || r.out, why); };

const installer = (v, name = `Aerogram-Setup-${v}.exe`) => { const path = join(root, name); writeFileSync(path, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(500, 7), Buffer.from(`ProductVersion\0\0${v}\0\0`, 'utf16le'), Buffer.alloc(3000, 9)])); return path; };
/** An APK with nothing in it but the manifest, in Android's binary form. */
function apk({ app = 'app.aerogram.mail', v = '0.2.0', code = 2000, min = 29, debug = false, signed = true } = {}, name = 'app-release.apk') {
  const texts = ['manifest', 'package', app, 'versionName', v, 'versionCode', 'uses-sdk', 'minSdkVersion', 'application', 'debuggable'], u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((x, i) => b.writeUInt32LE(x >>> 0, i * 4)); return b; }, u16 = (...n) => { const b = Buffer.alloc(n.length * 2); n.forEach((x, i) => b.writeUInt16LE(x, i * 2)); return b; };
  const data = texts.map((t) => Buffer.concat([u16(t.length), Buffer.from(t, 'utf16le'), u16(0)])), offsets = []; let at = 0;
  for (const d of data) { offsets.push(at); at += d.length; }
  while (at % 4) { data.push(Buffer.alloc(1)); at++; }
  const pool = Buffer.concat([u16(1, 28), u32(28 + offsets.length * 4 + at, texts.length, 0, 0, 28 + offsets.length * 4, 0), u32(...offsets), ...data]);
  const attribute = (key, value) => { const text = typeof value === 'string'; return Buffer.concat([u32(-1, texts.indexOf(key), text ? texts.indexOf(value) : -1), u16(8), Buffer.from([0, text ? 3 : 16]), u32(text ? texts.indexOf(value) : value)]); };
  const element = (tag, list) => Buffer.concat([u16(0x102, 16), u32(36 + list.length * 20, 1, -1, -1, texts.indexOf(tag)), u16(20, 20, list.length, 0, 0, 0), ...list]);
  const body = [pool, element('manifest', [attribute('package', app), attribute('versionName', v), attribute('versionCode', code)]), element('uses-sdk', [attribute('minSdkVersion', min)]), element('application', debug ? [attribute('debuggable', -1)] : [])];
  const xml = Buffer.concat([u16(3, 8), u32(8 + body.reduce((n, b) => n + b.length, 0)), ...body]), packed = deflateRawSync(xml), file = Buffer.from('AndroidManifest.xml');
  const local = Buffer.concat([Buffer.from('504b0304', 'hex'), u16(20, 0, 8, 0, 0), u32(0, packed.length, xml.length), u16(file.length, 0), file, packed, signed ? Buffer.from('APK Sig Block 42') : Buffer.alloc(16)]);
  const central = Buffer.concat([Buffer.from('504b0102', 'hex'), u16(20, 20, 0, 8, 0, 0), u32(0, packed.length, xml.length), u16(file.length, 0, 0, 0, 0), u32(0, 0), file]);
  const path = join(root, name);
  writeFileSync(path, Buffer.concat([local, central, Buffer.from('504b0506', 'hex'), u16(0, 0, 1, 1), u32(central.length, local.length), u16(0)]));
  return path;
}

test('a key: encrypted, outside the project, never overwritten', async () => {
  await refused(['keys', '--key', join(root, 'key.pem')], /must not lie in the project/);
  await refused(['keys', '--key', KEY], /at least 12/, { pass: 'short' });
  await refused(['keys', '--key', KEY], /only be typed on a terminal/, { pass: null });
  await refused(['keys', '--key', KEY, '--passphrase', PASS], /never given as an argument/);
  assert.equal(existsSync(KEY), false);
  const { code, out } = await run(['keys']);
  assert.equal(code, 0);
  const file = join(outside, '.aerogram', 'release-key.pem'), pem = readFileSync(file, 'utf8');
  assert.match(pem, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/); assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(out, /download and install by hand/); assert.equal(out.includes(PASS), false);
  assert.throws(() => createPrivateKey({ key: pem, passphrase: 'wrong' }));
  assert.equal(createPrivateKey({ key: pem, passphrase: PASS }).asymmetricKeyType, 'ed25519');
  const example = JSON.parse(/\{[^]*\n\}/.exec(out)[0]);
  assert.equal(readConfig({ ...example, url: 'https://updates.example' }).keys.length, 1);
  await refused(['keys'], /never overwritten/);
  assert.equal(readFileSync(file, 'utf8'), pem);
  writeFileSync(join(root, 'config/updates.json'), JSON.stringify(example));
});
test('other programs can open the key file, and it is slow to guess', (t) => {
  let out; try { out = execFileSync('openssl', ['pkcs8', '-in', join(outside, '.aerogram', 'release-key.pem'), '-passin', `pass:${PASS}`], { encoding: 'utf8' }); } catch (e) { if (e.code === 'ENOENT') return t.skip('openssl is not installed'); throw e; }
  assert.match(out, /BEGIN PRIVATE KEY/);
  assert.match(execFileSync('openssl', ['asn1parse', '-in', join(outside, '.aerogram', 'release-key.pem')], { encoding: 'utf8' }), /PBES2[^]*PBKDF2[^]*:0F4240[^]*hmacWithSHA512[^]*aes-256-cbc/i);
});

test('an installer becomes a release that the apps accept', async () => {
  const { code, out, err } = await run(['sign', installer('0.2.0'), '--notes', 'Faster search.\r\nFewer clicks.']);
  assert.equal(code, 0, err); assert.match(out, /Signature, size and hash are right/);
  const folder = join(root, 'dist/release-windows-0.2.0'), config = JSON.parse(readFileSync(join(root, 'config/updates.json'), 'utf8'));
  const m = readRelease(JSON.parse(readFileSync(join(folder, 'release.json'), 'utf8')), readConfig(config).keys);
  assert.deepEqual([m.format, m.app, m.platform, m.arch, m.version, m.code, m.system, m.notes, m.file.name, m.file.size], [1, 'app.aerogram.mail', 'windows', 'x64', '0.2.0', 2000, '10.0', 'Faster search.\nFewer clicks.', 'Aerogram-Setup-0.2.0.exe', statSync(join(folder, m.file.name)).size]);
  await refused(['sign', installer('0.2.0'), '--notes', 'x'], /there already/);
  assert.equal((await run(['check', folder])).code, 0);
  writeFileSync(join(folder, m.file.name), Buffer.concat([readFileSync(join(folder, m.file.name)), Buffer.from('x')]));
  await refused(['check', folder], /not the file that was signed/);
});

test('for testers only, and which versions were taken back', async () => {
  const out = join(root, 'tests'), file = join(root, 'config/updates.json'), config = readFileSync(file, 'utf8'), write = (withdrawn) => writeFileSync(file, JSON.stringify({ ...JSON.parse(config), withdrawn }));
  const signed = async (...more) => { const r = await run(['sign', installer('0.2.0'), '--notes', 'x', '--out', out, ...more]); assert.equal(r.code, 0, r.err); const json = JSON.parse(readFileSync(join(out, 'release-windows-0.2.0/release.json'), 'utf8')); rmSync(out, { recursive: true }); return [JSON.parse(Buffer.from(json.manifest, 'base64')), r.out]; };
  let [m, says] = await signed();
  assert.deepEqual(['channel' in m, 'withdrawn' in m, /testers/.test(says)], [false, false, false]);
  write(['0.1.8', '0.1.9']);
  [m, says] = await signed('--testers');
  assert.deepEqual([m.channel, m.withdrawn], ['beta', ['0.1.8', '0.1.9']]); assert.match(says, /Only for testers/); assert.match(says, /0\.1\.8, 0\.1\.9/);
  for (const list of [['0.2.0'], ['0.3.0'], ['soon'], '0.1.8', Array.from({ length: 201 }, (_, i) => `0.1.${i}`)]) { write(list); await refused(['sign', installer('0.2.0'), '--notes', 'x', '--out', out], /"withdrawn"/); }
  writeFileSync(file, config);
});

test('what would strand people is refused before it is signed', async () => {
  const out = join(root, 'other'), sign = (file, ...more) => ['sign', file, '--notes', 'x', '--out', out, ...more];
  await refused(['sign', installer('0.2.0')], /what is new/);
  await refused(sign(installer('0.1.0')), /version 0\.1\.0, but package\.json says 0\.2\.0/);
  await refused(sign(installer('0.1.0', 'Aerogram-Setup-0.2.0.exe')), /version 0\.1\.0/);
  await refused(sign(installer('0.2.0', 'Aerogram-Setup-new.exe')), /must be called/);
  await refused(sign(installer('0.2.0', 'Aerogram-Portable-0.2.0.exe')), /portable/);
  await refused(sign(join(root, 'Aerogram-Setup-9.exe')), /no file/);
  for (const [x, why] of [[{ v: '0.1.0', code: 1000 }, /version 0\.1\.0/], [{ code: 7 }, /version code 7/], [{ debug: true }, /debug build/], [{ signed: false }, /not signed for Android/], [{ app: 'app.other' }, /app\.other/]]) await refused(sign(apk(x)), why);
  await refused(sign(installer('0.2.0')), /passphrase is wrong/, { pass: 'some other passphrase' });
  const file = join(root, 'config/updates.json'), config = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(config), keys: [Buffer.alloc(32, 5).toString('base64')] }));
  await refused(sign(installer('0.2.0')), /do not know your key/);
  writeFileSync(file, '{}'); await refused(sign(installer('0.2.0')), /cannot be updated/);
  writeFileSync(file, config);
  version('0.3.0-beta.1'); await refused(sign(installer('0.3.0-beta.1')), /must look like 1\.4\.2/); version('0.2.0');
  assert.equal(existsSync(out), false, 'nothing half done is left');
});

test('an Android package', async () => {
  const { code, out, err } = await run(['sign', apk(), '--notes', 'x']);
  assert.equal(code, 0, err); assert.match(out, /for Android/);
  const m = JSON.parse(Buffer.from(JSON.parse(readFileSync(join(root, 'dist/release-android-0.2.0/release.json'), 'utf8')).manifest, 'base64'));
  assert.deepEqual([m.platform, m.arch, m.code, m.system, m.file.name], ['android', 'any', 2000, '29', 'Aerogram-0.2.0.apk']);
});

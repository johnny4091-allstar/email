#!/usr/bin/env node
// Signs new versions of Aerogram, on the owner's computer. See docs/UPDATES.md and "Bringing out a new version" in docs/SETUP.md.
import { createCipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, pbkdf2Sync, randomBytes, sign as signBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { APP, compareVersions, keyId, readConfig, readRelease, SIGNED } from '../engine/src/updates.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), CONFIG = join(ROOT, 'config', 'updates.json');
const HELP = `Makes and checks releases of Aerogram.

  node tools/release.mjs keys                               make your signing key, once
  node tools/release.mjs sign <package> --notes "What is new"   sign Aerogram-Setup-1.2.3.exe or an .apk
  node tools/release.mjs check <folder>                     check a finished release
  node tools/release.mjs deliver <folder>                   bring it to your update server, where it lies ready until you send it out

  --key <file>          where the signing key is, instead of ${join(homedir(), '.aerogram', 'release-key.pem')}
  --notes-file <file>   what is new, from a text file
  --testers             only for people who switched on test versions: the apps of all others refuse it, whatever the server says
  --out <folder>        where the release folder goes, instead of dist/

The passphrase is asked for. On a build machine it comes from the variable AEROGRAM_RELEASE_PASSPHRASE.`;
class Problem extends Error {}
const stop = (text) => { throw new Problem(text); };
const say = (text = '') => console.log(text);

// --- the key -------------------------------------------------------------------------------------------------------
const ROUNDS = 1000000; // of PBKDF2 with SHA-512, about a second. openssl and Node can open the file; what they write themselves uses 2048 rounds
const der = (tag, ...parts) => { const body = Buffer.concat(parts), n = body.length; return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]); };
const seq = (...parts) => der(0x30, ...parts), octets = (b) => der(0x04, b), id = (hex) => der(0x06, Buffer.from(hex, 'hex')), number = (n) => der(0x02, Buffer.from(n.toString(16).padStart(6, '0'), 'hex'));
/** An encrypted PKCS#8 file: PBES2 with PBKDF2-HMAC-SHA512 and AES-256-CBC. */
export function lockKey(privateKey, passphrase, rounds = ROUNDS) {
  const salt = randomBytes(16), iv = randomBytes(16), cipher = createCipheriv('aes-256-cbc', pbkdf2Sync(passphrase, salt, rounds, 32, 'sha512'), iv);
  const secret = Buffer.concat([cipher.update(privateKey.export({ format: 'der', type: 'pkcs8' })), cipher.final()]);
  const kdf = seq(id('2a864886f70d01050c'), seq(octets(salt), number(rounds), seq(id('2a864886f70d020b'), der(0x05)))), aes = seq(id('60864801650304012a'), octets(iv));
  const all = seq(seq(id('2a864886f70d01050d'), seq(kdf, aes)), octets(secret));
  return `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${all.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ENCRYPTED PRIVATE KEY-----\n`;
}
const rawPublic = (key) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);

/** Asks on the terminal and shows nothing of what is typed. */
function hidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) stop('The passphrase can only be typed on a terminal. On a build machine set AEROGRAM_RELEASE_PASSPHRASE.');
  return new Promise((done, no) => {
    let text = '';
    const end = (fn, value) => { stdin.off('data', take); stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); fn(value); };
    const take = (piece) => {
      for (const c of piece) {
        if (c === '\r' || c === '\n') return end(done, text);
        if (c === '\u0003' || c === '\u0004') return end(no, new Problem('Stopped.'));
        if (c === '\u007f' || c === '\b') text = [...text].slice(0, -1).join(''); else if (c >= ' ') text += c;
      }
    };
    stdout.write(question);
    stdin.setEncoding('utf8'); stdin.setRawMode(true); stdin.resume(); stdin.on('data', take);
  });
}
async function newPassphrase() {
  const given = process.env.AEROGRAM_RELEASE_PASSPHRASE, short = (p) => [...p].length < 12;
  if (given) return short(given) ? stop('The passphrase must have at least 12 characters.') : given;
  say('Choose a passphrase of at least 12 characters. A few unusual words are good. Nothing is shown while you type.');
  for (;;) {
    const one = await hidden('Passphrase: ');
    if (short(one)) { say('That is too short.'); continue; }
    if (one === await hidden('Once more:  ')) return one;
    say('The two were not the same.');
  }
}
const keyFile = (options) => resolve(options.key || join(homedir(), '.aerogram', 'release-key.pem'));

async function keys(options) {
  const file = keyFile(options), inside = relative(ROOT, file);
  if (!inside.startsWith('..') && !isAbsolute(inside)) stop(`The key must not lie in the project, because the project is public. ${file} is inside it.`);
  if (existsSync(file)) stop(`There is a key already: ${file}\nIt is never overwritten. The apps people have accept only versions signed with it.`);
  const { privateKey } = generateKeyPairSync('ed25519'), passphrase = await newPassphrase(), raw = rawPublic(privateKey);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, lockKey(privateKey, passphrase), { flag: 'wx', mode: 0o600 });
  const known = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : { url: 'https://updates.example', keys: [], page: 'https://www.example/download' };
  say(`\nYour signing key: ${file}\nIts id:           ${keyId(raw)}\nThe public key:   ${raw.toString('base64')}\n`);
  say(`Put this into config/updates.json, with your own addresses. It holds nothing secret:\n\n${JSON.stringify({ ...known, keys: [...known.keys, raw.toString('base64')] }, null, 2)}\n`);
  say('The same public key goes into the admin page of the update server, under Settings.\n');
  say('Copy the key file to two other places now, for example a USB stick and a password manager, and write the passphrase down where only you find it.');
  say('If the key or its passphrase is lost, the apps people have can never be updated again: everybody has to download and install by hand.');
  say('If somebody else gets both, they can send programs to all your users.');
}
async function openKey(options) {
  const file = keyFile(options), pem = await readFile(file, 'utf8').catch(() => stop(`There is no signing key at ${file}. Make one with: node tools/release.mjs keys`));
  const passphrase = process.env.AEROGRAM_RELEASE_PASSPHRASE || await hidden(`Passphrase for ${file}: `);
  let key;
  try { key = createPrivateKey({ key: pem, passphrase }); } catch { stop('The passphrase is wrong, or the key file is damaged.'); }
  return key.asymmetricKeyType === 'ed25519' ? key : stop('This file holds another kind of key.');
}

// --- what is in a package -------------------------------------------------------------------------------------------
/** The version an installer carries in its properties, as Windows shows it. */
function readInstaller(bytes) {
  if (bytes.toString('latin1', 0, 2) !== 'MZ') stop('This is not a Windows program.');
  const word = Buffer.from('ProductVersion\0', 'utf16le'), at = bytes.indexOf(word);
  if (at < 0) stop('The installer does not say which version it is.');
  return { version: /^\0*([^\0]*)/.exec(bytes.toString('utf16le', at + word.length, at + word.length + 120))[1].trim() };
}
/** Name, version and oldest Android from the manifest inside an APK (Android's binary XML). */
export function readApk(zip) {
  const end = zip.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0) stop('This is not an Android package.');
  const directory = zip.readUInt32LE(end + 16);
  let at = directory, xml = null;
  for (let i = zip.readUInt16LE(end + 10); i > 0 && !xml; i--) {
    const [size, name, extra, note, start] = [zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)];
    if (zip.toString('utf8', at + 46, at + 46 + name) === 'AndroidManifest.xml') {
      const from = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28), packed = zip.subarray(from, from + size);
      xml = zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(packed) : packed;
    }
    at += 46 + name + extra + note;
  }
  if (!xml) stop('The Android package has no manifest.');
  const strings = [], found = {};
  for (let i = xml.readUInt16LE(2); i < xml.length; i += xml.readUInt32LE(i + 4)) {
    const kind = xml.readUInt16LE(i);
    if (kind === 0x0001) { // the list of all texts
      const count = xml.readUInt32LE(i + 8), utf8 = xml.readUInt32LE(i + 16) & 256, data = i + xml.readUInt32LE(i + 20);
      for (let n = 0; n < count; n++) {
        let p = data + xml.readUInt32LE(i + 28 + n * 4);
        if (utf8) { p += xml[p] & 128 ? 2 : 1; const long = xml[p] & 128, size = long ? ((xml[p] & 127) << 8) | xml[p + 1] : xml[p]; p += long ? 2 : 1; strings.push(xml.toString('utf8', p, p + size)); } else { const size = xml.readUInt16LE(p); strings.push(xml.toString('utf16le', p + 2, p + 2 + size * 2)); }
      }
    } else if (kind === 0x0102) { // the start of an element
      const element = strings[xml.readUInt32LE(i + 20)], first = i + 16 + xml.readUInt16LE(i + 24), step = xml.readUInt16LE(i + 26);
      for (let n = 0; n < xml.readUInt16LE(i + 28); n++) {
        const a = first + n * step, text = xml.readInt32LE(a + 8), type = xml[a + 15];
        found[`${element}.${strings[xml.readUInt32LE(a + 4)]}`] ??= type === 3 && text >= 0 ? strings[text] : xml.readInt32LE(a + 16);
      }
    }
  }
  return {
    app: found['manifest.package'], version: found['manifest.versionName'], code: found['manifest.versionCode'], system: String(found['uses-sdk.minSdkVersion']), debug: !!found['application.debuggable'],
    signed: zip.toString('latin1', directory - 16, directory) === 'APK Sig Block 42',
  };
}
const PLAIN = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const codeOf = (version) => { const [a, b, c] = version.split('.').map(Number); return a * 1e6 + b * 1e3 + c; };
async function hashOf(file) { const hash = createHash('sha512'); for await (const part of createReadStream(file)) hash.update(part); return hash.digest('base64'); }

/** `says`: where the wanted version comes from. */
async function describe(file, version, says = 'package.json') {
  const name = basename(file), bytes = await readFile(file).catch(() => stop(`There is no file ${file}`)), wrong = (what) => stop(`${name} is ${what}, but ${says} says ${version}. Build it again, or correct the version.`);
  if (!PLAIN.test(version)) stop(`The version ${version} in ${says} must look like 1.4.2. A test version is a normal version that only the channel "beta" gets.`);
  if (/\.apk$/i.test(name)) {
    const apk = readApk(bytes);
    if (apk.app !== APP) stop(`${name} is ${apk.app}, not ${APP}.`);
    if (apk.version !== version) wrong(`version ${apk.version}`);
    if (apk.code !== codeOf(version)) stop(`${name} has the version code ${apk.code}, but ${version} must be ${codeOf(version)}. Build it without -PversionCode.`);
    if (apk.debug) stop(`${name} is a debug build. Use the release build: ./gradlew :app:assembleRelease`);
    if (!apk.signed) stop(`${name} is not signed for Android, so phones would refuse it. See "Signing" in docs/ANDROID-BUILD.md.`);
    if (!['app-release.apk', `Aerogram-${version}.apk`].includes(name)) stop(`The package must be called app-release.apk or Aerogram-${version}.apk.`);
    return { platform: 'android', arch: 'any', system: apk.system, name: `Aerogram-${version}.apk` };
  }
  if (!/^Aerogram-Setup-.*\.exe$/.test(name)) stop('Only Aerogram-Setup-….exe and Android packages (.apk) can be sent as an update. The portable program and the .aab for Google Play cannot.');
  const inside = readInstaller(bytes);
  if (inside.version !== version) wrong(`version ${inside.version}`);
  if (name !== `Aerogram-Setup-${version}.exe`) stop(`The installer must be called Aerogram-Setup-${version}.exe.`);
  return { platform: 'windows', arch: 'x64', system: '10.0', name };
}

// --- sign and check -------------------------------------------------------------------------------------------------
async function configured() {
  const config = JSON.parse(await readFile(CONFIG, 'utf8').catch(() => stop('config/updates.json is missing. Without it the apps you build cannot be updated. Copy config/updates.example.json and fill it in.')));
  return { ...(readConfig(config) || stop('config/updates.json has no https address or no key, so the apps you build cannot be updated.')), withdrawn: config.withdrawn ?? [] };
}
/** The versions you took back go into every new release, so that nobody can offer them to people again. */
const takenBack = ({ withdrawn }, version) => (Array.isArray(withdrawn) && withdrawn.length <= 200 && withdrawn.every((v) => PLAIN.test(v) && compareVersions(v, version) < 0) ? withdrawn : stop(`"withdrawn" in config/updates.json must be a list of versions below ${version}, like ["1.4.2"].`));
async function sign([file], options) {
  if (!file) stop(HELP);
  const notes = options['notes-file'] ? await readFile(options['notes-file'], 'utf8') : options.notes;
  if (!notes?.trim()) stop('Say what is new, in words people understand: --notes "…"');
  if (notes.length > 5000) stop('The notes are too long. Keep them below 5000 characters.');
  const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')), { name, ...kind } = await describe(file, version), config = await configured(), withdrawn = takenBack(config, version);
  const folder = join(resolve(options.out || join(ROOT, 'dist')), `release-${kind.platform}-${version}`);
  if (existsSync(folder)) stop(`${folder} is there already. A version that is out must never change. If it was not used yet, delete the folder and sign again.`);
  const key = await openKey(options), raw = rawPublic(key);
  if (!config.keys.some((k) => keyId(k) === keyId(raw))) stop(`The apps built with this config/updates.json do not know your key (${keyId(raw)}), so they would refuse the version. Check the file.`);
  const manifest = Buffer.from(JSON.stringify({
    format: 1, app: APP, platform: kind.platform, arch: kind.arch, version, code: codeOf(version),
    file: { name, size: (await stat(file)).size, sha512: await hashOf(file) },
    ...(options.testers && { channel: 'beta' }), ...(withdrawn.length && { withdrawn }),
    system: kind.system, date: `${new Date().toISOString().slice(0, 19)}Z`, notes: notes.replace(/\r\n?/g, '\n').trim(),
  }));
  const signature = signBytes(null, Buffer.concat([Buffer.from(SIGNED), manifest]), key);
  await mkdir(folder, { recursive: true });
  try {
    await copyFile(file, join(folder, name));
    await writeFile(join(folder, 'release.json'), `${JSON.stringify({ manifest: manifest.toString('base64'), signature: signature.toString('base64'), key: keyId(raw) }, null, 2)}\n`);
    await check([folder]);
  } catch (e) { await rm(folder, { recursive: true, force: true }); throw e; }
  say(`\nReady: ${folder}\nBring it to the server with: node tools/release.mjs deliver ${relative(process.cwd(), folder)}\nOr upload the folder on the admin page. Nobody gets it before you say so there.`);
}
async function check([folder]) {
  if (!folder) stop(HELP);
  const config = await configured(), text = await readFile(join(folder, 'release.json'), 'utf8').catch(() => stop(`There is no release.json in ${folder}`));
  let release;
  try { release = readRelease(JSON.parse(text), config.keys); } catch (e) { stop(e instanceof SyntaxError ? 'release.json cannot be read.' : `The signature or the content of release.json is not right. The apps would say: ${e.message}`); }
  const file = join(folder, release.file.name), size = (await stat(file).catch(() => stop(`${release.file.name} is missing in ${folder}`))).size;
  if (size !== release.file.size || await hashOf(file) !== release.file.sha512) stop(`${release.file.name} is not the file that was signed.`);
  const inside = await describe(file, release.version, 'release.json');
  if (inside.platform !== release.platform || release.app !== APP) stop('The release is signed for another platform or another app.');
  say(`Aerogram ${release.version} for ${release.platform === 'windows' ? 'Windows' : 'Android'}, ${(size / 1e6).toFixed(1)} MB, signed ${release.date} with your key ${JSON.parse(text).key}. Signature, size and hash are right.`);
  if (release.channel === 'beta') say('Only for testers: the apps of all others refuse it. For everybody, build and sign a higher version without --testers.');
  if (release.withdrawn) say(`Taken back, so the apps no longer accept: ${release.withdrawn.join(', ')}`);
}

/** The signature is all the server asks for. A version that was delivered waits on the admin page until somebody sends it out. */
export async function deliver([folder], { url } = {}) {
  await check([folder]);
  const config = await configured(), base = new URL('/admin/api/deliveries', url || config.url).href, origin = new URL(base).origin;
  const release = JSON.parse(await readFile(join(folder, 'release.json'), 'utf8')), { file } = JSON.parse(Buffer.from(release.manifest, 'base64')), PIECE = 8e6;
  const call = async (method, path, body, json) => {
    for (let turn = 0; ; turn++) {
      const res = await fetch(base + path, { method, body, headers: { origin, ...(json && { 'content-type': 'application/json' }) } }).catch((e) => ({ status: 0, why: e.cause?.code || e.message }));
      if (res.status >= 200 && res.status < 300) return res.json();
      const said = res.status ? await res.json().catch(() => ({})) : {};
      if (said.error?.code === 'at' && Number.isInteger(said.error.got)) return { got: said.error.got }; // a piece whose answer was lost
      if (turn >= 4 || (res.status && res.status < 500 && res.status !== 429)) stop(said.error ? `${said.error.message} ${said.error.help || ''}`.trim() : `The server at ${origin} did not take it (${res.status || res.why}).`);
      await new Promise((r) => { setTimeout(r, 1500 * 2 ** turn); });
    }
  };
  const begun = await call('POST', '', JSON.stringify({ release, name: file.name, size: file.size }), true), bytes = await readFile(join(folder, file.name));
  for (let at = begun.got; at < bytes.length;) at = (await call('PUT', `/${begun.id}?at=${at}`, bytes.subarray(at, at + PIECE))).got;
  await call('POST', `/${begun.id}/finish`, '{}', true);
  say(`Delivered to ${origin}. It lies ready on the admin page, and nobody gets it before you send it out there.`);
}

async function main([command, ...rest]) {
  const options = {}, plain = [];
  for (let i = 0; i < rest.length; i++) {
    const name = /^--(key|notes|notes-file|out)$/.exec(rest[i])?.[1];
    if (name) options[name] = rest[++i] ?? stop(`Something is missing after --${name}`); else if (rest[i] === '--testers') options.testers = true; else if (rest[i].startsWith('--')) stop(/pass/i.test(rest[i]) ? 'The passphrase is never given as an argument, because other programs can read it there.' : HELP); else plain.push(rest[i]);
  }
  const run = { keys, sign, check, deliver }[command];
  if (!run) { say(HELP); if (command && command !== 'help' && command !== '--help') process.exitCode = 1; return; }
  await run(command === 'keys' ? options : plain, options);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch((e) => { console.error(e instanceof Problem ? e.message : e); process.exitCode = 1; });

// New versions on Windows: loading the package and starting its installer. What is offered, and when, is decided in engine/src/updates.js.
// The engine process loads and checks (windowsUpdates). The main process starts the installer once the engine has ended (updater).
//
// Why not electron-updater: it brings its own server format, checks a hash from that server but no signature of ours, and eight more packages.
// What it does to install is one line, and that line has gaps we need closed: when its installer fails, nobody starts the old version again,
// and the app always comes back with its window open. The arguments are the ones it uses (electron-updater 6.8.11, NsisUpdater.js):
//   /S          silent. An installation for all users then asks Windows for permission by itself (installer.nsi)
//   --updated   the running app is closed without a question, shortcuts stay as they are, the person's data is never deleted
//   /currentuser, /allusers   which of the two is meant, in case both are there: without it a silent installer goes for the one for all users
//   not /D=     the installer remembers its folder in the registry, and /D= cannot be quoted
//   not --force-run   it starts the app only when all went well, and without our arguments
import { spawn as spawnNode, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { askServer, compareVersions, isLocal, readConfig } from '../engine/src/updates.js';
import { MailError, sleep } from '../engine/src/util.js';

const MINUTE = 60000, STALL = MINUTE, NEXT = 'next.json', JOB = 'job.json';
const json = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

/** How this copy of the app gets new versions: 'self' when our installer put it here, 'page' for the portable program and anything else. */
export const wayOf = ({ packaged, exe = process.execPath, env = process.env, platform = process.platform }) => (platform === 'win32' && packaged && !env.PORTABLE_EXECUTABLE_FILE && existsSync(join(dirname(exe), `Uninstall ${basename(exe, '.exe')}.exe`)) ? 'self' : 'page');
/** 'all' or 'CurrentUser', written by desktop/installer.nsh. */
export const installedFor = (exe = process.execPath) => { try { return readFileSync(join(dirname(exe), 'installed-for.txt'), 'latin1').trim(); } catch { return ''; } };
/** The installer leaves a copy of itself in this folder. We use the same one, so that it is cleaned up as well. */
export const folderFor = ({ env = process.env, data }) => (env.AEROGRAM_DATA || !env.LOCALAPPDATA ? join(data, 'updates') : join(env.LOCALAPPDATA, 'aerogram-mail-updater'));

/** Unpacking takes about five times the size of the package for a moment, and running out of space in the middle would leave no app at all. */
export async function needRoom(folders, bytes) {
  for (const f of folders) {
    const s = await statfs(f).catch(() => null);
    if (s && s.bavail * s.bsize < bytes) throw new MailError('quota', `There is not enough free space on this computer for the update. It needs about ${Math.ceil(bytes / 1e8) / 10} GB for a moment.`, { retry: false });
  }
}
async function hashOf(path, hash = createHash('sha512')) { for await (const part of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(part); return hash; }
/** The same in one go, for the last look before the installer starts: nothing else happens in between. */
function isSigned(path, { size, sha512 }) {
  let file;
  try {
    const hash = createHash('sha512'), part = Buffer.allocUnsafe(1 << 22);
    let have = 0;
    file = openSync(path, 'r');
    for (let n; have <= size && (n = readSync(file, part)); have += n) hash.update(part.subarray(0, n));
    return have === size && hash.digest('base64') === sha512;
  } catch { return false; } finally { if (file !== undefined) closeSync(file); }
}
/** Before the app closes for it: is this still the file that was signed, and is there room? */
async function inspect(path, { size, sha512 }, exe) {
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) throw new MailError('notfound', 'The downloaded version is no longer there. Aerogram loads it again.');
  if (s.size !== size || (await hashOf(path)).digest('base64') !== sha512) throw new MailError('refused', 'The downloaded version was damaged. Aerogram loads it again.', { retry: true });
  await needRoom([dirname(exe), tmpdir()], 6 * size);
}

// --- what Windows itself knows ---------------------------------------------------------------------------------------
/** One line from PowerShell, '' when it is not there or not allowed. Values go in through the environment, never into the command. */
function powershell(command, values = {}, { env = process.env, run = execFile } = {}) {
  const { PSModulePath: _, ...rest } = env; // the one of PowerShell 7 breaks the built-in PowerShell
  return new Promise((done) => {
    run(join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`],
      { env: { ...rest, ...values }, timeout: 20000, windowsHide: true, encoding: 'utf8' }, (e, out) => done(e ? '' : String(out).trim()));
  });
}
/** Does this connection cost money by volume? Unknown counts as no. */
export async function isMetered(options) {
  const [kind, roaming, over] = (await powershell('[void][Windows.Networking.Connectivity.NetworkInformation, Windows, ContentType = WindowsRuntime]; $c = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile().GetConnectionCost(); "$($c.NetworkCostType)|$($c.Roaming)|$($c.OverDataLimit)"', {}, options)).split('|');
  return ['Fixed', 'Variable'].includes(kind) || roaming === 'True' || over === 'True';
}
/** With `publisher` in config/updates.json the package must also carry a valid Windows signature of one of these names. */
export async function checkPublisher(file, names, options) {
  if (!names?.length) return;
  const answer = await powershell('$s = Get-AuthenticodeSignature -LiteralPath $env:AEROGRAM_FILE; "$($s.Status)|$($s.SignerCertificate.Subject)"', { AEROGRAM_FILE: file }, options);
  if (!answer) return; // no PowerShell here: our own signature has decided already
  const [status, subject] = [answer.slice(0, answer.indexOf('|')), answer.slice(answer.indexOf('|') + 1)], name = /(?:^|,\s*)CN=("(?:[^"]|"")*"|[^,]*)/.exec(subject)?.[1].replace(/^"|"$/g, '').replaceAll('""', '"').trim();
  if (status !== 'Valid' || ![names].flat().includes(name)) throw new MailError('refused', 'The new version does not carry the Windows signature of its publisher, so it was not used. This version goes on working.', { retry: false });
}

// --- for the engine: host.update ----------------------------------------------------------------------------------------
/** `ask(file, version, { size, sha512 })` tells the main process to end the app and start the installer. `run` and `get` are there for tests. */
export function windowsUpdates({ folder, version, exe = process.execPath, how, mode = '', system, arch = process.arch, config, ask, busy = () => false, run, get = fetch }) {
  const at = (name) => join(folder, name), names = [config?.publisher ?? []].flat();
  const drop = (name) => rm(at(name), { recursive: true, force: true }).catch(() => {}); // what is in use goes next time
  const tidy = async (keep) => { for (const name of await readdir(folder).catch(() => [])) if (!keep.includes(name)) await drop(name); };

  /** Redirects are followed here, one by one: whoever runs the server must not make every app send requests into the home network. */
  async function follow(url, options) {
    const local = isLocal(new URL(url));
    for (let to = new URL(url), hops = 0; ; hops++) {
      if (to.protocol !== 'https:' && !(local && isLocal(to))) throw new MailError('refused', 'The address of the new version is not secure, so it was not loaded.', { retry: false });
      const r = await get(to.href, { ...options, redirect: 'manual' }), next = [301, 302, 303, 307, 308].includes(r.status) && r.headers.get('location');
      if (!next || hops === 5) return r;
      await r.body?.cancel();
      to = new URL(next, to);
    }
  }
  /** Appends to what is there already when the server can continue a file. Resolves with the hash. */
  async function fetchTo(path, url, { size, progress, signal }) {
    let have = (await stat(path).catch(() => ({ size: 0 }))).size;
    if (have > size) { await rm(path, { force: true }); have = 0; }
    const stall = new AbortController();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), STALL); };
    let out = null;
    try {
      alive();
      let hash = have ? await hashOf(path) : createHash('sha512');
      if (have < size) {
        const r = await follow(url, { headers: { 'accept-encoding': 'identity', ...(have && { range: `bytes=${have}-` }) }, signal: AbortSignal.any([signal, stall.signal]) });
        const goesOn = r.status === 206 && r.headers.get('content-range')?.startsWith(`bytes ${have}-`);
        if (!goesOn && r.status !== 200) { if (r.status === 416 || r.status === 206) await rm(path, { force: true }); throw new MailError('server', 'The new version could not be loaded. Aerogram tries again later.'); }
        if (!goesOn) { have = 0; hash = createHash('sha512'); }
        out = await open(path, goesOn ? 'a' : 'w', 0o600);
        progress(have);
        for await (const part of r.body) {
          alive();
          have += part.length;
          if (have > size) break;
          hash.update(part); await out.writeFile(part); progress(have);
        }
        await out.sync();
      }
      if (have < size) throw new MailError('offline', 'The connection was lost while the new version was being loaded. Aerogram goes on with it later.');
      return have === size ? hash.digest('base64') : '';
    } catch (e) {
      if (e instanceof MailError || signal.aborted) throw e;
      if (['ENOSPC', 'EDQUOT'].includes(e.code)) throw new MailError('quota', 'There is not enough free space on this computer for the update.', { cause: e, retry: false });
      throw new MailError(stall.signal.aborted ? 'timeout' : 'offline', 'The connection was lost while the new version was being loaded. Aerogram goes on with it later.', { cause: e });
    } finally { clearTimeout(timer); await out?.close().catch(() => {}); }
  }
  /** Loads a package, or finds the one that is there already. A broken connection leaves the beginning for the next time. */
  async function download(url, { name, size, sha512, progress = () => {}, signal = new AbortController().signal }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.exe$/.test(name)) throw new MailError('refused', 'The new version is not a Windows program, so it was not loaded.', { retry: false });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = at(name), part = `${file}.part`;
    await tidy([name, `${name}.part`, JOB]);
    if ((await stat(file).catch(() => null))?.size === size && (await hashOf(file)).digest('base64') === sha512) return file;
    await rm(file, { force: true });
    await needRoom([folder], size + 2e8);
    const begun = existsSync(part);
    let hash = await fetchTo(part, url, { size, progress, signal });
    if (hash !== sha512 && begun) { await rm(part, { force: true }); hash = await fetchTo(part, url, { size, progress, signal }); } // the beginning was of another file
    if (hash !== sha512) { await rm(part, { force: true }); throw new MailError('refused', 'The file on the server is not the one that was signed, so it was deleted. This version goes on working.', { retry: false }); }
    for (let i = 1; ; i++) try { await rename(part, file); break; } catch (e) { if (i > 20) throw e; await sleep(250); } // a virus scanner may still hold it
    try { await checkPublisher(file, names, { run }); } catch (e) { await rm(file, { force: true }); throw e; }
    return file;
  }
  return {
    config, how, system, arch, download, busy,
    metered: () => isMetered({ run }),
    /** What to keep. `alone`: the main process may install it at the next start. For all users Windows asks for permission, so only when the person wants it.
     *  True when it will. */
    async hold(job) {
      if (how !== 'self') return;
      if (!job) return tidy([]);
      if (!job.alone || mode === 'all') { await drop(NEXT); return; }
      await mkdir(folder, { recursive: true, mode: 0o700 }); await writeFile(at(NEXT), JSON.stringify({ name: basename(job.file), version: job.version, channel: job.channel }));
      return true;
    },
    has: async (file) => existsSync(file),
    async install(file, release) { await inspect(file, release.file, exe); await ask(file, release.version, { size: release.file.size, sha512: release.file.sha512 }); },
    async failed() { const job = json(at(JOB)); return job && compareVersions(job.version, version) > 0 ? { version: job.version, times: job.times, at: job.at } : null; },
  };
}

// --- for the main process -------------------------------------------------------------------------------------------------
/**
 * Installing by itself happens when the app starts, not when it ends: at the end of the day people quit and switch the computer off,
 * and Windows then stops a silent installer in the middle, after the old version is gone and before the new one is there.
 * At the start nothing is being written or sent yet, and nobody switches off a computer to read mail.
 */
export function updater({ folder, version, exe = process.execPath, mode = '', system, arch = process.arch, config, get = fetch, start = spawnNode, env = process.env, log = () => {} }) {
  const at = (name) => join(folder, name), known = readConfig(config);
  const alive = (pid) => { try { return !!pid && process.kill(pid, 0); } catch { return false; } };
  /** Like host.http: reads no more than `limit`. */
  async function http(url, { headers, redirect, limit }) {
    const stop = new AbortController(), parts = [];
    const r = await get(url, { headers, redirect, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]) });
    let size = 0;
    for await (const part of r.body ?? []) { size += part.length; if (size > limit) { stop.abort(); throw new MailError('toobig', 'The answer is too large.'); } parts.push(part); }
    return { status: r.status, body: Buffer.concat(parts) };
  }
  return {
    /** Before anything else is started. 'no': go on. 'wait': an installer is at work and starts the app itself, so end. Else a job for begin(). */
    async atStart(args = []) {
      const job = json(at(JOB)), next = json(at(NEXT));
      if (args.includes('--updated')) return 'no'; // the installer has just been here, whatever came of it
      if (job && compareVersions(job.version, version) > 0 && Date.now() - job.at < 10 * MINUTE && alive(job.pid)) return 'wait';
      if (!next || !known || compareVersions(next.version, version) <= 0 || args.some((a) => /^mailto:/i.test(a))) return 'no'; // somebody who clicked a mail address wants to write now
      try {
        // Asked once more: a version that was taken back since is not installed. Without an answer the app simply starts.
        const got = await askServer(http, known, { platform: 'windows', channel: next.channel, version, arch, system });
        let one = got; // while a newer version goes to a few devices, this one is still for all others
        while (one && one.release.version !== next.version) one = one.before;
        if (!one) return 'no';
        const file = at(basename(next.name)), { size, sha512 } = one.release.file;
        try { await inspect(file, { size, sha512 }, exe); } catch (e) { if (e.code === 'refused') rmSync(file, { force: true }); throw e; }
        return { file, version: next.version, size, sha512, hidden: args.includes('--hidden') };
      } catch (e) { log('warn', `update at start: ${e.message}`); return 'no'; }
    },
    /**
     * Starts the installer, which outlives the app. Afterwards the app starts again, the new version or, when it failed, the old one. Call it last.
     * False: this is not the signed file any more, because somebody exchanged it since the engine looked. Nothing was started, so the old app has to go on.
     */
    begin({ file, version: to, size, sha512, hidden = false }) {
      const old = json(at(JOB)), job = { version: to, times: old?.version === to ? old.times + 1 : 1, at: Date.now() };
      const note = (more) => { try { mkdirSync(folder, { recursive: true }); writeFileSync(at(JOB), JSON.stringify({ ...job, ...more })); } catch (e) { log('error', `update: ${e.message}`); } };
      note(); rmSync(at(NEXT), { force: true }); // one try, then the engine decides anew
      if (!isSigned(file, { size, sha512 })) { log('error', 'update: the package is not the one that was signed, so it was not started'); try { rmSync(file, { force: true }); } catch { /* in use */ } return false; }
      const flags = ['/S', '--updated', mode === 'all' ? '/allusers' : mode === 'CurrentUser' ? '/currentuser' : ''].filter(Boolean).join(' ');
      // The paths are in the environment, so no character in them can mean anything to cmd. If the app is gone, the installer runs once more where the person sees it.
      // By then time has passed, so Windows' own tools compare the hash again. When it is another file, the page for loading by hand opens.
      const tool = (name) => `%SystemRoot%\\System32\\${name}.exe`, again = `${tool('certutil')} -hashfile "%AEROGRAM_SETUP%" SHA512 | ${tool('findstr')} /i "%AEROGRAM_SHA512%" >nul && start "" "%AEROGRAM_SETUP%"${known?.page ? ' || start "" "%AEROGRAM_PAGE%"' : ''}`;
      const line = `start "" /wait "%AEROGRAM_SETUP%" ${flags} & if exist "%AEROGRAM_APP%" (start "" "%AEROGRAM_APP%" --updated${hidden ? ' --hidden' : ''}) else (${again})`;
      const windows = env.SystemRoot || 'C:\\Windows';
      const child = start(join(windows, 'System32', 'cmd.exe'), ['/d', '/v:off', '/s', '/c', `"${line}"`], {
        detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, cwd: windows, // not in the app's folder, which is about to be replaced
        env: { ...env, SystemRoot: windows, AEROGRAM_SETUP: file, AEROGRAM_APP: exe, AEROGRAM_SHA512: Buffer.from(sha512, 'base64').toString('hex'), AEROGRAM_PAGE: known?.page ?? '' },
      });
      child.on('error', (e) => log('error', `update: the installer did not start: ${e.message}`));
      child.unref();
      note({ pid: child.pid });
      return true;
    },
  };
}

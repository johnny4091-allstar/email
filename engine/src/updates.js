// New versions of the app: ask the update server, check the signature, load, install. docs/UPDATES.md is the contract.
// What this device can do comes from host.update; without it, or without config/updates.json in the build, there are no updates.
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { MailError, sleep } from './util.js';
import { concat, fromBase64, fromUtf8, utf8 } from './mime/bytes.js';

export const APP = 'app.aerogram.mail', SIGNED = 'aerogram-release-1\n'; // SIGNED stands before the manifest when it is signed
const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const LARGEST = 1e9, ANSWER = 200000, OFFERS = 5; // bytes: a package, an answer of the server. And how many versions one answer may offer
const PACE = { first: MINUTE, every: 6 * HOUR, least: 15 * MINUTE, look: HOUR, poll: SECOND, patience: 90, open: 3 * MINUTE };
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

// --- versions, keys and offers: no state, also used by tools/release.mjs and desktop/updates.mjs ---------------------
const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
export const isVersion = (v) => typeof v === 'string' && v.length < 60 && VERSION.test(v);
/** Less than, equal to or greater than 0, in the order of semver.org: 1.2.0-beta.2 < 1.2.0-beta.10 < 1.2.0. */
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => { const m = VERSION.exec(isVersion(v) ? v : '0.0.0'); return { main: m.slice(1, 4).map(Number), pre: m[4]?.split('.') }; });
  for (let i = 0; i < 3; i++) if (x.main[i] !== y.main[i]) return x.main[i] - y.main[i];
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const [n, m] = [p, q].map((s) => (/^\d+$/.test(s) ? Number(s) : null));
    if (n !== null && m !== null) return n - m;
    if (n !== null || m !== null) return n !== null ? -1 : 1; // numbers come before words
    return p < q ? -1 : 1;
  }
  return 0;
}
/** For systems: '10.0' and '10.0.19045', or an Android API level. */
function compareNumbers(a, b) {
  const [x, y] = [a, b].map((s) => String(s).split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}
export const keyId = (raw) => hex(sha256(raw)).slice(0, 16);
/** Is this installation among the first `percent` of a hundred? */
export const inShare = (number, version, percent) => new DataView(sha256(utf8(`${number}:${version}`)).buffer).getUint32(0) % 100 < percent;

export const isLocal = (u) => u.protocol === 'http:' && u.hostname === '127.0.0.1'; // for tests, and to try out a server
const web = (url, local = true) => { try { const u = new URL(url); return u.protocol === 'https:' || (local && isLocal(u)) ? u.href : null; } catch { return null; } };
/** config/updates.json as the app uses it, or null when it cannot be used. */
export function readConfig(config) {
  const url = web(config?.url), keys = (Array.isArray(config?.keys) ? config.keys : []).map((k) => fromBase64(k)).filter((k) => k.length === 32);
  return url && keys.length ? { url: url.replace(/\/+$/, ''), keys, page: web(config.page) } : null;
}
export const questionFor = ({ url }, { platform, channel, version, day }) => `${url}/v1/${platform}/${channel}?v=${encodeURIComponent(version)}${day ? '&day=1' : ''}`;

const refused = (message) => new MailError('refused', message, { retry: false });
/** Checks key and signature of { manifest, signature, key } and returns what was signed. */
export function readRelease({ manifest, signature, key } = {}, keys) {
  const unsigned = () => refused("The update server offered a version without Aerogram's signature, so it was not used. This version goes on working.");
  const raw = keys.find((k) => keyId(k) === key), bytes = fromBase64(manifest ?? ''), sign = fromBase64(signature ?? '');
  if (!raw || sign.length !== 64) throw unsigned();
  let good = false;
  try { good = ed25519.verify(sign, concat([utf8(SIGNED), bytes]), raw, { zip215: false }); } catch { /* a key or signature that is none */ }
  if (!good) throw unsigned();
  let r;
  try { r = JSON.parse(fromUtf8(bytes)); } catch { r = null; }
  const f = r?.file;
  if (r?.format !== 1) throw refused('There is a new version that this one cannot install by itself. Please download it by hand.');
  if (!isVersion(r.version) || !f || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(f.name) || !Number.isSafeInteger(f.size) || f.size < 1 || f.size > LARGEST || fromBase64(f.sha512 ?? '').length !== 64) throw refused('The update server offered a version that is not complete, so it was not used. This version goes on working.');
  return r;
}
/** The versions that the owner took back, as a signed release tells them. */
const takenBack = (release) => (Array.isArray(release.withdrawn) ? release.withdrawn.filter(isVersion) : []);
/** Does a signed release fit this device? True, or false when it is not newer or was taken back. Throws when it is for something else. */
export function fits(release, { platform, channel, arch, system, version, withdrawn = [] }) {
  if (release.app !== APP || release.platform !== platform || !['any', arch].includes(release.arch)) throw refused('The update server offered a version for another kind of device, so it was not used. This version goes on working.');
  if ((release.channel ?? 'stable') !== 'stable' && release.channel !== channel) throw refused('The update server offered a test version to a device that is not for tests, so it was not used. This version goes on working.');
  if (compareNumbers(release.system, system) > 0) throw refused(`Version ${release.version} needs a newer ${platform === 'android' ? 'Android' : 'Windows'} than this device has. Version ${version} goes on working.`);
  return !withdrawn.includes(release.version) && compareVersions(release.version, version) > 0;
}
/**
 * Asks the server. Returns { offer, release, before }, or null when nothing newer is on offer. `before` is the version before in the same form,
 * for devices this one is not for yet. `ask` is host.http, and must keep to `limit` while it reads: a small answer can unpack to gigabytes.
 * A redirect is an error, because it would make every app send a request to wherever it leads, also into the home network.
 */
export async function askServer(ask, config, me) {
  const strange = () => refused('The update server gave an answer that Aerogram does not understand. This version goes on working.');
  const r = await ask(questionFor(config, me), { headers: { accept: 'application/json', 'accept-encoding': 'identity' }, timeout: 20 * SECOND, limit: ANSWER, redirect: 'error' }).catch((e) => { throw e.code === 'toobig' ? strange() : e; });
  if (r.status === 204) return null;
  if (r.status !== 200) throw new MailError(r.status === 429 ? 'busy' : 'server', 'The update server has a problem right now. Aerogram asks again later.');
  let next;
  try { next = JSON.parse(fromUtf8(r.body)); } catch { next = null; }
  const signed = [], withdrawn = [...(me.withdrawn ?? [])], local = isLocal(new URL(config.url));
  let why = next && typeof next === 'object' ? null : strange();
  const attempt = (work) => { try { return work(); } catch (e) { why ??= e; return false; } }; // each is checked by itself
  for (let i = 0; i < OFFERS && next && typeof next === 'object'; i++) {
    const { before, ...offer } = next;
    attempt(() => { if (!web(offer.file, local)) throw strange(); const release = readRelease(offer, config.keys); signed.push({ offer, release }); withdrawn.push(...takenBack(release)); });
    next = before;
  }
  const good = signed.filter(({ release }) => attempt(() => fits(release, { ...me, withdrawn })));
  if (!good.length && why) throw why;
  return good.reduceRight((before, one) => ({ ...one, before }), null);
}

// --- the part ----------------------------------------------------------------------------------------------------------
export function createUpdates(ctx, { now = Date.now, random = Math.random, pace } = {}) {
  const { host, db } = ctx, shell = host.update, how = shell?.how || 'page', T = { ...PACE, ...pace };
  const config = shell && how !== 'store' ? readConfig(shell.config) : null;
  // offer: what the server said last, as it came. file: the package, complete and checked. number: decides about `percent`, never leaves the device.
  // withdrawn: versions that a signed release called bad, so that nobody can offer them to this device again.
  const saved = { number: '', automatic: true, channel: 'stable', asked: 0, day: '', checked: 0, fails: 0, next: 0, offer: null, file: null, withdrawn: [] };
  let release = null, state = config ? 'idle' : 'off', progress = 0, error = '', told = '', wanted = false; // wanted: the person asks
  let itself = false; // the shell installs what is ready without being asked, at the next start of the app
  let loaded = null, checking = null, stopLoading = null, timer = null, started = 0, stopped = false, offs = [];

  const save = () => db.setMeta('updates', saved);
  const me = () => ({ platform: host.platform, channel: saved.channel, version: host.version, arch: shell.arch, system: shell.system, withdrawn: saved.withdrawn });
  const occupied = () => ['checking', 'loading', 'installing'].includes(state);
  /** Older than the oldest version that is still fine. Only when the version on offer would change that, or the line could never go away. */
  const below = ({ minimum }, { version }) => isVersion(minimum) && compareVersions(host.version, minimum) < 0 && compareVersions(minimum, version) <= 0;
  const notes = () => String((typeof saved.offer.notes === 'string' ? saved.offer.notes : release.notes) ?? '').replace(/\r\n?/g, '\n').replace(/[^\P{C}\n\t]/gu, '').slice(0, 5000).trim();
  const view = () => ({
    state, version: release?.version ?? null, notes: release ? notes() : '', important: release ? saved.offer.important === true : false, stay: !!release && below(saved.offer, release),
    progress, checked: saved.checked || null, error, page: config?.page ?? null, automatic: saved.automatic, channel: saved.channel, how, itself: state === 'ready' && itself,
  });
  function tell() {
    const v = view(), text = JSON.stringify(v);
    if (text !== told) { told = text; ctx.emit('update', v); }
  }
  const set = (to, { why = '', part = 0 } = {}) => { state = to; error = why; progress = part; tell(); };
  /** An installation that did not lead to the new version. The shell remembers it, because the engine was not running then. */
  const trouble = async () => { const t = release && (await shell.failed?.()); return t?.version === release?.version ? t : null; };
  /** The state that follows from what is known, when nothing is being done. */
  async function rest() {
    if (!release) return set('idle');
    if (await trouble()) return set('failed', { why: `Version ${release.version} could not be installed. Version ${host.version} goes on working, and nothing is lost.` });
    set(saved.file ? 'ready' : 'available');
  }
  /** Tell the shell which package to keep, and whether it may install it by itself, which Windows does at the next start of the app.
   *  After an installation that failed: a day later, and three times at most. */
  async function hold() {
    const t = await trouble(), alone = saved.automatic && !!saved.file && !(t && (t.times >= 3 || now() - t.at < DAY));
    itself = (await shell.hold?.(release && { file: saved.file, version: release.version, channel: saved.channel, alone })) === true;
  }
  async function forget() { release = null; Object.assign(saved, { offer: null, file: null }); await hold(); }
  const load = () => (loaded ??= (async () => {
    if (!config) return;
    Object.assign(saved, await db.meta('updates'));
    saved.number ||= hex(crypto.getRandomValues(new Uint8Array(16)));
    try { if (saved.offer) { release = readRelease(saved.offer, config.keys); if (!fits(release, me())) release = null; } } catch { release = null; }
    // Taken by a virus scanner, or exchanged and therefore deleted. Tomorrow it is loaded again, not at every start: it costs people's data.
    if (saved.file && (await shell.has?.(saved.file)) === false) Object.assign(saved, { file: null, fails: saved.fails + 1, next: now() + DAY });
    if (release) await hold(); else await forget();
    await save(); await rest();
  })().catch((e) => { loaded = null; throw e; }));
  /** Later and later, but never sooner than a quarter of an hour. A package that is not what was signed: tomorrow, it costs people's data. */
  async function failed(e) {
    if (!(e instanceof MailError)) ctx.log('error', `updates: ${e?.stack || e}`); else if (!e.retry) ctx.log('warn', `updates: ${e.message}`);
    saved.next = now() + (state === 'loading' && !e.retry ? DAY : Math.min(T.every, T.least * 2 ** saved.fails)) * (1 + random() / 4); saved.fails++;
    await save();
    return e instanceof MailError ? e.message : 'Something went wrong with the update. Aerogram tries again later.';
  }

  // --- asking ---
  const check = () => (checking ??= question().finally(() => { checking = null; wanted = false; }));
  async function question() {
    if (release && !wanted) state = 'checking'; else set('checking'); // the line about a version that is ready does not blink every six hours
    const today = new Date(now()).toISOString().slice(0, 10);
    saved.asked = now(); await save();
    try {
      const got = await askServer(host.http, config, { ...me(), day: saved.day !== today });
      if (stopped) return;
      const here = (o) => release?.version === o.release.version && release.file.sha512 === o.release.file.sha512;
      const mine = (o) => wanted || here(o) || below(o.offer, o.release) || inShare(saved.number, o.release.version, o.offer.percent ?? 100);
      let one = got; // the newest that this device may have
      while (one && !mine(one)) one = one.before;
      if (!one || !here(one)) { await forget(); saved.fails = 0; } // another version, or none: what was loaded is of no use any more
      for (let o = got; o; o = o.before) saved.withdrawn = [...new Set([...saved.withdrawn, ...takenBack(o.release)])].slice(-200);
      Object.assign(saved, { day: today, checked: now(), next: now() + T.every + random() * HOUR, offer: one?.offer ?? null });
      release = one?.release ?? null;
      await save(); await rest();
    } catch (e) {
      if (stopped) return;
      const why = await failed(e);
      if (release) await rest(); else set('failed', { why });
    }
  }

  // --- loading ---
  const mayLoad = async () => how === 'self' && !!release && !saved.file && saved.automatic && !occupied() && host.online() && !(await shell.metered?.());
  async function fetchFile() {
    if (occupied() || !release || saved.file) return; // somebody else was faster
    const { file } = release, { signal } = stopLoading = new AbortController();
    set('loading');
    const heard = (bytes) => { const part = Math.floor((bytes / file.size) * 100) / 100; if (state === 'loading' && part !== progress) set('loading', { part }); };
    try {
      const path = await shell.download(saved.offer.file, { name: file.name, size: file.size, sha512: file.sha512, signal, progress: heard });
      if (signal.aborted) return;
      saved.file = path; saved.fails = 0;
      await save(); await hold(); set('ready'); // also after an installation that failed: this one is fresh
    } catch (e) { if (!signal.aborted) set('failed', { why: await failed(e) }); }
  }

  // --- installing ---
  /** A message on its way out (see outbox.js), a sign-in that waits for the browser, and whatever else the shell knows of. */
  const busy = async () => !!(await shell.busy?.()) || !!(await db.get(`SELECT 1 FROM messages WHERE sending LIKE 'sending:%' UNION ALL SELECT 1 FROM meta WHERE k LIKE 'raw:%' AND instr(v, '"state":"sending:') LIMIT 1`));
  async function install() {
    set('installing');
    try {
      for (let i = 0; await busy(); i++) { if (i >= T.patience) throw new MailError('busy', 'A message is still being sent, or a sign-in is not finished. Try again in a moment.'); await sleep(T.poll); }
      await ctx.lock('commit', () => shell.install(saved.file, release)); // behind the lock everything the interface changed is saved
      // The app now ends, or the system asks its question. When neither leads anywhere, offer it again.
      setTimeout(() => { if (state === 'installing' && !stopped) rest().catch(() => {}); }, T.open).unref?.();
    } catch (e) {
      if (['notfound', 'refused'].includes(e?.code)) { saved.file = null; await hold(); } // gone or damaged: it is loaded again
      if (e?.code === 'cancelled') return rest();
      set('failed', { why: await failed(e) });
    }
  }

  /** Android asks the person itself, and later says how it went when that was not the new version. */
  function ended({ code, message } = {}) {
    if (state !== 'installing') return;
    if (!code || code === 'cancelled') rest().catch(() => {}); else set('failed', { why: message || `Version ${release.version} could not be installed. Version ${host.version} goes on working, and nothing is lost.` });
  }

  // --- time ---
  /** When to ask next. A clock that was put back must not mean silence for a year. */
  function due() {
    const t = now(), next = saved.next > t + 2 * DAY ? 0 : saved.next, asked = saved.asked > t ? 0 : saved.asked;
    return Math.max(started + T.first, next, asked + T.least);
  }
  function plan() {
    clearTimeout(timer);
    if (!config || stopped || !started) return;
    timer = setTimeout(tick, Math.min(Math.max(due() - now(), 50), T.look)); // looks every hour, because timers are late after the computer slept
    timer.unref?.();
  }
  async function tick() {
    try {
      if (occupied() || !host.online() || stopped) return;
      const time = now() >= due();
      if (time) await check();
      if ((time || !saved.fails) && (await mayLoad())) await fetchFile();
    } catch (e) { ctx.log('error', `updates: ${e?.stack || e}`); } finally { plan(); }
  }
  const behind = (work) => { work.catch((e) => ctx.log('error', `updates: ${e?.stack || e}`)).finally(plan); };

  return {
    methods: {
      async update() { await load(); return view(); },
      /** Asked by the person: at once, and whatever share of people gets the version. */
      async checkUpdate() {
        await load();
        if (!config || ['loading', 'installing'].includes(state)) return view();
        wanted = true;
        await check();
        const answer = view();
        if (await mayLoad()) behind(fetchFile()); else plan();
        return answer;
      },
      /** The next step: loads what is on offer, installs what is loaded. Where the app cannot do that itself, the page for loading by hand opens. */
      async installUpdate() {
        await load();
        if (!config || occupied()) return view();
        if (!release) { wanted = true; await check(); if (!release) return view(); }
        if (how !== 'self') { if (config.page) await host.openExternal(config.page); return view(); }
        if (saved.file) await install(); else behind(fetchFile());
        return view();
      },
      async setUpdates({ automatic, channel } = {}) {
        await load();
        const other = ['stable', 'beta'].includes(channel) && channel !== saved.channel;
        if (other && state === 'installing') throw new MailError('busy', 'An update is being installed right now.');
        if (typeof automatic === 'boolean') saved.automatic = automatic;
        if (other) { stopLoading?.abort(); await checking; saved.channel = channel; saved.next = saved.asked = 0; await forget(); await rest(); }
        await save();
        if (config) { await hold(); tell(); behind(tick()); }
        return view();
      },
    },
    async start() {
      started = now();
      if (!config) return;
      offs = ['online', 'resume'].map((event) => host.on(event, () => { tick(); }));
      offs.push(host.on('update-ended', ended));
      load().then(plan, (e) => ctx.log('error', `updates: ${e?.stack || e}`));
    },
    async stop() { stopped = true; clearTimeout(timer); stopLoading?.abort(); offs.forEach((off) => off()); },
  };
}

// Releases: what the server checks before it takes one, who gets it, and what the apps are told.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createReadStream, createWriteStream, renameSync, rmSync, statSync } from 'node:fs';
import { readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { after, codeOf, MANY, PLATFORMS } from '../public/js/words.js';
import { meta, note, setMeta } from './db.js';
import { refuse, Refusal } from './http.js';
import { fetchOnce } from './fetch.js';

const DAY = 864e5;
export const MOST = 600e6, NOTES = 5000;
const OFFERS = 5, ANSWER = 190e3; // so many versions in one answer, and so many bytes: the apps read no more
const APP = 'app.aerogram.mail', ARCH = { windows: 'x64', android: 'any' }, ENDING = { windows: '.exe', android: '.apk' };

export const keyId = (raw) => createHash('sha256').update(raw).digest('hex').slice(0, 16);
/** Every public key in a pasted text: a bare key, several lines, or the whole config/updates.json. */
export const keysIn = (text) => (String(text || '').match(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{43}=?(?![A-Za-z0-9+/_=-])/g) || []).map((k) => Buffer.from(k, 'base64')).filter((b) => b.length === 32);
const signedBy = (raw, manifest, signature) => {
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
  return verify(null, Buffer.concat([Buffer.from('aerogram-release-1\n'), manifest]), key, signature);
};
const bytes = (text, most) => (typeof text === 'string' && text.length <= most && /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? Buffer.from(text, 'base64') : null);
const SERVER = { name: 'The server' };
/** What is signed and concerns the server: a version for testers only, and the versions it calls taken back. */
const signedIn = (r) => { const m = JSON.parse(Buffer.from(r.manifest, 'base64')); return { testers: m.channel === 'beta', withdrawn: m.withdrawn || [] }; };
const cleanNotes = (text) => {
  const notes = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, '').trim();
  return notes.length <= NOTES ? notes : refuse(400, 'notes', 'The notes are too long.', `Keep them below ${NOTES} characters. A few lines are read, a page is not.`);
};

export function createReleases({ db, now, folder, log = () => {}, fetchOptions = {} }) {
  const busy = new Set(), fetching = new Map(), reading = new Map(), closing = new AbortController();
  const filePath = (r) => join(folder, 'files', `${hex(r.sha512)}${ENDING[r.platform]}`), partPath = (id) => join(folder, 'uploads', `${id}.part`);
  const hex = (sha512) => Buffer.from(sha512, 'base64').toString('hex').slice(0, 32);
  const byId = (id) => db.get('SELECT * FROM releases WHERE id = ?', id) || refuse(404, 'gone', 'This version is no longer here.');
  const label = (r) => `${r.version} for ${PLATFORMS[r.platform]}`;
  const sizeOf = (path) => stat(path).then((s) => s.size, () => 0);
  async function space(need) {
    const disk = await statfs(folder);
    if (disk.bavail * disk.bsize < need) refuse(507, 'full', 'The disk of the server is nearly full.', 'Delete the files of old versions under Releases, or give the server more room. What has arrived is kept for two days.');
  }
  /** Removes the file of a version, unless another version has the very same one. All at once, so that nobody brings it back in between. */
  const shared = (r) => !!db.get('SELECT 1 AS yes FROM releases WHERE sha512 = ? AND platform = ? AND stored = 1', r.sha512, r.platform);
  const dropFile = (r) => { if (!shared(r)) rmSync(filePath(r), { force: true }); };

  /** Everything that can be known without the file. Throws a Refusal, or returns the manifest. */
  function check(release) {
    const manifest = bytes(release?.manifest, 90000), signature = bytes(release?.signature, 200), id = String(release?.key || '');
    if (!manifest || signature?.length !== 64) refuse(422, 'format', 'release.json cannot be read.', 'Choose the folder exactly as tools/release.mjs made it.');
    const keys = db.all('SELECT * FROM keys');
    if (!keys.length) refuse(422, 'nokeys', 'The server does not know your public key yet.', 'An owner enters it once under Settings. It is the value tools/release.mjs shows when it makes your key.');
    const key = keys.find((k) => k.id === id);
    if (!key) refuse(422, 'key', 'This version is signed with a key the server does not know.', `The id of its key begins with ${/^[0-9a-f]{16}$/.test(id) ? id.slice(0, 8) : 'something else'}. If it is yours, an owner can add the public key under Settings. If you do not know it, do not use this file.`);
    if (!signedBy(Buffer.from(key.raw, 'base64'), manifest, signature)) refuse(422, 'signature', 'The signature does not fit.', 'Something was changed after signing. Make the release again with tools/release.mjs and use the new folder.');

    let m;
    try { m = JSON.parse(manifest.toString('utf8')); } catch { m = null; }
    const f = m?.file, no = (what) => refuse(422, 'manifest', `The release is signed, but ${what}.`, 'Make it again with the tools/release.mjs that belongs to this version of the server.');
    if (!m || m.format !== 1) no('its form is not one this server knows');
    if (m.app !== APP) no('it is for another program');
    if (!Object.hasOwn(PLATFORMS, m.platform) || m.arch !== ARCH[m.platform]) no('it is for a system the server does not know');
    if (!(codeOf(m.version) > 0)) no('its version is not written like 1.4.2');
    if (m.platform === 'android' && m.code !== codeOf(m.version)) no("Android's number for it does not fit the version");
    if (!/^\d{1,3}(\.\d{1,6}){0,3}$/.test(m.system)) no('the oldest system it runs on is missing');
    if (typeof m.date !== 'string' || Number.isNaN(Date.parse(m.date))) no('its date is missing');
    if (!f || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(f.name) || !f.name.toLowerCase().endsWith(ENDING[m.platform])) no(`its file is not a ${ENDING[m.platform]} with a plain name`);
    if (!Number.isSafeInteger(f.size) || f.size < 1 || bytes(f.sha512, 100)?.length !== 64) no('size or hash of its file are missing');
    if (m.channel !== undefined && !['stable', 'beta'].includes(m.channel)) no('it is for people the server does not know');
    if (m.withdrawn !== undefined && !(Array.isArray(m.withdrawn) && m.withdrawn.length <= 200 && m.withdrawn.every((v) => codeOf(v) < codeOf(m.version)))) no('its list of versions that were taken back cannot be read');
    if (f.size > MOST) refuse(422, 'size', 'The file is too large.', 'The server takes files up to 600 MB.');
    higher(m);
    return { ...m, notes: typeof m.notes === 'string' ? m.notes.slice(0, NOTES) : '', key, release: { manifest: release.manifest, signature: release.signature, key: id } };
  }
  function higher(m) {
    const last = db.get('SELECT * FROM releases WHERE platform = ? ORDER BY code DESC LIMIT 1', m.platform);
    if (!last || codeOf(m.version) > last.code) return;
    const same = codeOf(m.version) === last.code, next = after(last.version);
    refuse(409, 'version', same ? `${label(last)} is already here.` : `${m.version} is not higher than ${last.version}, the last version for ${PLATFORMS[m.platform]}.`,
      last.state === 'draft' ? `${last.version} is not out yet. Open it to bring it out, or discard it first.`
        : `Apps never go down in version. ${next ? `Raise the number to ${next} or higher, build and sign again.` : 'There is no higher number.'} If ${last.version} was a mistake, an owner can take it back and then free its number, both on its page.`, { release: last.id });
  }
  /** The first number goes up by one at most. More is nearly always a typing mistake, and it cannot be taken back once devices have it. */
  const lastOut = (r) => db.get("SELECT * FROM releases WHERE platform = ? AND code < ? AND state <> 'draft' ORDER BY code DESC LIMIT 1", r.platform, r.code);
  const jumps = (r) => { const last = lastOut(r); return !!last && Math.floor(r.code / 1e6) > Math.floor(last.code / 1e6) + 1; };
  const store = (m, who, { url = null, stored }) => db.tx(() => {
    higher(m);
    if (who.courier) who = { name: who.name };
    const id = Number(db.run(`INSERT INTO releases (platform, version, code, channel, state, percent, notes, minimum, manifest, signature, key, name, size, sha512, system, made, url, checked, stored, added, by)
      VALUES (?, ?, ?, ?, 'draft', 5, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.platform, m.version, codeOf(m.version), m.channel || 'stable', cleanNotes(m.notes), current(m.platform, 'stable')?.minimum ?? null,
      m.release.manifest, m.release.signature, m.release.key, m.file.name, m.file.size, m.file.sha512, m.system, m.date, url, url && now(), stored ? 1 : 0, now(), who.name).lastInsertRowid);
    note(db, { at: now(), by: who, what: 'release.add', release: id, target: label(m), after: { size: m.file.size, ...(url && { from: new URL(url).hostname }) } });
    return id;
  });
  const mismatch = () => refuse(422, 'hash', 'The file is not the one that was signed.', 'It was damaged or changed after signing. Take the file from the folder tools/release.mjs made, or make the release again.');

  // --- taking a file in ---
  /** Who brings a version with nothing but its signature. The pieces lie under the first owner, whose key it is; the log says how it came. */
  function courier() {
    const owner = db.get("SELECT id FROM people WHERE role = 'owner' ORDER BY id LIMIT 1") || refuse(409, 'setup', 'This server has no owner yet.');
    return { id: owner.id, name: 'Signed delivery', courier: true };
  }
  async function begin(me, { release, name, size }) {
    const m = check(release);
    if (name !== m.file.name) refuse(422, 'name', `The folder holds ${String(name).slice(0, 120)}, the release is signed for ${m.file.name}.`, 'Choose the folder exactly as tools/release.mjs made it.');
    if (size !== m.file.size) mismatch();
    const before = db.get('SELECT * FROM uploads WHERE person = ? AND sha512 = ?', me.id, m.file.sha512);
    const got = before ? await sizeOf(partPath(before.id)) : 0;
    await space(size - got + 200e6);
    if (before) return { id: before.id, size, got };
    const id = randomBytes(12).toString('hex');
    db.run('INSERT INTO uploads (id, person, release, sha512, size, created) VALUES (?, ?, ?, ?, ?, ?)', id, me.id, JSON.stringify(m.release), m.file.sha512, size, now());
    return { id, size, got: 0 };
  }
  const mine = (me, id) => db.get('SELECT * FROM uploads WHERE id = ? AND person = ?', id, me.id) || refuse(404, 'upload', 'This upload is no longer here.', 'Choose the folder again.');
  /** One piece of the file, written behind what is there. A connection that breaks loses nothing: the page asks how far it got and goes on. */
  async function piece(me, id, at, length, stream) {
    const up = mine(me, id), path = partPath(id);
    if (busy.has(id)) refuse(409, 'busy', 'This upload is still being written.');
    busy.add(id);
    try {
      const got = await sizeOf(path);
      if (at !== got) refuse(409, 'at', 'The upload goes on at another place.', null, { got });
      if (got + length > up.size) refuse(413, 'size', 'The file is longer than the release says.');
      await space(length + 50e6);
      await pipeline(stream, createWriteStream(path, { flags: 'a', mode: 0o600 }));
      return { got: await sizeOf(path) };
    } finally { busy.delete(id); }
  }
  async function finish(me, id) {
    const up = mine(me, id), path = partPath(id);
    if (busy.has(id)) refuse(409, 'busy', 'This upload is still being written.');
    busy.add(id);
    try {
      const got = await sizeOf(path);
      if (got < up.size) refuse(409, 'at', 'The file is not complete yet.', null, { got });
      const hash = createHash('sha512');
      await pipeline(createReadStream(path), hash);
      if (hash.digest('base64') !== up.sha512) { await drop(id); mismatch(); }
      // From here on nothing waits, so two people who bring the same version cannot get in each other's way.
      mine(me, id); // may have been removed in the meantime
      const m = check(JSON.parse(up.release)), as = { sha512: up.sha512, platform: m.platform }, place = filePath(as); // again: a key may be gone, a higher version may have come
      renameSync(path, place);
      try {
        return { release: db.tx(() => { const made = store(m, me, { stored: true }); db.run('DELETE FROM uploads WHERE id = ?', id); return made; }) };
      } catch (error) { if (!shared(as)) renameSync(place, path); throw error; }
    } finally { busy.delete(id); }
  }
  const drop = async (id) => { db.run('DELETE FROM uploads WHERE id = ?', id); await rm(partPath(id), { force: true }); };

  /** The file lies elsewhere: read it from there, compare, keep only the address. `still` refuses when the person may no longer do this. */
  function elsewhere(me, { release, url }, still) {
    const m = check(release);
    let to;
    try { to = new URL(url); } catch { to = null; }
    if (to?.protocol !== 'https:' || to.username || to.password || String(url).length > 1000) refuse(422, 'url', 'That is not an https address.', 'It must begin with https:// and lead straight to the file.');
    if ([...fetching.values()].some((f) => f.person === me.id && f.state === 'busy')) refuse(409, 'busy', 'Another file is being checked.', 'Wait until it is done.');
    const id = randomBytes(12).toString('hex'), job = { person: me.id, state: 'busy', got: 0, size: m.file.size, stop: new AbortController() };
    fetching.set(id, job);
    job.work = fetchOnce(to.href, { size: m.file.size, signal: job.stop.signal, progress: (n) => { job.got = n; }, ...fetchOptions })
      .then((sha512) => { if (sha512 !== m.file.sha512) mismatch(); job.release = db.tx(() => { still(); return store(check(release), me, { url: to.href, stored: false }); }); job.state = 'done'; })
      .catch((error) => { job.state = 'failed'; job.error = error instanceof Refusal ? error : new Refusal(502, 'fetch', 'The file could not be read from there.', 'Open the address in a browser. It must start the download without signing in.'); if (!(error instanceof Refusal)) log(`checking a file elsewhere: ${error.message}`); })
      .finally(() => { job.end = now(); });
    return { id, size: job.size, got: 0 };
  }
  async function progress(me, id) {
    const job = fetching.get(id);
    if (job && job.person === me.id) {
      if (job.error) { fetching.delete(id); throw job.error; }
      return { id, size: job.size, got: job.got, release: job.release };
    }
    const up = mine(me, id);
    return { id, size: up.size, got: await sizeOf(partPath(id)) };
  }
  async function cancel(me, id) {
    const job = fetching.get(id);
    if (job && job.person === me.id) { job.stop.abort(); fetching.delete(id); return; }
    mine(me, id);
    if (!busy.has(id)) await drop(id);
  }

  /** Reads a file elsewhere again. When it is another one now, nobody gets it any more until somebody has looked. */
  function readAgain(r) {
    if (reading.has(r.id)) return reading.get(r.id);
    const work = (async () => {
      let trouble = null;
      try { if (await fetchOnce(r.url, { size: r.size, minutes: 10, signal: closing.signal, ...fetchOptions }) !== r.sha512) mismatch(); } catch (error) { trouble = error.code === 'hash' ? 'changed' : 'away'; }
      if (closing.signal.aborted) return;
      db.tx(() => {
        const at = db.get('SELECT * FROM releases WHERE id = ?', r.id);
        if (!at) return;
        db.run('UPDATE releases SET checked = ?, trouble = ? WHERE id = ?', now(), trouble, r.id);
        if (trouble === 'changed' && at.state === 'live') save(SERVER, at, { ...at, state: 'paused' }, 'release.changed');
      });
    })().catch(log).finally(() => reading.delete(r.id));
    reading.set(r.id, work);
    return work;
  }

  // --- what the apps are told ---
  /** The version a channel has on offer. Testers get the newer of the two. */
  const current = (platform, channel) => db.get(`SELECT * FROM releases WHERE platform = ? AND state = 'live' AND (stored = 1 OR url IS NOT NULL) AND (channel = 'stable' OR channel = ?) ORDER BY code DESC LIMIT 1`, platform, channel);
  const share = (r, channel) => (channel === 'beta' ? Math.max(r.percent, r.tested || 0) : r.percent);
  /** All a channel has on offer: the newest and, as long as that one is not for all devices, those before it down to the first that is. */
  function chain(platform, channel) {
    const all = db.all("SELECT * FROM releases WHERE platform = ? AND state = 'live' AND (stored = 1 OR url IS NOT NULL) AND (channel = 'stable' OR channel = ?) ORDER BY code DESC", platform, channel), end = all.findIndex((r) => share(r, channel) === 100);
    return end < 0 ? all.slice(0, OFFERS) : [...all.slice(0, Math.min(end, OFFERS - 1)), all[end]];
  }
  const address = (r, base) => r.url || `${base}/files/${hex(r.sha512)}/${r.name}`;
  function answer(platform, channel, version, base) {
    const list = chain(platform, channel).filter((r) => !(codeOf(version) >= r.code));
    let before = null, room = ANSWER;
    const offers = list.map((r) => ({ manifest: r.manifest, signature: r.signature, key: r.key, file: address(r, base), percent: share(r, channel), important: !!r.important, minimum: r.minimum, notes: r.notes }));
    const fit = offers.findIndex((o) => { room -= Buffer.byteLength(JSON.stringify(o)) + 12; return room < 0; });
    for (const offer of offers.slice(0, fit < 0 ? undefined : Math.max(1, fit)).reverse()) before = before ? { ...offer, before } : offer;
    return before;
  }
  /** What a new person downloads: the newest version all devices get, so that a bad one does not reach them first. Before there is one, the newest that is out. */
  const forNew = (platform) => db.get("SELECT * FROM releases WHERE platform = ? AND state = 'live' AND channel = 'stable' AND (stored = 1 OR url IS NOT NULL) ORDER BY percent = 100 DESC, code DESC LIMIT 1", platform);
  /** A file an app may load: on offer or paused, so that a download that has begun can end. */
  const file = (id, name) => {
    const r = db.get("SELECT * FROM releases WHERE name = ? AND stored = 1 AND state IN ('live', 'paused') AND sha512 LIKE ?", name, `${/^[0-9a-f]{32}$/.test(id) ? Buffer.from(id, 'hex').toString('base64').slice(0, 20) : '-'}%`);
    return r && hex(r.sha512) === id ? { path: filePath(r), size: r.size, name: r.name, platform: r.platform } : null;
  };

  // --- changing what is out ---
  const wide = (r) => r.state === 'live' && (r.percent >= MANY || r.plan > 0);
  /** Does this step reach many people, put up the line that stays, or change what people read? Then it needs the password, so that a page left open is not enough. */
  const grave = (a, b) => (b.channel === 'stable' && (a.state === 'draft' || a.channel !== 'stable')) // new people may download it from now on
    || (wide(b) && (!wide(a) || (b.percent === 100 && a.percent < 100)))
    || (b.minimum !== null && (a.state === 'draft' || a.minimum !== b.minimum))
    || (a.state !== 'draft' && (a.notes !== b.notes || a.important !== b.important));
  const whole = (value, from, to, message) => (Number.isInteger(value) && value >= from && value <= to ? value : refuse(400, 'number', message));
  function wanted(r, body) {
    const next = { ...r }, testers = signedIn(r).testers;
    if (body.notes !== undefined) next.notes = cleanNotes(body.notes);
    if (body.channel !== undefined) next.channel = ['stable', 'beta'].includes(body.channel) ? body.channel : refuse(400, 'channel', 'Choose for whom this version is.');
    if (testers && next.channel !== 'beta') refuse(409, 'testers', `${label(r)} is signed for testers only.`, 'The apps of all others refuse it. For everyone, build a higher version and sign it without --testers.');
    if (body.percent !== undefined) next.percent = whole(body.percent, 1, 100, 'Choose a number from 1 to 100.');
    if (body.plan !== undefined) next.plan = body.plan === null ? null : whole(body.plan, 1, 99, 'Choose how many more get it each day.');
    if (body.important !== undefined) next.important = body.important ? 1 : 0;
    if (body.minimum !== undefined) {
      next.minimum = body.minimum ? String(body.minimum) : null;
      if (next.minimum !== null && !(codeOf(next.minimum) > 0)) refuse(400, 'minimum', 'Write the version like 1.4.2.');
      if (codeOf(next.minimum) > r.code) refuse(400, 'minimum', `The oldest version that is still fine cannot be higher than ${r.version}.`, 'Otherwise people would see a line they cannot get rid of.');
    }
    if (next.percent === 100) next.plan = null;
    return next;
  }
  const SHOWN = ['state', 'channel', 'percent', 'plan', 'important', 'minimum', 'notes'];
  function save(who, r, next, what) {
    // What a version came out with is written down as a whole, also where nobody touched it.
    const first = r.state === 'draft', changed = SHOWN.filter((k) => r[k] !== next[k] || (first && k !== 'notes'));
    if (!changed.length) return;
    if (['state', 'percent', 'plan'].some((k) => changed.includes(k))) next.next = next.state === 'live' && next.plan ? now() + DAY : null;
    db.run('UPDATE releases SET state = ?, channel = ?, percent = ?, plan = ?, next = ?, important = ?, minimum = ?, notes = ?, tested = ?, out = ? WHERE id = ?',
      next.state, next.channel, next.percent, next.plan, next.next, next.important, next.minimum, next.notes, next.tested, next.out, r.id);
    const pick = (x) => Object.fromEntries(changed.map((k) => [k, k === 'important' ? !!x[k] : x[k]]));
    note(db, { at: now(), by: who, what, release: r.id, target: label(r), before: first ? { state: 'draft' } : pick(r), after: pick(next) });
  }
  const newer = (r, channel) => db.get("SELECT * FROM releases WHERE platform = ? AND code > ? AND state <> 'draft' AND (channel = 'stable' OR channel = ?) ORDER BY code DESC LIMIT 1", r.platform, r.code, channel);
  /** One step on one release. `ask` is called when the step needs the password; everything is looked at again after it. `still` refuses when the person may no longer do this. */
  async function act(me, id, step, body, { ask = () => {}, still = () => {} } = {}) {
    const plan = () => {
      const r = byId(id);
      const is = (...states) => { if (!states.includes(r.state)) refuse(409, 'state', { draft: `${label(r)} is not out yet.`, live: `${label(r)} is already out.`, paused: `${label(r)} is paused.`, withdrawn: `${label(r)} was taken back.` }[r.state], 'Somebody else may have changed it. Look at it again.'); };
      if (step === 'publish') {
        is('draft');
        const next = { ...wanted(r, body), state: 'live', out: now() }, over = newer(r, 'beta');
        if (over) refuse(409, 'version', `${over.version} came out in the meantime.`, 'Apps never go down in version. Discard this one and build a higher version.');
        if (!db.get('SELECT 1 AS yes FROM keys WHERE id = ?', r.key)) refuse(409, 'key', `${label(r)} is signed with a key that was removed here.`, 'If that key is yours, an owner can add it again under Settings. If not, discard this version.');
        if (jumps(r) && body.jump !== true) refuse(409, 'jump', `${r.version} is far above ${lastOut(r).version}, the last version.`, 'Every later version must be higher still. If the number is a mistake, discard this one, correct the number and sign again.');
        return [r, next];
      }
      if (step === 'change') {
        is('live', 'paused');
        const next = wanted(r, body);
        if (next.channel !== r.channel) {
          if (next.channel === 'beta') refuse(409, 'channel', 'A version that is out for everybody cannot go back to testers.', 'Pause it instead.');
          const over = newer(r, 'stable');
          if (over) refuse(409, 'version', `${over.version} is already out for everybody.`);
          next.tested = r.percent; // testers who have it on offer keep it, whatever number everybody else starts with
        }
        return [r, next];
      }
      if (step === 'pause') { is('live'); return [r, { ...r, state: 'paused' }]; }
      if (step === 'resume') { is('paused'); return [r, { ...r, state: 'live' }]; }
      if (step === 'withdraw') { is('live', 'paused'); return [r, { ...r, state: 'withdrawn', plan: null }]; }
      return refuse(404, 'step', 'There is no such step.');
    };
    let [r, next] = plan();
    if (step === 'publish' || step === 'resume') await there(r);
    const asked = grave(r, next);
    if (asked) await ask();
    db.tx(() => { still(); [r, next] = plan(); if (!asked && grave(r, next)) refuse(403, 'password', 'This step needs your password.'); save(me, r, next, `release.${step}`); });
    if (r.url && next.state === 'live' && (r.state !== 'live' || next.percent > r.percent || next.channel !== r.channel)) readAgain(byId(id)); // more people get it: is it still the right file?
  }
  /** Is the file still where the apps will look for it? */
  async function there(r) {
    if (r.stored && await sizeOf(filePath(r)) !== r.size) refuse(409, 'file', `The file of ${label(r)} is missing on the server.`, r.state === 'draft' ? 'Discard this version and upload it again.' : 'Take this version back and bring out a higher one.');
    if (!r.trouble) return;
    await readAgain(r);
    if (byId(r.id).trouble) refuse(409, 'changed', `The file at ${new URL(r.url).hostname} is not the one you signed, or cannot be read.`, 'Put the signed file back there. If that is not possible, take this version back and bring out a higher one.');
  }
  function discard(me, id) {
    const r = byId(id);
    if (r.state !== 'draft') refuse(409, 'state', `${label(r)} is already out.`, 'You can pause it or take it back.');
    db.tx(() => { db.run('DELETE FROM releases WHERE id = ?', id); note(db, { at: now(), by: me, what: 'release.discard', target: label(r) }); });
    if (r.stored) dropFile(r);
  }
  /** The way back after a wrong number: the entry goes, and the number can be used again. Only the log remembers it. */
  function forget(me, id) {
    const r = byId(id);
    if (r.state !== 'withdrawn') refuse(409, 'state', `${label(r)} was not taken back.`, 'Take it back first.');
    db.tx(() => { db.run('DELETE FROM releases WHERE id = ?', id); note(db, { at: now(), by: me, what: 'release.forget', target: label(r) }); });
    if (r.stored) dropFile(r);
  }
  const offered = () => new Set(Object.keys(PLATFORMS).flatMap((p) => ['stable', 'beta'].flatMap((c) => chain(p, c).map((r) => r.id))));
  const forAnyone = () => new Set([...offered(), ...Object.keys(PLATFORMS).map((p) => forNew(p)?.id)]);
  /** Frees the room of a version nobody is offered any more. The entry stays. */
  function clear(me, id) {
    const r = byId(id);
    if (!r.stored) return;
    if (r.state === 'draft' || r.state === 'paused' || forAnyone().has(id)) refuse(409, 'state', `The file of ${label(r)} is still needed.`, 'Only files of versions that were taken back or replaced can be deleted.');
    db.tx(() => { db.run('UPDATE releases SET stored = 0 WHERE id = ?', id); note(db, { at: now(), by: me, what: 'release.clear', release: id, target: label(r), before: { size: r.size } }); });
    dropFile(r);
  }

  /** Raises what has a plan. Once a day each, also when the server was off for longer. And looks once a day whether files elsewhere are still the right ones. */
  function tick() {
    const t = now(), on = offered();
    for (const r of db.all("SELECT * FROM releases WHERE state = 'live' AND plan > 0 AND (next <= ?1 OR next > ?1 + ?2)", t, DAY)) {
      // One that a higher version has replaced waits, and goes on when that one is taken back. A day too far ahead comes from a clock that was wrong.
      if (!on.has(r.id) || r.next > t + DAY) { db.run('UPDATE releases SET next = ? WHERE id = ?', t + DAY, r.id); continue; }
      const next = { ...r, percent: Math.min(100, r.percent + r.plan) };
      if (next.percent === 100) next.plan = null;
      db.tx(() => save({ name: 'The plan' }, r, next, 'release.plan'));
    }
    const used = forAnyone();
    for (const r of db.all("SELECT * FROM releases WHERE state = 'live' AND url IS NOT NULL")) if (used.has(r.id) && Math.abs(t - (r.checked ?? 0)) >= (r.trouble ? DAY / 24 : DAY)) readAgain(r);
  }
  async function sweep() {
    for (const up of db.all('SELECT id FROM uploads WHERE created < ?', now() - 2 * DAY)) if (!busy.has(up.id)) await drop(up.id);
    // Pieces of an upload whose person was removed.
    for (const name of await readdir(join(folder, 'uploads'))) { const id = name.replace(/\.part$/, ''); if (!busy.has(id) && !db.get('SELECT 1 AS yes FROM uploads WHERE id = ?', id)) await rm(join(folder, 'uploads', name), { force: true }); }
    for (const [id, job] of fetching) if (job.end < now() - 36e5) fetching.delete(id);
  }

  // --- a server that was brought back from a copy ---
  /** The copy may be older than the last thing somebody decided, for example that a version is bad. So nobody gets anything before somebody has looked. */
  function wake() {
    const at = meta(db, 'copied');
    if (!at) return;
    db.tx(() => {
      const live = db.all("SELECT * FROM releases WHERE state = 'live'");
      for (const r of live) save(SERVER, r, { ...r, state: 'paused' }, 'release.copy');
      setMeta(db, 'restored', { at, ids: live.map((r) => r.id) }); setMeta(db, 'copied', null);
    });
  }
  const waiting = () => (meta(db, 'restored')?.ids || []).map((id) => db.get("SELECT * FROM releases WHERE id = ? AND state = 'paused'", id)).filter(Boolean);
  const restored = (base) => { const list = waiting(); return list.length ? { at: meta(db, 'restored').at, releases: list.map((r) => view(r, base)) } : null; };
  /** All that still waits goes on as it was, except what has lost its file. */
  function goOn(me) {
    const size = (r) => { try { return statSync(filePath(r)).size; } catch { return 0; } };
    for (const r of waiting()) if (!r.stored || size(r) === r.size) save(me, r, { ...r, state: 'live' }, 'release.resume');
  }

  /** A release as the page shows it. */
  const view = (r, base, on = offered()) => {
    const top = r.state === 'live' ? current(r.platform, r.channel)?.version : null, by = on.has(r.id) ? null : top, last = lastOut(r), signed = signedIn(r);
    // What an uploaded version says about those before it, compared with what was decided here.
    const said = r.state === 'draft' ? db.all("SELECT version, state FROM releases WHERE platform = ? AND code < ? AND state <> 'draft' ORDER BY code DESC", r.platform, r.code) : [];
    const under = r.state === 'live' && !by && db.get("SELECT version, percent, plan FROM releases WHERE platform = ? AND state = 'live' AND (stored = 1 OR url IS NOT NULL) AND (channel = 'stable' OR channel = ?) AND code < ? ORDER BY code DESC LIMIT 1", r.platform, r.channel, r.code);
    return { id: r.id, platform: r.platform, version: r.version, channel: r.channel, state: r.state, percent: r.percent, plan: r.plan, next: r.next, important: !!r.important, minimum: r.minimum, notes: r.notes,
      name: r.name, size: r.size, sha512: r.sha512, system: r.system, made: Date.parse(r.made), key: r.key, signer: db.get('SELECT name FROM keys WHERE id = ?', r.key)?.name || null, file: r.stored || r.url ? address(r, base) : null, download: r.state === 'live' && forNew(r.platform)?.id === r.id, elsewhere: r.url ? new URL(r.url).hostname : null, stored: !!r.stored,
      added: r.added, by: r.by, out: r.out, replaced: by, under: under || null, previous: last?.version || null, jump: r.state === 'draft' && jumps(r), tested: r.channel === 'stable' && r.tested > r.percent ? r.tested : null, trouble: r.trouble, checked: r.checked,
      over: !by && top !== r.version ? top : null, testers: signed.testers, untold: said.filter((x) => x.state === 'withdrawn' && !signed.withdrawn.includes(x.version)).map((x) => x.version), wrongly: said.filter((x) => x.state !== 'withdrawn' && signed.withdrawn.includes(x.version)).map((x) => x.version) };
  };
  return { check, courier, begin, piece, finish, elsewhere, progress, cancel, answer, file, current, chain, forNew, address, act, discard, forget, clear, tick, sweep, wake, restored, goOn, view, byId, all: () => db.all('SELECT * FROM releases ORDER BY code DESC, platform DESC'),
    anyOut: () => !!db.get('SELECT 1 AS yes FROM releases WHERE out IS NOT NULL'), stop: () => { closing.abort(); for (const j of fetching.values()) j.stop.abort(); } };
}

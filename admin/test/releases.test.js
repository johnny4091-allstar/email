import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ask, browser, joined, makeRelease, newKey, out, OWNER, ready, serve } from './help.js';
import { keyId, keysIn } from '../src/releases.js';
import { after } from '../public/js/words.js';

const DAY = 864e5, password = OWNER.password;
const refused = (r, code, text) => { assert.equal(r.body?.error?.code, code, JSON.stringify(r.body)); assert.match(r.body.error.message, text); assert.ok(r.body.error.help, 'says what to do'); };

test('keys: bare, url-safe, in a whole updates.json, and not a private one', () => {
  const key = newKey(), raw = Buffer.from(key.raw, 'base64');
  assert.equal(keyId(raw), key.id);
  for (const text of [key.raw, ` ${key.raw}\n`, raw.toString('base64url'), JSON.stringify({ url: 'https://updates.example', keys: [key.raw], page: 'https://updates.example' })]) assert.deepEqual(keysIn(text).map(keyId), [key.id], text);
  assert.deepEqual(keysIn(key.privateKey.export({ format: 'pem', type: 'pkcs8' })), []);
});

test('a version from the folder to the apps, byte for byte', async () => {
  const { s, key, owner } = await ready();
  try {
    assert.equal((await ask(s)).status, 204);
    const made = makeRelease(key, { bytes: 9001 }), id = (await owner.upload(made)).body.release;
    const draft = (await owner.get(`/releases/${id}`)).body.release;
    assert.deepEqual([draft.state, draft.version, draft.signer, draft.notes, draft.percent], ['draft', '0.2.0', 'Main key', 'What is new', 5]);
    assert.equal((await ask(s)).status, 204); // nobody gets a draft
    const path = new URL(draft.file).pathname;
    assert.equal((await fetch(s.at + path)).status, 404);

    assert.equal((await owner.post(`/releases/${id}/publish`, { channel: 'stable', percent: 20, notes: 'Faster search.', important: true, password })).status, 200);
    const got = await ask(s);
    assert.deepEqual(Object.keys(got.body).sort(), ['file', 'important', 'key', 'manifest', 'minimum', 'notes', 'percent', 'signature']);
    assert.deepEqual([got.body.percent, got.body.important, got.body.minimum, got.body.notes, got.body.key], [20, true, null, 'Faster search.', key.id]);
    const manifest = Buffer.from(got.body.manifest, 'base64'), pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key.raw, 'base64')]), format: 'der', type: 'spki' });
    assert.ok(verify(null, Buffer.concat([Buffer.from('aerogram-release-1\n'), manifest]), pub, Buffer.from(got.body.signature, 'base64')));
    const file = await fetch(s.at + new URL(got.body.file).pathname), bytes = Buffer.from(await file.arrayBuffer());
    assert.ok(bytes.equals(made.body));
    assert.equal(createHash('sha512').update(bytes).digest('base64'), JSON.parse(manifest).file.sha512);
    assert.equal((await ask(s, 'windows', 'stable', 'v=0.2.0')).status, 204);
    assert.equal((await ask(s, 'windows', 'stable', 'v=0.3.0')).status, 204);
    assert.equal((await ask(s, 'android')).status, 204);
    assert.deepEqual(readdirSync(join(s.folder, 'uploads')), []);
  } finally { await s.close(); }
});

test('what the server refuses, and what it says', async () => {
  const { s, key, owner } = await ready(), stranger = newKey();
  try {
    refused(await owner.upload(makeRelease(stranger)), 'key', /key the server does not know/);
    const good = makeRelease(key);
    refused(await owner.upload({ ...good, json: { ...good.json, key: stranger.id } }), 'key', /does not know/);
    refused(await owner.upload({ ...good, json: { ...makeRelease(stranger).json, key: key.id } }), 'signature', /does not fit/);
    const flipped = Buffer.from(good.json.manifest, 'base64'); flipped[flipped.length - 3] ^= 1;
    refused(await owner.upload({ ...good, json: { ...good.json, manifest: flipped.toString('base64') } }), 'signature', /does not fit/);
    refused(await owner.upload({ ...good, json: {} }), 'format', /cannot be read/);
    refused(await owner.upload({ ...good, name: 'Other.exe' }), 'name', /holds Other.exe/);
    refused(await owner.upload({ ...good, body: good.body.subarray(1) }), 'hash', /not the one that was signed/);
    // Same size, other bytes: found when the file is complete, and thrown away.
    refused(await owner.upload({ ...good, body: Buffer.from(good.body).fill(7, 100, 110) }), 'hash', /not the one that was signed/);
    assert.deepEqual([readdirSync(join(s.folder, 'uploads')), readdirSync(join(s.folder, 'files'))], [[], []]);

    const no = async (patch, text, platform = 'windows') => refused(await owner.upload(makeRelease(key, { platform, patch })), 'manifest', text);
    await no({ format: 2 }, /its form/);
    await no({ app: 'app.other' }, /another program/);
    await no({ platform: 'plan9' }, /system the server does not know/);
    await no({ platform: 'constructor' }, /system the server does not know/);
    await no({ arch: 'arm64' }, /system the server does not know/);
    await no({ version: '1.2' }, /not written like/);
    await no({ version: '0.0.0' }, /not written like/);
    await no({ code: 7 }, /number for it does not fit/, 'android');
    for (const name of ['../../server.mjs', 'a/b.exe', '.exe', 'x.apk', 'a"b.exe', 'x.exe\u202e']) await no({ file: { name, size: 5000, sha512: createHash('sha512').digest('base64') } }, /plain name/);
    await no({ file: { name: 'x.exe', size: -1, sha512: 'x' } }, /size or hash/);
    refused(await owner.upload(makeRelease(key, { patch: { file: { name: 'x.exe', size: 600e6 + 1, sha512: createHash('sha512').digest('base64') } } })), 'size', /too large/);

    await out(owner, key, { version: '0.3.0' });
    refused(await owner.upload(makeRelease(key, { version: '0.2.9' })), 'version', /0\.2\.9 is not higher than 0\.3\.0/);
    refused(await owner.upload(makeRelease(key, { version: '0.3.0' })), 'version', /already here/);
    assert.equal((await owner.upload(makeRelease(key, { version: '0.2.9', platform: 'android' }))).status, 200); // each platform counts for itself
  } finally { await s.close(); }
});

test('without a key in Settings nothing is taken', async () => {
  const s = await serve(), owner = browser(s);
  try {
    await owner.post('/setup', { code: s.app.setupCode, ...OWNER });
    refused(await owner.upload(makeRelease(newKey())), 'nokeys', /does not know your public key/);
    refused(await owner.post('/settings/keys', { key: 'hello', password }), 'publickey', /no public key/);
  } finally { await s.close(); }
});

test('an upload that breaks off goes on where it was', async () => {
  const { s, key, owner } = await ready();
  try {
    const made = makeRelease(key, { bytes: 6000 }), start = { release: made.json, name: made.name, size: 6000 };
    const { id } = (await owner.post('/uploads', start)).body;
    const put = (at, part) => owner.raw('PUT', `/admin/api/uploads/${id}?at=${at}`, { body: part });
    assert.equal((await put(0, made.body.subarray(0, 2500))).status, 200);
    assert.equal((await (await put(0, made.body.subarray(0, 2500))).json()).error.got, 2500); // sent twice: not written twice
    assert.equal((await owner.post(`/uploads/${id}/finish`)).body.error.got, 2500);
    assert.deepEqual((await owner.post('/uploads', start)).body, { id, size: 6000, got: 2500 }); // also after the page was closed
    assert.equal((await put(2500, Buffer.alloc(4000))).status, 413);
    assert.equal((await put(2500, made.body.subarray(2500))).status, 200);
    assert.equal((await owner.post(`/uploads/${id}/finish`)).status, 200);

    const next = makeRelease(key, { version: '0.2.1' }), left = (await owner.post('/uploads', { release: next.json, name: next.name, size: next.body.length })).body;
    await owner.raw('PUT', `/admin/api/uploads/${left.id}?at=0`, { body: next.body.subarray(0, 10) });
    s.clock.t += 3 * DAY;
    await s.app.sweep();
    assert.deepEqual(readdirSync(join(s.folder, 'uploads')), []);
  } finally { await s.close(); }
});

test('who gets it: percent, pausing, going on, taking back, falling back to the one before', async () => {
  const { s, key, owner } = await ready();
  try {
    const old = await out(owner, key, { version: '0.2.0' }, { percent: 100, password }), id = (await out(owner, key, { version: '0.3.0' })).id;
    assert.equal(old.status, 200);
    assert.equal((await ask(s)).body.percent, 20);
    assert.equal((await owner.post(`/releases/${id}/change`, { percent: 49 })).body.release.percent, 49);
    assert.equal((await owner.post(`/releases/${id}/change`, { percent: 50 })).code, 'password'); // half of all is many
    assert.equal((await owner.post(`/releases/${id}/change`, { percent: 50, password })).body.release.percent, 50);
    for (const percent of [0, 101, 2.5, '20', null]) assert.equal((await owner.post(`/releases/${id}/change`, { percent })).code, 'number');
    assert.equal((await owner.post(`/releases/${id}/change`, { percent: 100 })).code, 'password');
    assert.equal((await owner.post(`/releases/${id}/change`, { percent: 100, password: 'wrong wrong wrong' })).code, 'password');
    assert.equal((await ask(s)).body.percent, 50);

    const file = new URL((await ask(s)).body.file).pathname;
    assert.equal((await owner.post(`/releases/${id}/pause`)).status, 200); // never asks: stopping must be quick
    const after = (await ask(s)).body;
    assert.equal(JSON.parse(Buffer.from(after.manifest, 'base64')).version, '0.2.0'); // older devices still get the one before
    assert.equal((await ask(s, 'windows', 'stable', 'v=0.2.0')).status, 204);
    assert.equal((await fetch(s.at + file)).status, 200); // a download that has begun may end
    assert.equal((await owner.post(`/releases/${id}/pause`)).code, 'state');
    assert.equal((await owner.post(`/releases/${id}/resume`, { password })).status, 200);
    assert.equal((await ask(s, 'windows', 'stable', 'v=0.2.0')).body.percent, 50);

    assert.equal((await owner.post(`/releases/${id}/change`, { percent: 100, password })).status, 200);
    await owner.post(`/releases/${id}/pause`);
    assert.equal((await owner.post(`/releases/${id}/resume`)).code, 'password'); // to everybody again
    assert.equal((await owner.post(`/releases/${id}/withdraw`)).status, 200);
    assert.equal((await fetch(s.at + file)).status, 404);
    for (const step of ['resume', 'pause', 'change', 'publish']) assert.equal((await owner.post(`/releases/${id}/${step}`, { password })).code, 'state');
    assert.equal((await owner.post(`/releases/${id}/explode`)).code, 'step');
    refused(await owner.upload(makeRelease(key, { version: '0.3.0' })), 'version', /already here/); // a version taken back is used up

    assert.equal((await owner.post(`/releases/${old.id}/clear`)).code, 'state');
    assert.equal((await owner.post(`/releases/${id}/clear`)).status, 204);
    assert.equal(readdirSync(join(s.folder, 'files')).length, 1);
  } finally { await s.close(); }
});

test('testers: the newer of both, and moving a version to everybody without a new upload', async () => {
  const { s, key, owner } = await ready();
  try {
    await out(owner, key, { version: '0.2.0' });
    const id = (await out(owner, key, { version: '0.3.0' }, { channel: 'beta', percent: 50 })).id, version = async (channel) => JSON.parse(Buffer.from((await ask(s, 'windows', channel)).body.manifest, 'base64')).version;
    assert.deepEqual([await version('stable'), await version('beta')], ['0.2.0', '0.3.0']);
    assert.equal((await owner.post(`/releases/${id}/change`, { channel: 'stable', percent: 5 })).code, 'password');
    assert.equal((await owner.post(`/releases/${id}/change`, { channel: 'stable', percent: 5, password })).status, 200);
    assert.deepEqual([await version('stable'), await version('beta')], ['0.3.0', '0.3.0']);
    assert.equal((await owner.post(`/releases/${id}/change`, { channel: 'beta' })).code, 'channel');

    const test1 = (await out(owner, key, { version: '0.4.0' }, { channel: 'beta', percent: 100, password })).id;
    assert.equal((await owner.post(`/releases/${test1}/change`, { channel: 'stable' })).code, 'password'); // everybody is more than all testers
    await out(owner, key, { version: '0.5.0' });
    assert.equal(await version('beta'), '0.5.0');
    assert.equal((await owner.post(`/releases/${test1}/change`, { channel: 'stable', percent: 5 })).code, 'version');
  } finally { await s.close(); }
});

test('the oldest version that is still fine', async () => {
  const { s, key, owner } = await ready();
  try {
    const id = (await out(owner, key, { version: '0.3.0' })).id, set = (minimum, more = { password }) => owner.post(`/releases/${id}/change`, { minimum, ...more });
    assert.equal((await set('0.2.0', {})).code, 'password');
    assert.equal((await set('0.4.0')).code, 'minimum');
    assert.equal((await set('soon')).code, 'minimum');
    assert.equal((await set('0.2.0')).status, 200);
    assert.equal((await ask(s)).body.minimum, '0.2.0');
    const next = (await owner.upload(makeRelease(key, { version: '0.4.0' }))).body.release;
    assert.equal((await owner.post(`/releases/${next}/publish`, { percent: 5, password })).body.release.minimum, '0.2.0'); // stays for the next one
    assert.equal((await owner.post(`/releases/${next}/change`, { minimum: null })).status, 200);
    assert.equal((await ask(s)).body.minimum, null);
  } finally { await s.close(); }
});

test('a plan raises by itself once a day until 100 and stops when paused', async () => {
  const { s, key, owner } = await ready();
  try {
    const made = (await owner.upload(makeRelease(key))).body.release;
    assert.equal((await owner.post(`/releases/${made}/publish`, { percent: 20, plan: 30 })).code, 'password'); // it ends with everybody
    await owner.post(`/releases/${made}/publish`, { percent: 20, plan: 30, password });
    const day = async (n = 1) => { s.clock.t += n * DAY; s.app.tick(); s.app.tick(); return (await ask(s)).body?.percent; };
    s.clock.t += DAY - 1; s.app.tick();
    assert.equal((await ask(s)).body.percent, 20);
    s.clock.t += 1; s.app.tick();
    assert.equal((await ask(s)).body.percent, 50);
    await owner.post(`/releases/${made}/change`, { notes: 'Better words', password }); // does not move the clock
    await owner.post(`/releases/${made}/pause`);
    s.clock.t += 5 * DAY; s.app.tick();
    assert.equal(s.app.releases.byId(made).percent, 50);
    await owner.post('/signin', { email: OWNER.email, password });
    await owner.post(`/releases/${made}/resume`, { password });
    assert.equal(await day(4), 80); // the server was off for days: still one step
    assert.equal(await day(), 100);
    await owner.post('/signin', { email: OWNER.email, password });
    const r = (await owner.get(`/releases/${made}`)).body;
    assert.deepEqual([r.release.plan, r.release.next], [null, null]);
    assert.deepEqual([r.activity[0].who, r.activity[0].before.percent, r.activity[0].after.percent], ['The plan', 80, 100]);
  } finally { await s.close(); }
});

test('drafts can be discarded, and the version is free again', async () => {
  const { s, key, owner } = await ready();
  try {
    const id = (await owner.upload(makeRelease(key))).body.release;
    refused(await owner.upload(makeRelease(key, { version: '0.1.5' })), 'version', /not higher/);
    assert.equal((await owner.del(`/releases/${id}`)).status, 204);
    assert.deepEqual(readdirSync(join(s.folder, 'files')), []);
    const again = await out(owner, key, { version: '0.2.0' });
    assert.equal((await owner.del(`/releases/${again.id}`)).code, 'state');
  } finally { await s.close(); }
});

test('the activity log: who, when, before and after, and nobody edits it', async () => {
  const { s, key, owner } = await ready();
  try {
    const id = (await out(owner, key, {})).id;
    s.clock.t += 5000;
    await owner.post(`/releases/${id}/change`, { percent: 50, notes: 'New words', password });
    await owner.post(`/releases/${id}/change`, { percent: 50 }); // no change, no entry
    const { entries } = (await owner.get('/activity')).body;
    assert.deepEqual([entries[0].who, entries[0].at, entries[0].what, entries[0].target], ['Mara Lind', s.clock.t, 'release.change', '0.2.0 for Windows']);
    assert.deepEqual([entries[0].before, entries[0].after], [{ percent: 20, notes: 'What is new' }, { percent: 50, notes: 'New words' }]);
    assert.deepEqual(entries.map((e) => e.what), ['release.change', 'release.publish', 'release.add', 'settings.key.add', 'setup']);
    assert.deepEqual((await owner.get('/activity?kind=people')).body.entries.map((e) => e.what), ['settings.key.add', 'setup']);
    assert.throws(() => s.app.db.run('DELETE FROM activity'), /cannot be changed/);
    assert.throws(() => s.app.db.run("UPDATE activity SET who = 'x'"), /cannot be changed/);
  } finally { await s.close(); }
});

test('an open page without the password brings nobody a program', async () => {
  const { s, key, owner } = await ready(), front = async () => { const html = await (await fetch(`${s.at}/`)).text(); return /Version ([\d.]+)/.exec(html)?.[1]; };
  try {
    const own = newKey(), old = await out(owner, key, { version: '0.2.0' }, { percent: 100 });
    assert.equal((await owner.post('/settings/keys', { key: own.raw, name: 'Main key' })).code, 'password');
    assert.equal((await owner.post(`/settings/keys/${key.id}/remove`)).code, 'password');
    const id = (await owner.upload(makeRelease(key, { version: '0.3.0' }))).body.release, publish = (body) => owner.post(`/releases/${id}/publish`, body);
    for (const percent of [1, 49, 99]) assert.equal((await publish({ percent })).code, 'password', `${percent}`);
    assert.equal((await publish({ channel: 'beta', percent: 50 })).code, 'password');
    assert.equal((await publish({ percent: 20, password })).status, 200);
    // New people get the one all devices have, until the next one has got that far. What they read is that of the same version.
    assert.equal(await front(), '0.2.0');
    assert.equal((await owner.post(`/releases/${old.id}/clear`)).code, 'state'); // so its file is still needed
    for (const change of [{ notes: 'Your mailbox is blocked.' }, { important: true }, { percent: 99 }, { plan: 10 }]) assert.equal((await owner.post(`/releases/${id}/change`, change)).code, 'password', JSON.stringify(change));
    await owner.post(`/releases/${id}/pause`);
    assert.equal((await owner.post(`/releases/${id}/change`, { notes: 'Your mailbox is blocked.' })).code, 'password'); // nor on the way round
    await owner.post(`/releases/${id}/resume`);
    await owner.post(`/releases/${id}/change`, { percent: 100, password });
    assert.equal(await front(), '0.3.0');
  } finally { await s.close(); }
});

test('a number far too high: asked first, and the way back', async () => {
  const { s, key, owner } = await ready();
  try {
    await out(owner, key, { version: '0.2.0' });
    const typo = await owner.upload(makeRelease(key, { version: '999.999.999' })), id = typo.body.release;
    assert.equal((await owner.get(`/releases/${id}`)).body.release.jump, true);
    refused(await owner.post(`/releases/${id}/publish`, { percent: 5, password }), 'jump', /999\.999\.999 is far above 0\.2\.0/);
    assert.equal((await owner.post(`/releases/${id}/publish`, { percent: 5, jump: true, password })).status, 200);
    const next = await owner.upload(makeRelease(key, { version: '0.3.0' }));
    refused(next, 'version', /not higher than 999\.999\.999/);
    assert.match(next.body.error.help, /no higher number.*free its number/);
    const ed = await joined(s, owner, { email: 'ed@aurora.example', name: 'Ed', password: 'three green boats' });
    assert.equal((await owner.post(`/releases/${id}/forget`, { password })).code, 'state'); // still out
    await owner.post(`/releases/${id}/withdraw`);
    assert.equal((await ed.post(`/releases/${id}/forget`, { password: 'three green boats' })).code, 'role');
    assert.equal((await owner.post(`/releases/${id}/forget`)).code, 'password');
    assert.equal((await owner.post(`/releases/${id}/forget`, { password })).status, 204);
    assert.deepEqual([(await owner.get('/activity')).body.entries[0].what, (await owner.get('/activity')).body.entries[0].target], ['release.forget', '999.999.999 for Windows']);
    assert.equal((await out(owner, key, { version: '0.3.0' })).status, 200);
    assert.equal(readdirSync(join(s.folder, 'files')).length, 2);
    assert.deepEqual(['1.4.2', '1.4.999', '1.999.999', '999.999.999'].map(after), ['1.4.3', '1.5.0', '2.0.0', null]);
  } finally { await s.close(); }
});

test('two people bring the same version at the same moment: one wins, and the file stays', async () => {
  const { s, key, owner } = await ready();
  try {
    const ed = await joined(s, owner, { email: 'ed@aurora.example', name: 'Ed', password: 'three green boats' });
    for (let i = 2; i < 14; i++) {
      const rel = makeRelease(key, { version: `0.${i}.0`, bytes: 300000 });
      const ids = await Promise.all([owner, ed].map(async (b) => { const { id } = (await b.post('/uploads', { release: rel.json, name: rel.name, size: rel.body.length })).body; await b.raw('PUT', `/admin/api/uploads/${id}?at=0`, { body: rel.body }); return id; }));
      const both = await Promise.all([owner.post(`/uploads/${ids[0]}/finish`), ed.post(`/uploads/${ids[1]}/finish`)]);
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
      const id = both.find((r) => r.status === 200).body.release;
      assert.equal((await owner.post(`/releases/${id}/publish`, { percent: 20, password })).status, 200);
      assert.equal((await fetch(s.at + new URL((await ask(s)).body.file).pathname)).status, 200);
    }
  } finally { await s.close(); }
});

test('a version whose file or key is gone does not come out', async () => {
  const { s, key, owner } = await ready();
  try {
    const { release: id } = (await owner.upload(makeRelease(key))).body, [file] = readdirSync(join(s.folder, 'files')), path = join(s.folder, 'files', file), bytes = readFileSync(path);
    rmSync(path);
    refused(await owner.post(`/releases/${id}/publish`, { percent: 5, password }), 'file', /missing on the server/);
    writeFileSync(path, bytes);
    await owner.post(`/settings/keys/${key.id}/remove`, { password });
    refused(await owner.post(`/releases/${id}/publish`, { percent: 5, password }), 'key', /signed with a key that was removed/);
    await owner.post('/settings/keys', { key: key.raw, password });
    assert.equal((await owner.post(`/releases/${id}/publish`, { percent: 5, password })).status, 200);
  } finally { await s.close(); }
});

test('the same package under two versions: deleting one keeps the file of the other', async () => {
  const { s, key, owner } = await ready();
  try {
    const first = makeRelease(key, { version: '0.2.0' }), again = makeRelease(key, { version: '0.2.1', patch: { file: JSON.parse(Buffer.from(first.json.manifest, 'base64')).file } });
    await owner.post(`/releases/${(await owner.upload(first)).body.release}/publish`, { percent: 20, password });
    await owner.del(`/releases/${(await owner.upload({ ...again, name: first.name, body: first.body })).body.release}`);
    assert.equal((await fetch(s.at + new URL((await ask(s)).body.file).pathname)).status, 200);
  } finally { await s.close(); }
});

test('pieces of an upload whose person was removed are cleared away', async () => {
  const { s, key, owner } = await ready();
  try {
    const ed = await joined(s, owner, { email: 'ed@aurora.example', name: 'Ed', password: 'three green boats' }), rel = makeRelease(key);
    const { id } = (await ed.post('/uploads', { release: rel.json, name: rel.name, size: rel.body.length })).body;
    await ed.raw('PUT', `/admin/api/uploads/${id}?at=0`, { body: rel.body.subarray(0, 100) });
    await s.app.sweep();
    assert.equal(readdirSync(join(s.folder, 'uploads')).length, 1);
    await owner.post('/people/2/remove', { password });
    await s.app.sweep();
    assert.deepEqual(readdirSync(join(s.folder, 'uploads')), []);
  } finally { await s.close(); }
});

test('what a version comes out with is written down as a whole, also the minimum of the one before', async () => {
  const { s, key, owner } = await ready();
  try {
    await out(owner, key, { version: '0.2.0' }, { minimum: '0.1.5' });
    const { release: id } = (await owner.upload(makeRelease(key, { version: '0.3.0' }))).body;
    assert.equal((await owner.post(`/releases/${id}/publish`, { channel: 'beta', percent: 5 })).code, 'password'); // the inherited minimum puts up the line that stays
    await owner.post(`/releases/${id}/publish`, { percent: 5, password });
    const [entry] = (await owner.get('/activity')).body.entries;
    assert.deepEqual([entry.before, entry.after], [{ state: 'draft' }, { state: 'live', channel: 'stable', percent: 5, plan: null, important: false, minimum: '0.1.5' }]);
  } finally { await s.close(); }
});

test('a plan waits while a higher version has replaced it and goes on when that one is taken back', async () => {
  const { s, key, owner } = await ready();
  try {
    const old = await out(owner, key, { version: '0.2.0' }, { percent: 5, plan: 20 }), day = (n = 1) => { for (let i = 0; i < n; i++) { s.clock.t += DAY; s.app.tick(); } return s.app.releases.byId(old.id).percent; };
    assert.equal(day(), 25);
    const bad = await out(owner, key, { version: '0.3.0' });
    assert.equal(day(), 45); // still on offer for devices the newer one is not for
    assert.equal((await owner.get(`/releases/${old.id}`)).body.release.over, '0.3.0');
    await owner.post(`/releases/${bad.id}/change`, { percent: 100, password });
    assert.equal(day(2), 45);
    assert.equal((await owner.get(`/releases/${old.id}`)).body.release.replaced, '0.3.0');
    assert.deepEqual((await owner.get(`/releases/${bad.id}`)).body.release.under, { version: '0.2.0', percent: 45, plan: 20 });
    await owner.post(`/releases/${bad.id}/withdraw`);
    assert.equal(day(), 65);
    // The clock is a year ahead for a moment.
    s.clock.t += 365 * DAY; s.app.tick(); s.clock.t -= 365 * DAY; s.app.tick();
    const { percent } = s.app.releases.byId(old.id);
    assert.equal(percent, 85);
    assert.equal(day(), 100);
  } finally { await s.close(); }
});

test('counts survive a clock that was wrong for a moment', async () => {
  const { s } = await ready();
  try {
    for (let i = 0; i < 3; i++) { await ask(s, 'windows', 'stable', 'v=0.1.0&day=1'); s.clock.t += DAY; }
    s.clock.t += 401 * DAY; await ask(s, 'windows', 'stable', 'v=0.1.0&day=1'); await s.app.sweep(); s.clock.t -= 401 * DAY;
    assert.equal(s.app.counts.month('windows').reduce((n, d) => n + d.all, 0), 3);
    for (let i = 0; i < 450; i++) s.app.db.run('INSERT INTO counts VALUES (?, ?, ?, ?, 1)', new Date(s.clock.t + i * DAY).toISOString().slice(0, 10), 'android', 'stable', '0.1.0');
    await s.app.sweep();
    assert.equal(s.app.db.get('SELECT count(DISTINCT day) AS n FROM counts').n, 400);
  } finally { await s.close(); }
});

test('testers who have a version on offer keep it when it moves to everyone', async () => {
  const { s, key, owner } = await ready();
  try {
    const { id } = await out(owner, key, { version: '0.3.0' }, { channel: 'beta', percent: 100 });
    await owner.post(`/releases/${id}/change`, { channel: 'stable', percent: 5, password });
    assert.deepEqual([(await ask(s)).body.percent, (await ask(s, 'windows', 'beta')).body.percent], [5, 100]);
    assert.equal((await owner.get(`/releases/${id}`)).body.release.tested, 100);
    await owner.post(`/releases/${id}/pause`);
    assert.equal((await ask(s, 'windows', 'beta')).status, 204);
  } finally { await s.close(); }
});

test('while a version goes to a few, those before it go along in the same answer', async () => {
  const { s, key, owner } = await ready(), names = (body) => { const list = []; for (let o = body; o; o = o.before) list.push(`${JSON.parse(Buffer.from(o.manifest, 'base64')).version} ${o.percent}`); return list; };
  const offers = async (channel, version = '0.1.0') => names((await ask(s, 'windows', channel, `v=${version}`)).body);
  try {
    const ids = {};
    for (const [version, change] of [['0.2.0', { percent: 100 }], ['0.3.0', { percent: 100 }], ['0.4.0', { percent: 40 }], ['0.5.0', { channel: 'beta', percent: 30 }], ['0.6.0', { percent: 10 }]]) ids[version] = (await out(owner, key, { version }, change)).id;
    assert.deepEqual(await offers('stable'), ['0.6.0 10', '0.4.0 40', '0.3.0 100']);
    assert.deepEqual(await offers('beta'), ['0.6.0 10', '0.5.0 30', '0.4.0 40', '0.3.0 100']);
    assert.deepEqual(await offers('stable', '0.3.0'), ['0.6.0 10', '0.4.0 40']); // nothing it already has
    assert.deepEqual(await offers('stable', '0.6.0'), []);
    const { platforms } = (await owner.get('/overview')).body;
    assert.deepEqual(platforms[0].then.stable.map((r) => r.version), ['0.4.0', '0.3.0']);
    // What goes along still needs its file; what lies below does not.
    assert.equal((await owner.post(`/releases/${ids['0.3.0']}/clear`)).code, 'state');
    assert.equal((await owner.post(`/releases/${ids['0.2.0']}/clear`)).status, 204);
    assert.equal((await fetch(s.at + new URL((await ask(s)).body.before.before.file).pathname)).status, 200);
    await owner.post(`/releases/${ids['0.4.0']}/pause`);
    assert.deepEqual(await offers('stable'), ['0.6.0 10', '0.3.0 100']);
    // Five at most, and the one for all is always among them.
    for (const n of [1, 2, 3, 4]) await out(owner, key, { version: `0.6.${n}` }, { percent: n });
    assert.deepEqual(await offers('stable'), ['0.6.4 4', '0.6.3 3', '0.6.2 2', '0.6.1 1', '0.3.0 100']);
    await owner.post(`/releases/${ids['0.6.0']}/change`, { percent: 100, password });
    assert.deepEqual(await offers('stable'), ['0.6.4 4', '0.6.3 3', '0.6.2 2', '0.6.1 1', '0.6.0 100']);
  } finally { await s.close(); }
});

test('an answer never gets longer than the apps read', async () => {
  const { s, key, owner } = await ready(), length = async () => (await (await fetch(`${s.at}/v1/windows/stable?v=0.1.0`)).arrayBuffer()).byteLength;
  try {
    for (const n of [2, 3, 4, 5, 6]) await out(owner, key, { version: `0.${n}.0`, notes: '\u6f22'.repeat(4990), patch: { more: 'x'.repeat(20000) } }, { percent: 5 });
    const n = await length();
    assert.ok(n < 200000 && n > 100000, `${n} bytes`);
  } finally { await s.close(); }
});

test('what is signed about testers and about versions taken back', async () => {
  const { s, key, owner } = await ready(), up = async (release) => owner.upload(makeRelease(key, release));
  try {
    for (const patch of [{ channel: 'all' }, { withdrawn: '0.1.0' }, { withdrawn: ['0.2.0'] }, { withdrawn: ['new'] }, { withdrawn: Array(201).fill('0.1.0') }]) refused(await up({ patch }), 'manifest', /signed, but/);
    const { release: id } = (await up({ version: '0.2.0', patch: { channel: 'beta' } })).body, post = (step, body) => owner.post(`/releases/${id}/${step}`, { password, ...body });
    const { release } = (await owner.get(`/releases/${id}`)).body;
    assert.deepEqual([release.channel, release.testers], ['beta', true]);
    refused(await post('publish', { channel: 'stable', percent: 5 }), 'testers', /signed for testers only/);
    assert.equal((await post('publish', { percent: 20 })).status, 200);
    refused(await post('change', { channel: 'stable', percent: 5 }), 'testers', /signed for testers only/);
    assert.deepEqual([(await ask(s)).status, (await ask(s, 'windows', 'beta')).status], [204, 200]);
    await post('withdraw');
    await out(owner, key, { version: '0.2.1' }, { percent: 100 });
    const said = async (version, withdrawn) => { const made = (await up({ version, patch: { withdrawn } })).body.release, { untold, wrongly } = (await owner.get(`/releases/${made}`)).body.release; await owner.del(`/releases/${made}`); return [untold, wrongly]; };
    assert.deepEqual(await said('0.3.0', undefined), [['0.2.0'], []]);
    assert.deepEqual(await said('0.3.0', ['0.2.0', '0.1.0']), [[], []]);
    assert.deepEqual(await said('0.3.0', ['0.2.0', '0.2.1']), [[], ['0.2.1']]);
  } finally { await s.close(); }
});

test('odd values are answered in words, not with an error of the server', async () => {
  const { s, key, owner } = await ready();
  try {
    const { id } = await out(owner, key, {}), change = (body) => owner.post(`/releases/${id}/change`, { password, ...body });
    for (const minimum of [['0.1.0', 'x'], { a: 1 }, 7, true]) assert.equal((await change({ minimum })).status, 400, JSON.stringify(minimum));
    for (const body of [{ percent: '50' }, { percent: 1.5 }, { percent: null }, { plan: [1] }, { channel: 'constructor' }]) assert.equal((await change(body)).status, 400, JSON.stringify(body));
    for (const kind of ['constructor', '__proto__', 'x']) assert.equal((await owner.get(`/activity?kind=${kind}`)).status, 200, kind);
    assert.deepEqual(s.logged, []);
  } finally { await s.close(); }
});

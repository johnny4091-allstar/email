// Versions that come with nothing but their signature.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, browser, makeRelease, newKey, OWNER, ready, serve } from './help.js';

const deliver = async (s, release, { piece = 2000 } = {}) => {
  const b = browser(s), begun = await b.post('/deliveries', { release: release.json, name: release.name, size: release.body.length });
  if (begun.status !== 200) return begun;
  for (let at = begun.body.got; at < release.body.length; at += piece) { const res = await b.raw('PUT', `/admin/api/deliveries/${begun.body.id}?at=${at}`, { body: release.body.subarray(at, at + piece) }); if (!res.ok) return { status: res.status }; }
  return b.post(`/deliveries/${begun.body.id}/finish`);
};

test('a signed version is delivered without an account and waits for a person', async () => {
  const { s, key, owner } = await ready(), release = makeRelease(key);
  const made = await deliver(s, release);
  assert.equal(made.status, 200);
  assert.equal((await ask(s)).status, 204, 'nobody gets it yet');
  const { drafts } = (await owner.get('/overview')).body;
  assert.deepEqual([drafts.length, drafts[0].version, drafts[0].by], [1, '0.2.0', 'Signed delivery']);
  const entry = (await owner.get('/activity')).body.entries[0];
  assert.deepEqual([entry.who, entry.what, entry.person, entry.email], ['Signed delivery', 'release.add', null, null], 'the owner is not said to have done it');
  const b = browser(s);
  for (const step of ['publish', 'change']) assert.equal((await b.post(`/releases/${made.body.release}/${step}`, { percent: 100, password: OWNER.password })).status, 401);
  assert.equal((await owner.post(`/releases/${made.body.release}/publish`, { channel: 'stable', percent: 100 })).code, 'password');
  assert.equal((await owner.post(`/releases/${made.body.release}/publish`, { channel: 'stable', percent: 100, password: OWNER.password })).status, 200);
  assert.equal((await ask(s)).body.percent, 100);
  assert.equal((await deliver(s, release)).code, 'version', 'the same one does not come twice');
  await s.close();
});
test('nothing else gets in that way', async () => {
  const { s, key } = await ready(), good = makeRelease(key), other = makeRelease(newKey());
  assert.equal((await deliver(s, other)).code, 'key');
  assert.equal((await deliver(s, { ...other, json: { ...other.json, key: key.id } })).code, 'signature');
  assert.equal((await deliver(s, { ...good, json: { ...good.json, manifest: other.json.manifest } })).code, 'signature');
  assert.equal((await deliver(s, { ...good, body: Buffer.alloc(good.body.length) })).code, 'hash', 'another file than the signed one');
  assert.equal((await browser(s).post('/uploads', { release: good.json, name: good.name, size: good.body.length })).status, 401);
  const res = await fetch(`${s.at}/admin/api/deliveries`, { method: 'POST', headers: { origin: 'https://elsewhere.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 403);
  await s.close();
  const empty = await serve();
  assert.equal((await deliver(empty, good)).code, 'setup');
  await empty.close();
});

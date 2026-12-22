// The apps against this server: what engine/src/updates.js makes of its answers, from the first question to the last byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newKey, out, OWNER, ready } from './help.js';

const engine = await import('../../engine/src/updates.js').catch(() => null); // needs the packages of the whole project

test('the apps take what this server offers, and nothing it was not given', { skip: !engine && 'the engine is not here' }, async () => {
  const { askServer, inShare, readConfig } = engine, { s, key, owner } = await ready();
  const ask = async (url) => { const res = await fetch(url), text = url.includes('/files/') ? null : (await res.text()).replaceAll(s.url, s.at); return { status: res.status, body: text === null ? new Uint8Array(await res.arrayBuffer()) : new TextEncoder().encode(text) }; }; // the apps take 127.0.0.1 for a try-out, not localhost
  const config = readConfig({ url: s.at, keys: [key.raw] }), me = { platform: 'windows', channel: 'stable', version: '0.1.0', arch: 'x64', system: '10.0.19045', day: true };
  assert.equal(await askServer(ask, config, me), null, 'nothing is out');

  const made = await out(owner, key, { version: '0.2.0' }, { notes: 'Better words', minimum: '0.1.5', password: 'seven quiet lanterns' });
  assert.equal(made.status, 200);
  const { offer, release } = await askServer(ask, config, me);
  assert.deepEqual([release.version, offer.percent, offer.minimum, offer.notes, offer.important], ['0.2.0', 20, '0.1.5', 'Better words', false]);
  const body = (await ask(offer.file)).body;
  assert.equal(body.length, release.file.size);
  assert.equal(createHash('sha512').update(body).digest('base64'), release.file.sha512);
  const share = Array.from({ length: 2000 }, (_, i) => inShare(`device ${i}`, release.version, offer.percent)).filter(Boolean).length;
  assert.ok(share > 330 && share < 470, `about 20 of 100, here ${share} of 2000`);

  assert.equal(await askServer(ask, config, { ...me, version: '0.2.0' }), null, 'nothing newer');
  await assert.rejects(askServer(ask, readConfig({ url: s.at, keys: [newKey().raw] }), me), /signature/, 'an app with another key');
  await owner.post(`/releases/${made.id}/pause`);
  assert.equal(await askServer(ask, config, me), null, 'paused');

  // The next version goes to a few, the finished one to all others, and a version taken back stays away also when it is offered again.
  const { password } = OWNER, versions = async (who = me) => { const list = []; for (let o = await askServer(ask, config, who); o; o = o.before) list.push(o.release.version); return list; };
  await owner.post(`/releases/${made.id}/withdraw`);
  const full = await out(owner, key, { version: '0.2.1' }, { percent: 100 }), test1 = await out(owner, key, { version: '0.3.0', patch: { channel: 'beta', withdrawn: ['0.2.0'] } }, { channel: 'beta', percent: 10 });
  assert.equal((await out(owner, key, { version: '0.3.1', patch: { withdrawn: ['0.2.0'] } }, { percent: 10 })).status, 200);
  assert.deepEqual(await versions(), ['0.3.1', '0.2.1']);
  assert.deepEqual(await versions({ ...me, channel: 'beta' }), ['0.3.1', '0.3.0', '0.2.1']);
  s.app.db.run("UPDATE releases SET state = 'live', stored = 1, channel = 'stable' WHERE id IN (?, ?)", made.id, test1.id); // somebody took over the server
  s.app.db.run('UPDATE releases SET percent = 90 WHERE id = ?', full.id);
  assert.deepEqual(await versions(), ['0.3.1', '0.2.1']);
  await s.close();
});

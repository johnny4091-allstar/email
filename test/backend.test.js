// The link to the engine: answers find their question, and a new engine is asked again what the old one did not answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../js/backend.js';
import { toastTime } from '../js/lib/ui.js';

const line = () => { const sent = []; let hear; const link = { post: (t) => sent.push(JSON.parse(t)), listen: (fn) => { hear = (m) => fn(JSON.stringify(m)); } }; const b = connect(link); return { b, sent, hear: (m) => hear(m) }; };

test('answers and errors find their question, whatever the order', async () => {
  const { b, sent, hear } = line(), one = b.call('body', { id: 'x' }), two = b.call('search', { q: 'y' });
  hear({ id: sent[1].id, result: 2 }); hear({ id: sent[0].id, error: { code: 'offline', message: 'You are offline.' } });
  assert.equal(await two, 2);
  await assert.rejects(one, { code: 'offline', message: 'You are offline.' });
  hear({ id: 99, result: 'nobody asked' });
});
test('a new engine: what is safe to ask twice is asked again, the rest ends with a sentence', async () => {
  const { b, sent, hear } = line(), told = [];
  b.on('engine', (d) => told.push(d));
  const save = b.call('commit', { n: 1, ops: [] }), add = b.call('addAccount', { email: 'a@x.example' });
  hear({ event: 'engine', data: 'gone' });
  assert.equal(sent.length, 2, 'nothing is sent to an engine that is gone');
  hear({ event: 'engine', data: 'back' });
  assert.deepEqual(sent.slice(2).map((m) => [m.id, m.method]), [[sent[0].id, 'commit']]);
  await assert.rejects(add, (e) => e.code === 'restarted' && /try that once more/.test(e.message));
  hear({ id: sent[2].id, result: { ok: true } });
  assert.deepEqual(await save, { ok: true });
  assert.deepEqual(told, ['gone', 'back']);
});
test('a problem can be read before its notice goes', () => {
  assert.equal(toastTime('Archived'), 6000);
  assert.equal(toastTime('Archived', { ms: 1000 }), 1000);
  assert.ok(toastTime('Short', { icon: 'triangle-alert', ms: 1000 }) > 5000);
  assert.ok(toastTime('x'.repeat(150), { icon: 'triangle-alert' }) >= 15000);
});

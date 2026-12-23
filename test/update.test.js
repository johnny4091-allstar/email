// The "Update available" window: when it comes, and what it says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { offerNow, offerWords, updateLine } from '../js/updates.js';

const u = (state, more) => ({ state, version: '1.2.0', how: 'self', automatic: true, progress: 0, ...more }), DAY = 86400000;

test('it comes for a new version, and again a day after Later', () => {
  for (const s of ['available', 'ready']) assert.equal(offerNow(u(s), null), true);
  for (const s of ['idle', 'off', 'checking', 'loading', 'installing', 'failed']) assert.equal(offerNow(u(s), null), false, s);
  assert.equal(offerNow(u('ready', { version: null }), null), false);
  assert.equal(offerNow(null, null), false);
  const later = { version: '1.2.0', at: 1000 };
  assert.equal(offerNow(u('ready'), later, 1000 + DAY - 1), false);
  assert.equal(offerNow(u('ready'), later, 1000 + DAY), true);
  assert.equal(offerNow(u('ready'), later, 500), true, 'a clock that was put back');
  assert.equal(offerNow(u('ready', { version: '1.2.1' }), later, 2000), true, 'another version');
});
test('one button, and plain words', () => {
  assert.equal(offerWords(u('available')).button, 'Update now');
  assert.match(offerWords(u('ready'), { android: true }).text, /Android asks/);
  assert.deepEqual([offerWords(u('loading', { progress: 0.427 }), { wants: true }).text, offerWords(u('loading', { progress: 0.427 }), { wants: true }).busy], ['Downloading: 42 %', true]);
  assert.equal(offerWords(u('loading')).button, 'Update now', 'loaded by itself: the wish can still be said');
  assert.deepEqual(offerWords(u('failed', { error: 'No room.' })), { text: 'No room.', button: 'Try again' });
  assert.equal(offerWords(u('available', { how: 'page' })).button, 'Download');
  assert.deepEqual([updateLine(u('ready')).text, updateLine(u('ready')).does], ['Update available: version 1.2.0.', 'update']);
});

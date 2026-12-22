// Parts of the page that can be tried without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { qr } from '../public/js/qr.js';
import { said } from '../public/js/said.js';
import { codeOf, size, systemName } from '../public/js/words.js';

test('codes to scan: the same as when a reader read all lengths', () => {
  const print = (text) => { const rows = qr(text).map((r) => [...r].map((c) => (c ? 1 : 0)).join('')); return [rows.length, createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16)]; };
  assert.deepEqual(print('A'), [21, '2bae48594b732587']);
  assert.deepEqual(print('x'.repeat(100)), [41, '898a791db8daf879']);
  assert.deepEqual(print('x'.repeat(213)), [57, 'f8a692e420006d88']);
  assert.equal(qr('x'.repeat(214)), null);
});

test('versions, sizes and systems in words', () => {
  assert.equal(codeOf('1.4.2'), 1004002);
  for (const v of ['1.4', '1.4.2-beta', '1.1000.0', '', null, 'v1.4.2']) assert.ok(Number.isNaN(codeOf(v)), String(v));
  assert.deepEqual([size(300), size(93e3), size(118e6), size(1.2e9)], ['1 KB', '93 KB', '118 MB', '1.2 GB']);
  assert.deepEqual([systemName('windows', '10.0'), systemName('windows', '10.0.22000'), systemName('android', '26'), systemName('android', '40')], ['Windows 10 or later', 'Windows 11 or later', 'Android 8 or later', 'Android, level 40 or later']);
});

test('the log in words', () => {
  const e = { what: 'release.change', target: '0.2.0 for Windows', before: { percent: 5, plan: null }, after: { percent: 20, plan: 10 } };
  assert.equal(said(e).text, 'changed 0.2.0 for Windows');
  assert.equal(said(e, true).text, 'changed it');
  assert.deepEqual(said(e).changes.map(({ label, from, to }) => [label, from, to]), [['Who gets it', '5 of 100 devices', '20 of 100 devices'], ['Raised by itself', 'no', '10 more each day']]);
  assert.equal(said({ what: 'something.new' }).text, 'something.new', 'an entry of a later version is still shown');
});

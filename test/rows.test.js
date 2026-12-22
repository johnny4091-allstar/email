// Which rows of a long list are drawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { offsets, rowAt, stretches } from '../js/lib/rows.js';

const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}` }));
test('offsets take the measured height where there is one, else the usual one', () => {
  assert.deepEqual([...offsets(rows.slice(0, 4), new Map([['r1', 100], ['r2', 0]]), 80)], [0, 80, 180, 180, 260]);
  assert.deepEqual([...offsets([], new Map(), 80)], [0]);
});
test('rowAt finds the row at a height, and stays inside the list', () => {
  const at = offsets(rows, new Map([['r0', 50]]), 80);
  assert.equal(rowAt(at, 0), 0);
  assert.equal(rowAt(at, 49), 0);
  assert.equal(rowAt(at, 50), 1);
  assert.equal(rowAt(at, 129.9), 1);
  assert.equal(rowAt(at, 130), 2);
  assert.equal(rowAt(at, -500), 0);
  assert.equal(rowAt(at, 1e9), 999);
  for (let i = 0; i < 1000; i += 37) assert.equal(rowAt(at, at[i]), i);
  assert.equal(rowAt(offsets([], new Map(), 80), 10), 0);
});
test('stretches: what is seen, and the rows the keyboard needs', () => {
  const at = offsets(rows, new Map(), 80);
  assert.deepEqual(stretches(at, 800, 1600), [[10, 21]]);
  assert.deepEqual(stretches(at, -900, 700), [[0, 9]]);
  assert.deepEqual(stretches(at, 800, 1600, [0]), [[0, 3], [10, 21]]);
  assert.deepEqual(stretches(at, 800, 1600, [999, 500]), [[10, 21], [498, 503], [997, 1000]]);
  assert.deepEqual(stretches(at, 800, 1600, [22, 8]), [[6, 25]]); // these touch, so they are one
  assert.deepEqual(stretches(at, 800, 1600, [-1, 1000, 12]), [[10, 21]]);
  assert.deepEqual(stretches(offsets([], new Map(), 80), 0, 900, [0]), []);
});

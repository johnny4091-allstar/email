import test from 'node:test';
import assert from 'node:assert/strict';
import { zoomKey, zoomStep } from '../safe.mjs';

const key = (k, more) => zoomKey({ type: 'keyDown', key: k, control: true, meta: false, alt: false, ...more });

test('Ctrl with plus, minus and zero changes the size', () => {
  assert.equal(key('+'), 1); assert.equal(key('='), 1); assert.equal(key('+', { shift: true }), 1);
  assert.equal(key('-'), -1); assert.equal(key('_', { shift: true }), -1);
  assert.equal(key('0'), 0);
});
test('the same keys without Ctrl are text, and AltGr types', () => {
  for (const k of ['+', '-', '0', '=']) assert.equal(key(k, { control: false }), null, k);
  assert.equal(key('0', { alt: true }), null);
  assert.equal(key('-', { type: 'keyUp' }), null);
  assert.equal(key('r'), null);
});
test('sizes go step by step and end somewhere', () => {
  assert.equal(zoomStep(1, 1), 1.1); assert.equal(zoomStep(1.1, 1), 1.25); assert.equal(zoomStep(1, -1), 0.9);
  assert.equal(zoomStep(2, 1), 2); assert.equal(zoomStep(0.67, -1), 0.67);
  assert.equal(zoomStep(1.75, 0), 1); assert.equal(zoomStep(1.24, 1), 1.5);
});

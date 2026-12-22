// Checks shell.js, the script Kotlin puts into the interface page, against docs/ANDROID-BRIDGE.md. Run by ShellTest.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';

const sent = { link: [], shell: [] }, tick = () => new Promise((r) => { setTimeout(r, 5); });
globalThis.AerogramLink = { postMessage: (t) => sent.link.push(t) };
globalThis.AerogramShell = { postMessage: (t) => sent.shell.push(JSON.parse(t)) };
globalThis.top = globalThis;
runInThisContext(readFileSync(process.argv[2], 'utf8'));
const { aerogram } = globalThis, { shell } = aerogram, say = (m) => globalThis.AerogramShell.onmessage({ data: JSON.stringify(m) }), last = () => sent.shell.at(-1);

assert.equal(aerogram.platform, 'android');
aerogram.post('{"id":1}'); assert.deepEqual(sent.link, ['{"id":1}']);
AerogramLink.onmessage({ data: 'early' }); const got = []; aerogram.listen((t) => got.push(t)); AerogramLink.onmessage({ data: 'later' }); assert.deepEqual(got, ['early', 'later']);

const state = shell.get(); assert.equal(last().name, 'get'); say({ id: last().id, result: { version: '1' } }); assert.deepEqual(await state, { version: '1' });
const set = shell.set({ look: 'light' }); assert.deepEqual(sent.shell.at(-2), { name: 'look', args: ['light'] }); say({ id: last().id, result: {} }); await set;
const kept = shell.kept(); say({ id: last().id, result: null }); assert.equal(await kept, null);
shell.behindBars(); assert.equal(last().name, 'behind-bars'); shell.bars('day'); assert.deepEqual(last(), { name: 'bars', args: ['day', 'day'] }); shell.canGoBack(false); assert.deepEqual(last(), { name: 'can-go-back', args: [false] }); shell.openPage('battery'); assert.deepEqual(last(), { name: 'open-page', args: ['battery'] });

for (const [fn, handled] of [[null, false], [() => true, true], [async () => true, true], [() => undefined, false], [() => { throw new Error('x'); }, false]]) {
  const quiet = console.error; console.error = () => {};
  shell.onBack(fn); say({ event: 'back', ask: 5 }); await tick(); console.error = quiet;
  assert.deepEqual(last(), { answer: 5, handled });
}
const seen = []; say({ event: 'insets', data: { top: 24 } }); shell.on('insets', (d) => seen.push(d)); say({ event: 'insets', data: { top: 0 } }); assert.deepEqual(seen, [{ top: 24 }, { top: 0 }]);
let searches = 0; say({ event: 'search' }); const off = shell.on('search', () => { searches++; }); assert.equal(searches, 1); say({ event: 'search' }); assert.equal(searches, 2); off(); say({ event: 'search' }); assert.equal(searches, 2);
let left = 0; shell.on('leaving', () => { left++; }); say({ event: 'leaving' }); assert.equal(left, 1);
assert.throws(() => { 'use strict'; aerogram.shell.look = 1; }); // nobody can put something else in its place

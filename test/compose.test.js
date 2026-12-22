import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

globalThis.addEventListener ??= () => {}; // the module saves open drafts when the page closes
const s = await import('../js/store.js');
const { addressesIn, changeKind } = await import('../js/views/compose.js');

const person = (name, email) => ({ name, email });
const priya = person('Priya Nair', 'priya@northline.example'), tomas = person('Tomas Berg', 'tomas@northline.example'), jonas = person('Jonas Hale', 'jonas@hale.example'), me = person('Robin Hale', 'robin@northline.example');
beforeEach(() => s.reset(() => ({
  accounts: [{ id: 'work', ...me }], messages: [], settings: {},
  contacts: [{ id: 'p1', ...priya, groups: ['Site crew'] }, { id: 'p2', ...tomas, groups: ['Site crew'] }],
})));
const read = (text) => addressesIn(text).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email));

test('pasted recipients: names and addresses may be mixed', () => {
  assert.deepEqual(addressesIn('Priya Nair; tomas@northline.example'), [priya, tomas]);
  assert.deepEqual(addressesIn('priya@northline.example, tomas@northline.example'), [priya, tomas]);
  assert.deepEqual(addressesIn('priya@northline.example tomas@northline.example'), [priya, tomas]);
  assert.deepEqual(addressesIn('Site crew\njonas@hale.example'), [priya, tomas, person('', 'jonas@hale.example')]);
});

test('pasted recipients: "Last, First" stays one person, with or without quotes', () => {
  const both = ['Nair, Priya <priya@northline.example>', 'Berg, Tomas <tomas@northline.example>'];
  assert.deepEqual(read('Nair, Priya <priya@northline.example>; Berg, Tomas <tomas@northline.example>'), both);
  assert.deepEqual(read('"Nair, Priya" <priya@northline.example>, "Berg, Tomas" <tomas@northline.example>'), both);
  assert.deepEqual(read('Nair, Priya; Berg, Tomas'), ['Priya Nair <priya@northline.example>', 'Tomas Berg <tomas@northline.example>']);
  assert.deepEqual(read('Priya Nair <priya@northline.example> Tomas Berg <tomas@northline.example>'), ['Priya Nair <priya@northline.example>', 'Tomas Berg <tomas@northline.example>']);
});

test('pasted recipients: nothing is dropped, what is not understood stays to be corrected', () => {
  assert.deepEqual(read('priya@northline.example; Somebody Unknown\ntomas@northline'), ['Priya Nair <priya@northline.example>', 'Somebody Unknown', 'tomas@northline']);
  assert.deepEqual(read(' ; ,\n '), []);
});

test('pasted recipients: a name and an address in two table cells are one person', () => {
  assert.deepEqual(read('Ana Lind\tana@lind.example\nBo Ek\tbo@ek.example\r\n'), ['Ana Lind <ana@lind.example>', 'Bo Ek <bo@ek.example>']);
});

const source = { id: 'm1', account: 'work', from: priya, to: [me, tomas], cc: [], subject: 'Re: Elevations' };
const names = (list) => list.map((p) => p.name).join();

test('another reply type keeps the people and the subject the writer entered', () => {
  const next = changeKind({ kind: 'reply', to: [priya, jonas], cc: [], bcc: [], subject: 'New topic' }, source, 'replyAll');
  assert.equal(names([...next.to, ...next.cc]), 'Priya Nair,Jonas Hale,Tomas Berg');
  assert.equal(next.subject, 'New topic');
  const back = changeKind({ kind: 'replyAll', to: next.to, cc: next.cc, bcc: [], subject: next.subject }, source, 'reply');
  assert.equal(names([...back.to, ...back.cc]), 'Priya Nair,Jonas Hale');
  const forward = changeKind({ kind: 'reply', to: back.to, cc: back.cc, bcc: [], subject: 'Re: Elevations' }, source, 'forward');
  assert.equal(names([...forward.to, ...forward.cc]), 'Jonas Hale');
  assert.equal(forward.subject, 'Fwd: Elevations');
});

test('another reply type does not repeat somebody who is already in Bcc', () => {
  const next = changeKind({ kind: 'reply', to: [priya], cc: [], bcc: [tomas], subject: 'Re: Elevations' }, source, 'replyAll');
  assert.equal(names([...next.to, ...next.cc]), 'Priya Nair');
});

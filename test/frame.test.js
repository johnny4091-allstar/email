// The frame in the apps: the line about the mailboxes, what survives when the page is thrown away, what Back does.
import test from 'node:test';
import assert from 'node:assert/strict';

const deep = {}; // what the engine has beyond the messages that were loaded
let hear;
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const mail = (id, more = {}) => ({ id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: { name: 'Bo', email: 'bo@x.example' }, to: [], subject: `Secret ${id}`, preview: 'Secret words', date: 1000, unread: true, ...more });
const start = () => ({ accounts: [{ id: 'a1', email: 'me@x.example', name: 'Me', label: 'X', folders: [] }, { id: 'a2', email: 'two@x.example', name: 'Me', label: 'Y', folders: [] }], messages: [mail('m1'), mail('d1', { folder: 'drafts', html: '<p>Secret letter</p>' })], settings: { conversations: false, inboxStyle: 'plain', afterMove: 'list', undoSend: 5, images: 'ask' }, categories: [], contacts: [], calendars: [], events: [], taskLists: [], tasks: [], rules: [], templates: [], blocked: [], buckets: [], counts: {}, status: [], platform: 'windows', version: '1' });
globalThis.aerogram = {
  platform: 'windows', listen: (fn) => { hear = (m) => fn(JSON.stringify(m)); },
  async post(text) {
    const { id, method, params } = JSON.parse(text);
    if (method === 'init') return hear({ id, result: start() });
    if (method === 'body') return hear({ id, result: { html: '<p>Secret letter</p>' } });
    if (method === 'messages') return hear({ id, result: (params.ids || []).map((x) => deep[x]).filter(Boolean) });
    return hear({ id, result: { ok: true } });
  },
};
const { ui, setUI } = await import('../js/store.js'), live = await import('../js/live.js');
const frame = await import('../js/frame.js');
await live.start();

const two = [{ id: 'a1', email: 'me@x.example' }, { id: 'a2', email: 'two@x.example' }];
const trouble = (states, more) => frame.troubleOf({ accounts: two, states, ...more });

test('the line names the most important thing only', () => {
  assert.equal(trouble({ a1: { state: 'idle' }, a2: { state: 'syncing' } }), null);
  assert.equal(frame.troubleOf({ accounts: [], states: {}, online: false }), null);
  assert.equal(trouble({}, { online: false }).text, 'You are offline. Mail you write goes out later.');
  const one = trouble({ a1: { state: 'signin' }, a2: { state: 'error', text: 'Full.' } });
  assert.deepEqual([one.text, one.button, one.account], ['me@x.example needs you to sign in again.', 'Sign in', 'a1']);
  assert.equal(trouble({ a1: { state: 'signin' }, a2: { state: 'signin' } }).text, '2 mailboxes need you to sign in again.');
  assert.equal(trouble({ a2: { state: 'error', text: 'The mailbox is full.' } }).text, 'two@x.example: The mailbox is full.');
  assert.equal(trouble({ a2: { state: 'error' } }).text, 'two@x.example: This mailbox could not be checked.');
  assert.equal(trouble({ a1: { state: 'offline' }, a2: { state: 'offline' } }).key, 'away');
  assert.equal(trouble({ a1: { state: 'signin' } }, { online: false }).key, 'offline');
  assert.equal(trouble({}, { engine: false, online: false }).key, 'engine');
});
test('the line stays while the mailbox is checked again, stays closed until something changes, and goes when all is well', () => {
  frame.watchStatus({ a1: { state: 'signin' } });
  frame.watchStatus({ a1: { state: 'syncing' } });
  const line = frame.lineNow();
  assert.equal(line.account, 'a1');
  frame.closeLine(line.key);
  assert.equal(frame.lineNow(), null);
  frame.watchStatus({ a1: { state: 'signin' }, a2: { state: 'signin' } });
  assert.match(frame.lineNow().text, /^2 mailboxes/);
  frame.watchStatus({ a1: { state: 'idle' }, a2: { state: 'idle' } });
  assert.equal(frame.lineNow(), null);
  frame.watchStatus({ a1: { state: 'signin' } }); // the same trouble a second time is news again
  assert.equal(frame.lineNow().account, 'a1');
  frame.watchStatus({});
  assert.equal(frame.lineNow(), null);
});
test('being offline for a moment is not worth a line', () => {
  navigator.onLine = false;
  const now = Date.now();
  assert.equal(frame.lineNow({}, now), null);
  assert.equal(frame.lineNow({}, now + 5000).key, 'offline');
  navigator.onLine = true;
  assert.equal(frame.lineNow({}, now + 6000), null);
});
test('the tooltip tells when mail was checked, once it was', () => {
  frame.watchStatus({ a1: { state: 'syncing' } });
  frame.watchStatus({ a1: { state: 'idle' } }, Date.now());
  assert.match(frame.checkedText(), /^Check for mail\. Last checked /);
});
test('what is kept has no word of any mail, and brings back where one was with the drafts', async () => {
  setUI({ view: 'mail', loc: { account: 'a1', folder: 'inbox' }, thread: 'm1', reading: true });
  await (await frame.restore(JSON.stringify({ v: 1, drafts: [{ id: 'd1', mode: 'open' }] })))();
  assert.deepEqual(ui.composers.map((c) => [c.draft.id, c.mode]), [['d1', 'open']]);
  const text = frame.snapshot();
  assert.doesNotMatch(text, /secret/i);
  assert.equal(JSON.parse(text).calDate, null, 'today is not kept: it may be another day by then');
  setUI({ view: 'calendar', loc: { account: 'all', folder: 'inbox' }, thread: null, reading: false, composers: [] });
  const drafts = await frame.restore(text);
  assert.deepEqual([ui.view, ui.loc.account, ui.thread, ui.reading], ['mail', 'a1', 'm1', true]);
  await drafts();
  assert.deepEqual(ui.composers.map((c) => c.draft.id), ['d1']);
  setUI({ composers: [] });
});
test('what is gone by now, or is nonsense, is left out', async () => {
  setUI({ view: 'mail', loc: { account: 'all', folder: 'inbox' }, thread: null, reading: false });
  assert.equal(await frame.restore('not json'), null);
  assert.equal(await frame.restore('null'), null);
  assert.equal(await frame.restore('{"v":2}'), null);
  const drafts = await frame.restore(JSON.stringify({ v: 1, view: 7, loc: { account: 'gone', folder: 'inbox' }, thread: 'gone', reading: true, drafts: [{ id: 'm1', mode: 'open' }, { id: 'gone', mode: 'open' }] }));
  await drafts();
  assert.deepEqual([ui.view, ui.loc.account, ui.thread, ui.reading, ui.composers.length], ['mail', 'all', null, false, 0]);
});
test('Back: the selection, then the search, then the inbox, then out', () => {
  globalThis.document = { querySelector: () => null, activeElement: null };
  setUI({ view: 'mail', loc: { account: 'a1', folder: 'archive' }, picked: ['m1'], query: '', composers: [] });
  assert.ok(frame.goBack()); assert.equal(ui.picked.length, 0);
  assert.ok(frame.goBack()); assert.deepEqual([ui.loc.account, ui.loc.folder], ['all', 'inbox']);
  assert.equal(frame.goBack(), false);
  delete globalThis.document;
});

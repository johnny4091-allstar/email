// Reading mail in the apps: files, folders, and actions that the engine does for a whole mailbox.
import test from 'node:test';
import assert from 'node:assert/strict';

const asked = [], log = [];
let say, answers = {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const now = Date.now(), mail = (id, more = {}) => ({ id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: { name: 'Bo', email: 'Bo@x.example' }, to: [], subject: id, date: now - 1000, unread: true, bucket: 'focused', ...more });
globalThis.aerogram = {
  platform: 'windows', listen: (fn) => { say = (m) => fn(JSON.stringify(m)); },
  async post(text) {
    const { id, method, params } = JSON.parse(text);
    if (method === 'commit') { log.push(...params.ops); return say({ id, result: { ok: true } }); }
    if (method === 'init') return say({ id, result: { accounts: [{ id: 'a1', email: 'me@x.example', name: 'Me', label: 'X', folders: [] }], messages: [mail('m1'), mail('m2'), mail('m3', { from: { name: 'Cy', email: 'cy@x.example' } })], settings: { conversations: true, inboxStyle: 'focused', afterMove: 'list' } } });
    asked.push([method, params]);
    const a = typeof answers[method] === 'function' ? answers[method](params) : answers[method];
    if (a?.ops) say({ event: 'patch', data: { ops: a.ops.map(({ old, ...o }) => o) } }); // the engine tells what it changed, then answers
    return say(a?.error ? { id, error: a.error } : { id, result: a ?? null });
  },
};
const { state, undo } = await import('../js/store.js'), store = await import('../js/store.js'), live = await import('../js/live.js'), act = await import('../js/actions.js');
const { shownAs, textOf } = await import('../js/views/files.js'), { badge, conversations, folderName, knownPeople, tabUnread } = await import('../js/select.js');
await live.start();

test('files the app shows by itself, and those it leaves to other programs', () => {
  assert.equal(shownAs({ name: 'a.bin', type: 'image/png' }), 'picture');
  assert.equal(shownAs({ name: 'a.JPG', type: 'application/octet-stream' }), 'picture');
  assert.equal(shownAs({ name: 'a.svg', type: 'image/svg+xml' }), null); // may hold a script
  assert.equal(shownAs({ name: 'a.txt', type: 'text/plain' }), 'text');
  assert.equal(shownAs({ name: 'trace.log', type: 'application/octet-stream' }), 'text');
  assert.equal(shownAs({ name: 'table.csv', type: 'text/plain' }), null); // a table reads better in its own program
  assert.equal(shownAs({ name: 'page.html', type: 'text/html' }), null);
  assert.equal(shownAs({ name: 'letter', type: 'Message/RFC822' }), 'mail');
  assert.equal(shownAs({ name: 'plan.pdf', type: 'application/pdf' }), null);
  assert.equal(shownAs({}), null);
});
test('text files are read in the letters they were written in', () => {
  const bytes = (...l) => Uint8Array.from(l);
  assert.equal(textOf(new TextEncoder().encode('Łódź and Zürich')), 'Łódź and Zürich');
  assert.equal(textOf(bytes(0xef, 0xbb, 0xbf, 0x41)), 'A');
  assert.equal(textOf(bytes(0x43, 0x61, 0x66, 0xe9)), 'Café');
  assert.equal(textOf(bytes(0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00)), 'Aé');
  assert.equal(textOf(bytes(0xfe, 0xff, 0x00, 0x41)), 'A');
  assert.equal(textOf(bytes()), '');
});
test('counts and people are worked out once for a list, and anew when it changes', () => {
  const m = [mail('x1'), mail('x2', { unread: false }), mail('x3', { bucket: 'other', from: { name: '', email: 'di@x.example' } }), mail('x4', { snoozedUntil: now + 9e6 }), mail('x5', { folder: 'junk', from: { name: 'Junk', email: 'junk@x.example' } })];
  const world = { ...state, accounts: store.state.accounts, contacts: [], categories: [], counts: {}, settings: { conversations: true, inboxStyle: 'focused' }, messages: m }, at = { account: 'all', folder: 'inbox' };
  assert.equal(badge(world, at), 2);
  assert.equal(tabUnread(world, { loc: at, query: '' }, 'other'), 1);
  assert.deepEqual(knownPeople(world).map((p) => p.email.toLowerCase()), ['bo@x.example', 'di@x.example']);
  const next = { ...world, messages: [...m, mail('x6', { from: { name: 'Eve', email: 'eve@x.example' } })] };
  assert.equal(badge(next, at), 3);
  assert.equal(knownPeople(next).length, 3);
  assert.equal(badge(world, at), 2);
});
test('a row comes back into the list when its snooze ends', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const world = { ...store.state, settings: { conversations: true, inboxStyle: 'plain' }, messages: [mail('y1'), mail('y2', { snoozedUntil: now + 5000 })] };
  const ui = { loc: { account: 'all', folder: 'inbox' }, tab: 'focused', filter: 'all', sort: 'date', sortDir: -1, query: '' }, rows = () => conversations(world, ui).map((c) => c.id).sort();
  assert.deepEqual(rows(), ['t-y1']);
  t.mock.timers.setTime(now + 4000); assert.deepEqual(rows(), ['t-y1']);
  t.mock.timers.setTime(now + 5001); assert.deepEqual(rows(), ['t-y1', 't-y2']);
});
test('the outbox is called Outbox', () => { assert.equal(folderName(store.state, 'outbox'), 'Outbox'); });
test('mark all as read is done by the engine, also for mail that is not here, and can be undone', async () => {
  asked.length = log.length = 0;
  answers.readAll = { ops: ['m1', 'away'].map((id) => ({ kind: 'set', c: 'messages', id, patch: { unread: false }, old: { unread: true } })) };
  await act.readAll({ account: 'all', folder: 'inbox' }, { bucket: 'other' });
  assert.deepEqual(asked, [['readAll', { account: 'all', folder: 'inbox', only: { bucket: 'other' } }]]);
  assert.equal(undo(), '2 messages marked as read'); await live.delivered();
  assert.deepEqual(log.map((o) => [o.id, o.patch.unread]).sort(), [['away', true], ['m1', true]]);
});
test('always to Other asks once for every sender, and one Undo takes all of it back', async () => {
  asked.length = log.length = 0;
  answers.alwaysTo = ({ email, bucket }) => ({ ops: store.state.messages.filter((m) => m.from.email.toLowerCase() === email).map((m) => ({ kind: 'set', c: 'messages', id: m.id, patch: { bucket }, old: { bucket: 'focused' } })) });
  await act.moveBucket(['t-m1', 't-m2', 't-m3'], 'other', true);
  assert.deepEqual(asked, [['alwaysTo', { email: 'bo@x.example', bucket: 'other' }], ['alwaysTo', { email: 'cy@x.example', bucket: 'other' }]]);
  assert.equal(undo(), 'Always moving to Other'); await live.delivered();
  assert.deepEqual(log.map((o) => [o.id, o.patch.bucket]).sort(), [['m1', 'focused'], ['m2', 'focused'], ['m3', 'focused']]);
});

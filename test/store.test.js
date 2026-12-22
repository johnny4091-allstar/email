import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const disk = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k) => disk.get(k) ?? null, setItem: (k, v) => disk.set(k, String(v)), removeItem: (k) => disk.delete(k) } });
const s = await import('../js/store.js');

const sample = () => ({
  accounts: [{ id: 'work', name: 'Robin', email: 'robin@northline.example' }, { id: 'home', name: 'Robin', email: 'robin@icloud.example' }],
  messages: [{ id: 'a', folder: 'inbox', unread: true }, { id: 'b', folder: 'inbox' }, { id: 'c', folder: 'inbox' }],
  tasks: [], settings: { look: 'system', density: 'cosy' },
});
// Data as it would be saved, so a field set back to undefined counts as gone.
const data = () => JSON.parse(JSON.stringify(s.state));
const ids = () => s.state.messages.map((m) => m.id);
const get = (id) => s.byId('messages', id);
const toasts = [];
beforeEach(() => { disk.clear(); s.reset(sample); toasts.length = 0; s.setToaster((label, opts) => toasts.push({ label, ...opts })); });

const move = (id, folder, label = `to ${folder}`, opts) => s.transact(label, (t) => t.set('messages', id, { folder }), opts);
const add = (id) => s.transact(`add ${id}`, (t) => t.add('messages', { id, folder: 'inbox' }));
const remove = (id) => s.transact(`remove ${id}`, (t) => t.remove('messages', id));

test('set changes only the given fields and replaces the item', () => {
  const before = s.state.messages, a = get('a');
  move('a', 'archive');
  assert.deepEqual(get('a'), { id: 'a', folder: 'archive', unread: true });
  assert.notEqual(s.state.messages, before, 'lists are replaced, never changed in place');
  assert.equal(a.folder, 'inbox');
});

test('add and remove', () => {
  add('d');
  assert.deepEqual(ids(), ['a', 'b', 'c', 'd']);
  remove('b');
  assert.deepEqual(ids(), ['a', 'c', 'd']);
});

test('undo of one set, add or remove restores the data exactly', () => {
  for (const change of [() => move('a', 'trash'), () => s.transact('x', (t) => t.set('messages', 'b', { flagged: true })), () => add('d'), () => remove('a'), () => remove('b'), () => remove('c')]) {
    const before = data();
    change();
    assert.notDeepEqual(data(), before);
    s.undo();
    assert.deepEqual(data(), before);
  }
});

test('a transaction with many steps is undone as one', () => {
  const before = data();
  s.transact('Everything', (t) => {
    t.set('messages', 'a', { folder: 'archive' });
    t.set('messages', 'a', { folder: 'trash', unread: false });
    t.remove('messages', 'a');
    t.remove('messages', 'b');
    t.add('messages', { id: 'n', folder: 'inbox' });
    t.set('messages', 'n', { folder: 'sent' });
    t.add('tasks', { id: 'k' });
    t.set('accounts', 'work', { name: 'R.' });
  });
  assert.deepEqual(ids(), ['c', 'n']);
  assert.equal(s.undo(), 'Everything');
  assert.deepEqual(data(), before);
});

test('undo walks back through the changes, last first', () => {
  const states = [data()];
  for (const step of [() => move('a', 'archive'), () => remove('b'), () => add('d'), () => move('a', 'trash'), () => remove('a')]) { step(); states.push(data()); }
  while (states.length > 1) { states.pop(); s.undo(); assert.deepEqual(data(), states.at(-1)); }
  assert.equal(s.undo(), null);
  assert.equal(s.canUndo(), false);
});

test('an older change can be undone on its own from its toast', () => {
  move('a', 'archive');
  s.transact('Flagged', (t) => t.set('messages', 'b', { flagged: true }));
  add('d');
  assert.equal(toasts[0].onAction(), 'to archive');
  assert.equal(get('a').folder, 'inbox');
  assert.equal(get('b').flagged, true);
  assert.deepEqual(ids(), ['a', 'b', 'c', 'd']);
  toasts[0].onAction();
  assert.equal(get('b').flagged, true, 'pressing Undo twice does nothing more');
});

test('independent changes can be undone in any order', () => {
  const steps = [() => move('a', 'archive'), () => remove('b'), () => add('d')];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    s.reset(sample); toasts.length = 0;
    const before = data();
    steps.forEach((f) => f());
    order.forEach((i) => toasts[i].onAction());
    assert.deepEqual(data(), before, `order ${order}`);
  }
});

test('changes to the same field can be undone in any order', () => {
  move('a', 'archive');
  move('a', 'trash');
  toasts[0].onAction();
  toasts[1].onAction();
  assert.equal(get('a').folder, 'inbox');
});

test('undoing a change to an item that was removed since still counts when the item comes back', () => {
  move('a', 'archive');
  remove('a');
  toasts[0].onAction();
  toasts[1].onAction();
  assert.equal(get('a').folder, 'inbox');
});

test('any run of changes, undone in any order, ends where it began', () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 16807) % 2147483647; return seed % n; }, sorted = () => { const x = data(); x.messages.sort((a, b) => (a.id < b.id ? -1 : 1)); return x; };
  for (let round = 0; round < 300; round++) {
    s.reset(sample); toasts.length = 0;
    const before = sorted(), log = [], used = new Set(); // ids are never used twice, as uid() sees to
    for (let i = 0; i < 2 + rand(6); i++) {
      const id = 'abcxy'[rand(5)], kind = rand(4);
      log.push(`${['set', 'set', 'remove', 'add'][kind]} ${id}`);
      if (kind < 2) s.transact('s', (t) => t.set('messages', id, kind ? { folder: `f${i}` } : { folder: `f${i}`, unread: i % 2 === 0 }));
      else if (kind === 2) remove(id);
      else if ('xy'.includes(id) && !used.has(id)) { used.add(id); add(id); }
    }
    while (toasts.length) toasts.splice(rand(toasts.length), 1)[0].onAction();
    assert.deepEqual(sorted(), before, `round ${round}: ${log.join(', ')}`);
  }
});

test('two removals undone oldest first give back both items', () => {
  remove('a'); remove('b');
  toasts[0].onAction(); toasts[1].onAction();
  assert.deepEqual(ids().sort(), ['a', 'b', 'c']);
});

test('labels decide about Undo and the toast', () => {
  move('a', 'archive', null);
  assert.equal(s.canUndo(), false, 'a silent change cannot be undone');
  assert.equal(toasts.length, 0);
  move('a', 'trash', 'Deleted', { quiet: true });
  assert.equal(toasts.length, 0);
  assert.equal(s.undo(), 'Deleted');
  assert.equal(get('a').folder, 'archive');
  move('a', 'trash', 'Deleted');
  assert.deepEqual([toasts[0].label, toasts[0].action], ['Deleted', 'Undo']);
});

test('a change that touches nothing leaves no trace', () => {
  move('nobody', 'archive');
  remove('nobody');
  s.transact('Nothing', () => {});
  assert.equal(s.canUndo(), false);
  assert.equal(toasts.length, 0);
});

test('an unknown collection is an error', () => {
  assert.throws(() => s.transact('x', (t) => t.set('mails', 'a', {})), /mails/);
});

test('the last 50 changes can be undone', () => {
  for (let i = 0; i < 60; i++) s.transact(`${i}`, (t) => t.set('messages', 'a', { n: i }));
  let n = 0;
  while (s.undo()) n++;
  assert.equal(n, 50);
  assert.equal(get('a').n, 9);
  assert.equal(toasts[0].onAction(), null, 'older ones are gone');
});

test('data survives a reload, new settings get their defaults', () => {
  move('a', 'archive');
  s.setSettings({ density: 'compact' });
  s.flush();
  s.boot(() => ({ ...sample(), settings: { ...sample().settings, density: 'cosy', undoSend: 10 }, blocked: [] }));
  assert.equal(get('a').folder, 'archive');
  assert.deepEqual(s.state.settings, { look: 'system', density: 'compact', undoSend: 10 });
  assert.deepEqual(s.state.blocked, []);
});

test('boot falls back to the sample when the saved copy is damaged, old or blocked', () => {
  const key = (s.flush(), [...disk.keys()][0]);
  for (const bad of ['{oops', 'null', '{"v":0,"state":{"accounts":[{"id":"x"}]}}', '{"v":1,"state":{"accounts":[]}}', '{"v":1}']) {
    disk.set(key, bad);
    s.boot(sample);
    assert.deepEqual(data(), sample(), bad);
  }
  const old = localStorage.getItem;
  localStorage.getItem = () => { throw new Error('blocked'); };
  try { s.boot(sample); } finally { localStorage.getItem = old; }
  assert.deepEqual(data(), sample());
});

test('state handed over by a page reload wins over the saved copy', () => {
  s.flush();
  s.boot(sample, { v: 1, state: { ...sample(), messages: [] } });
  assert.equal(s.state.messages.length, 0);
});

test('a change that cannot be saved still applies', () => {
  const old = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('full'); };
  try { move('a', 'archive'); assert.doesNotThrow(() => s.flush()); } finally { localStorage.setItem = old; }
  assert.equal(get('a').folder, 'archive');
});

test('listeners hear about a burst of changes once', async () => {
  let n = 0;
  const off = s.subscribe(() => n++);
  move('a', 'archive'); s.setUI({ query: 'x' }); s.undo();
  await null; await null;
  assert.equal(n, 1);
  off();
  s.setUI({ query: '' });
  await null; await null;
  assert.equal(n, 1);
});

test('uid carries its prefix and differs each time', () => {
  assert.match(s.uid('m'), /^m-[a-z0-9]{8,}$/);
  assert.notEqual(s.uid('m'), s.uid('m'));
});

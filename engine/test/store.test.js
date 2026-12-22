import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';

async function setup() {
  const host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-')) }), sent = [], logs = [];
  const db = await openDb(host), store = createStore({ db, emit: (e, d) => sent.push([e, d]), log: (level, text) => logs.push(`${level}: ${text}`) });
  await store.firstRun();
  await store.apply([{ kind: 'add', c: 'accounts', item: { id: 'a1', email: 'alice@aurora.test', name: 'Alice', folders: [], private: { user: 'alice' } } }], { from: 'server' });
  const mail = (id, extra = {}) => ({ kind: 'add', c: 'messages', item: { id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: { name: 'Bob', email: 'bob@aurora.test' }, to: [], subject: `Subject ${id}`, date: 1000, unread: true, preview: 'hello', ...extra }, srv: { folder: 'inbox', unread: true, flagged: false, answered: false } });
  await store.apply([mail('m1'), mail('m2', { date: 2000 })], { from: 'server' });
  sent.length = 0;
  return { host, db, store, sent, mail, logs };
}
const dirty = async (db) => (await db.all('SELECT id, deleted FROM messages WHERE dirty = 1 ORDER BY id')).map((r) => r.id + (r.deleted ? '-' : ''));

test('a change from the interface becomes work for the server, and undoing it before the sync leaves none', async () => {
  const { db, store, sent } = await setup();
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { folder: 'archive' } }]);
  assert.deepEqual(await dirty(db), ['m1']);
  assert.equal(sent.length, 0, 'the interface already has its own change');
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { folder: 'inbox' } }]);
  assert.deepEqual(await dirty(db), []);
});
test('a change from the server reaches the interface and is not work', async () => {
  const { db, store, sent } = await setup();
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { unread: false }, srv: { unread: false } }], { from: 'server' });
  assert.deepEqual(await dirty(db), []);
  assert.deepEqual(sent, [['patch', { ops: [{ kind: 'set', c: 'messages', id: 'm1', patch: { unread: false } }] }]]);
});
test('a wish that was not carried out yet survives news from the server about another field', async () => {
  const { db, store } = await setup();
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { flagged: true } }]);
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { unread: false }, srv: { unread: false } }], { from: 'server' });
  assert.equal((await store.message('m1')).flagged, true);
  assert.deepEqual(await dirty(db), ['m1']);
});
test('deleting for good hides the message, and Undo brings it back untouched', async () => {
  const { db, store } = await setup();
  const before = await store.message('m1');
  await store.apply([{ kind: 'remove', c: 'messages', id: 'm1' }], { wait: 30000 });
  assert.equal(await store.message('m1'), undefined);
  assert.deepEqual(await dirty(db), ['m1-']);
  await store.apply([{ kind: 'add', c: 'messages', item: before }]);
  assert.deepEqual(await store.message('m1'), before);
  assert.deepEqual(await dirty(db), []);
});
test('settings, contacts and private account data are kept, and secrets never reach the interface', async () => {
  const { store } = await setup();
  await store.apply([{ kind: 'set', c: 'settings', id: 'settings', patch: { look: 'light' } }, { kind: 'add', c: 'contacts', item: { id: 'p1', name: 'Bob', email: 'bob@aurora.test' } }]);
  const s = await store.snapshot();
  assert.equal(s.settings.look, 'light');
  assert.equal(s.contacts.length, 1);
  assert.equal('private' in s.accounts[0], false);
  assert.equal((await store.account('a1')).private.user, 'alice');
  await store.apply([{ kind: 'set', c: 'accounts', id: 'a1', patch: { label: 'Home' } }]);
  assert.equal((await store.account('a1')).private.user, 'alice');
});
test('message text is searchable and stays out of the list', async () => {
  const { db, store } = await setup();
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { html: '<p>Larch cladding</p>', text: 'Larch cladding for the façade' } }], { from: 'server' });
  const hits = await db.all("SELECT m.id FROM words JOIN messages m ON m.n = words.rowid WHERE words MATCH 'facade AND lar*'");
  assert.deepEqual(hits.map((h) => h.id), ['m1']);
  assert.equal((await store.message('m1')).html, undefined);
  assert.equal((await store.body('m1')).html, '<p>Larch cladding</p>');
});
test('the snapshot holds the newest messages of a folder and whole conversations', async () => {
  const { store, mail } = await setup();
  await store.apply(Array.from({ length: 450 }, (_, i) => mail(`x${i}`, { date: 10000 + i, thread: i === 449 ? 'long' : `t${i}` })).concat([mail('old', { date: 1, thread: 'long', folder: 'sent' })]), { from: 'server' });
  const s = await store.snapshot();
  assert.ok(s.messages.some((m) => m.id === 'old'), 'the older part of a visible conversation');
  assert.ok(!s.messages.some((m) => m.id === 'm1'));
  assert.equal(s.counts.a1.inbox.total, 452);
});
test('unread mail in the inbox is also counted for each tab', async () => {
  const { store, mail } = await setup(), before = (await store.counts()).a1.inbox.parts;
  await store.apply([mail('c1', { unread: true, bucket: 'other', tab: 'promotions' }), mail('c2', { unread: true }), mail('c3', { unread: false, bucket: 'other' }), mail('c4', { unread: true, bucket: 'other', folder: 'archive' })], { from: 'server' });
  const { parts } = (await store.counts()).a1.inbox, more = (k) => (parts[k] || 0) - (before?.[k] || 0);
  assert.deepEqual([more('other'), more('focused'), more('promotions'), more('primary')], [1, 1, 1, 1]);
});
test('a text for a message that is not there is kept when it says where it belongs, and never lost without a word', async () => {
  const { db, store, sent, logs } = await setup();
  const draft = { account: 'a1', folder: 'drafts', from: { name: 'Alice', email: 'alice@aurora.test' }, to: [], subject: 'Plan', html: '<p>All of it</p>', date: 3000 };
  const [change] = await store.apply([{ kind: 'set', c: 'messages', id: 'd1', patch: draft }]); // its server copy was deleted while somebody was typing
  assert.equal((await store.message('d1')).subject, 'Plan');
  assert.equal((await store.body('d1')).html, '<p>All of it</p>');
  assert.deepEqual([change.op.kind, change.op.item.id, change.before, change.after.folder], ['add', 'd1', null, 'drafts'], 'the other parts hear of a new message');
  assert.deepEqual(await dirty(db), ['d1']);
  await store.apply([{ kind: 'set', c: 'messages', id: 'd2', patch: draft }], { from: 'engine' });
  assert.deepEqual(sent.map(([, d]) => [d.ops[0].kind, d.ops[0].item?.id, d.ops[0].item?.html]), [['add', 'd2', undefined]], 'and so does the interface');
  assert.deepEqual(logs, []);
  assert.deepEqual(await store.apply([{ kind: 'set', c: 'messages', id: 'd3', patch: { html: '<p>secret words</p>', subject: 'secret' } }]), []);
  assert.equal(logs.length, 1); assert.match(logs[0], /^warn.*text/); assert.doesNotMatch(logs[0], /secret/);
  await store.apply([{ kind: 'set', c: 'messages', id: 'd4', patch: { unread: false } }]);
  assert.equal(logs.length, 1, 'a flag for a message that is gone is nothing to talk about');
});
test('a text for a message that is about to be deleted: what the person writes brings it back, news from the server does not', async () => {
  const { store } = await setup(), full = { account: 'a1', folder: 'inbox', subject: 'Subject m1', html: '<p>x</p>' };
  await store.apply([{ kind: 'remove', c: 'messages', id: 'm1' }], { wait: 30000 });
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: full }], { from: 'server' });
  assert.equal(await store.message('m1'), undefined);
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { ...full, folder: 'drafts' } }]);
  assert.equal((await store.message('m1')).folder, 'drafts');
  assert.equal((await store.row('m1')).srv.folder, 'inbox', 'and the server still has it');
});
test('Undo of a forgotten choice for a sender works, although the choice is not there any more', async () => {
  const { store } = await setup();
  await store.apply([{ kind: 'set', c: 'buckets', id: 'bob@aurora.test', patch: { bucket: 'other' } }]);
  assert.deepEqual(await store.docs('buckets'), [{ bucket: 'other', id: 'bob@aurora.test' }]);
  await store.apply([{ kind: 'set', c: 'rules', id: 'r9', patch: { on: false } }]);
  assert.deepEqual(await store.docs('rules'), []);
});

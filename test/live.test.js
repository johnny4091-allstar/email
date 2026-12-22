// The interface joined to an engine: a stand-in that keeps the data and can be told to be slow, to fail, or to send news.
import test from 'node:test';
import assert from 'node:assert/strict';

const log = []; // deliveries
let say, fail = 0, slow = null, bodies = {}, answers = {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const mail = (id, more = {}) => ({ id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: { name: 'Bo', email: 'bo@x.example' }, to: [], subject: id, preview: 'Short', date: 1000, unread: true, ...more });
const start = () => ({ accounts: [{ id: 'a1', email: 'me@x.example', name: 'Me', label: 'X', folders: [] }], messages: [mail('m1'), mail('m2', { from: null, subject: null })], settings: { conversations: true, inboxStyle: 'plain', afterMove: 'list', undoSend: 5, images: 'ask' }, categories: [], contacts: [], calendars: [], events: [], taskLists: [], tasks: [], rules: [], templates: [], blocked: [], buckets: [], counts: { a1: { inbox: { unread: 2, total: 2 } } }, status: [], platform: 'windows', version: '1' });
globalThis.aerogram = {
  platform: 'windows', listen: (fn) => { say = (m) => fn(JSON.stringify(m)); },
  async post(text) {
    const { id, method, params } = JSON.parse(text);
    if (method === 'commit') { log.push(params); if (slow) await slow; if (fail > 0) { fail--; return say({ id, error: { code: 'storage', message: 'The disk is full.' } }); } return say({ id, result: { ok: true } }); }
    if (method === 'init') return say({ id, result: start() });
    if (method === 'body') return bodies[params.id] ? say({ id, result: bodies[params.id] }) : say({ id, error: { code: 'offline', message: 'Not here yet.' } });
    const a = answers[method];
    return say({ id, result: (typeof a === 'function' ? a(params) : a) ?? null });
  },
};
const { state: _, ui, transact, undo, setSettings, byId, applyPatch } = await import('../js/store.js'), store = await import('../js/store.js');
const live = await import('../js/live.js'), act = await import('../js/actions.js'), { badge } = await import('../js/select.js');
const patch = (ops, seen) => say({ event: 'patch', data: { ops, seen } }), tick = () => new Promise((r) => setTimeout(r, 5));
await live.start();
const fresh = async () => { await live.delivered(); await live.start(); log.length = 0; };

test('starts with what the engine has, completed where fields are missing', () => {
  assert.equal(store.state.messages.length, 2);
  assert.deepEqual(byId('messages', 'm2').from, { name: '', email: '' });
  assert.equal(byId('messages', 'm2').subject, '');
});
test('a change goes to the engine, and Undo sends the difference', async () => {
  await fresh();
  transact('Archived', (t) => t.set('messages', 'm1', { folder: 'archive', snoozedUntil: undefined }));
  await live.delivered();
  assert.deepEqual(log[0].ops, [{ kind: 'set', c: 'messages', id: 'm1', patch: { folder: 'archive', snoozedUntil: null } }]);
  undo(); await live.delivered();
  assert.deepEqual(log[1].ops, [{ kind: 'set', c: 'messages', id: 'm1', patch: { folder: 'inbox' } }]);
  assert.ok(log[1].n > log[0].n);
});
test('undoing a removal adds the item again, and undoing an addition removes it', async () => {
  await fresh();
  transact('Deleted', (t) => { t.remove('messages', 'm1'); t.add('tasks', { id: 'k1', title: 'Call' }); });
  undo(); await live.delivered();
  const ops = log.flatMap((x) => x.ops);
  assert.deepEqual(ops.map((o) => `${o.kind} ${o.c}`), ['remove messages', 'add tasks', 'remove tasks', 'add messages'].sort((a, b) => ops.findIndex((o) => `${o.kind} ${o.c}` === a) - ops.findIndex((o) => `${o.kind} ${o.c}` === b)));
  assert.equal(ops.find((o) => o.kind === 'add' && o.c === 'messages').item.id, 'm1');
});
test('what was changed here after the engine wrote its news stays', async () => {
  await fresh();
  let go; slow = new Promise((r) => { go = r; });
  transact(null, (t) => t.set('messages', 'm1', { unread: false }));
  await tick();
  const { n } = log[0];
  patch([{ kind: 'set', c: 'messages', id: 'm1', patch: { unread: true, flagged: true } }], n - 1); await tick();
  assert.equal(byId('messages', 'm1').unread, false, 'older news does not win');
  assert.equal(byId('messages', 'm1').flagged, true, 'the rest is taken');
  patch([{ kind: 'set', c: 'messages', id: 'm1', patch: { unread: true } }], n); await tick();
  assert.equal(byId('messages', 'm1').unread, true, 'an answer to this change wins, also before it is confirmed');
  slow = null; go(); await live.delivered();
});
test('news about something removed here, or added here, does not bring back or take away', async () => {
  await fresh();
  transact('Deleted', (t) => t.remove('messages', 'm1'));
  applyPatch([{ kind: 'add', c: 'messages', item: mail('m1') }], 0);
  assert.equal(byId('messages', 'm1'), undefined);
  await live.delivered();
});
test('news keeps the text that is loaded and asks for mail that is not here', async () => {
  await fresh();
  bodies.m1 = { html: '<p>Long</p>', text: 'Long' }; await live.loadBody('m1');
  answers.messages = ({ ids }) => ({ messages: ids.map((id) => mail(id, { subject: 'Old one' })) });
  patch([{ kind: 'add', c: 'messages', item: mail('m1', { flagged: true }) }, { kind: 'set', c: 'messages', id: 'far', patch: { folder: 'inbox' } }]);
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(byId('messages', 'm1').html, '<p>Long</p>');
  assert.equal(byId('messages', 'm1').flagged, true);
  assert.equal(byId('messages', 'far').subject, 'Old one');
  assert.equal(log.length, 0, 'news is not sent back');
});
test('a change that cannot be saved is tried again, in order', async () => {
  await fresh();
  fail = 1;
  transact(null, (t) => t.set('messages', 'm1', { flagged: true })); await tick();
  assert.equal(store.isSaved(), false);
  transact(null, (t) => t.set('messages', 'm1', { flagged: false }));
  await live.delivered();
  assert.deepEqual(log.map((x) => x.ops[0].patch.flagged), [true, true, false]);
  assert.equal(store.isSaved(), true);
});
test('settings go to the engine', async () => {
  await fresh();
  setSettings({ look: 'light' }); await live.delivered();
  assert.deepEqual(log[0].ops, [{ kind: 'set', c: 'settings', patch: { look: 'light' } }]);
});
test('a reply waits for the text, and says so when it cannot be had', async () => {
  await fresh();
  bodies.m2 = { html: '<p>All of it</p>' };
  await act.reply(byId('messages', 'm2'));
  assert.match(ui.composers.at(-1).draft.html, /All of it/);
  bodies = {}; const before = ui.composers.length;
  await act.reply(mail('m9'));
  assert.equal(ui.composers.length, before);
  store.setUI({ composers: [] });
});
test('a draft whose text never arrived is not saved as an empty one', async () => {
  await fresh();
  act.saveDraft('c', { ...mail('m1', { folder: 'drafts' }), html: undefined }); await live.delivered();
  assert.equal(log.length, 0);
});
test('what the engine did can be undone, also for mail that is not loaded', async () => {
  await fresh();
  answers.runRule = { ops: [{ kind: 'set', c: 'messages', id: 'm1', patch: { flagged: true }, old: { flagged: false } }, { kind: 'set', c: 'messages', id: 'away', patch: { flagged: true }, old: { flagged: null } }], matched: 2, unknown: 0 };
  applyPatch([{ kind: 'set', c: 'messages', id: 'm1', patch: { flagged: true } }]);
  assert.equal(await act.runRule({ id: 'r', when: [], then: [] }), 2);
  assert.equal(undo(), 'Rule applied to 2 messages'); await live.delivered();
  assert.deepEqual(log[0].ops.map((o) => [o.id, o.patch.flagged]).sort(), [['away', null], ['m1', false]]);
});
test('counts go beyond what is loaded, and follow at once when everything is', async () => {
  await fresh();
  const at = { account: 'all', folder: 'inbox' };
  assert.equal(badge(store.state, at), 2);
  transact(null, (t) => t.set('messages', 'm1', { unread: false }));
  assert.equal(badge(store.state, at), 1);
  say({ event: 'counts', data: { a1: { inbox: { unread: 41, total: 900 } } } });
  assert.equal(badge(store.state, at), 41);
  await live.delivered();
});

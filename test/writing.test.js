// Writing and sending in the apps, with a stand-in for the engine.
import test from 'node:test';
import assert from 'node:assert/strict';

const log = [], calls = [], heard = {};
let say, slow = null, answers = {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
globalThis.addEventListener = (event, fn) => { (heard[event] ??= []).push(fn); };
const me = { name: 'Me', email: 'me@x.example' }, bo = { name: 'Bo', email: 'bo@x.example' };
const mail = (id, more = {}) => ({ id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: bo, to: [me], cc: [], subject: id, preview: 'Short', date: 1000, unread: false, attachments: [], ...more });
let box = [];
globalThis.aerogram = {
  platform: 'windows', listen: (fn) => { say = (m) => fn(JSON.stringify(m)); },
  async post(text) {
    const { id, method, params } = JSON.parse(text);
    if (method === 'commit') { log.push(params); if (slow) await slow; return say({ id, result: { ok: true } }); }
    if (method === 'init') return say({ id, result: { accounts: [{ id: 'a1', ...me, label: 'X', folders: [] }], messages: box, settings: { conversations: true, undoSend: 0 }, contacts: [{ id: 'c1', name: 'Zora', email: 'zora@crew.example', groups: ['Roof crew'] }] } });
    calls.push([method, params]);
    const a = answers[method];
    return say({ id, result: (typeof a === 'function' ? a(params) : a) ?? null });
  },
};
const { ui, setUI, byId } = await import('../js/store.js'), store = await import('../js/store.js');
const live = await import('../js/live.js'), act = await import('../js/actions.js'), { suggest, weightOf } = await import('../js/views/compose.js');
await live.start();
const fresh = async (...messages) => { await live.delivered(); box = messages; await live.start(); setUI({ composers: [] }); log.length = 0; calls.length = 0; answers = {}; };
const ops = () => log.flatMap((x) => x.ops), tick = () => new Promise((r) => { setTimeout(r, 5); });
const open = (init) => { act.openCompose({ html: '<p>Hello</p>', to: [bo], subject: 'Plan', ...init }); return ui.composers.at(-1); };

test('a draft that was opened and changed takes no old text and nothing from the server along', async () => {
  await fresh(mail('d1', { folder: 'drafts', from: me, to: [bo], html: '<p>Old</p>', text: 'Old', size: 900, flagged: true, msgid: 'x@y' }));
  await act.editDraft(byId('messages', 'd1'));
  const c = ui.composers[0];
  act.saveDraft(c.id, { ...c.draft, html: '<p>New words</p><div data-signature>Me</div>' });
  await live.delivered();
  const [op] = ops();
  assert.equal(op.kind, 'set');
  assert.equal(op.patch.html, '<p>New words</p><div data-signature>Me</div>');
  assert.equal(op.patch.text, null, 'the engine makes the plain text again');
  assert.equal(op.patch.preview, 'New words');
  for (const k of ['flagged', 'msgid', 'sendStatus', 'categories']) assert.ok(!(k in op.patch), k);
});
test('a draft without its text is never written back', async () => {
  await fresh(mail('d1', { folder: 'drafts' }));
  act.saveDraft('c0', { ...byId('messages', 'd1'), account: 'a1' });
  await live.delivered();
  assert.equal(log.length, 0);
});
test('a picture in the text is named among the files once, so that the engine keeps it, and then only in the text', async () => {
  await fresh();
  const c = open({ inline: [{ id: 'a7', cid: 'a7@x.example', name: 'x.png', type: 'image/png', size: 10 }] });
  act.saveDraft(c.id, c.draft); await live.delivered();
  assert.deepEqual(ops().map((o) => (o.item || o.patch).attachments?.map((a) => a.id)), [['a7'], []]);
  log.length = 0;
  act.saveDraft(c.id, { ...c.draft, html: '<p>More</p>' }); await live.delivered();
  assert.deepEqual(ops().map((o) => o.patch.attachments), [[]]);
});
test('closing says "saved" when the engine has it, not before', async () => {
  await fresh();
  const said = []; store.setToaster((t) => said.push(t));
  const c = open({}); act.patchComposer(c.id, { draft: { ...c.draft, html: '<p>Hello you</p>' } });
  let go; slow = new Promise((r) => { go = r; });
  act.closeCompose(c.id); await tick();
  assert.equal(byId('messages', c.draft.id).html, '<p>Hello you</p>');
  assert.equal(ui.composers.length, 0);
  slow = null; go(); await live.delivered();
  assert.equal(log.length, 1);
});
test('the window closes while a change is still on its way: the next one does not wait for the answer', async () => {
  await fresh();
  const c = open({});
  let go; slow = new Promise((r) => { go = r; });
  act.saveDraft(c.id, c.draft); await tick();
  act.saveDraft(c.id, { ...c.draft, html: '<p>Last words</p>' }); await tick();
  assert.equal(log.length, 1, 'one at a time as a rule');
  live.hurry(); await tick();
  assert.equal(log.length, 2);
  assert.equal(log[1].ops[0].patch.html, '<p>Last words</p>');
  slow = null; go(); await live.delivered();
  assert.equal(log.length, 2, 'and it is not sent twice');
});
test('sending holds the message for the chosen time, and taking it back opens it again', async () => {
  await fresh();
  store.setSettings({ undoSend: 60 });
  const c = open({});
  act.sendCompose(c.id);
  const m = byId('messages', c.draft.id);
  assert.equal(m.folder, 'outbox');
  assert.ok(m.sendAt > Date.now() + 50000);
  await act.takeBack(m);
  assert.equal(byId('messages', m.id).folder, 'drafts');
  assert.equal(byId('messages', m.id).sendAt, null);
  assert.equal(ui.composers.at(-1).draft.id, m.id);
  store.setSettings({ undoSend: 0 });
});
test('a message that has gone out is not taken back', async () => {
  await fresh(mail('s1', { folder: 'sent', from: me }));
  await act.takeBack({ id: 's1' });
  assert.equal(byId('messages', 's1').folder, 'sent');
  assert.equal(ui.composers.length, 0);
});
test('the answer about an uncertain message goes to the engine, and Edit opens it once it is a draft', async () => {
  await fresh(mail('u1', { folder: 'outbox', from: me, html: '<p>Hi</p>', sendAt: 5, sendStatus: { state: 'unsure', text: 'Not certain.' } }));
  answers.resolveSend = ({ id, answer }) => { if (answer === 'edit') say({ event: 'patch', data: { ops: [{ kind: 'set', c: 'messages', id, patch: { folder: 'drafts', sendStatus: null } }] } }); return { ok: true }; };
  await act.settleSend(byId('messages', 'u1'), 'sent');
  assert.deepEqual(calls.at(-1), ['resolveSend', { id: 'u1', answer: 'sent' }]);
  assert.equal(ui.composers.length, 0);
  await act.settleSend(byId('messages', 'u1'), 'edit');
  assert.equal(ui.composers[0]?.draft.id, 'u1');
});
test('writing again to an address that was refused keeps text and files, and leaves the message that was sent alone', async () => {
  await fresh(mail('p1', { folder: 'sent', from: me, html: '<p>Hi</p>', attachments: [{ id: 'f1', name: 'a.pdf', type: 'application/pdf', size: 3 }] }));
  await act.writeAgain(byId('messages', 'p1'), [{ name: '', email: 'wrong@x.example' }]);
  const { draft } = ui.composers[0];
  assert.notEqual(draft.id, 'p1');
  assert.deepEqual([draft.to[0].email, draft.html, draft.attachments[0].id, draft.replyTo], ['wrong@x.example', '<p>Hi</p>', 'f1', 'p1']);
});
test('replies: the address for answers counts, nobody is named twice, and your own address is left out', async () => {
  await fresh();
  const m = mail('l1', { replyAddress: { name: '', email: 'list@x.example' }, to: [{ name: '', email: 'LIST@x.example' }, { name: 'Ann', email: 'ann@x.example' }], cc: [{ name: '', email: 'ANN@x.example' }, me] });
  const all = act.replyPeople(m, 'replyAll');
  assert.deepEqual([all.to.map((p) => p.email), all.cc.map((p) => p.email)], [['list@x.example'], ['ann@x.example']]);
  assert.deepEqual(act.replyPeople({ ...m, to: undefined, cc: undefined }, 'replyAll').cc, []);
});
test('suggestions: the order of the engine, groups first, without people who are there already', () => {
  const known = [{ name: 'Émile Dupré', email: 'emile@crew.example' }, { name: 'Emil Berg', email: 'berg@x.example' }, { name: '', email: 'info@emil.example' }];
  const names = (text, taken = new Set()) => suggest(text, taken, known).map((x) => x.group || x.person.email);
  assert.deepEqual(names('emil'), ['emile@crew.example', 'berg@x.example', 'info@emil.example']);
  assert.deepEqual(names('emil', new Set(['berg@x.example'])), ['emile@crew.example', 'info@emil.example']);
  assert.deepEqual(names('emile d'), ['emile@crew.example'], 'found for fewer letters, and still right');
  assert.deepEqual(names('roof'), ['Roof crew']);
  assert.deepEqual(names('  '), []);
});
test('the size of a message counts its files, and the pictures that are still in its text', () => {
  const d = { html: '<img src="cid:k@x">', attachments: [{ size: 1000 }], inline: [{ cid: 'k@x', size: 500 }, { cid: 'gone@x', size: 9000 }] };
  assert.equal(weightOf(d), d.html.length + 1500);
  assert.equal(weightOf({}), 0);
});

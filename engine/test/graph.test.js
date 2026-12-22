// Reading a Microsoft mailbox: folders, first sync, changes, trouble on the way.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { FINE, FakeGraph, app, until } from './fake-graph.js';
import { sizes } from '../src/graph/pull.js';

const HOUR = 36e5, DAY = 24 * HOUR, open = [];
after(async () => { for (const f of open.reverse()) await f().catch(() => {}); });
/** A mailbox and an app. `fill` puts something in before the first sync. */
async function setup(fill = () => {}, options = {}) {
  const box = await new FakeGraph().start();
  open.push(() => box.stop());
  await fill(box);
  const x = await app({ ann: box }, options);
  open.push(() => x.stop());
  return { box, x };
}

test('the first sync brings every folder, newest mail of the inbox first, and announces nothing', async () => {
  const { box, x } = await setup((b) => {
    for (let i = 0; i < 130; i++) b.add('inbox', { subject: `In ${i}`, at: Date.now() - i * HOUR, read: i > 2 });
    b.add('inbox', { subject: 'Old', at: Date.now() - 200 * DAY });
    b.add('sentitems', { subject: 'Out', read: true }); b.add('junkemail', { subject: 'Spam' });
    const work = b.folder('Work'), deep = b.folder('Invoices', { parent: work.id }), bin = b.folder('Thrown', { parent: 'deleteditems' });
    b.folder('Hidden', { hidden: true }); b.folder('A search', { search: true });
    b.add(deep.id, { subject: 'Bill' }); b.add(bin.id, { subject: 'In a deleted folder' });
  });
  await x.pass();
  const inbox = await x.all('inbox'), adds = x.events.filter(([n]) => n === 'patch').flatMap(([, d]) => d.ops).filter((o) => o.kind === 'add' && o.c === 'messages').map((o) => o.item);
  assert.equal(inbox.length, 130, 'mail of the last 90 days');
  assert.deepEqual([inbox[0].subject, inbox[0].unread, inbox[3].unread], ['In 0', true, false]);
  assert.equal(adds[0].folder, 'inbox');
  assert.ok(adds.findIndex((m) => m.subject === 'In 0') < 50 && adds.findIndex((m) => m.subject === 'In 129') > 99, 'page by page from the newest');
  assert.deepEqual([await x.subjects('sent'), await x.subjects('junk'), await x.subjects('trash')], [['Out'], ['Spam'], ['In a deleted folder']]);
  const { folders } = await x.account(), work = folders.find((f) => f.name === 'Work'), deep = folders.find((f) => f.name === 'Invoices');
  assert.deepEqual(folders.map((f) => f.name).sort(), ['Invoices', 'Work']);
  assert.equal(deep.parent, work.id);
  assert.deepEqual(await x.subjects(deep.id), ['Bill']);
  assert.deepEqual([x.arrived.length, x.sorted.length], [0, 0]);
  assert.ok(box.requests.every((r) => r.immutable && r.auth === 'Bearer token-1'), 'every request asks for ids that stay');
  assert.ok(box.mostBusy <= 4); assert.equal(box.throttled, undefined);
  assert.deepEqual([await x.check(), box.trouble, x.logs], [FINE, [], []]);
});

test('an entry holds what the list shows', async () => {
  const { x } = await setup((b) => {
    b.add('inbox', { subject: 'Plan', text: 'See you\r\n at noon', from: { name: 'Bob "B" Example', address: 'Bob@example.test' }, cc: [{ name: '', address: 'cat@example.test' }], msgid: 'plan@example.test', conversation: 'c1', importance: 'high', focus: 'other', flag: true, verb: 102, at: 1.8e12,
      files: [{ id: 'a1', name: '../evil\u202e.exe', contentType: 'application/pdf', contentBytes: 'AAAA' }, { id: 'a2', name: 'logo.png', contentType: 'image/png', isInline: true, contentBytes: 'AAAA' }] });
    b.add('sentitems', { subject: 'Re: Plan', conversation: 'c1' });
  }, { days: 0 });
  await x.pass();
  const m = await x.find('Plan'), re = await x.find('Re: Plan');
  assert.deepEqual([m.from, m.cc, m.msgid, m.preview, m.importance, m.bucket, m.flagged, m.answered, m.date, m.unread], [{ name: 'Bob "B" Example', email: 'Bob@example.test' }, [{ name: '', email: 'cat@example.test' }], 'plan@example.test', 'See you at noon', 'high', 'other', true, true, 1.8e12, true]);
  assert.equal(m.thread, re.thread);
  assert.equal(m.attachments.length, 1, 'a picture inside the text is not a file');
  assert.ok(!/[/\\\u202e]/.test(m.attachments[0].name));
});

test('new mail goes through the rules once and is announced once', async () => {
  const { box, x } = await setup((b) => b.add('inbox', { subject: 'Old one' }), { arrivals: {} });
  await x.pass();
  box.restless = true; // Graph may name the same message several times
  box.add('inbox', { subject: 'News', focus: 'other', headers: [{ name: 'List-Unsubscribe', value: '<https://example.test/u>' }, { name: 'List-Id', value: '<news.example.test>' }] });
  box.add('inbox', { subject: 'Late', at: Date.now() - 20 * DAY }); // moved in from elsewhere, not new
  await x.pass(); await x.pass();
  assert.deepEqual(x.sorted.map((m) => m.subject), ['News']);
  assert.equal(x.sorted[0].focus, 'other'); assert.ok(x.sorted[0].headers);
  assert.deepEqual(x.arrived.map((m) => [m.subject, m.folder]), [['News', 'inbox']]);
  assert.deepEqual((await x.subjects('inbox')).sort(), ['Late', 'News', 'Old one']);
  assert.equal((await x.find('News')).headers, undefined, 'headers are not kept in the list');
  assert.deepEqual(await x.check(), FINE);
});

test('changes made elsewhere arrive, and a wish that is not sent yet survives them', async () => {
  const mail = {}, { box, x } = await setup((b) => { for (const s of ['A', 'B', 'C', 'D']) mail[s] = b.add('inbox', { subject: s }); });
  await x.pass();
  const a = await x.find('A'), b = await x.find('B');
  await x.store.apply([{ kind: 'set', c: 'messages', id: a.id, patch: { pinned: true, flagged: true } }, { kind: 'set', c: 'messages', id: b.id, patch: { snoozedUntil: 9e12, folder: 'archive' } }]);
  box.fault((r) => r.method === 'PATCH' || /\/move$/.test(r.path), { status: 503 }, 40);
  box.set(mail.A, { read: true }); box.move(mail.B, 'junkemail'); box.purge(mail.C); box.move(mail.D, 'archive');
  await assert.rejects(x.pass(), { code: 'server' });
  await x.ctx.parts.sync.find(await x.account(), { query: [[{ value: 'message' }]] }); // looks at the messages while the wishes wait
  box.faults = [];
  await x.pass();
  const now = await x.find('A');
  assert.deepEqual([now.id, now.unread, now.flagged, now.pinned], [a.id, false, true, true]);
  assert.equal(mail.A.flag, 'flagged');
  const moved = await x.find('B');
  assert.deepEqual([moved.id, moved.folder, moved.snoozedUntil], [b.id, 'archive', 9e12]);
  assert.deepEqual(box.in('archive').map((m) => m.subject).sort(), ['B', 'D']);
  assert.equal(await x.find('C'), undefined);
  assert.equal((await x.find('D')).folder, 'archive');
  assert.deepEqual(await x.check(), FINE);
});

test('Graph may tell only which fields changed, also of a message the device does not have', async () => {
  let a, b, d; const { box, x } = await setup((v) => { v.rules.thin = true; a = v.add('inbox', { subject: 'A' }); b = v.add('inbox', { subject: 'B' }); d = v.add('drafts', { subject: 'Draft', draft: true, read: true }); });
  await x.pass();
  const id = (await x.find('B')).id;
  await x.db.run(['DELETE FROM places WHERE message = ?', [id]], ['DELETE FROM messages WHERE id = ?', [id]]);
  box.set(a, { read: true }); box.set(b, { flag: 'flagged' }); box.set(d, { flag: 'flagged' }); d.modified = Date.now() + 60000;
  await x.pass();
  assert.deepEqual([(await x.find('A')).unread, (await x.find('B')).flagged, (await x.find('Draft')).subject, x.arrived.length], [false, true, 'Draft', 1]);
  assert.deepEqual(await x.check(), FINE);
});

test('a message moved elsewhere keeps its id and what the person attached to it, also into a new folder', async () => {
  let m; const { box, x } = await setup((b) => { m = b.add('inbox', { subject: 'Mine' }); });
  await x.pass();
  const { id } = await x.find('Mine');
  await x.commit({ id, patch: { pinned: true, categories: ['c-red'] } });
  box.move(m, box.folder('Fresh').id);
  await x.pass();
  const now = await x.find('Mine');
  assert.deepEqual([now.id, now.pinned, now.categories, now.folder], [id, true, ['c-red'], (await x.folder('Fresh')).id]);
  assert.deepEqual(await x.check(), FINE);
});

for (const [name, expiry] of [['syncStateNotFound', null], ['one hidden in the inner error', 'resyncRequired']]) test(`an expired token (${name}) starts the folder over without losing anything`, async () => {
  const mail = [], { box, x } = await setup((b) => { for (let i = 0; i < 70; i++) mail.push(b.add('inbox', { subject: `N${i}`, at: Date.now() - i * HOUR })); });
  await x.pass();
  const before = await x.all('inbox'), [first, second] = before;
  await x.commit({ id: first.id, patch: { pinned: true } });
  await x.store.apply([{ kind: 'set', c: 'messages', id: second.id, patch: { flagged: true, snoozedUntil: 9e12 } }]);
  box.expiry = expiry; box.expire();
  box.purge(mail[5]); box.set(mail[6], { read: true }); box.events.length = 0; // no trace in any delta
  box.add('inbox', { subject: 'New' });
  await x.pass();
  const now = await x.all('inbox');
  assert.equal(now.length, 70);
  assert.deepEqual(now.filter((m) => m.subject !== 'New').map((m) => m.id), before.filter((m) => m.subject !== 'N5').map((m) => m.id));
  assert.equal(now.find((m) => m.id === first.id).pinned, true); assert.equal(now.find((m) => m.id === second.id).snoozedUntil, 9e12);
  assert.equal(mail[1].flag, 'flagged'); assert.equal(now.find((m) => m.subject === 'N6').unread, false);
  assert.deepEqual(x.arrived.map((m) => m.subject), ['New']);
  assert.deepEqual(await x.check(), FINE);
});

test('a longer list than one round gives is read to the end, and older mail comes on request', async () => {
  const { x, box } = await setup((b) => { b.cap = 60; b.mostPage = 25; for (let i = 0; i < 150; i++) b.add('inbox', { subject: `N${i}`, at: Date.now() - i * DAY - HOUR }); }, { days: 100 });
  const { cap } = sizes; sizes.cap = 60;
  try { await x.pass(); } finally { sizes.cap = cap; }
  assert.equal((await x.all('inbox')).length, 100);
  assert.equal((await x.store.counts()).ann.inbox.total, 150, 'the server counts what is not here');
  const got = await x.call('older', { account: 'ann', folder: 'inbox', before: 1, limit: 30 });
  assert.equal(got.more, true);
  while ((await x.call('older', { account: 'ann', folder: 'inbox', before: 1, limit: 30 })).more);
  assert.equal((await x.all('inbox')).length, 150);
  assert.equal(new Set((await x.all('inbox')).map((m) => m.subject)).size, 150);
  assert.deepEqual([x.arrived.length, await x.check(), box.trouble], [0, FINE, []]);
});

test('a crash in the middle of the first sync repeats a page and doubles nothing', async () => {
  let { box, x } = await setup((b) => { for (let i = 0; i < 160; i++) b.add('inbox', { subject: `N${i}`, at: Date.now() - i * HOUR }); });
  const { change } = x.ctx; let adds = 0;
  x.ctx.change = (ops, o) => { if (ops[0]?.kind === 'add' && ++adds === 2) throw new Error('The app was killed here'); return change(ops, o); }; // the places are written, the messages are not
  await assert.rejects(x.pass());
  assert.equal((await x.check()).orphans, 110);
  x = await x.restart(); open.push(() => x.stop());
  await x.pass();
  assert.equal((await x.all('inbox')).length, 160);
  assert.equal(new Set((await x.all('inbox')).map((m) => m.subject)).size, 160);
  assert.deepEqual([x.arrived.length, await x.check()], [0, FINE]);
});

test('Microsoft asks to wait: one pause for all, and single refusals in a batch are asked again', async () => {
  const { box, x } = await setup((b) => { for (let i = 0; i < 30; i++) b.add('inbox', { subject: `N${i}`, files: [{ id: `f${i}`, name: `f${i}.txt`, contentType: 'text/plain', contentBytes: 'AAAA' }] }); });
  box.fault((r) => r.batch && /attachments/.test(r.path), { status: 429, code: 'ApplicationThrottled', headers: { 'Retry-After': '0' } }, 7);
  box.fault(/delta/, { status: 429, headers: { 'retry-after': '1' } });
  const from = Date.now();
  await x.pass();
  assert.ok(Date.now() - from >= 950);
  assert.ok((await x.all('inbox')).every((m) => m.attachments.length === 1));
  assert.equal(box.mostBusy <= 4, true);
});

test('a refused token is renewed once, and when that does not help the person signs in again', async () => {
  const { box, x } = await setup((b) => b.add('inbox', { subject: 'One' }));
  await x.pass();
  box.token = 'token-2';
  await x.pass();
  assert.equal(x.renewed.length, 1); assert.equal(x.renewed[0][1], 'graph');
  box.token = null;
  await assert.rejects(x.pass(), { code: 'signin' });
  assert.deepEqual(await x.subjects('inbox'), ['One'], 'nothing is lost by that');
  assert.ok(!JSON.stringify([x.logs, x.events]).match(/token-|Secret server chatter/));
});

test('cut connections and slow answers are tried again', async () => {
  const { box, x } = await setup((b) => { for (let i = 0; i < 60; i++) b.add('inbox', { subject: `N${i}` }); });
  box.fault(/delta/, 'cut', 2); box.fault(/batch/, 'cut after'); box.fault(/mailFolders$/, { delay: 1700 });
  await x.pass();
  assert.equal((await x.all('inbox')).length, 60);
  box.fault(() => true, 'cut', 9);
  await assert.rejects(x.pass(), { code: 'offline' });
  await until(() => { box.faults = []; return true; });
  await x.pass();
  assert.deepEqual(await x.check(), FINE);
});

test('a message that was moved out and back, or that delta forgot, is found by comparing', async () => {
  let m, lost; const { box, x } = await setup((b) => { m = b.add('inbox', { subject: 'Quiet' }); lost = b.add('archive', { subject: 'Silent' }); });
  await x.pass();
  box.moveSilently(m, 'archive'); box.moveSilently(lost, 'inbox');
  await x.pass();
  assert.equal((await x.find('Quiet')).folder, 'inbox', 'delta says nothing');
  for (const r of await x.db.all('SELECT id, json FROM folders')) await x.db.run(['UPDATE folders SET json = ? WHERE id = ?', [JSON.stringify({ ...JSON.parse(r.json), checked: 1 }), r.id]]);
  const y = await x.restart(); open.push(() => y.stop());
  await y.pass();
  assert.deepEqual([(await y.find('Quiet')).folder, (await y.find('Silent')).folder], ['archive', 'inbox']);
  assert.deepEqual(await y.check(), FINE);
});

test('a mailbox that refuses the extras is read without them', async () => {
  const { box, x } = await setup((b) => { b.rules.extras = false; b.rules.thin = true; b.add('inbox', { subject: 'One' }); });
  await x.pass();
  await x.db.run(['DELETE FROM places', []], ['DELETE FROM messages', []]);
  box.set(box.in('inbox')[0], { read: true });
  await x.pass();
  assert.deepEqual(await x.subjects('inbox'), ['One']);
});

test('a folder that vanished: its mail is looked for before anything is forgotten', async () => {
  let kept, dropped; const { box, x } = await setup((b) => { const f = b.folder('Work').id; kept = b.add(f, { subject: 'Kept' }); dropped = b.add(f, { subject: 'Dropped' }); });
  await x.pass();
  const { id } = await x.find('Kept');
  box.moveSilently(kept, 'archive'); box.messages.delete(dropped.id);
  for (const f of box.folders.values()) if (f.name === 'Work') box.folders.delete(f.id);
  await x.pass();
  assert.deepEqual([(await x.find('Kept')).id, (await x.find('Kept')).folder, await x.find('Dropped'), await x.folder('Work')], [id, 'archive', undefined, undefined]);
  assert.deepEqual(await x.check(), FINE);
});

test('half a folder list is not an answer', async () => {
  const { box, x } = await setup((b) => { b.add(b.folder('Work').id, { subject: 'Kept' }); });
  await x.pass();
  const { folders } = box; box.folders = new Map([...folders].filter(([, f]) => !['inbox'].includes(f.well) && f.name !== 'Work'));
  await assert.rejects(x.pass());
  box.folders = folders;
  await x.pass();
  assert.ok(await x.folder('Work')); assert.ok(await x.find('Kept'));
});

test('the first time every folder shows its newest mail before the rest of a large inbox is read', async () => {
  const { box, x } = await setup((b) => { for (let i = 0; i < 400; i++) b.add('inbox', { subject: `N${i}`, at: Date.now() - i * HOUR }); b.add('archive', { subject: 'Filed' }); });
  await x.pass();
  const adds = x.events.filter(([n]) => n === 'patch').flatMap(([, d]) => d.ops).filter((o) => o.kind === 'add' && o.c === 'messages').map((o) => o.item.subject);
  assert.equal(adds.length, 401); assert.ok(adds.indexOf('Filed') <= 50, `the archive came at ${adds.indexOf('Filed')}`);
  assert.ok(box.requests.length < 40);
});

test('one folder that is refused does not keep the others from being read', async () => {
  const { box, x } = await setup((b) => { b.add('inbox', { subject: 'In' }); b.add('drafts', { subject: 'Closed', draft: true }); b.add('junkemail', { subject: 'Spam' }); });
  const drafts = encodeURIComponent(box.at('drafts').id);
  box.fault((r) => r.path.includes(drafts) || decodeURIComponent(r.path).includes(box.at('drafts').id) && /messages/.test(r.path), { status: 403, code: 'ErrorAccessDenied' }, 99);
  await x.pass();
  assert.deepEqual([await x.subjects('inbox'), await x.subjects('junk'), await x.subjects('drafts')], [['In'], ['Spam'], []]);
  assert.equal(x.logs.length, 1); assert.match(x.logs[0], /^warn graph: a folder could not be read \(drafts, 403/);
});

test('an account that is not Microsoft\'s is left alone', async () => {
  const { box, x } = await setup();
  await x.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'imap', email: 'i@example.test', name: 'I', folders: [], private: { user: 'i' } } }], { from: 'server' });
  box.requests.length = 0;
  const { createGraph } = await import('../src/graph/index.js'), own = createGraph(x.ctx);
  await own.syncAccount(await x.account('imap'), {}); await own.onCommit([{ op: { c: 'accounts', kind: 'set', id: 'imap', patch: {} }, before: { id: 'imap', folders: [{ id: 'f', name: 'F' }] }, after: { id: 'imap', folders: [] } }]);
  await own.start(); await own.stop(); await own.removeAccount(await x.account('imap'));
  assert.deepEqual([box.requests.length, x.logs, await own.methods.older({ account: 'imap', folder: 'inbox' })], [0, [], { more: false }]);
});

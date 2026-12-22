// What the person changed goes to Microsoft: flags, moves, deletions, folders, drafts, mail for another account.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { FINE, FakeGraph, app, paces, until } from './fake-graph.js';

const HOUR = 36e5, RECENT = Math.floor(Date.now() / 1000 - 20 * 86400) * 1000, open = [];
after(async () => { for (const f of open.reverse()) await f().catch(() => {}); });
async function setup(fill = () => {}, { names = ['ann'], ...options } = {}) {
  const boxes = {};
  for (const n of names) { boxes[n] = await new FakeGraph().start(); open.push(() => boxes[n].stop()); }
  await fill(...Object.values(boxes));
  const x = await app(boxes, options);
  open.push(() => x.stop());
  for (const n of names) await x.pass(n);
  return { box: boxes.ann, boxes, x };
}
const text = (s) => new TextEncoder().encode(s.replace(/\r?\n/g, '\r\n'));
const mime = ({ subject = 'Hello', to = 'bob@example.test', bcc, msgid = 'own-1@outlook.test', body = 'Text', date = 'Tue, 01 Sep 2026 10:00:00 +0000', from = 'Ann <ann@outlook.test>', extra = '' } = {}) => text(`From: ${from}\nTo: ${to}\n${bcc ? `Bcc: ${bcc}\n` : ''}Subject: ${subject}\nMessage-ID: <${msgid}>\nDate: ${date}\n${extra}MIME-Version: 1.0\nContent-Type: text/plain; charset=utf-8\n\n${body}\n`);
const withFile = (size, name = 'big.bin', extra = '') => {
  const data = Buffer.alloc(size, 'abcdefgh').toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from(`From: ann@outlook.test\r\nTo: bob@example.test\r\nSubject: With a file\r\nMessage-ID: <file-1@outlook.test>\r\nDate: Tue, 01 Sep 2026 10:00:00 +0000\r\n${extra.replace(/\n/g, '\r\n')}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\n--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Look</p>\r\n--b1\r\nContent-Type: application/octet-stream; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${data}\r\n--b1--\r\n`);
};

test('read, flagged, moved and deleted reach the server', async () => {
  const m = {}, { box, x } = await setup((b) => { for (const s of ['A', 'B', 'C', 'D', 'E']) m[s] = b.add('inbox', { subject: s, at: Date.now() - s.charCodeAt(0) * HOUR }); });
  const id = {}; for (const s of Object.keys(m)) id[s] = (await x.find(s)).id;
  await x.commit({ id: id.A, patch: { unread: false } }, { id: id.B, patch: { flagged: true, unread: false } }, { id: id.C, patch: { folder: 'archive', answered: true } }, { id: id.D, patch: { folder: 'trash' } }, { kind: 'remove', id: id.E });
  await x.pass();
  assert.deepEqual([m.A.read, m.B.read, m.B.flag, box.in('archive').map((v) => v.subject), box.in('deleteditems').map((v) => v.subject)], [true, true, 'flagged', ['C'], ['D']]);
  assert.ok(box.messages.has(m.E.id), 'Undo is still possible');
  await x.later(); await x.pass();
  assert.ok(!box.messages.has(m.E.id));
  assert.deepEqual(box.deleted, [m.E.id]);
  assert.equal((await x.find('C')).answered, true);
  assert.deepEqual(await x.check(), FINE);
  await x.pass();
  assert.deepEqual(['A', 'B', 'C', 'D'].map((s) => x.db && id[s]), await Promise.all(['A', 'B', 'C', 'D'].map(async (s) => (await x.find(s)).id)), 'nobody got a new id');
});

test('Undo before the deletion is sent leaves everything as it was', async () => {
  let m; const { box, x } = await setup((b) => { m = b.add('inbox', { subject: 'A' }); });
  const a = await x.find('A');
  await x.commit({ kind: 'remove', id: a.id });
  await x.pass();
  assert.equal(await x.find('A'), undefined, 'a sync does not bring it back');
  await x.commit({ kind: 'add', item: a });
  await x.later(); await x.pass();
  assert.ok(box.messages.has(m.id)); assert.equal((await x.find('A')).id, a.id);
  assert.deepEqual(await x.check(), FINE);
});

for (const kept of [true, false]) test(`Undo after the message was deleted at the server and the answer got lost: ${kept ? 'it is taken back from where Exchange keeps it' : 'it is uploaded again'}`, async () => {
  let m; const { box, x } = await setup((b) => { if (kept) b.rules.deleteTo = 'recoverable'; m = b.add('inbox', { subject: 'A', read: true, flag: true, at: RECENT }); });
  const a = await x.find('A');
  await x.call('body', { id: a.id });
  await x.commit({ kind: 'remove', id: a.id });
  await x.later();
  box.fault((r) => r.path === '/$batch' && /DELETE/.test(r.body), 'cut after', 9); box.fault(/move$/, { status: 500 });
  await x.pass().catch(() => {});
  assert.deepEqual([box.in('inbox').length, (await x.store.row(a.id)).deleted], [0, 1]);
  box.faults = [];
  await x.commit({ kind: 'add', item: a });
  await x.pass(); await x.pass();
  const [back] = box.in('inbox');
  assert.deepEqual([back.subject, back.read, back.flag, back.at, back.draft, back.id === m.id], ['A', true, 'flagged', RECENT, false, kept]);
  assert.deepEqual([(await x.all('inbox')).map((v) => v.id), await x.check(), x.arrived], [[a.id], FINE, []]);
});

test('deleting for good also empties the place Exchange may put it first', async () => {
  let m; const { box, x } = await setup((b) => { b.rules.deleteTo = 'trash'; m = b.add('inbox', { subject: 'A' }); });
  await x.commit({ kind: 'remove', id: (await x.find('A')).id });
  await x.later(); await x.pass(); await x.pass();
  assert.ok(!box.messages.has(m.id)); assert.equal((await x.all()).length, 0);
  assert.deepEqual(await x.check(), FINE);
});

test('lost answers: a change that arrived is not made twice, and nothing is lost', async () => {
  const m = [], { box, x } = await setup((b) => { for (let i = 0; i < 6; i++) m.push(b.add('inbox', { subject: `N${i}` })); });
  const all = await x.all('inbox');
  await x.commit(...all.slice(0, 3).map(({ id }) => ({ id, patch: { folder: 'archive' } })), ...all.slice(3).map(({ id }) => ({ kind: 'remove', id })));
  await x.later();
  for (let i = 0; i < 4; i++) { box.fault(/batch/, 'cut after', 2); await x.pass().catch(() => {}); }
  box.faults = [];
  await x.pass(); await x.pass();
  assert.equal(box.in('archive').length, 3); assert.equal(box.in('inbox').length, 0); assert.equal(box.messages.size, 3);
  assert.deepEqual((await x.all('archive')).map((v) => v.id).sort(), all.slice(0, 3).map((v) => v.id).sort());
  assert.deepEqual(await x.check(), FINE);
});

test('a change that is refused for good is taken back and the person hears of it', async () => {
  const { box, x } = await setup((b) => { b.add('inbox', { subject: 'A' }); b.add('inbox', { subject: 'B' }); });
  const a = await x.find('A'), b = await x.find('B');
  box.fault((r) => /\/move$/.test(r.path) || r.method === 'DELETE', { status: 403, code: 'ErrorAccessDenied' }, 99);
  await x.commit({ id: a.id, patch: { folder: 'archive' } }, { kind: 'remove', id: b.id });
  await x.later();
  for (let i = 0; i < 4; i++) await x.pass();
  assert.deepEqual([(await x.find('A')).folder, (await x.find('B')).folder], ['inbox', 'inbox']);
  assert.equal(x.toasts().length, 1); assert.match(x.toasts()[0], /did not accept.*2 times/);
  assert.deepEqual(await x.check(), FINE);
});

test('folders are made, renamed, nested and filled', async () => {
  let m; const { box, x } = await setup((b) => { m = b.add('inbox', { subject: 'A' }); });
  const a = await x.find('A'), list = async (folders) => x.commit({ c: 'accounts', id: 'ann', patch: { folders } });
  await list([{ id: 'f-work', name: 'Work' }, { id: 'f-deep', name: 'Bills', parent: 'f-work' }]);
  await x.commit({ id: a.id, patch: { folder: 'f-deep' } });
  await x.pass();
  const work = [...box.folders.values()].find((f) => f.name === 'Work'), bills = [...box.folders.values()].find((f) => f.name === 'Bills');
  assert.equal(bills.parent, work.id); assert.equal(m.folder, bills.id);
  await list([{ id: 'f-work', name: 'Office' }, { id: 'f-deep', name: 'Bills' }]);
  await x.pass();
  assert.equal(work.name, 'Office'); assert.equal(bills.parent, box.at('msgfolderroot').id);
  assert.deepEqual((await x.account()).folders.map((f) => [f.id, f.name, f.parent]).sort(), [['f-deep', 'Bills', undefined], ['f-work', 'Office', undefined]]);
  await list([...(await x.account()).folders, { id: 'f-twin', name: 'office' }]); // there is one already
  await x.pass();
  assert.equal(x.toasts().length, 1); assert.equal((await x.account()).folders.length, 2);
  work.name = 'Bureau'; await x.pass();
  assert.equal((await x.folder('Bureau')).id, 'f-work');
  assert.deepEqual(await x.check(), FINE);
});

test('the answer to a new folder gets lost: there is still only one', async () => {
  const { box, x } = await setup();
  await x.commit({ c: 'accounts', id: 'ann', patch: { folders: [{ id: 'f-work', name: 'Work' }] } });
  box.fault((r) => r.method === 'POST' && /mailFolders$/.test(r.path), 'cut after');
  await x.pass();
  assert.equal([...box.folders.values()].filter((f) => f.name === 'Work').length, 1);
  assert.deepEqual((await x.account()).folders.map((f) => f.id), ['f-work']);
});

test('a deleted folder goes after a while, and mail in it that was never seen here is kept in Deleted', async () => {
  let f, g; const { box, x } = await setup((b) => { f = b.folder('Empty'); g = b.folder('Full'); b.add(g.id, { subject: 'Seen' }); b.add(g.id, { subject: 'Old', at: Date.now() - 400 * 24 * HOUR }); });
  const seen = await x.find('Seen'), backdate = async (v) => { for (const r of await v.db.all('SELECT id, json FROM folders')) { const j = JSON.parse(r.json); if (j.gone || j.added) await v.db.run(['UPDATE folders SET json = ? WHERE id = ?', [JSON.stringify({ ...j, added: 1, ...(j.gone && { gone: 1 }) }), r.id]]); } };
  await backdate(x);
  let y = await x.restart(); open.push(() => y.stop());
  await y.commit({ id: seen.id, patch: { folder: 'trash' } }, { c: 'accounts', id: 'ann', patch: { folders: [] } });
  await y.pass();
  assert.ok(box.folders.has(f.id) && box.folders.has(g.id), 'Undo costs nothing');
  assert.deepEqual((await y.account()).folders, [], 'and it does not come back into the list');
  await backdate(y); y = await y.restart(); open.push(() => y.stop());
  await y.pass();
  assert.ok(!box.folders.has(f.id)); assert.equal(box.folders.get(g.id).parent, box.at('deleteditems').id);
  assert.equal([...box.messages.values()].length, 2, 'no mail is deleted by that');
  await y.pass();
  assert.deepEqual(await y.subjects('trash'), ['Seen']);
  assert.deepEqual(await y.check(), FINE);
});

for (const code of ['tls', 'cancelled', 'signin']) test(`trouble that says nothing about the wish (${code}) takes nothing back`, async () => {
  const { boxes, x } = await setup((a) => { a.add('inbox', { subject: 'A' }); a.add('inbox', { subject: 'B' }); }, { names: ['ann', 'ben'] }), { http } = x.host, a = await x.find('A'), b = await x.find('B');
  await x.commit({ c: 'accounts', id: 'ann', patch: { folders: [{ id: 'f-new', name: 'New' }] } });
  await x.commit({ id: a.id, patch: { folder: 'f-new' } }, { id: b.id, patch: { account: 'ben', folder: 'archive' } });
  const { MailError } = await import('../src/util.js');
  x.host.http = async (url, o) => { if (o.method === 'POST' && (!/batch/.test(url) || /DELETE|move/.test(o.body))) throw new MailError(code, 'Not now.', { retry: false }); return http(url, o); };
  for (let i = 0; i < 5; i++) for (const n of ['ann', 'ben']) await x.pass(n).catch(() => {});
  x.host.http = http;
  assert.deepEqual([(await x.folder('New'))?.id, (await x.find('A')).folder, (await x.find('B', 'ben'))?.folder, x.toasts()], ['f-new', 'f-new', 'archive', []]);
  for (const n of ['ann', 'ben', 'ann']) await x.pass(n);
  assert.deepEqual([boxes.ann.in([...boxes.ann.folders.values()].find((f) => f.name === 'New').id).length, boxes.ben.in('archive').length, boxes.ann.messages.size, await x.check()], [1, 1, 1, FINE]);
});

test('an Archive is made when the mailbox has none', async () => {
  const { box, x } = await setup((b) => { b.folders.delete(b.at('archive').id); b.add('inbox', { subject: 'A' }); });
  await x.commit({ id: (await x.find('A')).id, patch: { folder: 'archive' } });
  await x.pass(); await x.pass();
  const made = [...box.folders.values()].find((f) => f.name === 'Archive');
  assert.deepEqual([box.in(made.id).map((m) => m.subject), await x.subjects('archive'), (await x.account()).folders], [['A'], ['A'], []]);
});

// --- drafts --------------------------------------------------------------------------------------------------------
const draft = { account: 'ann', folder: 'drafts', thread: 't1', from: { name: 'Ann', email: 'ann@outlook.test' }, to: [{ name: '', email: 'bob@example.test' }], cc: [], bcc: [], subject: 'Hello', preview: 'Text', date: Date.now(), unread: false, flagged: false, msgid: 'own-1@outlook.test', attachments: [] };
async function drafting(rules = {}) {
  const s = await setup((b) => Object.assign(b.rules, rules));
  await s.x.store.apply([{ kind: 'add', c: 'messages', item: { ...draft, id: 'm-draft', html: '<p>Text</p>' } }], { from: 'server' });
  const save = async (o) => s.x.sync.append(await s.x.account(), 'drafts', mime(o), { message: 'm-draft', date: Date.now() });
  return { ...s, save };
}
for (const readsBcc of [true, false]) test(`a draft is saved with its Bcc people (${readsBcc ? 'read from the message' : 'told again'}), and the next version replaces it`, async () => {
  const { box, x, save } = await drafting({ readsBcc });
  assert.equal(typeof (await save({ bcc: 'secret@example.test' })).uid, 'number');
  assert.deepEqual(box.in('drafts').map((m) => [m.subject, m.bcc.map((p) => p.address), m.draft]), [['Hello', ['secret@example.test'], true]]);
  await x.pass();
  await save({ subject: 'Hello again' });
  await x.pass();
  assert.deepEqual(box.in('drafts').map((m) => m.subject), ['Hello again']);
  assert.equal((await x.all('drafts')).length, 1);
  assert.deepEqual(await x.check(), FINE);
});

test('the answer to a saved draft gets lost: one draft there, one here', async () => {
  const { box, x, save } = await drafting();
  box.fault((r) => r.method === 'POST' && r.path === '/me/messages', 'cut after');
  await save(); await x.pass();
  box.fault((r) => r.method === 'POST' && r.path === '/me/messages', 'cut after'); box.fault((r) => r.method === 'GET' && r.search.get('$filter')?.startsWith('internet'), { status: 500 }, 9);
  await assert.rejects(save({ subject: 'Second' }));
  box.faults = [];
  await x.pass();
  assert.equal((await x.all('drafts')).length, 1, 'the unfinished copy is not shown');
  await save({ subject: 'Third' }); await x.pass();
  assert.deepEqual([box.in('drafts').map((m) => m.subject), (await x.all('drafts')).length], [['Third'], 1]);
  assert.deepEqual(await x.check(), FINE);
});

test('a draft edited elsewhere while it was replaced here stays: both versions are kept', async () => {
  const { box, x, save } = await drafting();
  await save();
  const [there] = box.in('drafts'), now = Date.now;
  box.set(there, { subject: 'Changed at the office', text: 'Other text' }); there.modified = now() + 60000;
  await save({ subject: 'Changed here' }); await x.pass();
  assert.deepEqual(box.in('drafts').map((m) => m.subject).sort(), ['Changed at the office', 'Changed here']);
  assert.equal((await x.all('drafts')).length, 2);
  assert.deepEqual(await x.check(), FINE);
});

// --- complete messages into a folder -------------------------------------------------------------------------------
test('a message from elsewhere is stored as mail that was received, with its date and state', async () => {
  const { box, x } = await setup();
  await x.sync.append(await x.account(), 'archive', mime({ from: '=?utf-8?Q?J=C3=B6rg?= <joerg@example.test>', extra: 'In-Reply-To: <before@example.test>\nX-Thing: 1\n' }), { flags: ['\\Seen', '\\Flagged'], date: RECENT });
  await x.sync.append(await x.account(), 'inbox', mime({ msgid: 'u@example.test' }), {});
  const [m] = box.in('archive'), [u] = box.in('inbox');
  assert.deepEqual([m.draft, m.read, m.flag, m.at, m.sentAt, m.from.name, m.from.address, m.msgid, m.props['String 0x1042']], [false, true, 'flagged', RECENT, Date.parse('2026-09-01T10:00:00Z'), 'Jörg', 'joerg@example.test', 'own-1@outlook.test', '<before@example.test>']);
  assert.deepEqual([u.draft, u.read], [false, false]);
  await x.pass();
  assert.equal((await x.all('archive')).length, 1);
  assert.deepEqual(x.arrived, [], 'old mail put into the inbox is no news');
});

test('large files follow in pieces, and an upload that fails leaves nothing behind', async () => {
  const { box, x } = await setup(), raw = withFile(7 * 1048576);
  box.fault(/upload/, 'cut after'); // the piece arrived, its answer did not
  await x.sync.append(await x.account(), 'archive', raw, { flags: ['\\Seen'] });
  assert.deepEqual(box.in('archive').map((m) => [m.draft, m.files.map((f) => [f.name, Buffer.from(f.contentBytes, 'base64').length])]), [[false, [['big.bin', 7 * 1048576]]]]);
  box.fault(/createUploadSession/, { status: 403, code: 'ErrorAccessDenied' }, 9);
  await assert.rejects(x.sync.append(await x.account(), 'archive', raw, {}));
  assert.equal(box.in('archive').length, 1);
  assert.ok(box.requests.every((r) => (r.size || 0) <= 4 * 1048576)); assert.deepEqual(box.trouble, []);
});

for (const [name, rules, size] of [['makes drafts of everything', { draftsOnly: true }, 10], ['takes no files for mail that is not a draft', { filesLater: false }, 4 * 1048576]]) test(`should Microsoft change the rules (it ${name}), the message stays where it is and nothing is left over`, async () => {
  const { boxes, x } = await setup((a, b) => { Object.assign(b.rules, rules); a.add('inbox', { subject: 'Go', files: [{ id: 'f', name: 'a.bin', contentType: 'application/pdf', contentBytes: Buffer.alloc(size, 'x').toString('base64') }] }); }, { names: ['ann', 'ben'] });
  const m = await x.find('Go');
  await x.commit({ id: m.id, patch: { account: 'ben', folder: 'archive' } });
  for (const n of ['ann', 'ben', 'ann']) await x.pass(n);
  assert.deepEqual([boxes.ben.messages.size, boxes.ann.in('inbox').length, (await x.find('Go'))?.id, x.toasts().length], [0, 1, m.id, 1]);
  assert.deepEqual(await x.check(), FINE);
});

test('a signed message is not stored in a changed form', async () => {
  const { box, x } = await setup();
  const raw = text('From: a@example.test\nTo: b@example.test\nSubject: S\nMIME-Version: 1.0\nContent-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary=q\n\n--q\nContent-Type: text/plain\n\nHi\n--q\nContent-Type: application/pkcs7-signature\n\nAAAA\n--q--\n');
  await assert.rejects(x.sync.append(await x.account(), 'archive', raw, {}), { code: 'unsupported' });
  assert.equal(box.messages.size, 0);
});

// --- between accounts --------------------------------------------------------------------------------------------------
const between = (fill) => setup(fill, { names: ['ann', 'ben'] });
test('a message moved to another account is uploaded there first and deleted here afterwards', async () => {
  const { boxes: { ann, ben }, x } = await between((a) => a.add('inbox', { subject: 'Go', read: true, flag: true, at: RECENT, text: 'Body text', files: [{ id: 'f', name: 'a.txt', contentType: 'text/plain', contentBytes: 'aGVsbG8=' }] }));
  const m = await x.find('Go');
  await x.commit({ id: m.id, patch: { account: 'ben', folder: 'archive', pinned: true } });
  await x.pass('ann'); await x.pass('ben'); await x.pass('ann');
  assert.equal(ann.messages.size, 0);
  const [there] = ben.in('archive');
  assert.deepEqual([there.subject, there.read, there.flag, there.at, there.draft, there.files.map((f) => [f.name, f.contentBytes])], ['Go', true, 'flagged', RECENT, false, [['a.txt', 'aGVsbG8=']]]);
  const now = await x.find('Go', 'ben');
  assert.deepEqual([now.id, now.folder, now.pinned, (await x.all(null, 'ann')).length], [m.id, 'archive', true, 0]);
  assert.deepEqual(await x.check(), FINE);
});

for (const [name, where, fault, times] of [['the answer to the upload is lost', 'ben', [(r) => r.method === 'POST' && /messages$/.test(r.path), 'cut after'], 1], ['the other side is down', 'ben', [(r) => r.method === 'POST' && /messages$/.test(r.path), { status: 503 }], 9], ['the deletion fails at first', 'ann', [(r) => r.method === 'DELETE', { status: 500 }], 9]]) test(`moving to another account when ${name}: never lost, never twice`, async () => {
  const { boxes, x } = await between((a) => a.add('inbox', { subject: 'Go' })), m = await x.find('Go');
  boxes[where].fault(...fault, times);
  await x.commit({ id: m.id, patch: { account: 'ben', folder: 'inbox' } });
  await x.pass('ann').catch(() => {}); await x.pass('ben').catch(() => {});
  assert.ok(boxes.ann.messages.size + boxes.ben.messages.size >= 1);
  boxes.ann.faults = []; boxes.ben.faults = [];
  const y = await x.restart(); open.push(() => y.stop());
  for (const n of ['ann', 'ben', 'ann', 'ben']) await y.pass(n);
  assert.deepEqual([boxes.ann.messages.size, boxes.ben.in('inbox').length, (await y.all()).length, (await y.all('inbox', 'ben')).map((v) => v.id)], [0, 1, 0, [m.id]]);
  assert.deepEqual([await y.check(), y.arrived], [FINE, []]);
});

test('a message the other account refuses stays where it was', async () => {
  const { boxes, x } = await between((a) => a.add('inbox', { subject: 'Go' })), m = await x.find('Go');
  boxes.ben.fault((r) => r.method === 'POST' && /messages$/.test(r.path), { status: 400, code: 'ErrorQuotaExceeded' }, 9);
  await x.commit({ id: m.id, patch: { account: 'ben', folder: 'inbox' } });
  await x.pass('ann'); await x.pass('ben'); await x.pass('ann');
  assert.deepEqual([(await x.find('Go')).id, boxes.ann.in('inbox').length, boxes.ben.messages.size], [m.id, 1, 0]);
  assert.match(x.toasts()[0], /could not be moved to ben.*full/);
  assert.deepEqual(await x.check(), FINE);
});

// --- while the app is open -------------------------------------------------------------------------------------------------
test('while the app is open, new mail comes by itself and changes go out by themselves', async () => {
  const before = structuredClone(paces); Object.assign(paces, { desk: { inbox: 60, rest: 300 }, push: 20, failed: [50, 50] });
  try {
    const box = await new FakeGraph().start(); open.push(() => box.stop());
    for (let i = 0; i < 80; i++) box.add('inbox', { subject: `N${i}`, at: Date.now() - i * HOUR });
    const x = await app({ ann: box }, { start: true }); open.push(() => x.stop());
    assert.equal((await x.all('inbox')).length, 80);
    const n = await x.find('N0');
    await x.commit({ id: n.id, patch: { unread: false } });
    await until(() => [...box.messages.values()].find((m) => m.subject === 'N0').read, 'the change to go out');
    box.add('inbox', { subject: 'News' });
    await until(() => x.arrived.length === 1, 'the new mail');
    box.fault(() => true, 'cut', 6);
    await until(() => x.events.some(([k, d]) => k === 'status' && d.state === 'offline'), 'the trouble');
    box.faults = [];
    await until(() => x.events.filter(([k]) => k === 'status').at(-1)[1].state === 'idle', 'the recovery');
    box.add('archive', { subject: 'Filed' });
    await until(() => x.find('Filed'), 'mail in another folder');
    await x.commit({ kind: 'remove', id: n.id });
    await x.db.run(['UPDATE messages SET wait = ? WHERE wait > 0', [Date.now() + 200]]);
    await until(() => ![...box.messages.values()].some((m) => m.subject === 'N0'), 'the deletion after Undo is over');
    assert.equal(x.arrived.length, 1);
    box.fault(/delta/, { delay: 1000 }, 5);
    await until(() => box.busy > 0);
    const from = Date.now(); await x.stop(); open.pop();
    assert.ok(Date.now() - from < 600, 'closing does not wait for slow answers');
    const { length } = box.requests; await new Promise((r) => { setTimeout(r, 200); });
    assert.ok(box.requests.length - length <= 1, 'and nothing goes on afterwards'); assert.deepEqual(x.logs, []);
  } finally { Object.assign(paces, before); }
});

test('removing an account forgets all of it and leaves the mailbox alone', async () => {
  const { box, x } = await setup((b) => { b.add('inbox', { subject: 'A' }); }), { size } = box.messages;
  await x.commit({ kind: 'remove', id: (await x.find('A')).id });
  await x.call('removeAccount', { id: 'ann' });
  for (const t of ['messages', 'places', 'folders', 'accounts']) assert.equal((await x.db.all(`SELECT * FROM ${t}`)).length, 0, t);
  assert.equal(box.messages.size, size);
});

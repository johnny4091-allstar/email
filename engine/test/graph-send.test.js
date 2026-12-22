// Sending through Graph, searching there, and reading whole messages.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { FINE, FakeGraph, app, paces, until } from './fake-graph.js';
import { toKql } from '../src/graph/find.js';
import { parseQuery } from '../../js/search.js';

const HOUR = 36e5, open = [];
after(async () => { for (const f of open.reverse()) await f().catch(() => {}); });
async function setup(fill = () => {}, options = {}) {
  const box = await new FakeGraph().start(); open.push(() => box.stop());
  await fill(box);
  const x = await app({ ann: box }, options); open.push(() => x.stop());
  await x.pass();
  box.requests.length = 0;
  return { box, x };
}
const crlf = (s) => new TextEncoder().encode(s.replace(/\r?\n/g, '\r\n'));
const plain = ({ to = 'bob@example.test', cc, msgid = 'out-1@outlook.test', body = 'Text', extra = '' } = {}) => crlf(`From: Ann <ann@outlook.test>\nTo: ${to}\n${cc ? `Cc: ${cc}\n` : ''}Subject: Hello\nMessage-ID: <${msgid}>\nDate: ${new Date().toUTCString()}\n${extra}MIME-Version: 1.0\nContent-Type: text/plain; charset=utf-8\n\n${body}\n`);
const files = (sizes) => Buffer.from(`From: Ann <ann@outlook.test>\r\nTo: bob@example.test\r\nSubject: Files\r\nMessage-ID: <out-1@outlook.test>\r\nDate: ${new Date().toUTCString()}\r\nIn-Reply-To: <before@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\n--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Look</p>\r\n${sizes.map((n, i) => `--b1\r\nContent-Type: application/octet-stream; name="f${i}.bin"\r\nContent-Disposition: attachment; filename="f${i}.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.alloc(n, 'x').toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`).join('')}--b1--\r\n`);
const go = async (x, raw, to = ['bob@example.test']) => x.sync.sender(await x.account())(await x.account(), { messageId: 'm-out', raw, envelope: { from: 'ann@outlook.test', to } });
/** What the outbox does once a message is out: it stands in Sent here, without a copy known at the server. */
const filed = (x, extra = {}) => x.store.apply([{ kind: 'add', c: 'messages', item: { id: 'm-out', account: 'ann', folder: 'sent', thread: 't1', from: { name: 'Ann', email: 'ann@outlook.test' }, to: [{ name: '', email: 'bob@example.test' }], cc: [], bcc: [], subject: 'Hello', preview: 'Text', date: Date.now(), unread: false, msgid: 'out-1@outlook.test', attachments: [], ...extra } }], { from: 'server' });

test('a small message goes out in one request, and Exchange\'s copy in Sent becomes the message here', async () => {
  const { box, x } = await setup();
  assert.deepEqual(await go(x, plain()), { state: 'sent', sent: true, unknown: false, error: null });
  assert.deepEqual(box.requests.map((r) => `${r.method} ${r.path}`), ['GET /me/mailFolders/sentitems', 'POST /me/sendMail']);
  assert.deepEqual(box.sent.map((s) => [s.to, s.raw.includes('Subject: Hello')]), [[['bob@example.test'], true]]);
  await filed(x);
  await x.pass(); // it still stands in Drafts, or has just been filed
  await until(() => box.in('sentitems').length === 1);
  await x.pass();
  assert.deepEqual([(await x.all('sent')).map((m) => m.id), (await x.all('drafts')).length], [['m-out'], 0]);
  assert.deepEqual([await x.check(), box.trouble], [FINE, []]);
});

test('the copy in Sent is recognised without its Message-ID too', async () => {
  const { box, x } = await setup((b) => { b.rules.keepsMessageId = false; b.sendDelay = 0; });
  await go(x, plain()); await filed(x);
  await x.pass(); await x.pass();
  assert.deepEqual([(await x.all('sent')).map((m) => m.id), await x.check()], [['m-out'], FINE]);
  assert.equal(box.sent.length, 1);
});

for (const readsBcc of [true, false]) test('Bcc people get the message and nobody else learns of them', async () => {
  const { box, x } = await setup((b) => { b.rules.readsBcc = readsBcc; });
  assert.equal((await go(x, plain({ cc: 'Cat <cat@example.test>' }), ['bob@example.test', 'Cat@example.test', 'dora@example.test'])).state, 'sent');
  assert.deepEqual([box.sent.length, box.sent[0].to.sort()], [1, ['bob@example.test', 'cat@example.test', 'dora@example.test']]);
  assert.ok(!Buffer.from(box.sent[0].m.raw).toString().includes('dora'));
  await filed(x); await until(() => box.in('sentitems').length === 1); await x.pass(); await x.pass();
  assert.deepEqual([(await x.all('drafts')).length, (await x.all('sent')).length, await x.check()], [0, 1, FINE]);
  assert.equal((await go(x, plain({ extra: 'Bcc: dora@example.test\n' }))).state, 'failed', 'a Bcc line is never handed over');
  assert.equal(box.sent.length, 1);
});

test('a large message is put together at the server and then sent once', async () => {
  const { box, x } = await setup();
  assert.equal((await go(x, files([2 * 1048576, 1048576, 5 * 1048576]), ['bob@example.test', 'dora@example.test'])).state, 'sent');
  const [s] = box.sent;
  assert.deepEqual([box.sent.length, s.files.sort(), s.to, s.m.html, s.m.props['String 0x1042'], s.msgid], [1, ['f0.bin', 'f1.bin', 'f2.bin'], ['bob@example.test', 'dora@example.test'], '<p>Look</p>\r\n'.trim(), '<before@example.test>', 'out-1@outlook.test']);
  assert.ok(box.requests.every((r) => (r.size || 0) <= 4 * 1048576)); assert.deepEqual(box.trouble, []);
});

test('whom the message names and who is to get it: unusual addresses are not added again, and nobody gets it who was not meant', async () => {
  const { box, x } = await setup();
  await x.store.apply([{ kind: 'add', c: 'messages', item: { id: 'm-odd', account: 'ann', folder: 'outbox', from: { name: 'Ann', email: 'ann@outlook.test' }, to: [{ name: 'Müller, J', email: 'J.O\'Neil+x@Müller.example' }, { name: '', email: 'Bob@Example.test' }], cc: [], bcc: [], subject: 'Hi', date: Date.now(), attachments: [], html: '<p>Hi</p>' } }], { from: 'server' });
  const mail = await x.ctx.parts.content.compose('m-odd', { msgid: 'odd@outlook.test' });
  assert.equal((await x.sync.sender(await x.account())(await x.account(), { messageId: 'odd@outlook.test', raw: mail.raw, envelope: mail.envelope })).state, 'sent');
  assert.equal(box.sent[0].to.length, 2); assert.ok(box.requests.some((r) => r.path === '/me/sendMail'));
  assert.equal((await go(x, plain({ to: 'bob@example.test, cat@example.test' }), ['bob@example.test'])).error.code, 'unsupported');
  assert.equal(box.sent.length, 1);
});

test('an attachment that does not arrive: nothing is sent and no draft stays', async () => {
  const { box, x } = await setup();
  box.fault(/createUploadSession/, { status: 500 }, 9);
  const r = await go(x, files([5 * 1048576]));
  assert.deepEqual([r.state, r.sent, r.unknown, box.sent.length], ['failed', false, false, 0]);
  await x.pass();
  assert.deepEqual([box.messages.size, (await x.all()).length, await x.check()], [0, 0, FINE]);
});

test('the answer gets lost after the message went out: it is found in Sent and not sent again', async () => {
  for (const [bcc, path] of [[[], /sendMail/], [['dora@example.test'], /\/send$/]]) {
    const { box, x } = await setup();
    box.fault(path, 'cut after');
    assert.equal((await go(x, plain(), ['bob@example.test', ...bcc])).state, 'sent');
    assert.equal(box.sent.length, 1);
  }
});

test('when nobody can tell whether it went out, the answer is "unknown" and it is not tried again', async () => {
  const { box, x } = await setup();
  box.fault(/sendMail/, 'cut');
  const r = await go(x, plain());
  assert.deepEqual([r.state, r.sent, r.unknown, box.sent.length], ['unknown', false, true, 0]);
  assert.match(r.error.message, /Look in Sent/);
  assert.equal(box.requests.filter((q) => q.path === '/me/sendMail').length, 1);
  box.fault(/sendMail/, { status: 503, headers: { 'retry-after': '0' } });
  assert.equal((await go(x, plain())).state, 'unknown', 'a server error does not say either');
});

test('a refusal is a certain "not sent", in plain words', async () => {
  const { box, x } = await setup();
  for (const [act, words] of [[{ status: 413 }, /too large.*25 MB/], [{ status: 400, code: 'ErrorInvalidRecipients' }, /addresses/], [{ status: 403, code: 'ErrorSendAsDenied' }, /send from this address/], [{ status: 429, code: 'ErrorExceededMessageLimit', headers: { 'retry-after': '0' } }, /sending limit|wait/i]]) {
    box.fault(/sendMail/, act, 9);
    const r = await go(x, plain());
    assert.deepEqual([r.state, r.unknown], ['failed', false]); assert.match(r.error.message, words); assert.ok(!/chatter/.test(r.error.message));
    box.faults = [];
  }
  assert.equal((await go(x, plain({ to: '' }), [])).state, 'failed'); assert.equal((await go(x, plain(), [])).state, 'failed');
  assert.equal(box.sent.length, 0);
  box.fault(/sendMail/, { status: 429, headers: { 'retry-after': '0' } });
  assert.equal((await go(x, plain())).state, 'sent', 'asked to wait means it was not carried out, so it is tried again');
  assert.equal(box.sent.length, 1);
});

test('no connection at all is "not sent", so that it can wait in the outbox', async () => {
  const { box, x } = await setup();
  await box.stop();
  const r = await go(x, plain());
  assert.deepEqual([r.state, r.error.code, r.error.retry], ['failed', 'offline', true]);
});

test('closing the app waits for a message that is going out', async () => {
  const { box, x } = await setup();
  box.fault(/sendMail/, { delay: 300 });
  const sending = go(x, plain());
  await until(() => box.requests.some((r) => /sendMail/.test(r.path)));
  await x.stop({ keep: true }); open.pop();
  assert.deepEqual([(await sending).state, box.sent.length], ['sent', 1]);
});

test('the app is killed in the middle of sending with Bcc: the draft goes away later, what was accepted stays', async () => {
  const { box, x } = await setup(), { finish } = paces; paces.finish = 20;
  try {
    for (const [i, act] of [{ delay: 400 }, 'cut'].entries()) {
      let y = i ? await app({ ann: box }) : x; if (i) { open.push(() => y.stop()); await y.pass(); }
      box.fault(/\/send$/, act === 'cut' ? { delay: 400, status: 503 } : act); box.requests.length = 0;
      const sending = go(y, plain({ msgid: `out-${i}@outlook.test` }), ['bob@example.test', 'dora@example.test']);
      await until(() => box.requests.some((r) => /\/send$/.test(r.path)));
      y = await y.restart(); open.push(() => y.stop());
      assert.equal((await sending).state, 'unknown');
      await new Promise((r) => { setTimeout(r, 500); });
      await y.pass();
      assert.equal((await y.all('drafts')).length, 0, 'it is not shown as a draft of the person');
      await y.db.run([`UPDATE meta SET v = json_set(v, '$.after', 1) WHERE k LIKE 'graph:drop:%'`, []]);
      await y.pass(); await y.pass();
      assert.deepEqual([box.in('drafts').length, box.sent.length, box.in('sentitems').length, (await y.check()).notes], [0, 1, 1, 0]);
    }
  } finally { paces.finish = finish; }
});

test('the server\'s draft of a message that waits here is deleted elsewhere: the message stays', async () => {
  const { box, x } = await setup();
  await x.store.apply([{ kind: 'add', c: 'messages', item: { id: 'm-w', account: 'ann', folder: 'drafts', from: { name: 'Ann', email: 'ann@outlook.test' }, to: [], cc: [], bcc: [], subject: 'Hello', date: Date.now(), msgid: 'out-1@outlook.test', attachments: [], html: '<p>1</p>' } }], { from: 'server' });
  await x.sync.append(await x.account(), 'drafts', plain(), { message: 'm-w' });
  await x.db.run(["UPDATE messages SET sending = 'draft' WHERE id = 'm-w'", []]);
  const [there] = box.in('drafts');
  box.set(there, { subject: 'Changed at the office' }); there.modified = Date.now() + 60000;
  await x.pass();
  assert.equal((await x.store.message('m-w')).subject, 'Hello', 'text that is not saved yet is not replaced');
  await x.sync.append(await x.account(), 'drafts', plain({ body: 'Newer' }), { message: 'm-w' }); await x.pass();
  assert.deepEqual([box.in('drafts').map((m) => m.subject).sort(), (await x.all('drafts')).length], [['Changed at the office', 'Hello'], 2]);
  box.purge(box.in('drafts').find((m) => m.subject === 'Hello'));
  await x.pass();
  const row = await x.store.row('m-w');
  assert.deepEqual([row.deleted, row.srv], [0, null]);
});

// --- search ------------------------------------------------------------------------------------------------------------
test('a query becomes KQL, and what KQL does not know is left out', () => {
  const now = new Date(2026, 11, 22, 12).getTime(), kql = (s) => toKql(parseQuery(s), now);
  assert.equal(kql('from:bob "quarterly report" -draft'), 'from:bob AND "quarterly report" AND NOT draft');
  assert.equal(kql('has:attachment is:unread invoice'), 'hasAttachments:true AND invoice');
  assert.equal(kql('is:unread'), '');
  assert.equal(kql('-spam'), '');
  assert.match(kql('before:2026-12-01 hello'), /received<2026-12-0[12]/);
  for (const s of ['"a) OR (b"', 'x:"y', 'from:"a" b\\"c', 'subject:(x', '"AND"']) assert.ok(!/[\\]/.test(kql(s)) && (kql(s).match(/"/g) || []).length % 2 === 0, s);
});

test('search finds old mail at the server, stores it, and keeps to the folder that was asked for', async () => {
  const { box, x } = await setup((b) => {
    const old = Date.now() - 300 * 24 * HOUR;
    for (let i = 0; i < 30; i++) b.add('inbox', { subject: `Invoice ${i}`, at: old - i * HOUR });
    b.add('archive', { subject: 'Invoice filed', at: old }); b.add('recoverableitemsdeletions', { subject: 'Invoice gone', at: old }); b.add('inbox', { subject: 'Other', at: old, flag: true });
  });
  const ask = async (s, o) => x.sync.find(await x.account(), { query: parseQuery(s), ...o });
  assert.equal((await x.all()).length, 0);
  const some = await ask('invoice', { limit: 10 });
  assert.deepEqual([some.ids.length, some.more], [10, true]);
  const all = await ask('invoice');
  assert.deepEqual([all.ids.length, all.more], [31, false]);
  assert.deepEqual((await x.store.messages((await ask('invoice', { folder: 'archive' })).ids)).map((m) => m.subject), ['Invoice filed']);
  assert.deepEqual((await x.store.messages((await ask('', { folder: 'flagged' })).ids)).map((m) => m.subject), ['Other']);
  assert.deepEqual((await x.store.messages((await ask('is:unread', { folder: 'archive' })).ids)).map((m) => m.subject), ['Invoice filed']);
  assert.deepEqual(await ask('invoice', { folder: 'outbox' }), { ids: [], more: false });
  const stop = new AbortController(); stop.abort();
  await assert.rejects(ask('invoice', { signal: stop.signal }), { code: 'cancelled' });
  assert.deepEqual([await x.check(), x.arrived, box.trouble], [FINE, [], []]);
});

// --- whole messages -------------------------------------------------------------------------------------------------------
test('a message is read whole, also after it moved, and says so when it is gone', async () => {
  let m; const { box, x } = await setup((b) => { m = b.add('inbox', { subject: 'Grüße', text: 'Hällo', files: [{ id: 'f', name: 'a.txt', contentType: 'text/plain', contentBytes: 'aGVsbG8=' }] }); });
  const { id } = await x.find('Grüße'), raw = await x.sync.raw(id);
  assert.ok(raw instanceof Uint8Array); assert.match(new TextDecoder().decode(raw), /^From: /);
  const body = await x.call('body', { id }).catch((e) => e);
  if (body.text !== undefined || body.html !== undefined) assert.match(body.text || body.html, /Hällo/);
  box.move(m, 'archive');
  assert.ok((await x.sync.raw(id)).length);
  box.purge(m);
  await assert.rejects(x.sync.raw(id), { code: 'notfound' });
});

// --- together with the other parts of the engine ----------------------------------------------------------------------------
test('a message written in the app: draft, outbox, sent, one copy everywhere', async () => {
  const { box, x } = await setup((b) => b.add('inbox', { subject: 'Question', msgid: 'q@example.test', conversation: 'talk' }));
  const q = await x.find('Question');
  const item = { id: 'm-new', account: 'ann', folder: 'drafts', thread: q.thread, from: { name: 'Ann', email: 'ann@outlook.test' }, to: [{ name: 'Bob', email: 'bob@example.test' }], cc: [], bcc: [{ name: '', email: 'dora@example.test' }], subject: 'Re: Question', html: '<p>Hello <b>Bob</b></p>', date: Date.now(), unread: false, flagged: false, attachments: [], replyTo: q.id, kind: 'reply' };
  await x.commit({ kind: 'add', item });
  await x.call('sync'); await x.call('sync');
  assert.deepEqual(box.in('drafts').map((m) => [m.subject, m.bcc.length]), [['Re: Question', 1]]);
  await x.commit({ id: 'm-new', patch: { folder: 'outbox', sendAt: Date.now() - 1, html: '<p>Hello Bob!</p>' } });
  await x.call('sync');
  assert.equal(box.sent.length, 1);
  assert.deepEqual(box.sent[0].to.sort(), ['bob@example.test', 'dora@example.test']); assert.match(box.sent[0].m.html, /Hello Bob!/);
  await until(() => box.in('sentitems').length === 1);
  await x.call('sync'); await x.call('sync');
  assert.deepEqual([box.in('drafts').length, box.sent.length, (await x.all('sent')).map((m) => m.id), (await x.all('drafts')).length, (await x.all('outbox')).length], [0, 1, ['m-new'], 0, 0]);
  assert.equal((await x.find('Question')).answered, true);
  assert.equal((await x.find('Re: Question')).thread, q.thread, 'one conversation');
  assert.deepEqual([await x.check(), x.logs], [FINE, []]);
});

test('the answer is lost and the server is away for a while: later the message is found in Sent, and it went out once', async () => {
  const { box, x } = await setup();
  await x.commit({ kind: 'add', item: { id: 'm-new', account: 'ann', folder: 'outbox', sendAt: Date.now() - 1, from: { name: 'Ann', email: 'ann@outlook.test' }, to: [{ name: 'Bob', email: 'bob@example.test' }], cc: [], bcc: [], subject: 'Once', html: '<p>Hi</p>', date: Date.now(), unread: false, attachments: [] } });
  box.fault(/sendMail/, 'cut after'); box.fault((r) => r.method === 'GET' && r.search.get('$filter')?.startsWith('internet'), { status: 500 }, 40);
  await x.call('sync');
  assert.equal(box.sent.length, 1);
  box.faults = [];
  await until(async () => { await x.call('sync'); return (await x.all('sent')).length === 1; }, 'the message in Sent');
  await until(async () => { await x.call('sync'); return (await x.db.get("SELECT sending FROM messages WHERE id = 'm-new'")).sending === null; }, 'the outbox to be done');
  assert.deepEqual([box.sent.length, (await x.all('outbox')).length, (await x.all('sent')).map((m) => m.id), await x.check()], [1, 0, ['m-new'], FINE]);
});

test('text and files of a message are opened, and its files belong to the entry that was in the list', async () => {
  const { x } = await setup((b) => b.add('inbox', { subject: 'Files', html: '<p>See <img src="cid:pic"></p>', files: [{ id: 'f1', name: 'one.txt', contentType: 'text/plain', contentBytes: 'b25l' }, { id: 'p', name: 'pic.png', contentType: 'image/png', isInline: true, contentId: 'pic', contentBytes: 'iVBORw0KGgo=' }, { id: 'f2', name: 'two.txt', contentType: 'text/plain', contentBytes: 'dHdv' }] }));
  const before = await x.find('Files'), text = await x.call('body', { id: before.id }), after_ = await x.find('Files');
  assert.match(text.html, /See/);
  assert.deepEqual(after_.attachments.map((a) => a.name), ['one.txt', 'two.txt']);
  assert.deepEqual(before.attachments.map((a) => a.id), after_.attachments.map((a) => a.id), 'a list that is already on the screen stays right');
  await x.store.apply([{ kind: 'set', c: 'messages', id: before.id, patch: { attachments: after_.attachments.map((f) => ({ ...f, part: '2' })) } }], { from: 'server' }); // numbers from another server
  await x.db.run(['UPDATE files SET part = NULL, file = NULL', []]);
  const got = await x.call('fileData', { message: before.id, attachment: before.attachments[1].id });
  assert.match(JSON.stringify(got), /dHdv|"two"/);
});

test('counts are right while older mail is only at the server', async () => {
  const { box, x } = await setup((b) => { for (let i = 0; i < 5; i++) b.add('inbox', { subject: `New ${i}` }); for (let i = 0; i < 7; i++) b.add('inbox', { subject: `Old ${i}`, at: Date.now() - (200 + i) * 24 * HOUR }); });
  const count = async () => { const { unread, total } = (await x.store.counts()).ann.inbox; return { unread, total }; };
  assert.deepEqual(await count(), { unread: 12, total: 12 });
  await x.commit({ id: (await x.find('New 1')).id, patch: { unread: false } }, { id: (await x.find('New 2')).id, patch: { folder: 'archive' } });
  box.fault((r) => r.method === 'GET' && /mailFolders$/.test(r.path), { status: 500 }, 9); // before the folders are listed again
  await x.pass().catch(() => {});
  box.faults = []; await x.pass();
  assert.deepEqual(await count(), { unread: 10, total: 11 });
});

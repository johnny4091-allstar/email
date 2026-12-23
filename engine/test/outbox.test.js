// Sending: exactly once, whatever happens on the way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MailError, sleep } from '../src/util.js';
import { pace } from '../src/outbox.js';
import { WAIT } from '../src/mime/smtp.js';
import { smtp, setup, until } from './outbox-kit.test.js';

const idOf = (mail) => /^message-id: <([^>]+)>/im.exec(mail.text)[1];
/** One server and one engine for a test, both closed at the end. */
const story = (name, options, run) => test(name, { timeout: 30000 }, async (t) => {
  if (!run) { run = options; options = {}; }
  const box = await smtp(options.server), e = await setup({ box, ...options });
  t.after(async () => { await e.stop(); await box.close(); assert.ok(!e.logs.some((l) => /error/.test(l)) || options.errors, e.logs.join('\n')); assert.ok(!JSON.stringify([e.logs, e.events, e.notes]).includes('secret'), 'no password anywhere'); });
  await e.outbox.start();
  await run(e, box, t);
});
const bigFile = async (e, size) => { const [f] = await e.content.methods.attachData({ name: 'big.bin', type: 'application/octet-stream', bytes: randomBytes(size) }); return f; };

story('a message goes out once, Bcc people stay hidden, and it is filed in Sent', async (e, box) => {
  await e.commit({ kind: 'add', c: 'messages', item: { id: 'q1', account: 'a1', folder: 'inbox', thread: 't', from: { name: 'Bob', email: 'bob@aurora.test' }, to: [], subject: 'Question', date: 1, msgid: 'q1@other.test', references: ['q0@other.test'], html: '<p>?</p>' } });
  await e.write('m1', { subject: 'Re: Question', kind: 'reply', replyTo: 'q1', cc: [{ name: 'Çağla, "C"', email: 'c@other.test' }], bcc: [{ name: 'Hidden', email: 'hidden@other.test' }], importance: 'high' });
  await e.sent('m1');
  await sleep(200);
  assert.equal(box.mail.length, 1);
  const [mail] = box.mail, [copy] = e.server;
  assert.deepEqual(mail.to, ['bob@aurora.test', 'c@other.test', 'hidden@other.test']);
  assert.ok(!/hidden|bcc/i.test(mail.text), 'nobody can see who was in Bcc');
  assert.match(mail.text, /^In-Reply-To: <q1@other\.test>/m);
  assert.match(mail.text, /^References: <q0@other\.test>\s+<q1@other\.test>/m);
  assert.match(mail.text, /^Importance: High/m);
  assert.equal(e.server.length, 1);
  assert.equal(copy.folder, 'sent');
  assert.match(copy.text, /^Bcc: Hidden <hidden@other\.test>/m, 'the own copy knows them');
  assert.equal(copy.msgid, idOf(mail));
  assert.equal((await e.store.message('q1')).answered, true);
  assert.equal((await e.db.get("SELECT sent FROM people WHERE email = 'bob@aurora.test'")).sent, 1);
});
story('closing the app sends what still waits for Undo, once, and leaves scheduled mail alone', async (e, box) => {
  await e.write('m1', { sendAt: Date.now() + 10000 });
  await e.write('m2', { sendAt: Date.now() + 3600000 });
  await sleep(50);
  assert.equal(box.mail.length, 0);
  await e.outbox.stop();
  assert.deepEqual(box.mail.map((m) => /^Subject: (.*)/m.exec(m.text)[1].trim()), ['Subject m1']);
  assert.equal(await e.folder('m1'), 'sent');
  assert.equal(await e.folder('m2'), 'outbox');
});
story('undo before the time is up leaves a draft and sends nothing, and it can be sent later', async (e, box) => {
  await e.write('m1', { sendAt: Date.now() + 250 });
  await sleep(100);
  await e.set('m1', { folder: 'drafts', sendAt: null });
  await sleep(400);
  assert.equal(box.tries, 0);
  await e.set('m1', { folder: 'outbox', sendAt: Date.now() });
  await e.sent('m1');
  assert.equal(box.mail.length, 1);
  assert.deepEqual(e.server.map((x) => x.folder), ['sent'], 'the draft copy is replaced');
});
for (const drop of ['taken', 'refused']) story(`the line breaks after the text was handed over (${drop}): it is not sent again, the person is asked`, { server: { drop } }, async (e, box) => {
  await e.write('m1');
  const row = await e.status('m1', 'unsure');
  await sleep(400);
  assert.equal(box.tries, 1);
  assert.equal(row.json.folder, 'outbox');
  assert.match(row.json.sendStatus.text, /not certain/);
  assert.equal(e.notes.length, 1);
  assert.equal(e.state.passes, 1, 'Sent was looked at first');
  // The minute clock of the interface says "sent" by itself. That is no answer.
  await e.set('m1', { folder: 'sent', sendAt: null });
  assert.equal(await e.folder('m1'), 'outbox');
  box.drop = null;
  assert.deepEqual(await e.outbox.methods.resolveSend({ id: 'm1', answer: 'again' }), { state: 'waiting' });
  const sent = await e.sent('m1');
  assert.equal(idOf(box.mail.at(-1)), row.json.msgid, 'a repetition is recognised by its Message-ID');
  assert.equal(sent.json.sendStatus, null);
});
story('not certain: the person says it was sent, or changes it', { server: { drop: 'taken' } }, async (e, box) => {
  await e.write('m1'); await e.write('m2');
  const { json } = await e.status('m2', 'unsure');
  await e.status('m1', 'unsure');
  await e.outbox.methods.resolveSend({ id: 'm1', answer: 'sent' });
  await e.sent('m1');
  assert.equal(e.server.filter((x) => x.message === 'm1' && x.folder === 'sent').length, 1);
  box.drop = null;
  await e.outbox.methods.resolveSend({ id: 'm2', answer: 'edit' });
  assert.equal(await e.folder('m2'), 'drafts');
  await e.set('m2', { folder: 'outbox', sendAt: Date.now(), msgid: json.msgid, html: '<p>Changed</p>' });
  await e.sent('m2');
  assert.equal(box.mail.length, 3);
  assert.notEqual(idOf(box.mail[2]), json.msgid, 'a changed message is another message');
  await assert.rejects(e.outbox.methods.resolveSend({ id: 'm2', answer: 'again' }), MailError);
});
story('not certain, but it shows up in Sent: it was sent', { savesSent: true, server: { drop: 'taken' } }, async (e, box) => {
  pace.look = 2000;
  let looks = 0;
  e.state.find = async () => { if (++looks > 1) { const r = await e.row('m1'); await e.ctx.change([{ kind: 'set', c: 'messages', id: 'm1', patch: { folder: 'sent', sendAt: null }, srv: { folder: 'sent' } }], { from: 'server' }); assert.equal(r.json.msgid, idOf(box.mail[0])); } };
  await e.write('m1');
  await e.status('m1', 'checking');
  const row = await e.sent('m1');
  assert.equal(row.json.sendStatus, null);
  assert.equal(box.tries, 1);
  assert.equal(e.notes.length, 0, 'nobody had to be asked');
  assert.equal(e.server.length, 0, 'the provider files it itself');
});
story('not certain, and the copy in Sent came in as a message of its own: one message is left, with its place on the server', { savesSent: true, server: { drop: 'taken' } }, async (e, box) => {
  pace.look = 60000;
  await e.write('m1');
  const { json } = await e.status('m1', 'checking');
  await e.ctx.change([{ kind: 'add', c: 'messages', item: { ...json, id: 'twin', folder: 'sent', sendAt: null, sendStatus: null }, srv: { folder: 'sent', unread: false } }], { from: 'server' });
  await e.db.run(['INSERT INTO places (folder, uid, message) VALUES (7, 70, ?)', ['twin']]);
  const row = await e.sent('m1');
  assert.equal(row.srv.folder, 'sent');
  assert.deepEqual((await e.db.all('SELECT * FROM places')).map((p) => [p.uid, p.message]), [[70, 'm1']]);
  assert.equal(await e.row('twin'), undefined);
  assert.deepEqual([box.tries, e.server.length], [1, 0]);
});
story('the line breaks in the middle of the text: it certainly did not go out, so it is tried again', { server: { drop: 'middle' } }, async (e, box) => {
  await e.write('m1', { attachments: [await bigFile(e, 14e6)] });
  await until(() => box.tries >= 2, 'a second try', 15000);
  box.drop = null;
  await until(() => box.mail.length, 'the message', 15000);
  await e.sent('m1');
  assert.equal(box.mail.length, 1);
  assert.equal((await e.row('m1')).json.sendStatus, null);
});
test('the app died while sending, or right after the server had said yes', { timeout: 30000 }, async (t) => {
  const box = await smtp(), first = await setup({ box });
  await first.write('m1'); await first.write('m2'); await first.write('m3');
  await first.db.run(['UPDATE messages SET sending = ? WHERE id = ?', [`sending:earlier:${Date.now() - 20}`, 'm1']], ["UPDATE messages SET sending = 'sent' WHERE id = 'm2'"], ["UPDATE messages SET sending = ? WHERE id = 'm3'", [`sending:earlier:${Date.now() - 20}`]]);
  await first.stop();
  const e = await setup({ box, dir: first.dir });
  e.state.find = () => e.ctx.change([{ kind: 'set', c: 'messages', id: 'm3', patch: { folder: 'sent' }, srv: { folder: 'sent' } }], { from: 'server' });
  t.after(async () => { await e.stop(); await box.close(); });
  await e.outbox.start();
  await e.sent('m2'); await e.sent('m3');
  await e.status('m1', 'unsure');
  await sleep(200);
  assert.equal(box.tries, 0, 'nothing is sent again by itself');
  assert.deepEqual(e.server.map((x) => x.message), ['m2'], 'only the filing was left to do');
});
test('two runs of the app at the same time send a message once', { timeout: 30000 }, async (t) => {
  const box = await smtp(), a = await setup({ box }), b = await setup({ box, dir: a.dir });
  t.after(async () => { await a.stop(); await b.stop(); await box.close(); });
  for (let i = 0; i < 6; i++) await a.write(`m${i}`);
  await Promise.all([a, b].map((x) => x.store.account('a1').then((acc) => x.outbox.syncAccount(acc, { reason: 'background' }))));
  for (let i = 0; i < 6; i++) await a.sent(`m${i}`);
  assert.deepEqual(box.mail.map((m) => /Subject: (.*)/.exec(m.text)[1].trim()).sort(), [0, 1, 2, 3, 4, 5].map((i) => `Subject m${i}`));
});

story('a passing refusal is tried again, and says so', async (e, box) => {
  let n = 0;
  box.data = () => (++n < 4 ? [451, 'Greylisted, try later'] : null);
  await e.write('m1');
  const { json } = await e.status('m1', 'waiting');
  assert.match(json.sendStatus.text, /could not take the message at the moment.*tried again/);
  assert.ok(!/reylist/.test(JSON.stringify(e.events)), 'no server text');
  await e.sent('m1');
  assert.equal(box.tries, 4);
  assert.equal(box.mail.length, 1);
  assert.equal(e.toasts().length, 1, 'said once, not every time');
});
story('a refusal for good: back in Drafts with the reason', async (e, box) => {
  box.data = () => [554, '5.7.1 Message rejected as spam'];
  await e.write('m1');
  const { json, sending } = await e.status('m1', 'failed');
  assert.equal(json.folder, 'drafts');
  assert.equal(json.sendAt, null);
  assert.match(json.sendStatus.text, /refused this message/);
  assert.ok(sending === 'draft' || sending === null);
  assert.equal(e.notes.length, 1);
  await sleep(200);
  assert.equal(box.tries, 1);
  box.data = null;
  await e.set('m1', { folder: 'outbox', sendAt: Date.now() });
  assert.equal((await e.row('m1')).json.sendStatus, null);
  await e.sent('m1');
});
story('addresses that do not exist: the others get the message, and it says who did not', async (e, box) => {
  box.rcpt = (a) => (/^(nobody|full)@/.test(a) ? [550, a.startsWith('full') ? '5.2.2 Mailbox full' : '5.1.1 User unknown'] : null);
  await e.write('m1', { to: [{ name: '', email: 'bob@aurora.test' }, { name: '', email: 'nobody@aurora.test' }, { name: '', email: 'full@aurora.test' }] });
  const { json } = await e.sent('m1');
  assert.equal(json.sendStatus.state, 'partial');
  assert.match(json.sendStatus.text, /nobody@aurora\.test: this address does not exist.*full@aurora\.test: the mailbox is full/);
  assert.deepEqual(json.sendStatus.refused.map((r) => r.address), ['nobody@aurora.test', 'full@aurora.test']);
  assert.deepEqual(box.mail.map((m) => m.to), [['bob@aurora.test']]);
  await e.write('m2', { to: [{ name: '', email: 'nobody@aurora.test' }] });
  const failed = await e.status('m2', 'failed');
  assert.equal(failed.json.folder, 'drafts');
  assert.match(failed.json.sendStatus.text, /nobody@aurora\.test.*Correct the address/);
});
story('an address that is only busy gets the same message later, the others not again', async (e, box) => {
  let n = 0;
  box.rcpt = (a) => (a.startsWith('slow') && ++n < 3 ? [450, 'Try later'] : null);
  await e.write('m1', { to: [{ name: '', email: 'bob@aurora.test' }, { name: '', email: 'slow@aurora.test' }] });
  await e.sent('m1');
  await until(() => box.mail.length === 2, 'the second delivery');
  assert.deepEqual(box.mail.map((m) => m.to), [['bob@aurora.test'], ['slow@aurora.test']]);
  assert.equal(box.mail[0].text, box.mail[1].text);
  await until(async () => !(await e.db.get("SELECT 1 FROM meta WHERE k LIKE 'raw:%'")), 'the queue to be empty');
  assert.equal(e.server.length, 1, 'filed once');
});
story('too large: the limit is named and nothing is lost', { server: { size: 300000 } }, async (e, box) => {
  const file = await bigFile(e, 1.5e6);
  await e.write('m1', { attachments: [file] });
  const { json } = await e.status('m1', 'failed');
  assert.match(json.sendStatus.text, /too large to send: it has 2(\.\d)? MB, and 127\.0\.0\.1 takes no more than/);
  assert.equal(json.attachments[0].id, file.id);
  assert.equal(box.tries, 0);
});
story('the server does not allow the sender', async (e, box) => {
  box.from = () => [553, '5.7.1 Sender address rejected: not owned by user'];
  await e.write('m1');
  assert.match((await e.status('m1', 'failed')).json.sendStatus.text, /does not let you send from alice@aurora\.test/);
});
story('the sending limit of the provider is waited for', async (e, box) => {
  let n = 0;
  box.data = () => (++n < 2 ? [550, '5.4.5 Daily user sending limit exceeded'] : null);
  await e.write('m1');
  assert.match((await e.status('m1', 'waiting')).json.sendStatus.text, /only a certain number of messages/);
  await e.sent('m1');
});
story('a renewed login is used at once, a wrong one is reported and not tried again and again', async (e, box) => {
  box.auth = (a) => (a.password === 'new-pass' ? null : 'wrong');
  e.state.renew = { user: 'alice', pass: 'new-pass' };
  await e.write('m1');
  await e.sent('m1');
  let asked = 0;
  box.auth = () => { asked++; return 'wrong'; };
  pace.refused = [5000];
  await e.write('m2'); await e.write('m3');
  const { json } = await e.status('m2', 'waiting');
  await e.status('m3', 'waiting');
  assert.match(json.sendStatus.text, /did not accept the user name or password.*as soon as that is done/);
  await sleep(300);
  assert.equal(asked, 1, 'once for all of them');
  assert.equal(e.events.find(([k]) => k === 'fail')[1].code, 'auth');
  box.auth = null;
  await e.outbox.syncAccount(await e.store.account('a1'), { reason: 'asked' });
  await e.sent('m2'); await e.sent('m3');
});
story('without a connection it waits, and goes when the connection is back', async (e, box) => {
  e.state.online = false;
  await e.write('m1');
  assert.match((await e.status('m1', 'waiting')).json.sendStatus.text, /Waiting for a connection/);
  e.state.online = true;
  await e.host.fire('online');
  await e.sent('m1');
  assert.equal(box.mail.length, 1);
});
story('the server cannot be reached: it is tried again by itself', async (e, box) => {
  const { smtp: good } = (await e.store.account('a1')).private;
  await e.store.setPrivate('a1', { smtp: { ...good, port: 1 } });
  await e.write('m1');
  assert.match((await e.status('m1', 'waiting')).json.sendStatus.text, /does not accept connections/);
  await e.store.setPrivate('a1', { smtp: { ...good, security: 'none' } });
  await sleep(300);
  assert.equal(box.tries, 0, 'never without protection');
  await e.store.setPrivate('a1', { smtp: { ...good, ca: undefined } });
  await sleep(300);
  assert.equal(box.tries, 0, 'never to a server with an unknown certificate');
  await e.store.setPrivate('a1', { smtp: good });
  await e.sent('m1');
});
story('mail that was planned for a time when the app was closed goes out late, and says so', async (e, box) => {
  await e.write('m1', { folder: 'scheduled', sendAt: Date.now() - 3600000 });
  await e.write('m2', { folder: 'scheduled', sendAt: Date.now() + 300 });
  await e.sent('m1');
  assert.match(e.toasts()[0], /“Subject m1” was planned for .* sent now/);
  assert.equal(await e.folder('m2'), 'scheduled');
  await e.sent('m2');
  assert.equal(e.toasts().length, 1);
  assert.equal(box.mail.length, 2);
});

// --- the person does something while it is going out -------------------------------------------------------------------
const held = (box) => { let go; box.hold = new Promise((r) => { go = r; }); return () => { box.hold = null; go(); }; };
/** The server asks for the text a moment before the app decides to give it. */
const going = (e, id) => until(async () => (await e.row(id)).sending, 'the text');
story('undo comes too late', async (e, box) => {
  const go = held(box);
  await e.write('m1');
  await going(e, 'm1');
  await e.set('m1', { folder: 'drafts', sendAt: null });
  assert.equal(await e.folder('m1'), 'outbox');
  assert.match(e.toasts().join(), /already on its way/);
  go();
  await e.sent('m1');
  assert.equal(box.mail.length, 1);
  assert.equal((await e.db.all('SELECT id FROM messages')).length, 1);
});
story('undo comes too late, but the server refuses the message: the wish is granted', async (e, box) => {
  const go = held(box);
  box.data = () => [451, 'later'];
  await e.write('m1');
  await going(e, 'm1');
  await e.set('m1', { folder: 'drafts', sendAt: null, html: '<p>Better</p>', subject: 'Better' });
  go();
  await until(async () => (await e.folder('m1')) === 'drafts', 'the draft');
  await sleep(300);
  assert.equal(box.tries, 1);
  assert.match((await e.store.body('m1')).html, /Better/);
});
story('changes to a message that is going out become a draft of their own', async (e, box) => {
  const go = held(box);
  await e.write('m1');
  await going(e, 'm1');
  await e.set('m1', { folder: 'drafts', sendAt: null, subject: 'New idea', html: '<p>New idea</p>' });
  go();
  const { json } = await e.sent('m1');
  assert.equal(json.subject, 'Subject m1');
  assert.match((await e.store.body('m1')).html, /Hello from m1/, 'Sent shows what was sent');
  const draft = await until(async () => (await e.db.all("SELECT id, json FROM messages WHERE folder = 'drafts'")).map((r) => JSON.parse(r.json))[0], 'the new draft');
  assert.equal(draft.subject, 'New idea');
  assert.notEqual(draft.msgid, json.msgid);
  await sleep(200);
  assert.equal(box.mail.length, 1);
});
story('a window that was still open writes into a message that has gone out', async (e, box) => {
  await e.write('m1');
  await e.sent('m1');
  await e.set('m1', { folder: 'drafts', sendAt: null });
  assert.equal(await e.folder('m1'), 'sent', 'undo after sending changes nothing');
  await e.set('m1', { folder: 'drafts', subject: 'One', html: '<p>One</p>' });
  await e.set('m1', { folder: 'drafts', subject: 'Two', html: '<p>Two</p>' });
  assert.equal(await e.folder('m1'), 'sent');
  assert.match((await e.store.body('m1')).html, /Hello from m1/);
  const others = (await e.db.all("SELECT json FROM messages WHERE id != 'm1'")).map((r) => JSON.parse(r.json));
  assert.deepEqual(others.map((m) => [m.folder, m.subject]), [['drafts', 'Two']], 'one new draft, kept up to date');
  await e.set('m1', { folder: 'outbox', sendAt: Date.now(), subject: 'Three', html: '<p>Three</p>' });
  await e.sent(others[0].id);
  assert.equal(await e.folder('m1'), 'sent');
  assert.deepEqual(box.mail.map((m) => /Subject: (.*)/.exec(m.text)[1].trim()), ['Subject m1', 'Three']);
});
story('deleted while it was going out: it is in Sent, because it went out', async (e, box) => {
  const go = held(box);
  await e.write('m1');
  await going(e, 'm1');
  await e.commit({ kind: 'remove', c: 'messages', id: 'm1' });
  go();
  await e.sent('m1');
  assert.match((await e.store.body('m1')).html, /Hello/);
  assert.equal(e.server.length, 1);
});
story('deleted in time: nothing goes out', async (e, box) => {
  await e.write('m1', { sendAt: Date.now() + 150 });
  await e.commit({ kind: 'remove', c: 'messages', id: 'm1' });
  await sleep(400);
  assert.equal(box.tries, 0);
  assert.equal(await e.row('m1'), undefined);
});
story('the interface thinks a message is sent: only the server can say so', async (e, box) => {
  box.data = () => [451, 'later'];
  await e.write('m1');
  await e.status('m1', 'waiting');
  await e.set('m1', { folder: 'sent', sendAt: null, date: Date.now() });
  assert.equal(await e.folder('m1'), 'outbox');
  box.data = null;
  await e.sent('m1');
  assert.equal(box.mail.length, 1);
});
story('a waiting message that something else removes is put back', { errors: true }, async (e, box) => {
  await e.write('m1', { folder: 'scheduled', sendAt: Date.now() + 500, attachments: [await bigFile(e, 2000)] });
  await sleep(120);
  await e.ctx.change([{ kind: 'remove', c: 'messages', id: 'm1' }], { from: 'server' });
  await e.sent('m1');
  assert.equal(box.mail.length, 1);
  assert.match(box.mail[0].text, /big\.bin/);
});

// --- filing ---------------------------------------------------------------------------------------------------------------
story('filing in Sent is tried until it works, without sending again', async (e, box) => {
  let n = 0;
  e.state.append = () => { if (++n < 3) throw new MailError('offline', 'No connection.'); };
  await e.write('m1');
  await until(async () => (await e.folder('m1')) === 'sent', 'the message to move');
  await e.sent('m1');
  assert.equal(n, 3);
  assert.equal(box.mail.length, 1);
  assert.equal(e.server.length, 1);
  assert.equal(e.server[0].msgid, idOf(box.mail[0]));
});
story('the mailbox is full: the message was sent all the same, and that is what it says', async (e) => {
  e.state.append = () => { throw new MailError('quota', 'The mailbox is full.'); };
  await e.write('m1');
  const { json } = await e.sent('m1');
  assert.equal(json.sendStatus.state, 'unfiled');
  assert.match(json.sendStatus.text, /was sent.*mailbox is full.*stays on this device/);
});
story('a file that is gone: the message goes back to Drafts and names it', async (e, box) => {
  await e.write('m1', { attachments: [{ id: 'a-lost', name: 'plan.pdf', type: 'application/pdf', size: 5 }] });
  assert.match((await e.status('m1', 'failed')).json.sendStatus.text, /“plan\.pdf” is no longer available/);
  assert.equal(box.tries, 0);
});
story('no recipient, or one that cannot be right', async (e, box) => {
  await e.write('m1', { to: [] });
  await e.write('m2', { to: [{ name: '', email: 'bob@aurora.test\r\nRCPT TO:<eve@x.test>' }] });
  assert.match((await e.status('m1', 'failed')).json.sendStatus.text, /no recipient/);
  assert.match((await e.status('m2', 'failed')).json.sendStatus.text, /not a complete email address/);
  assert.equal(box.tries, 0);
});

// --- other ways -----------------------------------------------------------------------------------------------------------
story('an account whose service sends by itself', { savesSent: true }, async (e, box) => {
  const calls = [];
  let answer = { state: 'sent' };
  e.state.sender = async (account, m) => { calls.push(m); if (answer instanceof Error) throw answer; return answer; };
  await e.write('m1');
  await e.sent('m1');
  assert.deepEqual(calls[0].envelope.to, ['bob@aurora.test']);
  answer = { state: 'unknown' };
  await e.write('m2');
  await e.status('m2', 'unsure');
  answer = { state: 'failed', error: new MailError('invalid', 'Microsoft did not accept one of the addresses.') };
  await e.write('m3');
  assert.match((await e.status('m3', 'failed')).json.sendStatus.text, /one of the addresses/);
  answer = { state: 'failed', error: new MailError('quota', 'The limit is reached.') };
  await e.write('m4');
  await e.status('m4', 'waiting');
  answer = new TypeError('surprise'); // nobody knows how far it came
  await e.write('m5');
  await e.status('m5', 'unsure');
  await sleep(150);
  assert.equal(calls.filter((c) => c.messageId === calls[1].messageId).length, 1);
  assert.equal(box.tries, 0);
});
story('send() reports what became of it', async (e, box) => {
  await e.write('m1', { folder: 'drafts', sendAt: null });
  assert.deepEqual(await e.outbox.send('m1'), { state: 'sent', status: null });
  box.data = () => [554, 'no'];
  await e.write('m2', { sendAt: Date.now() + 60000 });
  await assert.rejects(e.outbox.send('m2'), (x) => x instanceof MailError && x.code === 'refused');
  assert.equal(await e.folder('m2'), 'drafts');
  await assert.rejects(e.outbox.send('m9'), MailError);
});
test('a server that stops answering does not hold the message for ever', { timeout: 30000 }, async (t) => {
  const box = await smtp(), e = await setup({ box }), before = { ...WAIT };
  Object.assign(WAIT, { quiet: 300, answer: 400 });
  t.after(async () => { Object.assign(WAIT, before); go(); await e.stop(); await box.close(); });
  const go = held(box);
  await e.outbox.start();
  await e.write('m1');
  await e.status('m1', 'unsure');
  assert.equal(box.tries, 1);
});
test('closing the app while a message goes out lets it finish', { timeout: 30000 }, async () => {
  const box = await smtp(), e = await setup({ box }), go = held(box);
  await e.outbox.start();
  await e.write('m1');
  await going(e, 'm1');
  const closing = e.stop();
  setTimeout(go, 100);
  await closing;
  assert.equal(await e.folder('m1'), 'sent');
  await box.close();
});
test('the phone is asked to wake the app for what waits, and then it goes out without the app being opened', { timeout: 20000 }, async (t) => {
  const box = await smtp(), a = await setup({ box }), at = Date.now() + 700, wake = async (e) => (await e.db.meta('wake'))?.outbox ?? null;
  await a.write('m1', { folder: 'scheduled', sendAt: at }); await a.write('m2', { folder: 'scheduled', sendAt: at + 7200000 });
  await until(async () => (await wake(a)) === at, 'the alarm');
  await a.set('m1', { sendAt: at + 100 });
  await until(async () => (await wake(a)) === at + 100, 'the later alarm');
  await a.stop(); a.host.db.close();
  const b = await setup({ box, dir: a.dir }); // nobody calls start() here
  t.after(async () => { await b.stop(); await box.close(); });
  assert.equal(box.tries, 0);
  await b.sent('m1');
  await until(async () => (await wake(b)) === at + 7200000, 'the alarm for the next one');
  assert.equal(box.mail.length, 1);
  assert.equal(b.server.length, 1, 'and it is filed');
  await b.commit({ kind: 'remove', c: 'messages', id: 'm2' });
  await until(async () => (await wake(b)) === null, 'no alarm');
});

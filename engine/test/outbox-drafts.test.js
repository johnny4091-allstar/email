// Drafts on the server, and complete messages that other parts send.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MailError, sleep } from '../src/util.js';
import { utf8 } from '../src/mime/bytes.js';
import { smtp, setup, until } from './outbox-kit.test.js';

const story = (name, options, run) => test(name, { timeout: 20000 }, async (t) => {
  if (!run) { run = options; options = {}; }
  const box = await smtp(options.server), e = await setup({ box, ...options });
  t.after(async () => { await e.stop(); await box.close(); assert.ok(!e.logs.some((l) => /error/.test(l)), e.logs.join('\n')); });
  await e.outbox.start();
  await run(e, box, t);
});
const draft = (e, id, more = {}) => e.write(id, { folder: 'drafts', sendAt: null, ...more });
const saved = (e, id) => until(async () => (await e.row(id))?.sending === null && e.server.find((x) => x.message === id && x.folder === 'drafts'), `${id} to be saved (${e.logs})`);

story('a draft goes to the server after a quiet moment, and there is one copy of it', async (e) => {
  let uploads = 0;
  e.state.append = () => { uploads++; };
  await draft(e, 'd1', { bcc: [{ name: '', email: 'hidden@other.test' }], html: '<p>One</p>' });
  for (const w of ['One two', 'One two three']) { await sleep(20); await e.set('d1', { html: `<p>${w}</p>` }); }
  const first = await saved(e, 'd1');
  assert.equal(uploads, 1, 'not after every word');
  assert.match(first.text, /One two three/);
  assert.match(first.text, /^Bcc: hidden@other\.test/m);
  assert.deepEqual(first.flags, ['\\Draft', '\\Seen']);
  assert.ok(!(await e.row('d1')).dirty);
  await e.set('d1', { html: '<p>Four</p>' });
  await until(() => uploads === 2, 'the second version');
  const second = await saved(e, 'd1');
  assert.notEqual(second.msgid, first.msgid, 'each version can be told apart');
  assert.equal((await e.row('d1')).json.msgid, second.msgid);
  assert.equal(e.server.length, 1);
  // The interface saves the draft as it had it when it was opened, with an old Message-ID and nothing changed.
  await e.set('d1', { html: '<p>Four</p>', msgid: first.msgid });
  await sleep(250);
  assert.equal((await e.row('d1')).json.msgid, second.msgid);
  assert.equal((await e.row('d1')).sending, null);
  assert.equal(uploads, 2, 'nothing changed, so nothing was sent');
});
story('somebody who does not stop typing is saved all the same', async (e) => {
  let uploads = 0; const from = Date.now();
  e.state.append = () => { uploads++; };
  await draft(e, 'd1');
  for (let i = 0; i < 30; i++) { await e.set('d1', { html: `<p>${i}</p>` }); await sleep(25); }
  assert.ok(uploads >= 1 && uploads <= 1 + Math.ceil((Date.now() - from) / 250), String(uploads)); // a busy computer takes longer for the thirty changes
});
story('what is written while a version is on its way is not forgotten', async (e) => {
  let go, uploads = 0;
  e.state.append = () => (++uploads === 1 ? new Promise((r) => { go = r; }) : null);
  await draft(e, 'd1', { html: '<p>Old</p>' });
  await until(() => go, 'the upload');
  await e.set('d1', { html: '<p>New</p>' });
  go();
  await until(() => uploads === 2, 'the newer version');
  assert.match((await saved(e, 'd1')).text, /New/);
  assert.match((await e.store.body('d1')).html, /New/);
});
story('sending while the draft is being saved', async (e, box) => {
  let go;
  e.state.append = (folder) => (folder === 'drafts' ? new Promise((r) => { go = r; }) : null);
  await draft(e, 'd1');
  await until(() => go, 'the upload');
  await e.set('d1', { folder: 'outbox', sendAt: Date.now() });
  await sleep(100);
  assert.equal(box.tries, 0, 'one after the other');
  go();
  await e.sent('d1');
  assert.equal(box.mail.length, 1);
  assert.deepEqual(e.server.map((x) => x.folder), ['sent']);
});
story('a draft that is discarded, empty, or refused by the server', async (e) => {
  let uploads = 0;
  e.state.append = () => { uploads++; };
  await draft(e, 'd1');
  await e.commit({ kind: 'remove', c: 'messages', id: 'd1' });
  await draft(e, 'd2', { to: [], subject: '', html: '<p><br></p>' });
  await sleep(250);
  assert.equal(uploads, 0);
  e.state.append = () => { uploads++; throw new MailError('quota', 'The mailbox is full.'); };
  await draft(e, 'd3');
  await until(() => e.toasts().length, 'a word about it');
  await sleep(300);
  assert.match(e.toasts()[0], /safe on this device.*mailbox is full/);
  assert.equal(uploads, 1, 'not again and again');
  e.state.append = null;
  await e.set('d3', { html: '<p>Shorter</p>' });
  await saved(e, 'd3');
});
test('drafts written without a connection are saved after a restart', { timeout: 20000 }, async (t) => {
  const box = await smtp(), a = await setup({ box, now: { online: false } });
  await a.outbox.start();
  await draft(a, 'd1');
  await a.stop();
  const b = await setup({ box, dir: a.dir });
  t.after(async () => { await b.stop(); await box.close(); });
  await b.outbox.syncAccount(await b.store.account('a1'), { reason: 'background' }); // a run without the interface
  await saved(b, 'd1');
});
story('a draft from another device opens with its files, and its text is not written over', async (e) => {
  const [file] = await e.content.methods.attachData({ name: 'plan.pdf', type: 'application/pdf', bytes: Buffer.from('%PDF-1.4 plan') });
  await draft(e, 'd1', { html: '<p>From the other device</p>', attachments: [file], readReceipt: true });
  const { raw, msgid } = await saved(e, 'd1');
  await e.commit({ kind: 'remove', c: 'messages', id: 'd1' });
  // As the sync stores it on the other device.
  await e.ctx.change([{ kind: 'add', c: 'messages', item: { id: 'x1', account: 'a1', folder: 'drafts', thread: 't', from: { name: 'Alice', email: 'alice@aurora.test' }, to: [{ name: 'Bob', email: 'bob@aurora.test' }], cc: [], bcc: [], subject: 'Subject d1', date: 5, msgid, attachments: [] }, srv: { folder: 'drafts', size: raw.length } }], { from: 'server' });
  e.server.push({ folder: 'drafts', raw, message: 'x1', msgid, uid: 1 });
  const body = await e.content.methods.body({ id: 'x1' });
  assert.match(body.html, /From the other device/);
  const { json } = await e.row('x1');
  assert.deepEqual(json.attachments.map((a) => [a.name, a.type]), [['plan.pdf', 'application/pdf']]);
  assert.equal(json.readReceipt, true);
  assert.equal(Buffer.from((await e.content.methods.fileData({ message: 'x1', attachment: json.attachments[0].id })).data, 'base64').toString(), '%PDF-1.4 plan');
  await e.set('x1', { html: '<p>Going on here</p>' });
  await until(() => /Going on here/.test(e.server.at(-1).text || ''), 'the new version');
  assert.match(e.server.at(-1).text, /plan\.pdf/, 'with its file');
  assert.match((await e.content.methods.body({ id: 'x1' })).html, /Going on here/);
});
story('a forwarded file travels along, also when the original is deleted meanwhile', async (e, box) => {
  const bytes = randomBytes(5000), raw = utf8(`From: Bob <bob@aurora.test>\r\nTo: alice@aurora.test\r\nSubject: Photo\r\nMessage-ID: <o1@aurora.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nHere\r\n--b\r\nContent-Type: image/x-raw; name="photo.raw"\r\nContent-Disposition: attachment; filename="photo.raw"\r\nContent-Transfer-Encoding: base64\r\n\r\n${bytes.toString('base64')}\r\n--b--\r\n`);
  e.server.push({ folder: 'inbox', raw, message: 'o1', msgid: 'o1@aurora.test', uid: 2 });
  await e.ctx.change([{ kind: 'add', c: 'messages', item: { id: 'o1', account: 'a1', folder: 'inbox', thread: 't', from: { name: 'Bob', email: 'bob@aurora.test' }, to: [], subject: 'Photo', date: 5, msgid: 'o1@aurora.test', attachments: [] }, srv: { folder: 'inbox' } }], { from: 'server' });
  const { attachments } = await e.content.methods.body({ id: 'o1' });
  await e.content.files.drop((await e.content.files.row('o1', attachments[0].id)).file); // only on the server now
  await e.write('f1', { kind: 'forward', replyTo: 'o1', subject: 'Fwd: Photo', attachments, sendAt: Date.now() + 400 });
  await until(async () => (await e.content.files.row('f1', attachments[0].id))?.file, 'the file');
  await e.ctx.change([{ kind: 'remove', c: 'messages', id: 'o1' }], { from: 'server' });
  await e.sent('f1');
  assert.ok(box.mail[0].text.replace(/\s/g, '').includes(bytes.toString('base64')));
  assert.ok(!/^In-Reply-To/m.test(box.mail[0].text));
});

// --- complete messages from other parts ------------------------------------------------------------------------------------
const letter = (more = '') => utf8(`From: alice@aurora.test\r\nTo: bob@aurora.test\r\n${more}Subject: Accepted: Lunch\r\nContent-Type: text/calendar; method=REPLY\r\n\r\nBEGIN:VCALENDAR\r\n.\r\nEND:VCALENDAR\r\n`);
const give = async (e, raw = letter(), more = {}) => e.outbox.sendRaw(await e.store.account('a1'), { envelope: { from: 'alice@aurora.test', to: ['bob@aurora.test'] }, raw, ...more });
const queue = (e) => e.db.all("SELECT v FROM meta WHERE k LIKE 'raw:%'");
story('sendRaw: sent once, completed, and without Bcc', async (e, box) => {
  assert.deepEqual(await give(e, letter('Bcc: secret@other.test,\r\n more@other.test\r\n')), { state: 'sent' });
  assert.equal(box.mail.length, 1);
  assert.match(box.mail[0].text, /^Message-ID: <[^>]+@aurora\.test>\r\nDate: /);
  assert.ok(!/^bcc:|secret|more@/im.test(box.mail[0].text));
  assert.match(box.mail[0].text, /END:VCALENDAR/);
  assert.equal((await queue(e)).length, 0);
  assert.equal((await e.db.get('SELECT COUNT(*) AS n FROM cache')).n, 0, 'no file is left');
  await assert.rejects(give(e, letter(), { envelope: { from: 'alice@aurora.test', to: ['not an address'] } }), MailError);
  await assert.rejects(give(e, new Uint8Array()), MailError);
});
story('sendRaw: waits for the connection, and gives up only for good reasons', async (e, box) => {
  e.state.online = false;
  assert.deepEqual(await give(e), { state: 'queued' });
  await sleep(100);
  assert.equal(box.tries, 0);
  e.state.online = true;
  await until(() => box.mail.length === 1, 'the answer');
  let n = 0;
  box.data = () => (++n < 3 ? [451, 'later'] : null);
  assert.equal((await give(e)).state, 'queued');
  await until(() => box.mail.length === 2, 'the second one');
  box.data = null;
  box.rcpt = () => [550, '5.1.1 unknown'];
  await assert.rejects(give(e), (x) => x instanceof MailError && !x.retry && /bob@aurora\.test/.test(x.message));
  await until(async () => !(await queue(e)).length, 'an empty queue');
});
story('sendRaw: when it is not certain, it is not sent again', { server: { drop: 'taken' } }, async (e, box) => {
  assert.equal((await give(e, letter(), { about: 'Your answer to the invitation' })).state, 'unsure');
  await sleep(200);
  assert.equal(box.tries, 1);
  assert.match(e.toasts()[0], /not certain whether Your answer to the invitation reached bob@aurora\.test/);
  assert.equal((await give(e, letter(), { quiet: true })).state, 'unsure');
  assert.equal(e.toasts().length, 1);
  assert.equal((await queue(e)).length, 0);
});
test('sendRaw: survives a restart, and a crash in the middle does not send twice', { timeout: 20000 }, async (t) => {
  const box = await smtp(), a = await setup({ box, now: { online: false } });
  await give(a); await give(a, letter(), { about: 'Your answer' });
  const [one] = (await queue(a)).map((r) => JSON.parse(r.v)).filter((j) => j.about);
  await a.db.setMeta(`raw:${one.id}`, { ...one, state: `sending:earlier:${Date.now()}` });
  await a.stop();
  const b = await setup({ box, dir: a.dir });
  t.after(async () => { await b.stop(); await box.close(); });
  await b.outbox.start();
  await until(async () => !(await queue(b)).length, 'an empty queue');
  assert.equal(box.mail.length, 1);
  assert.match(b.toasts().join(), /not certain whether Your answer/);
});
story('an account that is removed takes its waiting messages along', async (e, box) => {
  e.state.online = false;
  await give(e);
  const a = await e.store.account('a1');
  await e.write('m1');
  await e.outbox.removeAccount(a); await e.content.removeAccount(a);
  await e.db.run("DELETE FROM messages WHERE account = 'a1'", "DELETE FROM accounts WHERE id = 'a1'");
  e.state.online = true;
  await sleep(250);
  assert.equal(box.tries, 0);
  assert.equal((await e.db.all('SELECT id FROM messages')).length, 0);
  assert.equal((await queue(e)).length, 0);
});

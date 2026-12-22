// Mail between the app and a real IMAP server (Dovecot), with a second mail program working on the same mailbox.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tuning } from '../src/sync/line.js';
import { DAY, app, closeAll, differences, letter, newUser, other, proxy, serverPort, skip, sleep, startServer, stopServer, store, until } from './sync-kit.js';

tuning.young = 0;
before(async () => { if (!skip) await startServer('syncmain'); });
after(stopServer);
const cases = [], it = (name, fn) => cases.push([name, { skip, timeout: 60000 }, async (t) => {
  const open = [];
  const own = (x) => { open.push(x); return x; };
  try { await fn({ t, own }); } finally { await closeAll(open); }
}]);
const many = (n, make = () => ({}), start = 0) => Array.from({ length: n }, (_, i) => { const date = Date.now() - (i + 1) * 3600e3, o = make(i); return { raw: letter({ subject: `${o.name || 'Note'} ${start + i}`, date, ...o }), date, flags: o.flags || '' }; });
const agree = async (x, c) => { for (let i = 0; ; i++) { await x.pass(); await x.idle(); const d = await differences(x, c); if (!d.length || i > 5) { assert.deepEqual(d, []); break; } await sleep(200); } assert.deepEqual(await x.check(), { dup: 0, orphans: 0, lost: 0 }); assert.deepEqual(x.errors(), []); };

it('the first reading: newest inbox mail first, every folder, nothing counts as new', async ({ own }) => {
  const u = newUser(), sorted = [], arrived = [];
  store(u, 'INBOX', many(450, (i) => ({ flags: i % 3 ? 'S' : '' })));
  store(u, 'Projects/Alpha/Deep', many(12, () => ({ name: 'Deep' })));
  store(u, 'INBOX', [{ raw: letter({ subject: 'Ancient' }), date: Date.now() - 400 * DAY }]);
  const x = own(await app(u, { arrivals: { sort: (_, list) => { sorted.push(...list); return list; }, arrived: (_, list) => { arrived.push(...list); } } }));
  await x.idle();
  const inbox = await x.all('inbox');
  assert.equal(inbox.length, 450);
  const adds = x.events.filter(([n]) => n === 'patch').flatMap(([, d]) => d.ops).filter((o) => o.kind === 'add' && o.c === 'messages');
  assert.deepEqual(adds.slice(0, 50).map((o) => o.item.subject).sort(), inbox.slice(0, 50).map((m) => m.subject).sort(), 'the newest fifty are handed over first');
  assert.equal(sorted.length + arrived.length, 0, 'old mail runs no rules and rings no bell');
  const { folders } = await x.ctx.store.account(x.id), deep = folders.find((f) => f.name === 'Deep'), alpha = folders.find((f) => f.id === deep.parent);
  assert.equal(alpha.name, 'Alpha'); assert.equal(folders.find((f) => f.id === alpha.parent).name, 'Projects');
  assert.equal((await x.all(deep.id)).length, 12);
  const counts = await x.ctx.store.counts();
  const { unread, total } = counts[u].inbox; assert.deepEqual({ unread, total }, { unread: 151, total: 451 }, 'the old message is counted although it is not here');
  assert.ok(x.events.some(([n, d]) => n === 'status' && d.progress > 0 && d.progress < 1));
  assert.deepEqual(x.errors(), []);
  const more = await x.call('older', { account: u, folder: 'inbox', before: inbox.at(-1).date });
  assert.equal(more.more, false);
  assert.ok(await x.find('Ancient'));
  assert.equal((await x.ctx.store.counts())[u].inbox.total, 451);
});

it('new mail arrives at once, goes through the rules, and a rule can file it', async ({ own }) => {
  const u = newUser(), arrived = [];
  store(u, 'INBOX', many(3));
  const x = own(await app(u, { arrivals: { sort: (_, list) => list.map((m) => (m.subject.startsWith('Spam') ? { ...m, folder: 'junk', unread: false } : { ...m, bucket: 'other' })), arrived: (_, list) => { arrived.push(...list.map((m) => m.subject)); } } }));
  await x.idle();
  const c = own(await other(u));
  await until(() => [...x.events].length && x.sync, 'the app');
  await sleep(300); // the listening connection
  const t = Date.now();
  await c.append('INBOX', letter({ subject: 'Hello' }), []);
  const m = await until(() => x.find('Hello'), 'the new message');
  assert.ok(Date.now() - t < 3000, `it took ${Date.now() - t} ms`);
  assert.equal(m.bucket, 'other'); assert.equal(m.unread, true); assert.equal(m.preview, 'Body of Hello');
  await c.append('INBOX', letter({ subject: 'Spam 1' }), []);
  await until(async () => (await c.subjects('Junk')).includes('Spam 1'), 'the rule to reach the server');
  assert.deepEqual(await c.subjects('INBOX'), ['Hello', 'Note 0', 'Note 1', 'Note 2']);
  assert.deepEqual(arrived.sort(), ['Hello', 'Spam 1']);
  await agree(x, c);
});

it('flags and moves go both ways, and a moved message keeps everything the person gave it', async ({ own }) => {
  const u = newUser();
  store(u, 'INBOX', many(20));
  const x = own(await app(u)), c = own(await other(u));
  await x.idle();
  const a = await x.find('Note 1'), b = await x.find('Note 2'), d = await x.find('Note 3');
  await x.commit({ id: a.id, patch: { unread: false, flagged: true } }, { id: b.id, patch: { folder: 'archive', unread: false } }, { id: d.id, patch: { categories: ['c-red'], pinned: true, snoozedUntil: Date.now() + DAY } });
  await until(async () => (await c.subjects('Archive', true)).join() === 'Note 2 \\Seen', 'the move');
  await until(async () => (await c.subjects('INBOX', true)).includes('Note 1 \\Flagged \\Seen'), 'the flags');
  // Undo, after the server has done it: it simply moves back.
  await x.commit({ id: b.id, patch: { folder: 'inbox', unread: true } });
  await until(async () => (await c.subjects('INBOX', true)).includes('Note 2'), 'the way back');
  // Now the other program.
  await c.inside('INBOX', async () => { await c.messageMove(String(await c.search({ subject: 'Note 3' }, { uid: true })), 'Trash', { uid: true }); await c.messageFlagsAdd({ subject: 'Note 4' }, ['\\Seen']); await c.messageDelete({ subject: 'Note 5' }); });
  await until(async () => (await x.find('Note 3')).folder === 'trash', 'the move by the other program');
  const now = await x.find('Note 3');
  assert.equal(now.id, d.id); assert.deepEqual(now.categories, ['c-red']); assert.equal(now.pinned, true); assert.ok(now.snoozedUntil);
  await until(async () => !(await x.find('Note 5')) && !(await x.find('Note 4')).unread, 'flag and deletion');
  await agree(x, c);
  assert.equal((await x.all()).length, 19);
});

it('a flag the person changed is not overwritten by what the server had before', async ({ own }) => {
  const u = newUser();
  store(u, 'INBOX', many(3));
  const p = own(await proxy()), x = own(await app({ user: u, port: p.port })), c = own(await other(u));
  await x.idle();
  const m = await x.find('Note 0');
  p.open = false; p.cut(); // offline
  await x.commit({ id: m.id, patch: { flagged: true } });
  await c.inside('INBOX', () => c.messageFlagsAdd({ subject: 'Note 0' }, ['\\Seen', '\\Answered']));
  await sleep(700);
  p.open = true;
  await agree(x, c);
  const now = await x.find('Note 0');
  assert.deepEqual([now.flagged, now.unread, now.answered], [true, false, true]);
});

it('deleting for good waits, can be undone before and after, and only takes what it should', async ({ own }) => {
  const u = newUser();
  store(u, 'Trash', many(6));
  const x = own(await app(u)), c = own(await other(u));
  await x.idle();
  // Somebody else has marked a message as deleted. That is not for us to carry out.
  await c.inside('Trash', () => c.messageFlagsAdd({ subject: 'Note 5' }, ['\\Deleted']));
  const [a, b, d] = await Promise.all(['Note 0', 'Note 1', 'Note 2'].map((s) => x.find(s)));
  await x.commit({ kind: 'remove', id: a.id }, { kind: 'remove', id: b.id });
  await sleep(700); await x.pass();
  assert.equal((await c.subjects('Trash')).length, 6, 'nothing goes before the wait is over');
  await x.commit({ kind: 'add', item: b });
  await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1');
  await x.pass();
  await until(async () => !(await c.subjects('Trash')).includes('Note 0'), 'the deletion');
  assert.deepEqual(await c.subjects('Trash'), ['Note 1', 'Note 2', 'Note 3', 'Note 4', 'Note 5']);
  assert.equal(await x.ctx.store.row(a.id), undefined);
  // Undo that comes too late: the message is uploaded again.
  await x.commit({ kind: 'add', item: a });
  await until(async () => (await c.subjects('Trash')).includes('Note 0'), 'the restored message');
  await x.commit({ kind: 'remove', id: d.id });
  await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1');
  await agree(x, c);
});

it('folders: made, nested, renamed and deleted here and there', async ({ own }) => {
  tuning.grace = 60000;
  const u = newUser();
  store(u, 'Old', many(8, () => ({ name: 'Old' })));
  const x = own(await app(u)), c = own(await other(u)), list = async () => (await x.ctx.store.account(u)).folders;
  await x.idle();
  const paths = async () => (await c.list()).map((f) => f.path).filter((f) => !['INBOX', 'Sent', 'Drafts', 'Archive', 'Junk', 'Trash'].includes(f)).sort();
  const set = async (folders) => x.commit({ c: 'accounts', id: u, patch: { folders } });
  // Made here, with a message moved into it at once.
  store(u, 'INBOX', many(2));
  await x.pass();
  await set([...await list(), { id: 'f-a', name: 'Größe & Maß/2' }, { id: 'f-b', name: 'Kind', parent: 'f-a' }]);
  await x.commit({ id: (await x.find('Note 0')).id, patch: { folder: 'f-b' } });
  await until(async () => (await paths()).length === 3, 'the new folders');
  assert.deepEqual(await paths(), ['Größe & Maß-2', 'Größe & Maß-2/Kind', 'Old']);
  await until(async () => (await c.subjects('Größe & Maß-2/Kind')).join() === 'Note 0', 'the message in the new folder');
  // Renamed and moved here.
  const old = (await list()).find((f) => f.name === 'Old');
  await set((await list()).map((f) => (f.id === old.id ? { ...f, name: 'Older', parent: 'f-a' } : f)));
  await until(async () => (await paths()).includes('Größe & Maß-2/Older'), 'the rename');
  assert.equal((await x.all(old.id)).length, 8);
  // Renamed there: the messages keep their ids.
  const before = (await x.all(old.id)).map((m) => m.id).sort();
  await c.mailboxRename('Größe & Maß-2/Older', 'Elsewhere');
  await sleep(1100); // Dovecot overlooks a second change within one second in sessions that are already open
  await c.mailboxCreate('Fresh');
  await x.pass();
  assert.ok((await list()).some((f) => f.name === 'Fresh'));
  await x.idle();
  assert.equal((await list()).find((f) => f.id === old.id).name, 'Elsewhere');
  assert.deepEqual((await x.all(old.id)).map((m) => m.id).sort(), before);
  // Deleted here: what the interface does not know goes to Trash too.
  const ids = await x.all(old.id);
  await c.append('Elsewhere', letter({ subject: 'Unseen' }), []);
  await x.commit(...ids.slice(0, 5).map((m) => ({ id: m.id, patch: { folder: 'trash' } })), { c: 'accounts', id: u, patch: { folders: (await list()).filter((f) => f.id !== old.id) } });
  await sleep(800); await x.pass();
  assert.ok((await paths()).includes('Elsewhere'), 'there is time for Undo');
  tuning.grace = 0;
  await x.pass(); await x.idle();
  assert.ok(!(await paths()).includes('Elsewhere'));
  assert.deepEqual((await c.subjects('Trash')).length, 9);
  await agree(x, c);
  assert.deepEqual((await x.all('trash')).map((m) => m.id).filter((id) => before.includes(id)).length, 8);
  // Deleted there.
  await sleep(1100);
  await c.mailboxDelete('Fresh');
  await x.pass();
  assert.ok(!(await list()).some((f) => f.name === 'Fresh'));
});

it('a name the server refuses is taken back with a word to the person', async ({ own }) => {
  const u = newUser(), p = own(await proxy()), x = own(await app({ user: u, port: p.port }));
  await x.idle();
  p.rule(/CREATE/, 'NO [CANNOT] not that name');
  await x.commit({ c: 'accounts', id: u, patch: { folders: [{ id: 'f-x', name: 'Bad' }] } });
  await until(() => x.toasts().length, 'a toast');
  assert.deepEqual((await x.ctx.store.account(u)).folders, []);
  assert.match(x.toasts()[0], /did not accept a folder/);
});

it('messages move to another account: uploaded there, then deleted here', async ({ own }) => {
  const u = newUser(), v = newUser();
  store(u, 'INBOX', many(6, (i) => ({ flags: i % 2 ? 'S' : 'F' })));
  const x = own(await app([u, v])), a = own(await other(u)), b = own(await other(v));
  await x.idle();
  const move = async (n, account, folder) => { const m = await x.find(`Note ${n}`, account === v ? u : v); await x.commit({ id: m.id, patch: { account, folder } }); return m; };
  const m = await move(0, v, 'inbox'); await move(1, v, 'archive');
  await until(async () => (await a.subjects('INBOX')).length === 4, 'the deletion');
  assert.deepEqual(await b.subjects('INBOX', true), ['Note 0 \\Flagged']); assert.deepEqual(await b.subjects('Archive', true), ['Note 1 \\Seen']);
  assert.equal((await x.find('Note 0', v)).id, m.id);
  assert.equal(+(await b.inside('INBOX', () => b.fetchOne('1', { internalDate: true }))).internalDate, Math.floor(m.date / 1000) * 1000, 'the date of arrival is kept');
  // And back again (Undo).
  await move(0, u, 'inbox');
  await until(async () => !(await b.subjects('INBOX')).length, 'the way back');
  assert.equal((await a.subjects('INBOX')).length, 5);
  // A folder that is not there: nothing moves, and the person is told.
  await move(2, v, 'f-nowhere');
  await until(() => x.toasts().length, 'a toast');
  assert.equal((await x.find('Note 2', u)).folder, 'inbox');
  await agree(x, a);
  assert.deepEqual(await differences(x, b, v), []);
});

it('drafts: the new version replaces the old one, also when it goes out', async ({ own }) => {
  const u = newUser(), x = own(await app(u)), c = own(await other(u)), account = await x.ctx.store.account(u);
  await x.idle();
  const id = 'm-draft', item = { id, account: u, folder: 'drafts', subject: 'Draft', from: { email: u }, to: [], date: Date.now(), msgid: 'draft@example.test' };
  await x.commit({ kind: 'add', item });
  for (const v of [1, 2, 3]) { const r = await x.sync.append(account, 'drafts', new TextEncoder().encode(letter({ subject: `Draft v${v}`, id: 'draft@example.test' })), { message: id }); assert.ok(r.uid > 0); }
  await x.pass();
  assert.deepEqual(await c.subjects('Drafts', true), ['Draft v3 \\Draft \\Seen']);
  const row = await x.ctx.store.row(id);
  assert.equal(row.dirty, 0); assert.equal(row.srv.folder, 'drafts');
  // Sent: the outbox files the final text, the draft goes.
  await x.commit({ id, patch: { folder: 'sent' } });
  await sleep(700);
  assert.deepEqual(await c.subjects('Sent'), []);
  await x.sync.append(account, 'sent', new TextEncoder().encode(letter({ subject: 'Final', id: 'draft@example.test' })), { flags: ['\\Seen'], message: id });
  await x.sync.append(account, 'sent', new TextEncoder().encode(letter({ subject: 'Final', id: 'draft@example.test' })), { flags: ['\\Seen'], message: id });
  await x.pass();
  assert.deepEqual([await c.subjects('Sent', true), await c.subjects('Drafts')], [['Final \\Seen'], []]);
  assert.deepEqual(await x.check(), { dup: 0, orphans: 0, lost: 0 });
});

it('a provider that files sent mail by itself: its copy is ours, and the draft goes', async ({ own }) => {
  const u = newUser(), x = own(await app(u)), c = own(await other(u)), account = await x.ctx.store.account(u);
  await x.idle();
  const id = 'm-sent', raw = letter({ subject: 'Plan', id: 'plan@example.test' });
  await x.commit({ kind: 'add', item: { id, account: u, folder: 'drafts', subject: 'Plan', from: { email: u }, to: [], date: Date.now(), msgid: 'plan@example.test', categories: ['c-blue'] } });
  await x.sync.append(account, 'drafts', new TextEncoder().encode(raw), { message: id });
  await x.commit({ id, patch: { folder: 'sent' } });
  await c.append('Sent', raw.replace('Date:', 'X-Provider: yes\r\nDate:'), ['\\Seen']);
  await x.pass(); await x.pass();
  assert.deepEqual([await c.subjects('Sent'), await c.subjects('Drafts')], [['Plan'], []]);
  const sent = await x.all('sent');
  assert.equal(sent.length, 1); assert.equal(sent[0].id, id); assert.deepEqual(sent[0].categories, ['c-blue']);
});

it('conversations have one name in all folders, whichever message comes first', async ({ own }) => {
  const u = newUser(), at = (n) => Date.now() - (10 - n) * 3600e3, w = (n, refs = []) => ({ raw: letter({ subject: `Trip ${n}`, id: `t${n}@example.test`, refs: refs.map((r) => `t${r}@example.test`), date: at(n) }), date: at(n) });
  store(u, 'INBOX', [w(3, [1, 2]), w(5, [1, 2, 3])]); store(u, 'Sent', [w(2, [1])]); store(u, 'Archive', [w(1), w(9)]);
  const x = own(await app(u)), c = own(await other(u));
  await x.idle();
  const threads = async (...n) => new Set(await Promise.all(n.map(async (i) => (await x.find(`Trip ${i}`)).thread)));
  assert.equal((await threads(1, 2, 3, 5)).size, 1); assert.equal((await threads(1, 9)).size, 2);
  // An answer without the first reference, before the message it answers.
  await c.append('INBOX', w(8, [7]).raw, []); await until(() => x.find('Trip 8'), 'the answer');
  await c.append('INBOX', w(7, [6]).raw, []); await until(() => x.find('Trip 7'), 'the question');
  await c.append('INBOX', w(6).raw, []); await until(() => x.find('Trip 6'), 'the beginning');
  await until(async () => (await threads(6, 7, 8)).size === 1, 'one conversation');
});

it('text, files, search and the whole message on demand', async ({ own }) => {
  const u = newUser(), bytes = Buffer.from(Array.from({ length: 5_000_000 }, (_, i) => (i * 7 + (i >> 8)) & 255));
  const big = ['From: a@example.test', 'To: me@aurora.test', 'Subject: Files', 'Message-ID: <files@example.test>', `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=X', '', '--X', 'Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable', '', 'Gr=FC=DFe', '--X', 'Content-Type: application/pdf; name=a.pdf', 'Content-Disposition: attachment; filename=a.pdf', 'Content-Transfer-Encoding: base64', '', bytes.toString('base64').replace(/.{76}/g, '$&\r\n'), '--X--', ''].join('\r\n');
  store(u, 'INBOX', [{ raw: big }, ...many(5)]);
  store(u, 'Archive', [{ raw: letter({ subject: 'Hidden treasure', body: 'the old golden map' }), date: Date.now() - 300 * DAY }]);
  const x = own(await app(u)), account = await x.ctx.store.account(u);
  await x.idle();
  const m = await x.find('Files'), said = [];
  const text = await x.sync.part(m.id, '1'), file = await x.sync.part(m.id, '2', { progress: (done, total) => said.push([done, total]) });
  assert.equal(new TextDecoder('latin1').decode(text.bytes), 'Grüße'); assert.equal(text.charset, 'iso-8859-1');
  assert.ok(Buffer.from(file.bytes).equals(bytes)); assert.equal(file.type, 'application/pdf'); assert.ok(said.length >= 3);
  assert.equal(Buffer.from(await x.sync.raw(m.id)).toString('latin1'), big);
  await assert.rejects(x.sync.part(m.id, '9'), { code: 'notfound' });
  await assert.rejects(x.sync.raw('m-nothing'), { code: 'notfound' });
  assert.equal(await x.find('Hidden treasure'), undefined);
  const hit = await x.sync.find(account, { query: [[{ key: null, value: 'golden map' }], [{ key: 'before', value: 'today' }]], limit: 10 });
  assert.equal(hit.ids.length, 1); assert.equal((await x.ctx.store.message(hit.ids[0])).subject, 'Hidden treasure');
  const none = await x.sync.find(account, { query: [[{ key: 'subject', value: 'note' }], [{ key: 'subject', value: 'note 1', neg: true }], [{ key: 'from', value: 'ada' }, { key: 'to', value: 'nobody' }]], folder: 'inbox' });
  assert.equal(none.ids.length, 4);
  // Somebody moves it just before it is opened.
  const c = own(await other(u));
  await c.inside('INBOX', () => c.messageMove({ subject: 'Files' }, 'Archive'));
  assert.equal((await x.sync.raw(m.id)).length, big.length);
  assert.equal((await x.find('Files')).id, m.id);
});

it('a folder that was made anew (UIDVALIDITY): messages are recognised, nothing doubles', async ({ own }) => {
  const u = newUser(), letters = many(40, () => ({ name: 'Keep' }));
  store(u, 'Box', letters);
  const x = own(await app(u, { arrivals: { arrived: () => assert.fail('nothing is new') } })), c = own(await other(u));
  await x.idle();
  const f = await x.folder('Box'), old = await x.all(f.id);
  await x.commit({ id: old[3].id, patch: { categories: ['c-red'], flagged: true } });
  await until(async () => (await c.subjects('Box', true)).some((s) => s.includes('Flagged')), 'the flag');
  await c.mailboxDelete('Box'); await sleep(1100); await c.mailboxCreate('Box');
  for (const l of letters) await c.append('Box', l.raw, [], new Date(l.date));
  for (let i = 0; i < 3; i++) { await x.pass(); await x.idle(); }
  const now = await x.all(f.id);
  assert.equal(now.length, 40); assert.deepEqual(now.map((m) => m.id).sort(), old.map((m) => m.id).sort());
  assert.deepEqual((await x.find(old[3].subject)).categories, ['c-red']);
  await agree(x, c);
});

it('a wish for a message whose folder was made anew a moment ago is carried out at once, not a minute later', async ({ own }) => {
  const u = newUser(), letters = many(5, () => ({ name: 'Keep' }));
  store(u, 'Box', letters);
  const x = own(await app(u)), c = own(await other(u)); await x.idle();
  await c.mailboxDelete('Box'); await sleep(1100); await c.mailboxCreate('Box'); // the app does not know yet
  for (const l of letters) await c.append('Box', l.raw, [], new Date(l.date));
  const [a, b] = await x.all((await x.folder('Box')).id), from = Date.now();
  await x.commit({ id: a.id, patch: { flagged: true } }, { id: b.id, patch: { folder: 'archive' } });
  await until(async () => (await c.subjects('Box', true)).some((s) => s.includes('Flagged')) && (await c.subjects('Archive')).length === 1, 'the wishes', 15000);
  assert.ok(Date.now() - from < 10000); await agree(x, c); assert.deepEqual(x.toasts(), []); assert.equal((await x.all()).length, 5);
});

it('a certificate nobody vouches for is accepted from this computer itself, and from nobody else', async ({ own }) => {
  const u = newUser(), p = own(await proxy()); store(u, 'INBOX', [{ raw: letter({ subject: 'Here' }) }]);
  const x = own(await app(u)); await x.idle(); assert.deepEqual(await x.subjects(), ['Here']);
  // The same server under a name. "localhost" is only a name: it could be answered by somebody else.
  const by = async (port) => { const y = own(await app({ user: u, port, private: { imap: { host: 'localhost', port, security: 'STARTTLS' } } }, { start: false })), e = await y.sync.syncAccount(await y.ctx.store.account(u)).then(() => null, (x) => x); assert.equal((await y.all()).length, 0); return e; };
  const e = await by(serverPort()); assert.equal(e?.code, 'tls'); assert.match(String(e.cause?.code), /SELF_SIGNED|UNABLE_TO|CERT/, 'because of the certificate');
  // This one stands in between and hides that encryption is offered.
  assert.equal((await by(p.port))?.name, 'MailError'); assert.ok(!p.log.some((l) => /LOGIN|AUTHENTICATE/i.test(l)), 'the password was not sent');
});

it('two copies are two messages, and mail without a Message-ID is recognised when it moves', async ({ own }) => {
  const u = newUser(), raw = letter({ subject: 'Twice', id: 'twice@example.test' });
  store(u, 'INBOX', [{ raw }, { raw }, { raw: letter({ subject: 'Nameless', id: '' }) }]);
  const x = own(await app(u)), c = own(await other(u));
  await x.idle();
  assert.equal((await x.subjects('inbox')).join(), 'Nameless,Twice,Twice');
  const n = await x.find('Nameless');
  await x.commit({ id: n.id, patch: { pinned: true } });
  await c.inside('INBOX', async () => { await c.messageMove({ subject: 'Nameless' }, 'Archive'); await c.messageCopy({ subject: 'Twice' }, 'Archive'); });
  await until(async () => (await x.all('archive')).length === 3, 'the copies');
  assert.equal((await x.find('Nameless')).id, n.id);
  assert.equal((await x.all('inbox')).length, 2);
  // Now the originals go: what was attached to them goes on with the copies.
  const [one] = await x.all('inbox');
  await x.commit({ id: one.id, patch: { categories: ['c-red'] } });
  await c.inside('INBOX', () => c.messageDelete({ subject: 'Twice' }));
  await until(async () => !(await x.all('inbox')).length, 'the deletion');
  assert.equal((await x.all('archive')).filter((m) => m.categories.length).length, 1);
  await agree(x, c);
});

// Every case has its own mailbox, so they can run side by side.
test('mail between the app and a server', { concurrency: 6, timeout: 100000 }, (t) => Promise.all(cases.map((c) => t.test(...c))));

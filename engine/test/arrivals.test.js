import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createArrivals, answerTo, needsText, readMailto, sameMailbox, signed } from '../src/arrivals.js';
import { classify, isRobot, providerTab, readHeaders } from '../src/classify.js';
import { MailError, keyedLock, sleep } from '../src/util.js';

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const settled = async (fn, what = 'something') => { for (let i = 0; i < 400; i++) { if (await fn()) return; await sleep(5); } assert.fail(`waited too long for ${what}`); };
/** The engine's inside with the parts this one talks to replaced. */
async function setup({ dir = mkdtempSync(join(tmpdir(), 'aero-arrivals-')), body, sendRaw, http, online = () => true, start = false } = {}) {
  const notes = [], gone = [], badges = [], sent = [], calls = [], errors = [], patches = [];
  const host = nodeHost({ dir, shell: { online, notify: async (n) => { notes.push(n); }, dismiss: async (id) => { gone.push(id); }, badge: async (n) => { badges.push(n); }, log: (level, text) => errors.push(`${level}: ${text}`) } });
  if (http) host.http = async (url, o) => { calls.push([url, o]); return http(url, o); };
  const db = await openDb(host), store = createStore({ db, emit: (e, d) => { if (e === 'patch') patches.push(...d.ops); } }), lock = keyedLock();
  await store.firstRun();
  const texts = new Map(), fetched = [];
  const parts = {
    content: { methods: { body: body || (async ({ id }) => { fetched.push(id); const html = texts.get(id) ?? '<p>nothing</p>'; await ctx.change([{ kind: 'set', c: 'messages', id, patch: { html, text: html.replace(/<[^>]+>/g, '') } }], { from: 'server' }); return { html, text: '' }; }) }, parse: async () => ({ headers: {} }) },
    outbox: { sendRaw: sendRaw === undefined ? async (account, o) => { sent.push({ account: account.id, envelope: o.envelope, raw: new TextDecoder().decode(o.raw) }); } : sendRaw },
    sync: { raw: async () => null },
  };
  const ctx = { host, db, store, lock, parts, emit() {}, log: (level, text) => errors.push(`${level}: ${text}`), change: (ops, { from = 'server' } = {}) => store.apply(ops, { from }) };
  const part = createArrivals(ctx);
  const { accounts } = { accounts: [{ id: 'a1', email: 'alice@aurora.test', name: 'Alice Hale', provider: 'imap', folders: [{ id: 'f-trips', name: 'Trips' }] }, { id: 'a2', email: 'alice.hale@gmail.com', name: 'Alice', provider: 'gmail', folders: [{ id: 'f-work', name: 'Work' }] }] };
  if (!(await store.accounts()).length) await store.apply(accounts.map((item) => ({ kind: 'add', c: 'accounts', item })), { from: 'server' });
  if (start) await part.start();
  const commit = (ops) => lock('commit', () => store.apply(ops, { from: 'ui' }));
  /** New mail as the sync delivers it. */
  const deliver = async (messages, account = 'a1') => {
    const a = await store.account(account), list = await part.sort(a, messages);
    await ctx.change(list.map((m) => ({ kind: 'add', c: 'messages', item: { ...m }, srv: { folder: 'inbox', unread: true, flagged: false, answered: false } })), { from: 'server' });
    await part.arrived(a, list);
    return list;
  };
  return { host, db, store, ctx, part, notes, gone, badges, sent, calls, errors, patches, texts, fetched, commit, deliver, dir, one: (id) => store.message(id),
    stop: async (fine = false) => { await part.stop(); await sleep(5); host.db.close(); if (!fine) assert.deepEqual(errors, []); } };
}
let n = 0;
const mail = (more = {}) => ({ id: `m${++n}`, account: 'a1', folder: 'inbox', thread: `t${n}`, msgid: `x${n}@north.example`, from: { name: 'Priya Nair', email: 'priya@north.example' }, to: [{ name: 'Alice', email: 'alice@aurora.test' }], cc: [], bcc: [], subject: 'Lunch', preview: 'Shall we go at noon?', date: Date.now(), unread: true, flagged: false, pinned: false, categories: [], attachments: [], importance: 'normal', snoozedUntil: null, bucket: 'focused', tab: 'primary', headers: { 'message-id': `<x${n}@north.example>`, 'return-path': `<${more.from?.email ?? 'priya@north.example'}>`, 'content-type': 'text/plain' }, ...more });
const rule = (when, then, more = {}) => ({ id: `r${++n}`, name: 'A rule', on: true, match: 'all', stop: false, when, then, ...more });
const addDocs = (t, c, items) => t.commit(items.map((item) => ({ kind: 'add', c, item })));

// --- Focused or Other ------------------------------------------------------------------------------------------
test('classify: people in Focused, bulk mail in Other with the right tab', () => {
  const who = { mine: new Set(['alice@aurora.test']), contacts: new Set(['friend@shop.example']), written: new Set(['notifications@desk.example']), threads: new Set(['t-mine']), domains: new Set(['northline.example']), choices: new Map([['news@paper.example', 'focused'], ['boss@corp.example', 'other']]) };
  const c = (email, subject, headers = {}, more = {}) => { const r = classify({ from: { name: '', email }, subject, headers, thread: 't', ...more }, who); return `${r.bucket}/${r.tab}`; };
  const list = { 'list-unsubscribe': '<mailto:x@y.example>' };
  assert.equal(c('priya@north.example', 'Lunch'), 'focused/primary');
  assert.equal(c('hello@shop.example', '30% off everything', list), 'other/promotions');
  assert.equal(c('orders@shop.example', 'Your order has shipped', list), 'other/updates');
  assert.equal(c('notify@facebookmail.com', 'You have a new friend request', list), 'other/social');
  assert.equal(c('no-reply@bank.example', 'Your statement is ready'), 'other/updates');
  assert.equal(c('dev@lists.example', 'Re: build', { 'list-id': '<dev.lists.example>', 'list-post': '<mailto:dev@lists.example>' }), 'other/updates');
  assert.equal(c('no-reply@bank.example', 'Your security code is 482910'), 'focused/updates', 'somebody is waiting for this');
  assert.equal(c('news@paper.example', '50% off', list).split('/')[0], 'focused', 'chosen by the person');
  assert.equal(c('Boss@corp.example', 'Meeting').split('/')[0], 'other', 'chosen by the person, whatever the capitals');
  assert.equal(c('friend@shop.example', 'Hi', list), 'focused/primary');
  assert.equal(c('notifications@desk.example', 'Ticket 12'), 'focused/primary');
  assert.equal(c('tom@northline.example', 'Budget'), 'focused/primary');
  assert.equal(c('no-reply@northline.example', 'Backup finished'), 'other/updates');
  assert.equal(c('x@y.example', 'Re: plan', { precedence: 'bulk' }, { thread: 't-mine' }).split('/')[0], 'focused');
  assert.equal(c('a@b.example', 'Hello', {}, { focus: 'other' }), 'other/primary', 'the provider knows more');
  assert.equal(c('a@b.example', 'Hello', {}, { labels: ['CATEGORY_PROMOTIONS'] }), 'other/promotions');
  assert.equal(c('a@b.example', 'Hello', {}, { list: true }), 'other/updates', 'stored mail has marks instead of headers');
  assert.equal(c('', '', undefined), 'focused/primary');
  assert.equal(providerTab({ labels: ['\\Inbox', 'constructor', 'primary school'] }), null);
  assert.deepEqual(['no-reply@x.y', 'do.not.reply@x.y', 'mailer-daemon@x.y', 'dev-bounces@x.y', 'owner-list@x.y', 'nora@x.y', 'autumn@x.y', 'robert@x.y', 'bounty@x.y'].map(isRobot), [true, true, true, true, true, false, false, false, false]);
  assert.deepEqual([...readHeaders('A: 1\r\n 2\r\nb: 3\r\nA: 4')], [['a', ['1 2', '4']], ['b', ['3']]]);
});

test('mail that comes in without being new is put in the right list too, without rules or notifications', async () => {
  const t = await setup();
  await addDocs(t, 'rules', [rule([{ field: 'subject', op: 'contains', value: 'offer' }], [{ do: 'trash' }])]);
  await t.ctx.change([mail({ id: 'old1', subject: 'Weekend offer', headers: { 'list-unsubscribe': '<https://x.example/u>' } }), mail({ id: 'old2' }), mail({ id: 'old3', folder: 'archive', bucket: 'other', headers: undefined })].map((item) => ({ kind: 'add', c: 'messages', item, srv: { folder: item.folder } })), { from: 'server' });
  assert.deepEqual([(await t.one('old1')).bucket, (await t.one('old1')).tab, (await t.one('old1')).folder], ['other', 'promotions', 'inbox']);
  assert.equal((await t.one('old2')).bucket, 'focused');
  assert.equal((await t.one('old3')).bucket, 'other', 'Outlook said so');
  assert.equal(t.notes.length, 0);
  await t.stop();
});

// --- sort --------------------------------------------------------------------------------------------------------
test('sort: blocked senders, rules, and the choice of the person above all', async () => {
  const t = await setup();
  await addDocs(t, 'blocked', [{ id: 'spam@bad.example' }]);
  await t.db.run(['INSERT INTO docs (c, id, json) VALUES (?, ?, ?)', ['buckets', 'news@paper.example', JSON.stringify({ id: 'news@paper.example', bucket: 'focused' })]]);
  await addDocs(t, 'rules', [
    rule([{ field: 'subject', op: 'contains', value: 'trip' }], [{ do: 'move', value: 'f-trips' }, { do: 'category', value: 'c-teal' }]),
    rule([{ field: 'from', op: 'contains', value: 'paper' }], [{ do: 'other' }, { do: 'flag' }]),
    rule([{ field: 'subject', op: 'is', value: 'gone' }], [{ do: 'move', value: 'f-deleted' }, { do: 'read' }]),
    rule([{ field: 'subject', op: 'is', value: 'danger' }], [{ do: 'move', value: 'outbox' }]),
    rule([{ field: 'subject', op: 'is', value: 'lunch' }], [{ do: 'trash' }], { on: false }),
  ]);
  const list = [mail({ from: { name: 'Friend', email: 'SPAM@bad.example' }, subject: 'trip' }), mail({ subject: 'Our TRIP' }), mail({ from: { name: 'Paper', email: 'News@Paper.example' }, headers: { 'list-unsubscribe': '<mailto:u@paper.example>' } }), mail({ subject: 'Gone' }), mail({ subject: 'danger' }), mail()];
  const out = await t.part.sort(await t.store.account('a1'), list);
  assert.deepEqual(out.map((m) => m.folder), ['junk', 'f-trips', 'inbox', 'inbox', 'inbox', 'inbox']);
  assert.deepEqual(out[1].categories, ['c-teal']);
  assert.deepEqual([out[2].bucket, out[2].flagged], ['focused', true]);
  assert.equal(out[3].unread, false, 'the folder is gone, the rest of the rule still counts');
  await t.stop();
});

test('needsText: only when the other conditions leave it open', () => {
  const text = { field: 'body', op: 'contains', value: 'invoice' }, subject = { field: 'subject', op: 'contains', value: 'lunch' }, other = { field: 'subject', op: 'contains', value: 'zzz' }, m = mail();
  assert.equal(needsText(m, [rule([text], [])]), true);
  assert.equal(needsText(m, [rule([text, other], [])]), false);
  assert.equal(needsText(m, [rule([text, subject], [])]), true);
  assert.equal(needsText(m, [rule([text, subject], [], { match: 'any' })]), false);
  assert.equal(needsText(m, [rule([text, other], [], { match: 'any' })]), true);
  assert.equal(needsText(m, [rule([subject], [], { stop: true }), rule([text], [])]), false);
  assert.equal(needsText(m, [rule([{ field: 'body', op: 'contains', value: ' ' }], [])]), false);
  assert.equal(needsText(m, [rule([text], [], { on: false })]), false);
});

test('a damaged rule or a strange message does not keep other mail from being sorted', async () => {
  const t = await setup();
  await addDocs(t, 'blocked', [{ id: 'spam@bad.example' }]);
  await addDocs(t, 'rules', [{ id: 'bad1', on: true }, { id: 'bad2', on: true, when: 'x', then: 7 }, { id: 'bad3', on: true, match: 'any', when: [null, {}], then: [null, { do: 'move' }] }, rule([{ field: 'subject', op: 'contains', value: 'lunch' }], [null, { do: 'flag' }])]);
  const odd = mail({ from: null, to: undefined, subject: undefined, headers: { 'list-id': null }, attachments: null }), cruel = mail({ headers: new Proxy({}, { ownKeys() { throw new Error('broken'); } }) });
  const list = [odd, cruel, mail(), mail({ from: { email: 'spam@bad.example' } })];
  await t.part.sort(await t.store.account('a1'), list);
  assert.deepEqual(list.map((m) => m.folder), ['inbox', 'inbox', 'inbox', 'junk']);
  assert.equal(list[2].flagged, true);
  assert.ok(t.errors.length >= 1 && t.errors.every((e) => e.includes('sorting')));
  await t.stop(true);
});

test('a notification that cannot be shown, or a badge that fails, holds nothing else back', async () => {
  const t = await setup(), notify = t.host.notify;
  t.host.badge = async () => { throw new Error('no badge here'); };
  t.host.notify = async (x) => { if (!t.notes.length && !t.tried) { t.tried = true; throw new Error('not allowed'); } return notify(x); };
  await addDocs(t, 'rules', [rule([{ field: 'body', op: 'contains', value: 'invoice' }], [{ do: 'archive' }])]);
  const m = mail(), a = mail({ html: '<p>x</p>' }), b = mail({ html: '<p>x</p>' });
  t.texts.set(m.id, '<p>invoice</p>');
  await t.deliver([m, a, b]); await t.part.idle();
  assert.equal((await t.one(m.id)).folder, 'archive');
  assert.equal(t.notes.length, 1);
  await t.stop(true);
});

test('mail that is read while others are being announced is not announced', async () => {
  const t = await setup(), list = [mail({ date: Date.now() - 1000 }), mail()];
  const a = await t.store.account('a1'), entries = await t.part.sort(a, list);
  await t.ctx.change(entries.map((item) => ({ kind: 'add', c: 'messages', item, srv: { folder: 'inbox', unread: true } })), { from: 'server' });
  const messages = t.store.messages;
  t.store.messages = async (ids) => { const r = await messages(ids); t.store.messages = messages; await t.ctx.change([{ kind: 'set', c: 'messages', id: list[1].id, patch: { unread: false }, srv: { unread: false } }], { from: 'server' }); return r; };
  await t.part.arrived(a, entries); await t.part.idle();
  assert.deepEqual(t.notes.map((x) => x.message), [list[0].id]);
  await t.stop();
});

test('a rule about the text: fetched once the message is here, and the notification waits for it', async () => {
  const t = await setup();
  await addDocs(t, 'rules', [rule([{ field: 'body', op: 'contains', value: 'invoice' }], [{ do: 'archive' }, { do: 'flag' }]), rule([{ field: 'body', op: 'excludes', value: 'paper' }], [{ do: 'category', value: 'c-red' }])]);
  const a = mail({ subject: 'One' }), b = mail({ subject: 'Two' }), c = mail({ subject: 'Three', html: '<p>paper</p>' });
  t.texts.set(a.id, '<p>Your <b>Invoice</b> on paper</p>'); t.texts.set(b.id, '<p>Hello</p>');
  await t.deliver([a, b, c]);
  await t.part.idle();
  assert.deepEqual([(await t.one(a.id)).folder, (await t.one(a.id)).flagged, (await t.one(a.id)).categories], ['archive', true, []]);
  assert.deepEqual([(await t.one(b.id)).folder, (await t.one(b.id)).categories], ['inbox', ['c-red']]);
  assert.deepEqual((await t.one(c.id)).categories, []);
  assert.deepEqual(t.fetched.sort(), [a.id, b.id].sort());
  assert.deepEqual(t.notes.map((x) => x.message).sort(), [b.id, c.id].sort(), 'nothing about the archived one');
  assert.deepEqual(await t.db.meta('arrivals.todo'), {});
  const row = await t.store.row(a.id);
  assert.deepEqual([row.dirty, row.srv.folder], [1, 'inbox'], 'the server hears about the move');
  await t.stop();
});

test('a rule about the text that cannot be decided now is kept, also over a restart', async () => {
  let offline = true;
  const t = await setup({ body: async () => { throw new MailError(offline ? 'offline' : 'notfound', 'x'); } });
  await addDocs(t, 'rules', [rule([{ field: 'body', op: 'contains', value: 'invoice' }], [{ do: 'archive' }])]);
  const [m, k] = [mail(), mail()];
  await t.deliver([m, k]);
  await t.part.idle();
  assert.equal((await t.one(m.id)).folder, 'inbox', 'it stays where it is seen');
  assert.equal(t.notes.length, 2, 'and is announced there');
  await t.commit([{ kind: 'set', c: 'messages', id: k.id, patch: { folder: 'trash' } }]);
  await t.stop();
  const again = await setup({ dir: t.dir });
  again.texts.set(m.id, '<p>invoice</p>'); again.texts.set(k.id, '<p>invoice</p>');
  await again.host.fire('online');
  await again.part.idle();
  assert.equal((await again.one(m.id)).folder, 'archive');
  assert.equal((await again.one(k.id)).folder, 'trash', 'the person was quicker');
  assert.ok(again.gone.includes(`mail-${m.id}`));
  assert.equal(again.notes.length, 0, 'not announced twice');
  await again.stop();
  offline = false;
  const last = await setup({ body: async () => { throw new MailError('notfound', 'x'); } });
  await addDocs(last, 'rules', [rule([{ field: 'body', op: 'contains', value: 'invoice' }], [{ do: 'archive' }])]);
  await last.deliver([mail()]); await last.part.idle();
  assert.deepEqual(await last.db.meta('arrivals.todo'), {}, 'given up when the text can never be had');
  await last.stop();
});

test('a rule can move mail to another account: after it was stored, like the person would', async () => {
  const t = await setup();
  await addDocs(t, 'rules', [rule([{ field: 'subject', op: 'contains', value: 'work' }], [{ do: 'move', value: 'f-work' }])]);
  const m = mail({ subject: 'Work things' }), [out] = await t.deliver([m]);
  assert.deepEqual([out.account, out.folder], ['a1', 'inbox'], 'first it is stored where the server has it');
  await t.part.idle();
  assert.deepEqual([(await t.one(m.id)).account, (await t.one(m.id)).folder], ['a2', 'f-work']);
  assert.equal(t.notes.length, 0);
  await t.stop();
});

test('5,000 messages are sorted quickly', async () => {
  const t = await setup();
  await addDocs(t, 'contacts', Array.from({ length: 1000 }, (_, i) => ({ id: `c${i}`, name: `P ${i}`, email: `p${i}@x.example`, emails: [] })));
  await addDocs(t, 'rules', Array.from({ length: 30 }, (_, i) => rule([{ field: 'subject', op: 'contains', value: `topic ${i}x` }, { field: 'from', op: 'contains', value: 'example' }], [{ do: 'category', value: `c${i}` }])));
  const list = Array.from({ length: 5000 }, (_, i) => mail({ subject: `Re: topic ${i % 90}x for you`, from: { name: `P ${i}`, email: `p${i}@${i % 2 ? 'x' : 'shop'}.example` }, headers: i % 2 ? {} : { 'list-unsubscribe': '<https://x.example/u>', 'authentication-results': 'mx.aurora.test; dkim=pass' } })), at = performance.now();
  await t.part.sort(await t.store.account('a1'), list);
  const ms = performance.now() - at;
  assert.ok(ms < 1500, `${Math.round(ms)} ms`);
  assert.equal(list.filter((m) => m.categories.length).length, list.filter((_, i) => i % 90 < 30).length);
  await t.stop();
});

// --- notifications -------------------------------------------------------------------------------------------------
test('notifications: one each up to three, then one for the rest; not for junk, muted, read or switched off', async () => {
  const t = await setup();
  const m = mail({ from: { name: 'Priya \u202eevil\u0007 Nair', email: 'priya@north.example' }, subject: 'Lunch\r\nX' });
  await t.deliver([m]);
  assert.deepEqual(t.notes[0], { id: `mail-${m.id}`, title: 'Priya evil Nair', body: 'Lunch X\nShall we go at noon?', account: 'a1', message: m.id, actions: [{ id: 'archive', title: 'Archive' }, { id: 'delete', title: 'Delete' }, { id: 'read', title: 'Mark as read' }] });
  await t.deliver([mail({ unread: false }), mail({ folder: 'junk' }), mail({ folder: 'archive' }), mail({ snoozedUntil: Date.now() + HOUR })]);
  assert.equal(t.notes.length, 1);
  await t.deliver(Array.from({ length: 6 }, (_, i) => mail({ date: Date.now() - i * 1000, from: { name: `Person ${i}`, email: `p${i}@x.example` } })));
  assert.deepEqual(t.notes.slice(1).map((x) => x.title), ['Person 1', 'Person 0', '4 more new messages']);
  assert.equal(t.notes.at(-1).body, 'Person 2, Person 3 and 2 others');
  await t.deliver([mail({ from: { name: 'Later', email: 'l@x.example' }, date: Date.now() + 5 })]);
  assert.equal(t.notes.at(-1).title, '5 more new messages');
  const before = t.notes.length;
  await t.commit([{ kind: 'set', c: 'accounts', id: 'a1', patch: { muted: true } }]);
  await t.deliver([mail()]);
  await t.commit([{ kind: 'set', c: 'accounts', id: 'a1', patch: { muted: false } }, { kind: 'set', c: 'settings', patch: { notifications: false } }]);
  await t.deliver([mail()]);
  assert.equal(t.notes.length, before);
  await t.stop();
});

test('a notification goes when the message is read, moved or deleted anywhere, also after a restart', async () => {
  const t = await setup(), list = [mail(), mail(), mail()];
  await t.deliver(list);
  await t.ctx.change([{ kind: 'set', c: 'messages', id: list[0].id, patch: { unread: false }, srv: { unread: false } }], { from: 'server' });
  await t.part.idle();
  assert.deepEqual(t.gone, [`mail-${list[0].id}`]);
  await t.commit([{ kind: 'set', c: 'messages', id: list[1].id, patch: { folder: 'f-trips' } }]);
  await t.part.idle();
  assert.deepEqual(t.gone.slice(1), [`mail-${list[1].id}`]);
  await t.part.stop();
  await t.ctx.change([{ kind: 'remove', c: 'messages', id: list[2].id }], { from: 'server' }); // while this part was not there
  t.host.db.close();
  const again = await setup({ dir: t.dir, start: true });
  await again.part.idle();
  assert.deepEqual(again.gone, [`mail-${list[2].id}`]);
  await again.stop();
});

test('the badge counts unread mail in all inboxes, without what is snoozed', async () => {
  const t = await setup();
  await t.deliver([mail(), mail(), mail({ snoozedUntil: Date.now() + HOUR })]);
  await t.deliver([mail({ account: 'a2' })], 'a2');
  assert.equal(t.badges.at(-1), 3);
  await t.db.run(["INSERT INTO folders (account, path, ui, role, complete, total, unseen) VALUES ('a2', 'INBOX', 'inbox', 'inbox', 0, 900, 40)"]);
  await t.part.syncAccount({ id: 'a2' }, {});
  assert.equal(t.badges.at(-1), 42, 'the server knows of older unread mail');
  await t.commit([{ kind: 'set', c: 'messages', id: `m${n}`, patch: { unread: false } }, { kind: 'set', c: 'messages', id: `m${n - 3}`, patch: { unread: false } }]);
  await settled(() => t.badges.at(-1) === 41, 'the badge');
  await t.stop();
});

test('the buttons of a notification', async () => {
  const t = await setup(), [a, b, c] = [mail(), mail(), mail()], press = t.part.methods.notificationAction;
  await t.deliver([a, b, c]);
  await press({ message: a.id, action: 'archive', account: 'a1' }); await press({ message: b.id, action: 'delete' }); await press({ message: c.id, action: 'read' });
  assert.equal((await t.one(a.id)).folder, 'archive');
  assert.deepEqual([(await t.one(b.id)).folder, (await t.one(b.id)).trashedFrom], ['trash', 'inbox']);
  assert.deepEqual([(await t.one(c.id)).folder, (await t.one(c.id)).unread], ['inbox', false]);
  assert.deepEqual((await t.db.all('SELECT dirty FROM messages')).map((r) => r.dirty), [1, 1, 1]);
  assert.equal(t.patches.filter((o) => o.kind === 'set').length, 3, 'the interface is told');
  assert.equal(t.gone.length, 3);
  assert.deepEqual(await press({ message: 'gone', action: 'delete' }), { ok: true });
  await press({ message: b.id, action: 'archive' });
  assert.equal((await t.one(b.id)).folder, 'trash', 'an old button does not bring deleted mail back');
  await assert.rejects(press({ message: a.id, action: 'explode' }), { code: 'unsupported' });
  await t.stop();
});

// --- the automatic reply ------------------------------------------------------------------------------------------------
test('answerTo: only a person who wrote to this person', () => {
  const account = { id: 'a1', email: 'alice@aurora.test' }, ok = (more = {}, headers = {}) => !!answerTo(mail(more), { 'message-id': '<x@y>', ...headers }, account, new Set(['alice.hale@gmail.com']));
  assert.ok(ok());
  assert.ok(ok({}, { 'return-path': '<priya+x@north.example>', 'auto-submitted': 'no', 'authentication-results': 'mx; dkim=pass; dmarc=pass', 'x-auto-response-suppress': 'DR, RN' }));
  assert.ok(ok({ to: [{ email: 'bob@aurora.test' }], cc: [{ email: 'Alice+list@Aurora.test' }] }));
  assert.ok(!answerTo(mail(), undefined, account), 'no headers, no answer');
  assert.ok(ok({}, { 'return-path': '<priya@mail.north.example>' }), 'the same owner');
  assert.ok(!ok({}, { 'return-path': '<x@elsewhere.example>' }), 'anybody can write this name');
  assert.ok(ok({}, { 'return-path': '<x@elsewhere.example>', 'authentication-results': 'mx.aurora.test; dmarc=pass header.from=north.example' }));
  const no = [
    [{}, { 'list-id': '<x>' }], [{}, { 'list-unsubscribe': '<x>' }], [{}, { 'list-post': 'NO' }], [{}, { precedence: 'bulk' }], [{}, { precedence: 'junk' }], [{}, { precedence: 'list' }], [{}, { 'auto-submitted': 'auto-replied' }], [{}, { 'auto-submitted': 'auto-generated; x=y' }],
    [{}, { 'x-auto-response-suppress': 'All' }], [{}, { 'x-auto-response-suppress': 'DR, OOF' }], [{}, { 'x-spam-flag': 'YES' }], [{}, { 'return-path': '<>' }], [{}, { 'return-path': '' }], [{}, { 'return-path': '<bounces+12=alice=aurora.test@mailer.example>' }], [{}, { 'feedback-id': 'x' }],
    [{}, { 'content-type': 'multipart/report; report-type=delivery-status' }], [{}, { sender: 'owner-list@x.example' }], [{}, { 'authentication-results': 'mx; dmarc=fail (p=none)' }],
    [{ from: { name: '', email: 'no-reply@shop.example' } }], [{ from: { name: '', email: 'MAILER-DAEMON@x.example' } }], [{ from: { name: '', email: 'postmaster@x.example' } }], [{ from: { name: '', email: 'dev-request@x.example' } }], [{ from: { name: '', email: 'alice@aurora.test' } }],
    [{ from: { name: '', email: 'Alice.Hale+x@googlemail.com' } }], [{ from: { name: '', email: 'evil\r\nBcc: x@y.example' } }], [{ from: { name: '', email: 'ünï@x.example' } }], [{ from: { name: '', email: '' } }],
    [{ to: [], cc: [], bcc: [{ email: 'alice@aurora.test' }] }], [{ to: [{ email: 'team@aurora.test' }] }],
    [{ subject: 'Out of office: Lunch' }], [{ subject: 'Automatic reply: Lunch' }], [{ subject: 'Automatische Antwort: x' }], [{ subject: 'Undeliverable: x' }], [{ subject: 'Mail delivery failed' }],
    [{ phishing: true }], [{ forged: true }], [{ list: true }], [{ auto: true }], [{ unsubscribe: { url: 'https://x.example' } }],
  ];
  for (const [more, headers] of no) assert.ok(!ok(more, headers), JSON.stringify([more, headers]));
  assert.equal(sameMailbox('A.B+c@GoogleMail.com'), 'ab@gmail.com');
  assert.equal(sameMailbox('a.b+c@x.example'), 'a.b@x.example');
});

const away = (more = {}) => ({ kind: 'set', c: 'accounts', id: 'a1', patch: { autoReply: { on: true, start: null, end: null, message: '<p>I am <b>away</b></p>', ...more } } });
test('the automatic reply goes out once per sender, marked as automatic', async () => {
  const t = await setup();
  await t.deliver([mail()]);
  await t.commit([away()]);
  const m = mail({ subject: 'Lunch?\r\nBcc: evil@x.example' });
  await t.deliver([m, mail(), mail({ from: { name: '', email: 'PRIYA+2@north.example' } }), mail({ from: { name: 'News', email: 'news@x.example' }, headers: { 'list-id': 'x' } }), mail({ from: { name: 'Tom, B', email: 'tom@x.example' } })]);
  await t.part.idle();
  assert.deepEqual(t.sent.map((s) => s.envelope).sort((x, y) => x.to[0].localeCompare(y.to[0])), [{ from: 'alice@aurora.test', to: ['priya@north.example'] }, { from: 'alice@aurora.test', to: ['tom@x.example'] }]);
  const raw = t.sent.find((s) => s.envelope.to[0].startsWith('priya')).raw, head = raw.slice(0, raw.indexOf('\r\n\r\n'));
  assert.match(head, /^Auto-Submitted: auto-replied\r\nX-Auto-Response-Suppress: All\r\n/);
  assert.match(head, /\r\nSubject: Automatic reply: Lunch\?/);
  assert.doesNotMatch(head, /\r\nBcc:/i);
  assert.match(head, new RegExp(`\\r\\nIn-Reply-To: <x\\d+@north.example>`)); assert.match(raw, /I am/);
  await t.deliver([mail()]); await t.part.idle();
  assert.equal(t.sent.length, 2, 'not again within four days');
  await t.db.run(["UPDATE meta SET v = ? WHERE k LIKE 'replied:%'", [String(Date.now() - 4 * DAY - 1000)]]);
  await t.deliver([mail()]); await t.part.idle();
  assert.equal(t.sent.length, 3, 'after four days once more');
  await t.commit([away({ on: false })]); await t.commit([away({ start: Date.now() - HOUR })]); await sleep(10);
  await t.deliver([mail()]); await t.part.idle();
  assert.equal(t.sent.length, 4, 'a new absence');
  await t.commit([away({ start: Date.now() + DAY })]); await t.deliver([mail({ from: { name: '', email: 'new@x.example' } })]);
  await t.commit([away({ end: Date.now() - DAY })]); await t.deliver([mail({ from: { name: '', email: 'new@x.example' } })]);
  await t.commit([away()]); await t.deliver([mail({ from: { name: '', email: 'new@x.example' }, date: Date.now() - 5 * DAY })]);
  await t.part.idle();
  assert.equal(t.sent.length, 4, 'not outside the days, and not for old mail');
  await t.stop();
});

test('no automatic reply for junk, and never two when something goes wrong', async () => {
  let tries = 0;
  const t = await setup({ sendRaw: async () => { tries++; throw new MailError('refused', 'x'); } });
  await t.commit([away()]);
  await addDocs(t, 'blocked', [{ id: 'spam@bad.example' }]);
  await addDocs(t, 'rules', [rule([{ field: 'body', op: 'contains', value: 'casino' }], [{ do: 'move', value: 'junk' }])]);
  const bad = mail({ from: { name: '', email: 'win@casino.example' } });
  t.texts.set(bad.id, '<p>Casino</p>');
  await t.deliver([bad, mail({ from: { name: '', email: 'spam@bad.example' } })]); await t.part.idle();
  assert.equal((await t.one(bad.id)).folder, 'junk');
  assert.equal(tries, 0);
  await t.deliver([mail()]); await t.part.idle();
  await t.host.fire('online'); await t.deliver([mail()]); await t.part.idle();
  assert.equal(tries, 1);
  assert.deepEqual(await t.db.meta('arrivals.todo'), {});
  await t.stop();
});

test('a reply that was still to be sent when the app stopped goes out later, unless the message was thrown away', async () => {
  const t = await setup({ body: async () => { throw new MailError('offline', 'x'); } });
  await t.commit([away()]);
  await addDocs(t, 'rules', [rule([{ field: 'body', op: 'contains', value: 'casino' }], [{ do: 'move', value: 'junk' }])]);
  await t.deliver([mail(), mail({ from: { name: '', email: 'win@casino.example' } })]); await t.part.idle();
  assert.equal(t.sent.length, 0, 'the rule has the first word');
  const all = Object.keys(await t.db.meta('arrivals.todo'));
  assert.equal(all.length, 2);
  await t.stop();
  const again = await setup({ dir: t.dir });
  again.texts.set(all[1], '<p>casino</p>');
  await again.host.fire('wake', { keys: ['arrivals'] }); await again.part.idle();
  assert.equal(again.sent.length, 0, 'not before its time');
  await again.part.syncAccount({ id: 'a1' }, { reason: 'background' });
  assert.deepEqual(again.sent.map((s) => s.envelope.to), [['priya@north.example']]);
  await again.stop();
});

test('something that writes back and forth is stopped by the hourly limit', async () => {
  const t = await setup();
  await t.commit([away()]);
  await t.deliver(Array.from({ length: 80 }, (_, i) => mail({ from: { name: '', email: `p${i}@x.example` } })));
  await t.part.idle();
  assert.ok(t.sent.length >= 50 && t.sent.length <= 52, `${t.sent.length}`);
  await t.stop();
});

// --- snooze -----------------------------------------------------------------------------------------------------------------
test('snoozed mail comes back unread at the top, with a notification', async () => {
  const t = await setup({ start: true }), m = mail({ unread: false, date: Date.now() - 3 * DAY }), old = mail({ unread: false, folder: 'trash', snoozedUntil: Date.now() + 60 });
  await t.deliver([m, old]);
  await t.commit([{ kind: 'set', c: 'messages', id: m.id, patch: { snoozedUntil: Date.now() + 80, folder: 'inbox' } }]);
  await settled(async () => (await t.one(m.id)).snoozedUntil === null, 'the message to wake');
  await t.part.idle();
  const now = await t.one(m.id);
  assert.ok(now.unread && Date.now() - now.date < 2000 && now.folder === 'inbox');
  await settled(async () => (await t.one(old.id)).snoozedUntil === null, 'the deleted one');
  assert.equal((await t.one(old.id)).unread, false, 'deleted mail stays deleted');
  assert.deepEqual(t.notes.map((x) => [x.message, x.body]), [[m.id, 'Back from snooze: Lunch']]);
  assert.ok(t.patches.some((o) => o.kind === 'set' && o.id === m.id && o.patch.snoozedUntil === null && o.patch.unread === true));
  await settled(() => t.badges.at(-1) === 1, 'the badge');
  await t.stop();
});

test('snoozed mail whose time came while the app was closed, and mail the interface woke itself', async () => {
  const t = await setup(), m = mail({ snoozedUntil: Date.now() + 30 });
  await t.deliver([m]); await t.part.stop(); t.host.db.close();
  await sleep(40);
  const again = await setup({ dir: t.dir, start: true });
  assert.equal((await again.one(m.id)).snoozedUntil, null);
  await again.part.idle();
  assert.equal(again.notes.length, 1);
  const k = mail({ snoozedUntil: Date.now() + 10 * MIN });
  await again.deliver([k]);
  await again.db.run(['UPDATE messages SET json = json_set(json, ?, ?) WHERE id = ?', ['$.snoozedUntil', Date.now() - 5, k.id]]); // its time has come, and the interface sees it first
  await again.commit([{ kind: 'set', c: 'messages', id: k.id, patch: { snoozedUntil: null, unread: true, date: Date.now() } }]);
  await again.part.idle();
  assert.equal(again.notes.at(-1).message, k.id); assert.equal(again.notes.length, 2);
  const z = mail({ snoozedUntil: Date.now() + 10 * MIN });
  await again.deliver([z]);
  await again.commit([{ kind: 'set', c: 'messages', id: z.id, patch: { snoozedUntil: null } }]);
  await again.part.idle();
  assert.equal(again.notes.length, 2, 'taken back by hand: nothing to tell');
  await again.stop();
});

test('a phone wakes the engine for snoozed mail without start()', async () => {
  const t = await setup(), at = Date.now() + 5 * HOUR, m = mail({ snoozedUntil: at });
  await t.deliver([m]);
  await settled(async () => (await t.db.meta('wake'))?.snooze === at, 'the alarm');
  await t.commit([{ kind: 'set', c: 'messages', id: m.id, patch: { snoozedUntil: at + HOUR } }]);
  await settled(async () => (await t.db.meta('wake'))?.snooze === at + HOUR, 'the later alarm');
  await t.db.run(['UPDATE messages SET snoozed = ? WHERE id = ?', [Date.now() - 1, m.id]]);
  await t.host.fire('wake', { keys: ['snooze'] });
  assert.equal((await t.one(m.id)).snoozedUntil, null);
  assert.equal((await t.db.meta('wake'))?.snooze, undefined);
  await t.stop();
});

// --- runRule, unsubscribe, people -----------------------------------------------------------------------------------------------
test('runRule: over the whole inbox, with what is needed to undo it', async () => {
  const t = await setup(), list = [mail({ subject: 'Trip one' }), mail({ subject: 'Trip two', categories: ['c-red'] }), mail({ subject: 'Trip', folder: 'archive' }), mail({ subject: 'Trip read', unread: false, flagged: true })];
  await t.deliver(list);
  const run = t.part.methods.runRule, r = await run({ rule: { ...rule([{ field: 'subject', op: 'contains', value: 'trip' }], [{ do: 'flag' }, { do: 'read' }, { do: 'category', value: 'c-blue' }]), on: false } });
  assert.equal(r.matched, 3); assert.equal(r.unknown, 0);
  assert.deepEqual(r.ops.map((o) => [o.id, o.patch, o.old]), [
    [list[0].id, { categories: ['c-blue'], flagged: true, unread: false }, { categories: [], flagged: false, unread: true }],
    [list[1].id, { flagged: true, unread: false, categories: ['c-red', 'c-blue'] }, { flagged: false, unread: true, categories: ['c-red'] }],
    [list[3].id, { categories: ['c-blue'] }, { categories: [] }],
  ]);
  assert.deepEqual((await t.one(list[1].id)).categories, ['c-red', 'c-blue']);
  assert.equal((await t.store.row(list[0].id)).dirty, 1);
  assert.deepEqual((await run({ rule: rule([{ field: 'subject', op: 'contains', value: 'trip' }], [{ do: 'flag' }]) })).ops, [], 'already so');
  await t.commit(r.ops.map(({ kind, c, id, old }) => ({ kind, c, id, patch: old }))); // Undo
  assert.deepEqual([(await t.one(list[0].id)).flagged, (await t.store.row(list[0].id)).dirty], [false, 0]);
  await assert.rejects(run({ rule: rule([], [{ do: 'trash' }]) }), { code: 'invalid' });
  assert.equal((await run({ rule: rule([{ field: 'subject', op: 'contains', value: 'trip' }], [{ do: 'move', value: 'f-nowhere' }]) })).ops.length, 0);
  t.texts.set(list[0].id, '<p>the needle</p>');
  const text = await run({ rule: rule([{ field: 'body', op: 'contains', value: 'needle' }], [{ do: 'archive' }]) });
  assert.deepEqual([text.matched, text.unknown, text.ops.map((o) => o.id)], [1, 0, [list[0].id]]);
  await t.stop();
});

const LIST = { 'authentication-results': 'mx.aurora.test; dkim=pass header.d=shop.example', 'list-unsubscribe': '<https://shop.example/u?1>, <mailto:u@shop.example>' };
const offer = (more = {}, headers = {}) => mail({ from: { name: 'Shop', email: 'news@shop.example' }, headers: { ...LIST, ...headers }, unsubscribe: { url: 'https://shop.example/u?1', mailto: 'mailto:u@shop.example?subject=stop%0d%0aBcc:%20x@y.example&bcc=evil@x.example', oneClick: true }, ...more });
test('unsubscribe with one click, only when the signature was checked', async () => {
  const t = await setup({ http: async () => ({ status: 200, headers: {}, body: new Uint8Array() }) }), a = offer(), b = offer({ from: { name: 'Shop', email: 'News@Shop.example' } }), other = offer({ from: { name: 'X', email: 'x@other.example' } });
  await t.deliver([a, b, other]);
  assert.equal((await t.one(a.id)).unsubscribe.oneClick, true);
  assert.deepEqual(await t.part.methods.unsubscribe({ message: a.id }), { done: true, by: 'web' });
  assert.equal(t.calls.length, 1); assert.equal(t.calls[0][0], 'https://shop.example/u?1');
  assert.deepEqual([t.calls[0][1].method, t.calls[0][1].body, t.calls[0][1].redirect], ['POST', 'List-Unsubscribe=One-Click', 'manual']);
  assert.deepEqual([(await t.one(b.id)).unsubscribed, (await t.one(other.id)).unsubscribed], [true, undefined]);
  await Promise.all([t.part.methods.unsubscribe({ message: b.id }), t.part.methods.unsubscribe({ message: a.id })]);
  assert.equal(t.calls.length, 1, 'once is enough');
  assert.equal(t.sent.length, 0);
  await t.stop();
});

test('unsubscribe by mail, and by a page the person opens', async () => {
  const t = await setup({ http: async () => ({ status: 500, headers: {}, body: new Uint8Array() }) });
  const unsigned = offer({}, { 'authentication-results': 'evil.example; dkim=pass' }), web = offer({ unsubscribe: { url: 'https://shop.example/page' }, from: { name: '', email: 'w@shop.example' } }), broken = offer({ from: { name: '', email: 'b@shop.example' } }), bad = offer({ unsubscribe: { url: 'http://10.0.0.1/x' }, from: { name: '', email: 'c@shop.example' } }), none = mail();
  await t.deliver([unsigned, web, broken, bad, none]);
  assert.equal((await t.one(unsigned.id)).unsubscribe.oneClick, undefined, 'not offered');
  const go = (m) => t.part.methods.unsubscribe({ message: m.id });
  assert.deepEqual(await go(unsigned), { done: true, by: 'mail' });
  assert.equal(t.calls.length, 0);
  assert.deepEqual(t.sent[0].envelope, { from: 'alice@aurora.test', to: ['u@shop.example'] });
  assert.match(t.sent[0].raw, /\r\nSubject: stop Bcc: x@y.example\r\n/); assert.doesNotMatch(t.sent[0].raw, /\r\nBcc:|evil/i);
  assert.deepEqual(await go(web), { done: false, url: 'https://shop.example/page' });
  assert.equal((await t.one(web.id)).unsubscribed, undefined);
  assert.deepEqual(await go(broken), { done: true, by: 'mail' }, 'the page failed, so by mail');
  await assert.rejects(go(bad), { code: 'unsupported' }); await assert.rejects(go(none), { code: 'unsupported' }); await assert.rejects(go({ id: 'gone' }), { code: 'notfound' });
  await t.stop();
});

test('readMailto and signed', () => {
  assert.deepEqual(readMailto('mailto:a%2Bb@x.example?SUBJECT=Hi%20there&body=one%0Atwo&cc=z@z.example&attach=/etc/passwd'), { to: 'a+b@x.example', subject: 'Hi there', body: 'one\ntwo' });
  assert.deepEqual(readMailto('mailto:a@x.example,b@x.example'), { to: 'a@x.example', subject: 'unsubscribe', body: 'unsubscribe' });
  for (const x of ['mailto:', 'mailto:a@x.example%0d%0aRCPT', 'https://x.example', null, 'mailto:%ff@x']) assert.equal(readMailto(x), null, String(x));
  const gmail = { email: 'me@company.example', provider: 'gmail', private: { imap: { host: 'imap.gmail.com' } } }, ms = { email: 'a@outlook.com', provider: 'outlook', private: { api: 'graph' } };
  assert.ok(signed({ 'authentication-results': ['mx.google.com; dkim=pass header.i=@x; spf=pass'] }, gmail));
  assert.ok(!signed({ 'authentication-results': ['mx.google.com; dkim=fail', 'mx.sender.example; dkim=pass'] }, gmail));
  assert.ok(signed({ 'authentication-results': ['bimi.icloud.com; bimi=pass', 'dkim-verifier.icloud.com; dkim=pass'] }, { email: 'a@icloud.com', private: { imap: { host: 'imap.mail.me.com' } } }));
  assert.ok(signed({ 'authentication-results': 'spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=x; dkim=pass (signature was verified) header.d=x;dmarc=pass' }, ms));
  assert.ok(!signed({ 'authentication-results': 'spf=pass smtp.mailfrom=x; dkim=pass' }, gmail));
  assert.ok(!signed({}, gmail));
});

test('people: counted once per message, and suggested in a useful order', async () => {
  const t = await setup(), who = (name, email) => ({ name, email });
  await addDocs(t, 'contacts', [{ id: 'k1', name: 'Zoë Müller', email: 'zoe@x.example', emails: [{ label: 'Work', value: 'zoe@x.example' }, { label: 'Home', value: 'z.muller@home.example' }] }]);
  const list = [mail({ from: who('Priya', 'priya@north.example') }), mail({ from: who('Priya Nair', 'Priya@north.example') }), mail({ from: who('Prize', 'noreply@win.example') }), mail({ from: who('Pr', 'pr@junk.example'), folder: 'junk' }), mail({ from: who('Prune', 'prune@x.example') })];
  await t.ctx.change([...list, mail({ folder: 'sent', from: who('Alice', 'alice@aurora.test'), to: [who('', 'prune@x.example'), who('Presto', 'presto@x.example')], cc: [who('', 'alice@aurora.test')] })].map((item) => ({ kind: 'add', c: 'messages', item, srv: { folder: item.folder } })), { from: 'server' });
  await t.ctx.change([{ kind: 'set', c: 'messages', id: list[0].id, patch: { unread: false } }], { from: 'server' });
  const people = async (query, limit) => (await t.part.methods.people({ query, limit })).map((p) => p.email);
  assert.deepEqual(await people('pr'), ['prune@x.example', 'presto@x.example', 'priya@north.example']);
  const [p] = await t.part.methods.people({ query: 'nair' });
  assert.deepEqual([p.name, p.got, p.sent], ['Priya Nair', 2, 0]);
  assert.deepEqual(await people('zoe mu'), ['zoe@x.example', 'z.muller@home.example']);
  assert.deepEqual(await people('home.exa'), ['z.muller@home.example']);
  assert.deepEqual(await people('alice'), [], 'not yourself');
  assert.equal((await people('', 2)).length, 2);
  assert.deepEqual(await people('zzz'), []); assert.deepEqual(await people('%_"'), []);
  // Sent from here: the outbox counts it, and the server's copy is not counted once more.
  const m = mail({ folder: 'outbox', to: [who('Zed', 'zed@x.example')], unread: false });
  await t.commit([{ kind: 'add', c: 'messages', item: m }]);
  assert.deepEqual(await people('zed'), []);
  await t.db.run(["INSERT INTO people (email, name, got, sent, last) VALUES ('zed@x.example', 'Zed', 0, 1, 1)"]);
  await t.ctx.change([{ kind: 'set', c: 'messages', id: m.id, patch: { folder: 'sent' } }], { from: 'server' });
  await t.ctx.change([{ kind: 'set', c: 'messages', id: m.id, patch: {}, srv: { folder: 'sent' } }], { from: 'server' });
  assert.equal((await t.part.methods.people({ query: 'zed' }))[0].sent, 1);
  await t.stop();
});

test('an account that is removed leaves nothing behind', async () => {
  const t = await setup();
  await t.commit([away()]);
  await t.deliver([mail()]); await t.part.idle();
  assert.equal(t.sent.length, 1);
  await t.part.removeAccount({ id: 'a1' });
  assert.equal((await t.db.get("SELECT COUNT(*) AS n FROM meta WHERE k LIKE 'replied:%'")).n, 0);
  assert.ok(t.gone.length >= 1);
  await t.stop();
});

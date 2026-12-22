// What the person does with arrived mail from outside the app's window: an answer typed in a notification, a choice for
// a sender, and which accounts stay quiet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { classify, ownDomains } from '../src/classify.js';
import { signed } from '../src/arrivals.js';
import { MailError, sleep } from '../src/util.js';

const until = async (fn, what) => { for (let i = 0; i < 600; i++) { const r = await fn(); if (r) return r; await sleep(5); } throw new Error(`Waited too long for ${what}`); };
/** The whole engine with two accounts. Nothing goes over a line: what would be sent lands in `sent`. */
async function setup({ online = true, start = false, texts = {} } = {}) {
  const sent = [], notes = [], gone = [], logs = [], patches = [];
  const host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-person-')), shell: { online: () => online, notify: async (n) => { notes.push(n); }, dismiss: async (id) => { gone.push(id); }, log: (level, text) => logs.push(`${level}: ${text}`) } });
  const engine = await createEngine(host), { ctx } = engine, { store, parts } = ctx;
  engine.on((event, data) => { if (event === 'patch') patches.push(...data.ops); });
  const part = parts.sync.part;
  Object.assign(parts.sync, {
    start() {}, syncAccount: async () => {}, append: async () => ({ uid: 1 }), sender: () => async (account, { raw, envelope }) => { sent.push({ account: account.id, to: envelope.to, from: envelope.from, raw: new TextDecoder().decode(raw) }); return { state: 'sent' }; },
    part: async (id, n) => (id in texts ? { bytes: new TextEncoder().encode(await texts[id]()), type: 'text/html', charset: 'utf-8' } : part(id, n)),
  });
  await store.apply([{ id: 'a1', email: 'alice@aurora.test', name: 'Alice Hale', folders: [], private: { savesSent: true } }, { id: 'a2', email: 'alice@northline.test', name: 'Alice', folders: [], private: {} }].map((item) => ({ kind: 'add', c: 'accounts', item })), { from: 'server' });
  const call = async (method, params) => { const r = await engine.call(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; };
  const add = (...list) => ctx.change(list.map(({ srv = { folder: 'inbox', unread: true, flagged: false, answered: false }, ...item }) => ({ kind: 'add', c: 'messages', item, srv })), { from: 'server' });
  if (start) await engine.start();
  return { engine, ctx, db: ctx.db, store, parts, sent, notes, gone, logs, patches, call, add, outgoing: async () => (await ctx.db.all("SELECT json FROM messages WHERE folder IN ('outbox', 'sent') AND deleted = 0")).map((r) => JSON.parse(r.json)), stop: async () => { await engine.stop(); host.db.close(); assert.deepEqual(logs, []); } };
}
let n = 0;
const mail = (more = {}) => ({ id: `m${++n}`, account: 'a1', folder: 'inbox', thread: `t${n}`, msgid: `x${n}@north.example`, from: { name: 'Priya <b>Nair</b>', email: 'priya@north.example' }, to: [{ name: 'Alice', email: 'alice@aurora.test' }], cc: [{ name: 'Bob', email: 'bob@aurora.test' }], subject: 'Lunch', preview: 'Shall we go at noon?', date: Date.now() - 1000, unread: true, ...more });

// --- an answer from a notification --------------------------------------------------------------------------------
test('an answer typed in a notification is a proper reply, and it goes out', async () => {
  const x = await setup({ start: true }), m = mail({ subject: 'RE: re: Lunch', references: ['one@north.example'], html: '<p>Shall we go <b>at noon</b>?</p>', text: 'Shall we go at noon?' });
  await x.add(m);
  assert.deepEqual(await x.call('notificationAction', { message: m.id, action: 'reply', text: 'Yes <script>alert(1)</script> & more\r\n\r\n\u0007See you ☀️', key: 'k-1', account: 'a1' }), { ok: true });
  const [out] = await until(async () => { const l = await x.outgoing(); return l[0]?.folder === 'sent' && l; }, 'the answer to go out');
  assert.equal(x.sent.length, 1);
  const { raw, to, from, account } = x.sent[0];
  assert.deepEqual([account, from, to], ['a1', 'alice@aurora.test', ['priya@north.example']], 'only the sender, not everybody');
  assert.match(raw, /^Subject: Re: Lunch\r$/m);
  assert.match(raw, /^From: "?Alice Hale"? <alice@aurora\.test>\r$/m);
  assert.match(raw, new RegExp(`^In-Reply-To: <${m.msgid}>\\r$`, 'm'));
  assert.match(raw, new RegExp(`^References: <one@north\\.example>\\s+<${m.msgid}>\\r$`, 'm'));
  assert.deepEqual([out.kind, out.replyTo, out.thread, out.subject, out.sendAt], ['reply', m.id, m.thread, 'Re: Lunch', null]);
  const { html } = await x.store.body(out.id);
  assert.ok(html.startsWith('<p>Yes &lt;script&gt;alert(1)&lt;/script&gt; &amp; more</p><p><br></p><p>See you ☀️</p>'), html);
  assert.match(html, /<div data-quote><p>On [^<]+, Priya &lt;b&gt;Nair&lt;\/b&gt; &lt;priya@north\.example&gt; wrote:<\/p><blockquote><p>Shall we go <b>at noon<\/b>\?<\/p><\/blockquote><\/div>$/);
  await until(async () => (await x.store.message(m.id)).answered, 'the mark on the message');
  assert.equal((await x.store.message(m.id)).unread, false, 'who answers has read it');
  await x.stop();
});

test('the same button pressed twice sends once, also when the second press comes much later or at the same moment', async () => {
  const x = await setup({ start: true }), m = mail(), press = { message: m.id, action: 'reply', text: 'Yes', key: '7f3c-1' };
  await x.add(m);
  await Promise.all([x.call('notificationAction', press), x.call('notificationAction', press)]);
  await until(() => x.sent.length, 'the answer');
  await x.call('notificationAction', press);
  await x.ctx.change([{ kind: 'remove', c: 'messages', id: m.id }], { from: 'server' });
  assert.deepEqual(await x.call('notificationAction', press), { ok: true }, 'it was answered, whatever became of the message');
  await x.call('notificationAction', { ...press, message: m.id, key: '7f3c-1' });
  await sleep(100);
  assert.equal(x.sent.length, 1); assert.equal((await x.outgoing()).length, 1);
  await x.stop();
});

test('an answer without a connection waits in the outbox, with as much of the message as is there', async () => {
  const x = await setup({ online: false }), m = mail({ parts: ['1 html'], replyAddress: { name: 'Desk', email: 'desk@north.example' } }), slow = mail({ parts: ['1 html'] });
  await x.add(m, slow);
  await x.call('notificationAction', { message: m.id, action: 'reply', text: 'Yes' });
  const [out] = await x.outgoing();
  assert.deepEqual([out.folder, out.to], ['outbox', [{ name: 'Desk', email: 'desk@north.example' }]]);
  assert.ok(out.sendAt <= Date.now() && out.sendAt > Date.now() - 5000);
  assert.match((await x.store.body(out.id)).html, /<blockquote><p>Shall we go at noon\?<\/p><\/blockquote>/);
  assert.equal(x.patches.filter((o) => o.kind === 'add' && o.item.id === out.id).length, 1, 'the interface sees it');
  await x.stop();
});

test('the text of the message is fetched for the quote, and it does not have to come', async () => {
  const texts = {}, x = await setup({ texts }), a = mail({ parts: ['1 html'] }), b = mail({ parts: ['1 html'] });
  texts[a.id] = async () => '<p>All of <i>it</i></p>'; texts[b.id] = async () => { throw new MailError('server', 'Not now.'); };
  await x.add(a, b);
  for (const m of [a, b]) await x.call('notificationAction', { message: m.id, action: 'reply', text: 'Yes', key: m.id });
  const quotes = await Promise.all((await x.outgoing()).sort((p, q) => (p.replyTo < q.replyTo ? -1 : 1)).map(async (o) => /<blockquote>.*<\/blockquote>/.exec((await x.store.body(o.id)).html)[0]));
  assert.deepEqual(quotes, ['<blockquote><p>All of <i>it</i></p></blockquote>', '<blockquote><p>Shall we go at noon?</p></blockquote>']);
  await x.stop();
});

test('an answer to a message of your own goes to the same people, and one that cannot be sent says why', async () => {
  const x = await setup(), own = mail({ folder: 'sent', unread: false, from: { name: 'Alice', email: 'Alice@aurora.test' }, to: [{ name: 'Bob', email: 'bob@aurora.test' }], srv: null });
  const nobody = mail({ from: { name: 'System', email: '' } }), draft = mail({ folder: 'drafts' }), press = (message, text = 'Yes') => x.call('notificationAction', { message, action: 'reply', text });
  await x.add(own, nobody, draft);
  await press(own.id);
  assert.deepEqual((await x.outgoing()).filter((m) => m.kind === 'reply').map((m) => m.to), [[{ name: 'Bob', email: 'bob@aurora.test' }]]);
  await assert.rejects(press('unknown'), { code: 'notfound', message: /no longer there/ });
  await assert.rejects(press(draft.id), { code: 'notfound' });
  await assert.rejects(press(nobody.id), { code: 'invalid', message: /address/ });
  await assert.rejects(press(own.id, ' \n '), { code: 'invalid' });
  await x.stop();
});

// --- a choice for a sender ----------------------------------------------------------------------------------------
test('alwaysTo: the choice is kept, and what is in the inbox moves with it', async () => {
  const x = await setup(), from = { name: 'News', email: 'News@Paper.example' }, a = mail({ from, bucket: 'focused' }), b = mail({ from: { email: 'news@paper.example' }, account: 'a2' }), there = mail({ from, bucket: 'other' });
  const archived = mail({ from, folder: 'archive', bucket: 'focused' }), names = mail({ bucket: 'focused', to: [{ name: '', email: 'news@paper.example' }] });
  await x.add(a, b, there, archived, names);
  const buckets = async () => Object.fromEntries((await x.store.messages([a, b, there, archived, names].map((m) => m.id))).map((m) => [m.id, m.bucket]));
  const before = await buckets();
  const { ops } = await x.call('alwaysTo', { email: ' News@paper.example', bucket: 'other' });
  assert.deepEqual(await x.store.docs('buckets'), [{ id: 'news@paper.example', bucket: 'other' }]);
  assert.deepEqual(ops, [{ kind: 'set', c: 'buckets', id: 'news@paper.example', patch: { bucket: 'other' }, old: { bucket: null } },
    ...[a, b].filter((m) => before[m.id] !== 'other').map((m) => ({ kind: 'set', c: 'messages', id: m.id, patch: { bucket: 'other' }, old: { bucket: before[m.id] } }))]);
  assert.deepEqual(await buckets(), { ...before, [a.id]: 'other', [b.id]: 'other', [there.id]: 'other' });
  assert.ok(x.patches.some((o) => o.c === 'buckets' && o.item?.bucket === 'other'), 'the interface is told');
  await x.add(mail({ id: 'new', from }));
  assert.equal((await x.store.message('new')).bucket, 'other', 'and so does what comes later');
  // The other way, and once more: nothing is left to do.
  const back = await x.call('alwaysTo', { email: 'news@paper.example', bucket: 'focused' });
  assert.deepEqual(back.ops[0], { kind: 'set', c: 'buckets', id: 'news@paper.example', patch: { bucket: 'focused' }, old: { bucket: 'other' } });
  assert.equal(back.ops.length, 5);
  assert.deepEqual(await x.call('alwaysTo', { email: 'news@paper.example', bucket: 'focused' }), { ops: [] });
  await x.stop();
});

test('alwaysTo null forgets the choice and leaves the mail where it is; Undo brings both back', async () => {
  const x = await setup(), m = mail(), undo = (ops) => x.call('commit', { ops: ops.toReversed().map(({ kind, c, id, old }) => ({ kind, c, id, patch: old })) });
  await x.add(m);
  const { ops } = await x.call('alwaysTo', { email: 'priya@north.example', bucket: 'other' });
  const forgot = await x.call('alwaysTo', { email: 'priya@north.example', bucket: null });
  assert.deepEqual(forgot.ops, [{ kind: 'set', c: 'buckets', id: 'priya@north.example', patch: { bucket: null }, old: { bucket: 'other' } }]);
  assert.deepEqual(await x.store.docs('buckets'), []);
  assert.equal((await x.store.message(m.id)).bucket, 'other');
  assert.deepEqual(await x.call('alwaysTo', { email: 'priya@north.example' }), { ops: [] });
  await undo(forgot.ops);
  await x.add(mail({ id: 'second' }));
  assert.equal((await x.store.message('second')).bucket, 'other', 'the choice counts again');
  await undo(ops);
  assert.equal((await x.store.message(m.id)).bucket, 'focused');
  await x.add(mail({ id: 'third' }));
  assert.equal((await x.store.message('third')).bucket, 'focused');
  for (const bad of [{ email: 'nobody', bucket: 'other' }, { email: 'a@b.example', bucket: 'archive' }, {}]) await assert.rejects(x.call('alwaysTo', bad), { code: 'invalid' });
  await x.stop();
});

test('alwaysTo for several senders at once, as when many messages are picked', async () => {
  const x = await setup(), from = (email) => ({ name: '', email }), a = mail({ from: from('a@paper.example') }), b = mail({ from: from('B@paper.example') }), c = mail();
  await x.add(a, b, c);
  const { ops } = await x.call('alwaysTo', { emails: ['a@paper.example', 'b@paper.example', 'b@paper.example', ''], bucket: 'other' });
  assert.deepEqual(ops.map((o) => [o.c, o.id]), [['buckets', 'a@paper.example'], ['buckets', 'b@paper.example'], ['messages', a.id], ['messages', b.id]]);
  assert.deepEqual((await x.store.messages([a.id, b.id, c.id])).map((m) => m.bucket === 'other').sort(), [false, true, true]);
  await assert.rejects(x.call('alwaysTo', { emails: [], bucket: 'other' }), { code: 'invalid' });
  await x.stop();
});

// --- quiet accounts -------------------------------------------------------------------------------------------------
test('an account that is muted, or whose notifications are off, gets none; the others do', async () => {
  const x = await setup(), arrive = async (account) => { const m = mail({ account }); await x.add(m); await x.parts.arrivals.arrived(await x.store.account(account), [m]); await x.parts.arrivals.idle(); };
  const count = async () => { x.notes.length = 0; await arrive('a1'); await arrive('a2'); return x.notes.map((o) => o.account); };
  await x.call('commit', { ops: [{ kind: 'set', c: 'accounts', id: 'a1', patch: { notifications: false } }] });
  assert.deepEqual(await count(), ['a2']);
  await x.call('commit', { ops: [{ kind: 'set', c: 'accounts', id: 'a1', patch: { notifications: true } }, { kind: 'set', c: 'accounts', id: 'a2', patch: { muted: true } }] });
  assert.deepEqual(await count(), ['a1']);
  await x.stop();
});

// --- providers that are recognised but not offered in the list --------------------------------------------------------
test('a mail service everybody can use is never taken for the company of the person', () => {
  const accounts = ['a@northwind.example', 'a@web.de', 'a@mail.com', 'a@comcast.net', 'a@yandex.ru', 'a@tuta.com', 'a@gmail.com'].map((email) => ({ email }));
  assert.deepEqual([...ownDomains(accounts)], ['northwind.example']);
  const who = { mine: new Set(['a@web.de']), contacts: new Set(), written: new Set(), threads: new Set(), choices: new Map(), domains: ownDomains(accounts) };
  assert.equal(classify({ from: { email: 'shop@web.de' }, subject: 'Sale', list: true }, who).bucket, 'other', 'a stranger at the same service');
  assert.ok(signed({ 'authentication-results': 'imap.web.de; dkim=pass' }, { email: 'me@firm.example', provider: 'webde', private: {} }), 'and its own check of a sender counts');
});

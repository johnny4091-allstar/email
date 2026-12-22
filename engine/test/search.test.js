import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createSearch, pieces } from '../src/search.js';
import { fold } from '../src/classify.js';
import { MailError, keyedLock, sleep } from '../src/util.js';
import { matches, parseQuery, plain } from '../../js/search.js';
import { searchCtx } from '../../js/select.js';

const HIDDEN = ['trash', 'junk', 'outbox'], DAY = 864e5, NOW = Date.now();
/** The parts of the engine that search needs, with a provider that answers what the test says. */
async function setup({ find = async () => ({ ids: [], more: false }), online = true } = {}) {
  const events = [], host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-search-')), shell: { online: () => online } });
  const db = await openDb(host), emit = (e, d) => events.push([e, d]), store = createStore({ db, emit });
  await store.firstRun();
  const ctx = { host, db, store, emit, lock: keyedLock(), log: (l, t) => { throw new Error(`${l}: ${t}`); }, parts: { sync: { find } }, change: (ops, { from = 'server' } = {}) => store.apply(ops, { from }) };
  const accounts = [
    { id: 'a1', email: 'alice@aurora.test', name: 'Alice Hale', provider: 'imap', label: 'Home', folders: [{ id: 'f-trips', name: 'Trips' }, { id: 'f-cafe', name: 'Café' }] },
    { id: 'a2', email: 'alice@northline.test', name: 'Alice', provider: 'gmail', label: 'Work', folders: [{ id: 'f-timber', name: 'Timber' }] },
  ];
  await store.apply(accounts.map((item) => ({ kind: 'add', c: 'accounts', item })), { from: 'server' });
  const part = createSearch(ctx), run = part.methods.search;
  const categories = await store.docs('categories');
  /** What js/search.js and js/select.js say for a list of messages: ids, newest first. */
  const truth = (messages, q, { account = 'all' } = {}) => {
    const groups = parseQuery(q), wide = groups.flat().some((t) => !t.neg && (t.key === 'in' || t.key === 'folder')), names = { ...searchCtx({ accounts, categories }), now: NOW };
    return messages.filter((m) => (account === 'all' || m.account === account) && (wide || !HIDDEN.includes(m.folder)) && matches(m, groups, names)).sort((a, b) => b.date - a.date).map((m) => m.id);
  };
  const add = (messages, from = 'server') => ctx.change(messages.map((m) => ({ kind: 'add', c: 'messages', item: { ...m, ...(m.html !== undefined && { text: plain(m.html) }) }, srv: { folder: m.folder } })), { from });
  const all = async (q, params = {}) => { // every page
    const ids = [];
    let r = await run({ query: q, limit: 500, ...params });
    ids.push(...r.ids);
    while (r.more) { assert.ok(ids.length < 100000); const last = ids.at(-1) ?? 'none'; r = await run({ query: q, limit: 500, ...params, after: last }); ids.push(...r.ids); }
    return ids;
  };
  return { host, db, store, ctx, part, run, all, add, truth, accounts, events, stop: async () => { await part.stop(); host.db.close(); } };
}

// --- made-up mail -------------------------------------------------------------------------------------------
function random(seed) { let s = seed; const next = () => ((s = (Math.imul(s, 48271) >>> 0) % 2147483647) / 2147483647); return { next, int: (n) => Math.floor(next() * n), of: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p }; }
const WORDS = ('window windows schedule reschedule cabin elevation elevations invoice invoices final permit timber larch shed watershed bread lunch train station receipt order reorder ticket meeting agenda minutes note notes paper kite map maps '
  + 'harbour coast ridge shelter follow-up e-mail 204 INV2044 v2.1 10:30 $45 R&D C++ AT&T a I in at to re: fw: node.js snake_case don\'t x@y.example https://x.example/a?b=1 co-op <tag> &amp; "quoted" 50% (draft) #42').split(' ');
const PEOPLE = [['Priya Nair', 'priya@northline.example'], ['Tomas Berg', 'tomas.berg@northline.example'], ['Amara Osei', 'amara_osei@post.example'], ['', 'no-reply@shop.example'], ['Harbour Cycles', 'hello@harbour-cycles.example'], ['Leo F.', 'leo+work@fontaine.example'], ['Alice Hale', 'alice@aurora.test']].map(([name, email]) => ({ name, email }));
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function madeUp(r, i, words = WORDS) {
  const say = (n) => Array.from({ length: n }, () => r.of(words)).join(' '), account = r.of(['a1', 'a1', 'a2']);
  const some = (n) => Array.from({ length: r.int(n) }, () => r.of(PEOPLE));
  const body = Array.from({ length: 1 + r.int(4) }, () => `<p>${esc(say(1 + r.int(12)))}</p>`).join('') + (r.chance(0.2) ? '<a href="https://x.example/hidden">here</a>' : '');
  return {
    id: `m${i}`, account, folder: r.of(['inbox', 'inbox', 'inbox', 'archive', 'sent', 'trash', 'junk', account === 'a1' ? 'f-trips' : 'f-timber', 'f-cafe']), thread: `t${i % 50}`,
    from: r.of(PEOPLE), to: some(3), cc: some(2), bcc: some(2), subject: say(1 + r.int(5)), date: NOW - r.int(400 * 24) * 36e5 - i, unread: r.chance(0.3), flagged: r.chance(0.1), pinned: r.chance(0.05),
    importance: r.chance(0.1) ? 'high' : 'normal', categories: r.chance(0.3) ? [r.of(['c-red', 'c-green', 'c-blue', 'c-gone'])] : [], attachments: r.chance(0.2) ? [{ id: 'x', name: `${r.of(words)} ${r.of(words)}.pdf`, size: 10 }] : [],
    snoozedUntil: r.chance(0.05) ? NOW + (r.chance(0.5) ? DAY : -DAY) : null, ...(r.chance(0.05) && { invite: { title: 'x' } }), preview: '', html: body,
  };
}
const FIXED = ['is:unread', 'is:read', 'is:flagged', 'is:pinned', 'is:important', 'is:snoozed', 'is:nonsense', 'is:constructor', 'has:attachment', 'has:link', 'has:invite', 'has:nonsense', 'in:inbox', 'in:archive', 'in:trash', 'in:anywhere', 'in:trips', 'in:snoozed', 'in:flagged', 'folder:sent', 'in:zzz',
  'label:urgent', 'label:c-gone', 'category:o', 'account:gmail', 'account:alice', 'account:zzz', 'before:2026-06-01', 'after:2026-03', 'since:2026/08/15', 'on:today', 'on:yesterday', 'before:nonsense', 'after:nonsense', 'on:nonsense', 'older_than:3m', 'newer_than:2w', 'newer_than:x', 'filename:pdf', 'from:'];
function question(r, messages) {
  const cut = (text) => { const a = r.int(text.length), b = a + 1 + r.int(12); return text.slice(a, b).trim().replace(/"/g, '') || 'a'; };
  const text = () => { const m = r.of(messages), line = `${m.subject} ${m.from.name} ${m.from.email} ${m.to.map((p) => `${p.name} ${p.email}`).join(' ')} ${plain(m.html)} ${m.attachments.map((a) => a.name).join(' ')}`; return cut(line); };
  const one = () => {
    const neg = r.chance(0.15) ? '-' : '';
    if (r.chance(0.35)) return neg + r.of(FIXED);
    if (r.chance(0.35)) return `${neg}"${text()}"`;
    if (r.chance(0.3)) return `${neg}${r.of(['from', 'to', 'cc', 'subject', 'filename', 'ticket'])}:"${text()}"`;
    return neg + (r.chance(0.5) ? text().split(/\s/)[0] : r.of(WORDS));
  };
  const parts = Array.from({ length: 1 + r.int(3) }, one);
  return parts.join(r.chance(0.25) ? ' OR ' : ' ');
}

test('the answer is what js/search.js says, for generated messages and queries', async () => {
  const { add, all, truth, stop } = await setup(), r = random(7), messages = Array.from({ length: 700 }, (_, i) => madeUp(r, i));
  await add(messages);
  for (let i = 0; i < 700; i++) {
    const q = question(r, messages), account = r.chance(0.2) ? 'a2' : 'all';
    assert.deepEqual(await all(q, { account }), truth(messages, q, { account }), q);
  }
  for (const q of FIXED) assert.deepEqual(await all(q), truth(messages, q), q);
  await stop();
});

test('the generated questions are worth asking: most find something, none finds everything', async () => {
  const { truth, stop } = await setup(), r = random(7), messages = Array.from({ length: 700 }, (_, i) => madeUp(r, i));
  const counts = Array.from({ length: 700 }, () => truth(messages, question(r, messages)).length);
  assert.ok(counts.filter((n) => n > 0).length > 350, `${counts.filter((n) => n > 0).length} of 700 found something`);
  assert.ok(new Set(counts).size > 60, 'answers of many sizes');
  await stop();
});

const mail = (id, more = {}) => ({ id, account: 'a1', folder: 'inbox', thread: id, from: { name: 'Priya Nair', email: 'priya@northline.example' }, to: [], cc: [], bcc: [], subject: 'Hello', date: NOW - 1000 * Number(String(id).replace(/\D/g, '') || 0), unread: false, flagged: false, attachments: [], categories: [], preview: '', html: '<p>text</p>', ...more });
const foldAll = (m) => ({ ...m, subject: fold(m.subject), from: { name: fold(m.from.name), email: fold(m.from.email) }, html: fold(m.html), attachments: m.attachments.map((a) => ({ ...a, name: fold(a.name) })) });

test('accents, other alphabets and scripts without spaces', async () => {
  const { add, all, truth, stop } = await setup();
  const messages = [
    mail('m1', { subject: 'Die Façade in Zürich', html: '<p>Größe und Straße, Ærø, naïve café</p>' }), mail('m2', { subject: 'Facade', from: { name: 'Zoë Müller', email: 'zoe@x.example' } }),
    mail('m3', { subject: '東京駅の予約確認', html: '<p>明日の会議は東京駅の近くで行います。資料を送ってください。</p>' }), mail('m4', { subject: '会议通知', html: '<p>我们明天在北京开会，请准时参加。発表</p>' }),
    mail('m5', { subject: 'ใบแจ้งหนี้', html: '<p>กรุณาชำระเงินภายในวันศุกร์ ขอบคุณครับ</p>' }), mail('m6', { subject: 'Встреча в Москве', html: '<p>Привет! ЁЛКА йогурт</p>' }), mail('m7', { subject: 'Συνάντηση στην ΟΔΟΣ', html: '<p>οδός</p>' }),
    mail('m8', { subject: '회의 일정', html: '<p>내일 회의가 있습니다</p>' }), mail('m9', { subject: 'חשבונית مرحبا', html: '<p>שלום فاتورة</p>' }), mail('m10', { subject: 'Party 🎉', html: '<p>5 € 100% C++</p>', attachments: [{ id: 'x', name: 'Übersicht 報告書.pdf' }] }),
  ];
  await add(messages);
  const finds = async (q, ...ids) => assert.deepEqual(await all(q), ids, q);
  await finds('facade', 'm1', 'm2'); await finds('FAÇADE', 'm1', 'm2'); await finds('zurich', 'm1'); await finds('grosse'); await finds('große', 'm1'); await finds('naive cafe', 'm1');
  await finds('from:muller', 'm2'); await finds('from:"zoe mull"', 'm2');
  await finds('東京', 'm3'); await finds('京駅', 'm3'); await finds('会議', 'm3'); await finds('资料'); await finds('subject:予約', 'm3'); await finds('北京 开会', 'm4'); await finds('東京 -予約'); await finds('-東京 subject:会议', 'm4'); await finds('"東京駅の近く"', 'm3');
  await finds('ชำระเงิน', 'm5'); await finds('วันศุกร์', 'm5'); await finds('москве', 'm6'); await finds('елка', 'm6'); await finds('οδος', 'm7'); await finds('회의', 'm8'); await finds('회의가', 'm8'); await finds('שלום', 'm9'); await finds('فاتورة', 'm9');
  await finds('🎉', 'm10'); await finds('€', 'm10'); await finds('c++', 'm10'); await finds('100%', 'm10'); await finds('filename:ubersicht', 'm10'); await finds('filename:報告', 'm10'); await finds('報告書 party', 'm10');
  // For everything that is on the device the answer is that of js/search.js for the same text without accents.
  const plainText = messages.map(foldAll), r = random(3);
  for (let i = 0; i < 400; i++) {
    const m = r.of(messages), text = `${m.subject} ${plain(m.html)} ${m.from.name}`, chars = [...text], at = r.int(chars.length), q = `${r.chance(0.1) ? '-' : ''}"${chars.slice(at, at + 1 + r.int(6)).join('').replace(/"/g, '')}"`;
    if (!q.replace(/["\s-]/g, '')) continue;
    assert.deepEqual(await all(q), truth(plainText, fold(q)), q);
  }
  await stop();
});

test('scripts without spaces are found in the text when there are too many of them to keep in memory', async () => {
  const { add, all, truth, stop } = await setup(), r = random(5), signs = [...'東京都大阪府会議資料予約確認明日今日書類送付請求金額支払電車駅前近'];
  const run = (n) => Array.from({ length: n }, () => r.of(signs)).join('');
  const messages = Array.from({ length: 900 }, (_, i) => mail(`m${i}`, { subject: run(8), html: `<p>${run(4000)} abc${i}</p>` }));
  await add(messages);
  for (let i = 0; i < 12; i++) { const q = `${run(3)}${i % 3 ? '' : ` abc${i}`}`; assert.deepEqual(await all(q), truth(messages, q), q); }
  await stop();
});

test('words that arrive, change and go after the first search', async () => {
  const { add, all, store, db, ctx, part, stop } = await setup();
  await add([mail('m1', { html: '<p>larch</p>' })]);
  assert.deepEqual(await all('larch'), ['m1']);
  await add([mail('m2', { html: '<p>quokkaland</p>' })]);
  assert.deepEqual(await all('okkal'), ['m2']);
  await store.apply([{ kind: 'set', c: 'messages', id: 'm1', patch: { subject: 'Wombats', html: '<p>numbat</p>', text: 'numbat' } }], { from: 'server' });
  assert.deepEqual([await all('numbat'), await all('wombat'), await all('larch')], [['m1'], ['m1'], []]);
  await store.apply([{ kind: 'remove', c: 'messages', id: 'm2' }], { from: 'server' });
  assert.deepEqual(await all('quokkaland'), []);
  // A draft written here has only its HTML.
  const changes = await ctx.change([{ kind: 'add', c: 'messages', item: mail('m3', { folder: 'drafts', html: '<p>Dear <b>plat</b>ypus &amp; co</p>', preview: 'Dear' }) }], { from: 'engine' });
  await part.onCommit(changes);
  assert.deepEqual([await all('dear'), await all('co')], [['m3'], ['m3']]);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM words WHERE words MATCH 'platypus OR plat'")).n, 1);
  await stop();
});

test('pages follow each other without gaps or repeats, also after a restart', async () => {
  const { add, run, truth, ctx, stop } = await setup(), messages = Array.from({ length: 1234 }, (_, i) => mail(`m${i}`, { date: NOW - Math.floor(i / 7) * 1000, subject: i % 3 ? 'paper kite' : 'harbour', flagged: i % 5 === 0 }));
  await add(messages);
  for (const q of ['paper', 'is:flagged', 'pap OR is:flagged', 'from:priya']) {
    const want = new Set(truth(messages, q)), seen = [];
    let r = await run({ query: q, limit: 70 });
    for (;;) { seen.push(...r.ids); assert.equal(r.ids.length, r.messages.length); if (!r.more) break; r = await run({ query: q, limit: 70, after: r.ids.at(-1) ?? seen.at(-1) }); }
    assert.equal(new Set(seen).size, seen.length, 'nothing twice'); assert.deepEqual(new Set(seen), want);
  }
  const first = await run({ query: 'paper', limit: 50 }), again = createSearch(ctx);
  const next = await again.methods.search({ query: 'paper', limit: 50, after: first.ids.at(-1) }), rest = await run({ query: 'paper', limit: 50, after: first.ids.at(-1) });
  assert.deepEqual(next.ids, rest.ids);
  await again.stop(); await stop();
});

test('deleted and junk only when asked for; account and folder', async () => {
  const { add, all, stop } = await setup();
  await add([mail('m1'), mail('m2', { folder: 'trash' }), mail('m3', { folder: 'junk' }), mail('m4', { folder: 'archive', account: 'a2' }), mail('m5', { folder: 'outbox' }), mail('m6', { snoozedUntil: NOW + DAY }), mail('m7', { flagged: true })]);
  assert.deepEqual(await all('hello'), ['m1', 'm4', 'm6', 'm7']);
  assert.deepEqual(await all('hello in:trash'), ['m2']);
  assert.deepEqual(await all('hello in:junk'), ['m3']);
  assert.deepEqual(await all('hello in:anywhere'), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
  assert.deepEqual(await all('hello -in:inbox'), ['m4']);
  assert.deepEqual(await all('hello', { account: 'a2' }), ['m4']);
  assert.deepEqual(await all('hello', { folder: 'trash' }), ['m2']);
  assert.deepEqual(await all('hello', { folder: 'flagged' }), ['m7']);
  assert.deepEqual(await all('hello', { folder: 'snoozed' }), ['m6']);
  assert.deepEqual(await all('hello', { account: 'gone' }), []);
  await stop();
});

test('nothing a person types breaks the search', async () => {
  const { add, all, stop } = await setup();
  await add([mail('m1', { subject: 'Plain' })]);
  for (const q of ['"', '""', "'", "' OR 1=1 --", '*', '%', '_', '\\', 'a* NEAR(b)', '{subject} : x', '^a', '(', ')', '-', '--', ':', 'from:', '-from:', 'OR', 'OR OR', 'a OR', 'NOT', 'AND', 'subject:"', '\0', '\ud83d', 'x'.repeat(5000), 'a '.repeat(600), '"a b" '.repeat(100), 'in:', 'label:%', 'label:"', 'before:9999999999', 'on:0', 'older_than:99999999999999y', '\u0301', 'ß', 'İ']) await all(q);
  assert.deepEqual(await all('plain'), ['m1']);
  await stop();
});

const settled = async (fn) => { for (let i = 0; i < 300; i++) { if (await fn()) return; await sleep(10); } assert.fail('waited too long'); };

test('the provider adds what is not on the device', async () => {
  const asked = [];
  let hits = [mail('m9', { subject: 'Kite from the server', html: undefined, preview: 'first lines' }), mail('m8', { subject: 'Other', html: undefined, preview: 'text not here' }), mail('m7', { folder: 'trash', subject: 'Kite deleted' }), mail('m6', { from: { name: 'Leo', email: 'leo@x.example' }, subject: 'Kite' })];
  const t = await setup({ find: async (a, o) => { asked.push([a.id, o]); if (a.id !== 'a1') throw new MailError('offline', 'No connection to this mailbox.'); await t.add(hits); return { ids: hits.map((m) => m.id), more: false }; } });
  await t.add([mail('m1', { subject: 'Kite here' })]);
  const r = await t.run({ query: 'kite from:priya' });
  assert.deepEqual([r.ids, r.more, r.searching], [['m1'], true, true]);
  await settled(() => t.events.some(([e, d]) => e === 'search' && d.done));
  const news = t.events.filter(([e]) => e === 'search').map(([, d]) => d), found = news.flatMap((d) => d.ids);
  assert.deepEqual(found.sort(), ['m8', 'm9'], 'm8: its text is not here, so the provider is believed; m7 is deleted; m6 is from somebody else');
  assert.ok(news.every((d) => d.query === 'kite from:priya' && d.messages.length === d.ids.length));
  assert.deepEqual(news.at(-1).failed, [{ account: 'a2', message: 'No connection to this mailbox.' }]);
  assert.deepEqual(asked.map(([a]) => a).sort(), ['a1', 'a2']);
  assert.equal(asked[0][1].query[0][0].value, 'kite');
  const next = await t.run({ query: 'kite from:priya', after: 'm1' });
  assert.deepEqual([next.ids, next.more], [['m8', 'm9'], false], 'the next page has them too');
  await t.stop();
});

test('asking the provider for more pages', async () => {
  const old = Array.from({ length: 250 }, (_, i) => mail(`m${i + 10}`, { subject: `Kite ${i}` })), limits = [];
  const t = await setup({ find: async (a, { limit }) => { if (a.id !== 'a1') return { ids: [], more: false }; limits.push(limit); const list = old.slice(0, limit); await t.add(list); return { ids: list.map((m) => m.id), more: limit < old.length }; } });
  const ids = [];
  let r = await t.run({ query: 'kite' });
  while (r.more) { ids.push(...r.ids); r = await t.run({ query: 'kite', after: ids.at(-1) ?? 'none' }); }
  ids.push(...r.ids);
  assert.equal(ids.length, 250); assert.equal(new Set(ids).size, 250); assert.deepEqual(limits, [100, 300]);
  await t.stop();
});

test('a search that was replaced or stopped says nothing any more', async () => {
  let release;
  const signals = [], t = await setup({ find: async (a, { signal, query }) => { signals.push(signal); if (query[0][0].value === 'kite') await new Promise((go) => { release = go; }); await t.add([mail('m5', { subject: 'Kite late' })]); return { ids: ['m5'], more: true }; } });
  await t.add([mail('m1', { subject: 'Kite' }), mail('m2', { subject: 'Shelter' })]);
  // Typing: only the last answer counts.
  const quick = await Promise.allSettled(['k', 'ki', 'kit', 'kite'].map((query) => t.run({ query })));
  assert.deepEqual(quick.map((x) => (x.status === 'fulfilled' ? x.value.ids.length : x.reason.code)), ['cancelled', 'cancelled', 'cancelled', 1]);
  assert.equal(signals.length, 0, 'the provider is not asked for every letter');
  await settled(() => release);
  await t.run({ query: 'shelter' });
  assert.ok(signals[0].aborted);
  await assert.rejects(t.run({ query: 'kite', after: 'm1' }), { code: 'cancelled' });
  release();
  await t.run({ stop: true });
  const before = t.events.length;
  await sleep(400);
  assert.deepEqual(t.events.slice(before).filter(([e]) => e === 'search'), []);
  assert.ok(t.events.every(([e, d]) => e !== 'search' || !d.ids.length));
  await t.stop();
});

test('without a connection the device still answers, and says so', async () => {
  const t = await setup({ online: false, find: () => assert.fail('asked while offline') });
  await t.add([mail('m1')]);
  const r = await t.run({ query: 'hello' });
  assert.deepEqual(r.ids, ['m1']);
  await settled(() => t.events.some(([e, d]) => e === 'search' && d.done && d.failed.length === 2 && /offline/.test(d.failed[0].message)));
  await t.stop();
});

test('pieces: what must be a whole word', () => {
  assert.deepEqual(pieces('a@b.c').map((p) => [p.text, p.left, p.right]), [['a', false, true], ['b', true, true], ['c', true, false]]);
  assert.deepEqual(pieces('東京abc').map((p) => p.runOn), [false]);
});

test('quick with 20,000 messages', async () => {
  const { add, run, stop } = await setup(), r = random(11), list = Array.from({ length: 20000 }, (_, i) => madeUp(r, i));
  for (let i = 0; i < list.length; i += 1000) await add(list.slice(i, i + 1000));
  await run({ query: 'x' });
  const times = {};
  for (const q of ['wind', 'invoice final', 'from:priya', 'is:unread', 'has:attachment', 'subject:larch', '"paper kite"', 'timber -shed', 'in:trash permit', 'is:flagged']) {
    let best = Infinity;
    for (let i = 0; i < 3 || (best >= 120 && i < 20); i++) { const t = performance.now(); await run({ query: q }); best = Math.min(best, performance.now() - t); } // other tests run at the same moment
    times[q] = Math.round(best);
  }
  assert.ok(Object.values(times).every((x) => x < 120), JSON.stringify(times)); // 50 ms is the aim; a busy computer gets some room
  await stop();
});

// Gmail: one message in All Mail, and labels that look like folders. Against a small server that behaves like it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tuning } from '../src/sync/line.js';
import { fakeGmail } from './sync-gmail.js';
import { DAY, app, closeAll, letter, sleep, until } from './sync-kit.js';

Object.assign(tuning, { grace: 0, young: 0, later: 300, pauses: [60, 100, 200] });
const cases = [], it = (name, fn) => cases.push([name, { timeout: 40000 }, async () => {
  const open = [], own = (x) => { open.push(x); return x; }, g = own(await fakeGmail());
  try {
    await fn({ g, own, start: async (more = {}, options) => own(await app({ user: g.user, port: g.port, pass: g.pass, private: { savesSent: true }, ...more }, options)) });
    assert.equal(g.problem, undefined);
  } finally { await closeAll(open); }
}]);
const add = (g, subject, options = {}) => g.add(letter({ subject, date: options.date }), options), labels = (m) => [...m.labels].sort().join(' ');
/** What the app shows must be true at Gmail, for every message, and every message must be there once. */
async function differences(g, x) {
  const names = new Map((await x.ctx.db.all('SELECT ui, path FROM folders')).map((r) => [r.ui, r.path])), out = [], here = await x.all(), rows = await x.ctx.db.all('SELECT id, srv FROM messages WHERE deleted = 0');
  const eid = new Map(rows.map((r) => [r.id, JSON.parse(r.srv || '{}').eid])), by = new Map();
  for (const m of here) { const k = eid.get(m.id); if (by.has(k)) out.push(`twice: ${m.subject}`); by.set(k, m); }
  for (const m of g.messages) {
    const a = by.get(m.id), s = g.subject(m); by.delete(m.id);
    if (!a) { out.push(`missing: ${s}`); continue; }
    const ok = m.at !== 'all' ? a.folder === { trash: 'trash', spam: 'junk' }[m.at] : m.labels.has('\\Inbox') ? a.folder === 'inbox' : m.labels.has('\\Drafts') ? a.folder === 'drafts' : a.folder === 'sent' ? m.labels.has('\\Sent') : a.folder === 'archive' || m.labels.has(names.get(a.folder));
    if (!ok) out.push(`${s}: ${a.folder} here, ${m.at} ${labels(m)} there`);
    if (a.unread === m.flags.has('\\Seen') || a.flagged !== m.labels.has('\\Starred')) out.push(`flags: ${s}`);
  }
  return [...out, ...[...by.values()].map((m) => `only here: ${m.subject}`)];
}
async function agree(g, x) {
  let d;
  await until(async () => { await x.pass({ fail: true }); d = await differences(g, x); return !d.length; }, 'both sides to agree', 12000).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify([d, x.errors(), x.toasts(), g.log.slice(-10)])}`); });
  assert.deepEqual(await x.check(), { dup: 0, orphans: 0, lost: 0 }); assert.deepEqual(x.errors(), []);
}

it('one message is one row, whatever its labels, and folders have their right names', async ({ g, start }) => {
  for (let i = 0; i < 260; i++) add(g, `Mail ${i}`, { labels: i % 2 ? ['\\Inbox'] : [], date: Date.now() - i * 3600e3 });
  add(g, 'Labelled', { labels: ['Work'] }); add(g, 'Both', { labels: ['Work', 'Home/Bills', '\\Inbox', '\\Starred', '\\Important'] }); add(g, 'Out', { labels: ['\\Sent'] }); add(g, 'Bad', { labels: [], at: 'spam' });
  g.label('Töne & mehr');
  const x = await start(); await x.idle(); await agree(g, x);
  assert.equal((await x.all()).length, 264);
  const { folders } = await x.ctx.store.account(x.id);
  assert.deepEqual(folders.map((f) => [f.name, folders.find((p) => p.id === f.parent)?.name]).sort(), [['Bills', 'Home'], ['Home', undefined], ['Töne & mehr', undefined], ['Work', undefined]]);
  assert.equal((await x.find('Both')).folder, 'inbox'); assert.equal((await x.find('Both')).flagged, true);
  assert.equal((await x.find('Labelled')).folder, folders.find((f) => f.name === 'Work').id);
  const first = x.events.filter(([n]) => n === 'patch').flatMap(([, d]) => d.ops).filter((o) => o.kind === 'add' && o.c === 'messages').slice(0, 40).map((o) => o.item.folder);
  assert.ok(first.every((f) => f === 'inbox'), 'the inbox is shown first');
  assert.equal(g.log.filter((l) => /^UID FETCH .*ENVELOPE/.test(l)).length <= 6, true, 'labels are not read one by one');
});

it('archive, label, delete: only what was asked for happens', async ({ g, start }) => {
  for (const [s, l] of [['A', ['\\Inbox']], ['B', ['\\Inbox', 'Work', 'Family']], ['C', ['\\Inbox']], ['D', ['Work', 'Family']], ['E', ['\\Inbox', 'Work']], ['F', ['Work']], ['G', []]]) add(g, s, { labels: l });
  const x = await start(); await x.idle();
  const f = async (n) => (await x.folder(n)).id, id = async (s) => (await x.find(s)).id, ids = Object.fromEntries((await x.all()).map((m) => [m.subject, m.id])), at = (s) => g.find(s)[0];
  await x.commit({ id: ids.A, patch: { folder: 'archive' } }, { id: ids.B, patch: { folder: 'archive', unread: false } }, { id: ids.C, patch: { folder: await f('Work'), flagged: true } }, { id: ids.D, patch: { folder: await f('Family') } }, { id: ids.E, patch: { folder: 'trash' } }, { id: ids.G, patch: { folder: 'inbox' } });
  await until(async () => at('E').at === 'trash' && labels(at('G')) === '\\Inbox', 'the labels'); await agree(g, x);
  assert.deepEqual(['A', 'B', 'C', 'D', 'F'].map((s) => labels(at(s))), ['', 'Family Work', 'Work \\Starred', 'Family', 'Work'].map((s) => s.split(' ').sort().join(' ')));
  assert.equal((await x.find('B')).folder, 'archive', 'archived with its labels, it stays where the person put it');
  assert.equal(await id('E'), ids.E);
  // Delete for good: from the inbox, by the way of Trash.
  await x.commit({ kind: 'remove', id: ids.E }, { kind: 'remove', id: ids.G }); await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1');
  await x.pass(); await until(() => !g.find('E').length && !g.find('G').length, 'the deletion');
  // A label is removed: its messages stay.
  await x.commit({ c: 'accounts', id: x.id, patch: { folders: (await x.ctx.store.account(x.id)).folders.filter((q) => q.name !== 'Work') } });
  await x.pass(); await x.pass(); await until(() => !g.labels.includes('Work'), 'the label to go'); await agree(g, x);
  assert.equal((await x.find('F')).folder, 'archive'); assert.equal((await x.find('F')).id, ids.F); assert.equal(g.messages.length, 5);
  assert.deepEqual(x.toasts(), []);
});

it('changes made at Gmail are followed, and everything the person added stays', async ({ g, start }) => {
  const got = [];
  for (const s of ['A', 'B', 'C', 'D', 'E']) add(g, s);
  const x = await start({}, { arrivals: { arrived: (_, l) => { got.push(...l.map((m) => m.subject)); } } }); await x.idle(); await sleep(300);
  const old = await x.find('B'); await x.commit({ id: old.id, patch: { categories: ['c-red'], pinned: true } });
  const at = (s) => g.find(s)[0];
  g.change(at('A'), (m) => { m.labels.delete('\\Inbox'); }); g.label('New'); g.change(at('B'), (m) => { m.labels.delete('\\Inbox'); m.labels.add('New'); }); g.change(at('C'), (m) => { m.at = 'trash'; m.labels.clear(); }); g.change(at('D'), (m) => { m.flags.add('\\Seen'); m.labels.add('\\Starred'); });
  add(g, 'Fresh'); add(g, 'Filtered', { labels: ['New'] });
  await until(() => x.find('Fresh'), 'new mail'); await agree(g, x);
  const now = await x.find('B'); assert.deepEqual([now.id, now.categories, now.pinned, now.folder], [old.id, ['c-red'], true, (await x.folder('New')).id]);
  assert.deepEqual(got, ['Fresh'], 'only what is in the inbox is announced');
  g.change(at('C'), (m) => { m.at = 'all'; m.labels.add('\\Inbox'); }); g.messages.splice(g.messages.indexOf(at('E')), 1); g.settle(); await agree(g, x);
  assert.equal((await x.find('C')).folder, 'inbox'); assert.deepEqual(got, ['Fresh'], 'mail that comes back is not new');
});

it('drafts are replaced, and what Gmail files in Sent by itself becomes our message', async ({ g, start }) => {
  const x = await start(), account = await x.ctx.store.account(x.id), id = 'm-draft', msgid = 'plan@example.test', raw = (s) => new TextEncoder().encode(letter({ subject: s, id: msgid }));
  await x.idle();
  await x.commit({ kind: 'add', item: { id, account: x.id, folder: 'drafts', subject: 'v', from: {}, to: [], date: Date.now(), msgid, unread: false } });
  for (const v of ['v1', 'v2', 'v3']) await x.sync.append(account, 'drafts', raw(v), { flags: ['\\Draft', '\\Seen'], message: id });
  await x.pass(); await until(() => g.messages.length === 1, 'the old versions to go');
  assert.deepEqual([g.subject(g.messages[0]), labels(g.messages[0])], ['v3', '\\Drafts']);
  await x.commit({ id, patch: { folder: 'sent' } }); await sleep(700); await x.pass();
  assert.equal((await x.find('v3'))?.folder ?? (await x.all())[0].folder, 'sent', 'sent mail must never look like a draft again'); assert.deepEqual(x.toasts(), []);
  g.add(letter({ subject: 'Final', id: msgid }), { labels: ['\\Sent'], flags: ['\\Seen'] });
  await x.pass(); await x.pass(); await until(() => g.messages.length === 1, 'the draft to go');
  const all = await x.all(); assert.deepEqual(all.map((m) => [m.id, m.folder]), [[id, 'sent']]);
  assert.deepEqual(await x.check(), { dup: 0, orphans: 0, lost: 0 });
  // A draft that is thrown away while it is being uploaded does not come back as mail.
  await x.commit({ kind: 'add', item: { id: 'm-2', account: x.id, folder: 'drafts', subject: 'w', from: {}, to: [], date: Date.now(), msgid: 'w@example.test', unread: false } });
  const p = x.sync.append(account, 'drafts', new TextEncoder().encode(letter({ subject: 'w', id: 'w@example.test' })), { message: 'm-2' }); await x.commit({ kind: 'remove', id: 'm-2' }); await p;
  await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1'); await x.pass(); await x.pass();
  await until(() => !g.find('w').length, 'the thrown away draft to go'); assert.equal((await x.all()).length, 1);
});

it('older mail, search, conversations, and text on demand', async ({ g, start }) => {
  for (let i = 0; i < 8; i++) add(g, `Old ${i}`, { labels: i < 4 ? ['\\Inbox'] : i < 6 ? ['Work'] : [], date: Date.now() - (200 + i) * DAY });
  const q = add(g, 'Question', { thread: '555' }); g.add(letter({ subject: 'Something else entirely' }), { labels: ['\\Sent'], thread: '555' }); g.add(letter({ subject: 'Treasure', body: 'the golden map' }), { labels: [], date: Date.now() - 300 * DAY });
  const x = await start(); await x.idle();
  assert.deepEqual(await x.subjects(), ['Question', 'Something else entirely']); assert.equal((await x.ctx.store.counts())[x.id].inbox.total, 5);
  assert.equal(new Set((await x.all()).map((m) => m.thread)).size, 1);
  const work = (await x.folder('Work')).id;
  await x.call('older', { account: x.id, folder: work }); assert.deepEqual((await x.subjects(work)), ['Old 4', 'Old 5']);
  await x.call('older', { account: x.id, folder: 'inbox', before: q.date }); assert.equal((await x.all('inbox')).length, 5);
  const hit = await x.sync.find(await x.ctx.store.account(x.id), { query: [[{ key: null, value: 'golden map' }]] });
  assert.deepEqual((await x.ctx.store.messages(hit.ids)).map((m) => m.subject), ['Treasure']);
  await x.call('older', { account: x.id, folder: 'archive' }); assert.deepEqual(await x.subjects('archive'), ['Old 6', 'Old 7', 'Treasure']);
  assert.match(new TextDecoder().decode(await x.sync.raw(hit.ids[0])), /golden map/);
  assert.equal(new TextDecoder().decode((await x.sync.part(hit.ids[0], '1')).bytes).trim(), 'the golden map');
});

it('a label that is renamed or deleted at Gmail takes no message out of sight', async ({ g, start }) => {
  for (const [s, l] of [['A', ['Work']], ['B', ['Work', 'Family']], ['C', ['Family']], ['D', ['\\Inbox', 'Family']], ['E', []]]) add(g, s, { labels: l });
  const x = await start(); await x.idle(); await agree(g, x);
  const old = await x.find('A'); await x.commit({ id: old.id, patch: { pinned: true } });
  g.relabel('Work', 'Clients'); await x.pass(); await agree(g, x);
  const now = await x.find('A'); assert.deepEqual([now.id, now.pinned, now.folder], [old.id, true, (await x.folder('Clients')).id]);
  g.relabel('Family'); await x.pass(); await agree(g, x);
  const folders = new Set(['inbox', 'archive', ...(await x.ctx.store.account(x.id)).folders.map((f) => f.id)]);
  assert.deepEqual((await x.all()).filter((m) => !folders.has(m.folder)), [], 'every message is in a folder that exists');
  assert.equal((await x.find('C')).folder, 'archive'); assert.equal(g.messages.length, 5); assert.equal(g.uploads, 0);
});

it('mail moves between two Gmail mailboxes', async ({ g, own }) => {
  const h = own(await fakeGmail({ user: 'you@gmail.test' }));
  for (const s of ['A', 'B', 'C']) add(g, s, { labels: ['\\Inbox', 'Work'] });
  const x = own(await app([{ user: g.user, port: g.port, pass: g.pass }, { user: h.user, port: h.port, pass: h.pass }])); await x.idle();
  const id = (await x.find('A')).id;
  await x.commit({ id, patch: { account: h.user, folder: 'archive', flagged: true } });
  await until(() => h.messages.length === 1 && g.find('A')[0].at === 'trash', 'the move');
  assert.deepEqual([labels(h.messages[0]), h.messages[0].at], ['\\Starred', 'all']);
  assert.equal((await x.find('A', h.user)).id, id);
  await x.commit({ id, patch: { account: g.user, folder: 'inbox' } }); // and back
  await until(() => h.messages[0]?.at === 'trash' && g.find('A').some((m) => m.labels.has('\\Inbox')), 'the way back');
  await x.pass(); await x.pass();
  assert.equal((await x.all('inbox')).filter((m) => m.subject === 'A').length, 1);
  assert.equal(h.problem, undefined);
});

it('random changes on both sides over a bad line end in the same mailbox', async ({ g, start }) => {
  const names = Array.from({ length: 60 }, (_, i) => `N ${i}`); g.label('Work'); g.label('Family');
  names.forEach((s, i) => add(g, s, { labels: [['\\Inbox'], ['Work'], ['\\Inbox', 'Family'], []][i % 4], date: Date.now() - i * 3600e3 }));
  const x = await start(); await x.idle();
  let n = 99; const random = (max) => { n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff; return (n >> 8) % max; }, end = Date.now() + 5000;
  const places = ['inbox', 'archive', 'trash', (await x.folder('Work')).id, (await x.folder('Family')).id];
  await Promise.all([
    (async () => { while (Date.now() < end) { const all = await x.all(), m = all[random(all.length)]; await x.commit({ id: m.id, patch: [{ folder: places[random(5)] }, { unread: !m.unread }, { flagged: !m.flagged }][random(3)] }); await sleep(random(60)); } })(),
    (async () => { while (Date.now() < end) { g.change(g.messages[random(g.messages.length)], (m) => { const k = random(6), l = ['\\Inbox', 'Work', 'Family', '\\Starred'][random(4)]; if (k === 0) { m.at = 'trash'; m.labels.delete('\\Inbox'); } else if (k === 1) { m.at = 'all'; m.labels.add('\\Inbox'); } else if (k === 2) m.flags.has('\\Seen') ? m.flags.delete('\\Seen') : m.flags.add('\\Seen'); else if (m.labels.has(l)) m.labels.delete(l); else m.labels.add(l); }); await sleep(random(50)); } })(),
    (async () => { while (Date.now() < end) { await sleep(300 + random(700)); g.cut(); } })(),
  ]);
  await agree(g, x);
  assert.deepEqual(await x.subjects(), names.sort()); assert.equal(g.uploads, 0);
});

for (const [on, wish] of [[/^UID STORE .*LABELS/, { folder: 'archive' }], [/^UID MOVE/, { folder: 'trash' }], [/^UID STORE .*Seen/, { unread: false }]]) for (const how of ['cut-before', 'cut-after']) {
  it(`${how} ${on}`, async ({ g, start }) => {
    ['A', 'B', 'C'].forEach((s) => add(g, s)); const x = await start(); await x.idle();
    const r = g.rule(on, how); await x.commit({ id: (await x.find('A')).id, patch: wish }, { id: (await x.find('B')).id, patch: wish });
    await until(async () => r.hit && !(await x.ctx.db.get('SELECT 1 FROM messages WHERE dirty > 0')), 'the wish'); await agree(g, x);
    assert.equal(g.messages.length, 3); const m = await x.find('A'); for (const [k, v] of Object.entries(wish)) assert.equal(m[k], v);
  });
}

for (const how of ['cut-before', 'cut-after']) for (const ui of ['drafts', 'sent']) {
  it(`${how} an upload to ${ui}: it is there once`, async ({ g, start }) => {
    const x = await start(), account = await x.ctx.store.account(x.id); await x.idle();
    await x.commit({ kind: 'add', item: { id: 'm-1', account: x.id, folder: ui, subject: 'Plan', from: {}, to: [], date: Date.now(), msgid: 'p@example.test', unread: false } });
    const r = g.rule(/^APPEND/, how); await x.sync.append(account, ui, new TextEncoder().encode(letter({ subject: 'Plan', id: 'p@example.test' })), { flags: ['\\Seen'], message: 'm-1' }).catch(() => {});
    await x.pass({ fail: true }); if (!g.messages.length) await x.sync.append(account, ui, new TextEncoder().encode(letter({ subject: 'Plan', id: 'p@example.test' })), { flags: ['\\Seen'], message: 'm-1' });
    await x.pass(); await x.pass(); assert.ok(r.hit); assert.equal(g.messages.length, 1);
    assert.deepEqual((await x.all()).map((m) => [m.id, m.folder]), [['m-1', ui]]); assert.deepEqual(await x.check(), { dup: 0, orphans: 0, lost: 0 }); assert.deepEqual(x.errors(), []);
  });
}

// Every case has its own mailbox, so they can run side by side.
test('Gmail', { concurrency: 6, timeout: 100000 }, (t) => Promise.all(cases.map((c) => t.test(...c))));

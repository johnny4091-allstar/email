// larger: and smaller: mean the same in the interface (js/search.js) and in the engine's search. And: rare kinds of mail are found with an index.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { OPERATORS, bytesIn, matches, parseQuery } from '../../js/search.js';

const KB = 1024, MB = 1024 * KB;
const mail = (id, more, i = 0) => ({ id, account: 'a1', folder: 'inbox', thread: id, from: { name: 'Bob', email: 'bob@aurora.test' }, to: [], subject: `Subject ${id}`, preview: 'Hello', date: 1e12 - i, unread: false, attachments: [], ...more });

test('sizes are read with every unit people type', () => {
  for (const [v, n] of [['2000', 2000], ['500k', 500 * KB], ['500kb', 500 * KB], ['5m', 5 * MB], ['5mb', 5 * MB], ['1.5mb', 1.5 * MB], ['1,5m', 1.5 * MB], ['1g', 1024 * MB], ['1gb', 1024 * MB], ['10b', 10], ['5 mb', 5 * MB]]) assert.equal(bytesIn(v), n, v);
  for (const v of ['', 'big', '5x', 'mb', '-5', '1.2.3']) assert.ok(Number.isNaN(bytesIn(v)), v);
  assert.deepEqual(parseQuery('Larger: 5MB smaller:10mb').map(([t]) => [t.key, t.value]), [['larger', '5mb'], ['smaller', '10mb']]);
  assert.deepEqual(OPERATORS.filter((o) => /larger|smaller/.test(o.op)).map((o) => o.op), ['larger:', 'smaller:']);
  for (const { eg } of OPERATORS.filter((o) => /larger|smaller/.test(o.op))) assert.ok(bytesIn(eg.split(':')[1]) > 0, eg);
});

test('the interface and the engine find the same mail by its size', async () => {
  const host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-size-')), shell: { online: () => false } }), engine = await createEngine(host), { ctx } = engine;
  const list = [
    mail('tiny', { size: 900 }), mail('mid', { size: 600 * KB }), mail('edge', { size: 5 * MB }), mail('big', { size: 5 * MB + 1, importance: 'high' }), mail('huge', { size: 30 * MB, attachments: [{ id: 'f1', name: 'plan.zip', size: 29 * MB }] }),
    // Written here: no server has said how large it is, so its text and files count.
    mail('own', { html: `<p>${'🎉 words '.repeat(100)}</p>`, attachments: [{ id: 'f2', name: 'photo.jpg', size: 6 * MB }] }), mail('note', { html: `<p>${'x'.repeat(2 * KB)}</p>` }), mail('zero', { size: 0 }), mail('bare', {}),
  ].map((m, i) => ({ ...m, date: m.date - i }));
  await ctx.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'a1', email: 'alice@aurora.test', name: 'Alice', folders: [], private: {} } }], { from: 'server' });
  await ctx.change(list.map((item) => ({ kind: 'add', c: 'messages', item: structuredClone(item) })), { from: 'server' });
  const find = async (query) => (await engine.call('search', { query, limit: 100 })).result.ids;
  const own = list.find((m) => m.id === 'own'), exactly = own.html.length + 6 * MB;
  const want = {
    'larger:5mb': ['big', 'huge', 'own'], 'larger:500k': ['mid', 'edge', 'big', 'huge', 'own'], 'smaller:1k': ['tiny', 'zero', 'bare'], 'smaller:5mb': ['tiny', 'mid', 'note', 'zero', 'bare'],
    'larger:500k smaller:10mb': ['mid', 'edge', 'big', 'own'], '-larger:1k': ['tiny', 'zero', 'bare'], 'larger:10mb OR is:important': ['big', 'huge'], 'larger:5mb filename:zip': ['huge'], 'larger:5mb subject': ['big', 'huge', 'own'],
    [`larger:${exactly - 1}`]: ['huge', 'own'], [`larger:${exactly}`]: ['huge'], [`smaller:${exactly}`]: list.map((m) => m.id).filter((id) => !['huge', 'own'].includes(id)), 'larger:big': [], '-smaller:nothing': list.map((m) => m.id),
  };
  for (const [q, ids] of Object.entries(want)) {
    assert.deepEqual(list.filter((m) => matches(m, q)).map((m) => m.id), ids, `interface ${q}`);
    assert.deepEqual(await find(q), ids, `engine ${q}`);
  }
  await engine.stop(); host.db.close();
});

test('important mail, files and categories are looked up, not looked for in all mail', async () => {
  const host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-size-')), shell: { online: () => false } }), engine = await createEngine(host), { ctx } = engine, { db } = ctx;
  await ctx.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'a1', email: 'alice@aurora.test', name: 'Alice', folders: [], private: {} } }], { from: 'server' });
  const [red] = await ctx.store.docs('categories'), name = red.name.toLowerCase();
  // One of each kind, older than everything else.
  const list = [...Array.from({ length: 1200 }, (_, i) => mail(`m${i}`, { categories: [] }, i)), mail('high', { importance: 'high' }, 5000), mail('file', { attachments: [{ id: 'f1', name: 'plan.zip', size: 1 }] }, 5001), mail('red', { categories: [red.id] }, 5002)];
  await ctx.change(list.map((item) => ({ kind: 'add', c: 'messages', item })), { from: 'server' });
  const find = async (query) => {
    const { all, run } = db, asked = [], note = (list) => asked.push(...list.map((x) => (Array.isArray(x) ? x : [x])));
    db.run = (...x) => { note(x); return run(...x); }; db.all = (...x) => { note([x]); return all(...x); };
    try { return { ids: (await engine.call('search', { query, limit: 100 })).result.ids, how: (await Promise.all(asked.filter(([sql]) => /instr\(m\.json/.test(sql)).map(([sql, params]) => all(`EXPLAIN QUERY PLAN ${sql}`, params)))).flat().map((r) => r.detail).join('\n') }; } finally { Object.assign(db, { all, run }); }
  };
  for (const [query, id, index] of [['is:important', 'high', 'messages_important'], ['has:attachment', 'file', 'messages_files'], [`label:${name}`, 'red', 'messages_categories'], [`label:${name} is:read`, 'red', 'messages_categories']]) {
    const { ids, how } = await find(query);
    assert.deepEqual(ids, [id], query); assert.match(how, new RegExp(index), query);
  }
  assert.deepEqual((await find(`is:important OR label:${name}`)).ids, ['high', 'red']);
  await engine.stop(); host.db.close();
});

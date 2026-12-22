// The connection breaks in the middle of everything, on servers with and without the newer abilities of IMAP.
// Whatever happens: the wish is carried out in the end, no message is lost and none is there twice.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tuning } from '../src/sync/line.js';
import { app, closeAll, differences, letter, newUser, other, proxy, skip, sleep, startServer, stopServer, store, until } from './sync-kit.js';

Object.assign(tuning, { grace: 0, young: 0, pauses: [60, 100, 200] });
before(async () => { if (!skip) await startServer('synccuts'); });
after(stopServer);

const OLD = ['MOVE', 'UIDPLUS', 'CONDSTORE', 'QRESYNC', 'ENABLE', 'IDLE', 'LIST-STATUS', 'LIST-EXTENDED', 'SPECIAL-USE', 'ESEARCH', 'SEARCHRES', 'NAMESPACE', 'UNSELECT', 'WITHIN', 'BINARY', 'ID'];
const NAMES = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
const list = (names = NAMES) => names.map((n, i) => ({ raw: letter({ subject: n }), date: Date.now() - i * 3600e3 }));

/** One mailbox, one wish, one cut. */
async function scene({ strip = [], cut, wish, expect, twice = false, setup }) {
  const open = [], own = (x) => { open.push(x); return x; };
  try {
    const u = newUser(), v = newUser();
    store(u, 'INBOX', list()); store(u, 'Trash', list(['t1', 't2', 't3']));
    setup?.(u);
    const p = own(await proxy({ strip })), x = own(await app([{ user: u, port: p.port }, { user: v, port: p.port }])), c = own(await other(u)), d = own(await other(v));
    await x.idle();
    const rules = (Array.isArray(cut[0]) ? cut : [cut]).map(([on, how]) => p.rule(on, how, twice ? 2 : 1));
    const say = { x, u, v, c, d, p, find: (s, a) => x.find(s, a), commit: x.commit, account: await x.ctx.store.account(u) };
    await wish(say);
    let problem;
    await until(async () => {
      await x.pass({ fail: true });
      try { await expect(say); } catch (e) { problem = e; return false; }
      problem = await differences(x, c, u); if (problem.length) return false;
      problem = await differences(x, d, v); if (problem.length) return false;
      problem = await x.check(); return !problem.dup && !problem.orphans && !problem.lost;
    }, 'both sides to agree', 9000).catch((e) => { throw new Error(`${e.message}: ${problem?.message || JSON.stringify(problem)} ${JSON.stringify([x.errors(), x.toasts(), x.events.filter(([n]) => n === 'status').at(-1), p.log.slice(-15)])}`); });
    for (const r of rules) assert.ok(r.hit, `the cut did not happen: ${r.on} in ${JSON.stringify(p.log)}`);
    assert.deepEqual(x.errors(), []); assert.deepEqual(x.toasts(), []);
  } finally { await closeAll(open); }
}
const raw = (o) => new TextEncoder().encode(letter(o));
const inbox = async ({ c }, ...names) => assert.deepEqual(await c.subjects('INBOX'), names);
const WISHES = {
  flags: {
    cuts: [/UID STORE/], wish: async ({ find, commit }) => commit({ id: (await find('a1')).id, patch: { unread: false } }, { id: (await find('a2')).id, patch: { unread: false } }),
    expect: async ({ c }) => assert.deepEqual((await c.subjects('INBOX', true)).slice(0, 3), ['a1 \\Seen', 'a2 \\Seen', 'a3']),
  },
  move: {
    cuts: [/UID MOVE/], old: [/UID COPY/, /STORE .*Deleted/, /EXPUNGE/, /UID SEARCH DELETED/],
    wish: async ({ find, commit }) => commit({ id: (await find('a1')).id, patch: { folder: 'archive', flagged: true } }, { id: (await find('a2')).id, patch: { folder: 'archive' } }),
    expect: async (s) => { await inbox(s, 'a3', 'a4', 'a5', 'a6'); assert.deepEqual(await s.c.subjects('Archive', true), ['a1 \\Flagged', 'a2']); },
  },
  erase: {
    cuts: [/STORE .*Deleted/, /UID EXPUNGE/], old: [/STORE .*Deleted/, /EXPUNGE/],
    wish: async ({ x, find, commit }) => { await commit({ kind: 'remove', id: (await find('t1')).id }, { kind: 'remove', id: (await find('t2')).id }); await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1'); },
    expect: async ({ c }) => assert.deepEqual(await c.subjects('Trash'), ['t3']),
  },
  'to another account': {
    cuts: [/APPEND/, /UID EXPUNGE/, /UID FETCH .*BODY\.PEEK\[\]/], old: [/APPEND/, /EXPUNGE/], halves: [/APPEND/],
    wish: async ({ v, find, commit }) => commit({ id: (await find('a1')).id, patch: { account: v, folder: 'inbox' } }, { id: (await find('a2')).id, patch: { account: v, folder: 'archive' } }),
    expect: async (s) => { await inbox(s, 'a3', 'a4', 'a5', 'a6'); assert.deepEqual([await s.d.subjects('INBOX'), await s.d.subjects('Archive')], [['a1'], ['a2']]); },
  },
  draft: {
    cuts: [/APPEND/], halves: [/APPEND/],
    wish: async ({ x, u, account, commit, find }) => {
      await commit({ kind: 'add', item: { id: 'm-d', account: u, folder: 'drafts', subject: 'v2', from: {}, to: [], date: Date.now(), msgid: 'd@example.test' } });
      // The outbox tries until it works, as the real one does.
      for (const v of ['v1', 'v2']) for (let i = 0; ; i++) try { await x.sync.append(account, 'drafts', raw({ subject: v, id: 'd@example.test' }), { message: 'm-d' }); break; } catch (e) { if (i > 8) throw e; await sleep(80); }
      assert.ok(await find('v2'));
    },
    expect: async ({ c }) => assert.deepEqual(await c.subjects('Drafts'), ['v2']),
  },
  'the sent copy': {
    cuts: [/APPEND/], halves: [/APPEND/],
    wish: async ({ x, u, account, commit }) => {
      await commit({ kind: 'add', item: { id: 'm-s', account: u, folder: 'sent', subject: 'Sent', from: {}, to: [], date: Date.now(), msgid: 's@example.test', unread: false } });
      const text = raw({ subject: 'Sent', id: 's@example.test' });
      for (let i = 0; ; i++) try { await x.sync.append(account, 'sent', text, { flags: ['\\Seen'], message: 'm-s' }); break; } catch (e) { if (i > 8) throw e; await sleep(80); }
    },
    expect: async ({ c }) => assert.deepEqual(await c.subjects('Sent'), ['Sent']),
  },
  folders: {
    cuts: [/CREATE/, /RENAME/, /DELETE "?Gone/], setup: (u) => { store(u, 'Gone', list(['g1', 'g2'])); store(u, 'Name', list(['n1'])); },
    wish: async ({ x, u, find, commit }) => {
      const { folders } = await x.ctx.store.account(u);
      await commit({ c: 'accounts', id: u, patch: { folders: [...folders.filter((f) => f.name !== 'Gone').map((f) => (f.name === 'Name' ? { ...f, name: 'Named' } : f)), { id: 'f-new', name: 'New' }] } });
      await commit({ id: (await find('a1')).id, patch: { folder: 'f-new' } });
    },
    expect: async ({ c }) => { assert.deepEqual((await c.list()).map((f) => f.path).filter((p) => /^(G|N)/.test(p)).sort(), ['Named', 'New']); assert.deepEqual([await c.subjects('Named'), await c.subjects('New'), await c.subjects('Trash')], [['n1'], ['a1'], ['g1', 'g2', 't1', 't2', 't3']]); },
  },
};
for (const [name, w] of Object.entries(WISHES)) for (const [server, strip] of [['new', []], ['old', OLD]]) {
  test(`${name}, on ${server === 'new' ? 'a modern server' : 'a plain old one'}`, { skip, timeout: 60000, concurrency: 6 }, async (t) => {
    const cuts = (server === 'old' && w.old) || w.cuts, jobs = [];
    for (const on of cuts) for (const how of ['cut-before', 'cut-after', ...(w.halves?.includes(on) || w.halves?.some((h) => String(h) === String(on)) ? ['cut-half'] : [])]) jobs.push(t.test(`${how} ${on}`, () => scene({ strip, cut: [on, how], ...w })));
    await Promise.all(jobs);
  });
}

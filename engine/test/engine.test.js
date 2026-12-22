// The engine as a whole: the order of its parts, removing an account, and where a message is read from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { openDb } from '../src/db.js';
import { routeMail } from '../src/route.js';
import { MailError, sleep } from '../src/util.js';

const account = (id, more = {}) => ({ id, email: `${id}@aurora.test`, name: id, folders: [], private: { user: id }, ...more });
const mail = (id, more = {}) => ({ id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: { name: 'Bob', email: 'bob@aurora.test' }, to: [], subject: `Subject ${id}`, date: 1000, unread: false, ...more });
const inbox = { folder: 'inbox', unread: false, flagged: false, answered: false };
async function setup(accounts = [account('a1'), account('a2')]) {
  const events = [], logs = [], host = nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-engine-')), shell: { online: () => false, log: (level, text) => logs.push(`${level}: ${text}`) } });
  const engine = await createEngine(host), { ctx } = engine;
  engine.on((event, data) => events.push([event, data]));
  await ctx.store.apply(accounts.map((item) => ({ kind: 'add', c: 'accounts', item })), { from: 'server' });
  const call = async (method, params) => { const r = await engine.call(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; };
  const removed = (c) => events.filter(([e]) => e === 'patch').flatMap(([, d]) => d.ops).filter((o) => o.kind === 'remove' && o.c === c).map((o) => o.id).sort();
  return { engine, ctx, db: ctx.db, store: ctx.store, parts: ctx.parts, events, logs, call, removed, add: (...list) => ctx.change(list.map((item) => ({ kind: 'add', c: 'messages', item, srv: inbox })), { from: 'server' }), stop: async () => { await engine.stop(); host.db.close(); } };
}

test('a check for mail also gives the text part its turn, right after the mail itself', async () => {
  const x = await setup([account('a1')]), seen = [];
  for (const p of ['outbox', 'sync', 'content', 'planner', 'arrivals']) x.parts[p].syncAccount = async (a, { reason }) => { seen.push(`${p} ${a.id} ${reason}`); };
  assert.deepEqual(await x.call('sync', { reason: 'background' }), { ok: true });
  assert.deepEqual(seen, ['outbox', 'sync', 'content', 'planner', 'arrivals'].map((p) => `${p} a1 background`));
  await x.stop();
});

test('the outbox stops while the mail connection is still there, and one part in trouble does not keep the others open', async () => {
  const x = await setup(), seen = [];
  for (const [name, p] of Object.entries(x.parts)) { const own = p.stop; p.stop = async () => { seen.push(name); await own?.(); if (name === 'planner') throw new Error('no'); }; }
  await x.stop();
  assert.ok(seen.indexOf('outbox') < seen.indexOf('sync'), seen.join());
  assert.ok(seen.indexOf('sync') < seen.indexOf('arrivals'), 'new mail is still sorted while the connection ends');
  assert.deepEqual([...seen].sort(), Object.keys(x.parts).sort());
  assert.match(x.logs.join(), /stopping planner/);
});

test('an account that is removed leaves nothing behind, and the interface hears of it', async () => {
  const x = await setup();
  await x.add(mail('m1'), mail('m2'), mail('other', { account: 'a2' }));
  await x.store.apply([{ kind: 'add', c: 'calendars', item: { id: 'cal-1', account: 'a1', name: 'Mine' } }, { kind: 'add', c: 'events', item: { id: 'e1', calendar: 'cal-1', title: 'Lunch', start: 1, end: 2 } }, { kind: 'add', c: 'contacts', item: { id: 'p2', name: 'Bob', email: 'bob@aurora.test' } }], { from: 'server' });
  await x.ctx.db.run(["INSERT INTO docs (c, id, pos, json, remote) VALUES ('contacts', 'p1', 9, ?, ?)", [JSON.stringify({ id: 'p1', name: 'Ada' }), JSON.stringify({ account: 'a1', home: 'h', key: 'k' })]]);
  assert.deepEqual(await x.call('removeAccount', { id: 'a1' }), { ok: true });
  assert.deepEqual([x.removed('accounts'), x.removed('messages'), x.removed('calendars'), x.removed('events'), x.removed('contacts')], [['a1'], ['m1', 'm2'], ['cal-1'], ['e1'], ['p1']]);
  assert.deepEqual((await x.db.all('SELECT id FROM messages')).map((r) => r.id), ['other']);
  assert.deepEqual((await x.store.accounts()).map((a) => a.id), ['a2']);
  assert.equal((await x.db.get('SELECT COUNT(*) AS n FROM words')).n, 1);
  assert.deepEqual(await x.call('removeAccount', { id: 'a1' }), { ok: true }, 'asked twice');
  await x.stop();
});

test('an account is removed in the middle of a pass: the pass is cut off, and what it still wrote goes as well', async () => {
  const x = await setup(), seen = []; let cut;
  const own = x.parts.sync.removeAccount;
  x.parts.sync.removeAccount = async (a) => { cut?.(); return own(a); };
  x.parts.outbox.syncAccount = async () => {};
  x.parts.sync.syncAccount = async (a) => {
    seen.push('sync');
    await new Promise((r) => { cut = r; }); // a first reading that takes many minutes
    await sleep(30);
    await x.db.run(["INSERT INTO folders (account, path, ui) VALUES (?, 'INBOX', 'inbox')", [a.id]]);
    await x.add(mail('late'));
    x.ctx.status(a.id, 'syncing', 'Fetching your mail');
    throw new MailError('cancelled', 'The app is closing.');
  };
  for (const p of ['content', 'planner', 'arrivals']) x.parts[p].syncAccount = async () => { seen.push(p); };
  const running = x.call('sync', { account: 'a1' }), again = x.call('sync', { account: 'a1' });
  while (!cut) await sleep(1);
  const at = x.events.length;
  await Promise.all([x.call('removeAccount', { id: 'a1' }), x.call('removeAccount', { id: 'a1' })]);
  await running; await again;
  assert.deepEqual(seen, ['sync'], 'nothing else is done for it');
  for (const t of ['messages', 'folders', 'places']) assert.equal((await x.db.all(`SELECT * FROM ${t}`)).length, 0, t);
  assert.deepEqual(x.events.slice(at).filter(([e]) => e === 'status'), [], 'no status for an account that is gone');
  assert.deepEqual(x.removed('accounts'), ['a1']);
  assert.deepEqual(x.logs, []);
  await x.add(mail('later still'));
  assert.equal((await x.db.all('SELECT * FROM messages')).length, 0, 'an answer that comes after all of it');
  await x.stop();
});

test('an account that could not be removed goes on working', async () => {
  const x = await setup(), own = x.parts.planner.removeAccount;
  x.parts.planner.removeAccount = async () => { throw new MailError('server', 'Not now.'); };
  await assert.rejects(x.call('removeAccount', { id: 'a1' }), { code: 'server' });
  x.parts.planner.removeAccount = own;
  await x.add(mail('m1'));
  assert.ok(await x.store.message('m1'));
  await x.call('removeAccount', { id: 'a1' });
  assert.equal(await x.store.account('a1'), undefined);
  await x.stop();
});

test('the text of a message comes from the account that has it now, not from the one it is moved to', async () => {
  const x = await setup([account('imap'), account('ms', { private: { user: 'ms', api: 'graph' } })]), asked = [];
  const side = (name) => ({ raw: async (id) => { asked.push(`${name} raw ${id}`); }, part: async (id, n) => { asked.push(`${name} part ${id} ${n}`); } });
  const route = routeMail(x.ctx, side('imap'), side('graph'));
  await x.add(mail('here', { account: 'imap' }), mail('going', { account: 'ms' }), mail('new', { account: 'ms' }), mail('both', { account: 'ms' }), mail('lost', { account: 'gone' }));
  await x.db.run("INSERT INTO folders (id, account, path, ui) VALUES (1, 'imap', 'INBOX', 'inbox'), (2, 'ms', 'x', 'inbox'), (3, 'nobody', 'INBOX', 'inbox')",
    "INSERT INTO places (folder, uid, message) VALUES (1, 1, 'here'), (1, 2, 'going'), (1, 3, 'both'), (2, 4, 'both'), (3, 1, 'new')");
  for (const id of ['here', 'going', 'new', 'both', 'lost', 'unknown']) await route.raw(id);
  await route.part('going', '1.2');
  await route.syncAccount({ id: 'gone' }); // its side would fail on being asked: it has no such function here
  assert.deepEqual(asked, ['imap raw here', 'imap raw going', 'graph raw new', 'graph raw both', 'imap raw lost', 'imap raw unknown', 'imap part going 1.2']);
  await x.stop();
});

test('a new database has everything the parts need, from its first version on', async () => {
  const db = await openDb(nodeHost({ dir: mkdtempSync(join(tmpdir(), 'aero-engine-')) })), names = new Set((await db.all('SELECT name FROM sqlite_master')).map((r) => r.name));
  for (const name of ['cache', 'cache_att', 'messages_sending', 'vocab']) assert.ok(names.has(name), name);
});

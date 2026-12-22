// What goes wrong in real life: refusals, silence, a broken line while reading, a killed app, two programs at once,
// accounts that are removed while mail is on its way, and changes of mind at the worst moment.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tuning } from '../src/sync/line.js';
import { DAY, PASS, app, closeAll, differences, letter, newUser, other, proxy, serverPort, skip, sleep, startServer, stopServer, store, until } from './sync-kit.js';

Object.assign(tuning, { grace: 0, young: 0, later: 400, pauses: [60, 100, 200] });
before(async () => { if (!skip) await startServer('synctrouble'); });
after(stopServer);
const cases = [], it = (name, fn) => cases.push([name, { skip, timeout: 60000 }, async () => {
  const open = [];
  try { await fn((x) => { open.push(x); return x; }); } finally { await closeAll(open); }
}]);
const list = (n, name = 'Note', from = 0) => Array.from({ length: n }, (_, i) => ({ raw: letter({ subject: `${name} ${from + i}` }), date: Date.now() - (i + 1) * 3600e3 }));
const text = (o) => new TextEncoder().encode(letter(o));
/** Both sides are the same in the end. */
async function agree(x, c, account = x.id) {
  let d;
  await until(async () => { await x.pass({ fail: true }); d = await differences(x, c, account); return !d.length; }, 'both sides to agree', 12000).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify([d, x.errors(), x.toasts()]).slice(0, 3000)}`); });
  await until(async () => { const s = await x.check(); return !s.dup && !s.orphans && !s.lost; }, 'a tidy database', 5000).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await x.check())}`); });
  assert.deepEqual(x.errors(), []);
}

test('the connection breaks while reading: nothing is missing and nothing is there twice', { skip, timeout: 60000, concurrency: 8 }, async (t) => {
  await Promise.all([/LIST/, /SELECT INBOX/, /SELECT Projects/, /UID SEARCH/, /UID FETCH .*ENVELOPE/, /UID FETCH .*BODY\.PEEK\[1\]/, /IDLE/].flatMap((on) => ['cut-before', 'cut-after', 'silent'].map((how) => t.test(`${how} ${on}`, async () => {
    const open = [], own = (x) => { open.push(x); return x; };
    tuning.silence = 1500;
    try {
      const u = newUser(), p = own(await proxy());
      store(u, 'INBOX', list(130)); store(u, 'Projects', list(20, 'Work'));
      const r = p.rule(on, how, 2), x = own(await app({ user: u, port: p.port })), c = own(await other(u));
      await x.idle(); await agree(x, c);
      assert.equal((await x.all()).length, 150); assert.ok(r.hit);
    } finally { await closeAll(open); }
  }))));
  tuning.silence = 60000;
});

it('what the server refuses is taken back, and the person is told once', async (own) => {
  const u = newUser(), v = newUser(), p = own(await proxy());
  store(u, 'INBOX', list(12)); store(u, 'Trash', list(2, 'Old'));
  const x = own(await app([{ user: u, port: p.port }, { user: v, port: p.port }])), c = own(await other(u)), d = own(await other(v)), account = await x.ctx.store.account(u);
  await x.idle();
  const told = async (re, what) => { await until(() => x.toasts().some((s) => re.test(s)), what); assert.equal(x.toasts().filter((s) => re.test(s)).length, 1, JSON.stringify(x.toasts())); };
  const rule = p.rule(/STORE .*Flagged/, 'NO [CANNOT] secret words', 99);
  await x.commit(...(await x.all('inbox')).slice(0, 3).map((m) => ({ id: m.id, patch: { flagged: true } })));
  await told(/did not accept the change to 3 messages/, 'word about the flags');
  assert.equal((await x.all('inbox')).filter((m) => m.flagged).length, 0); rule.times = 0;
  const full = p.rule(/UID MOVE/, 'NO [OVERQUOTA] full', 99);
  await x.commit(...(await x.all('inbox')).slice(0, 4).map((m) => ({ id: m.id, patch: { folder: 'archive' } })));
  await told(/mailbox is full, so 4 messages were put back/, 'word about the full mailbox');
  assert.equal((await x.all('inbox')).length, 12); full.times = 0;
  p.rule(/STORE .*Deleted/, 'NO [NOPERM] no', 9);
  await x.commit({ kind: 'remove', id: (await x.find('Old 0')).id }); await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1');
  await x.pass(); await told(/did not delete a message/, 'word about the deletion');
  assert.deepEqual(await x.subjects('trash'), ['Old 0', 'Old 1']);
  const no = p.rule(/APPEND/, 'NO [OVERQUOTA] full', 99);
  await x.commit({ id: (await x.find('Note 5')).id, patch: { account: v, folder: 'inbox' } });
  await told(/could not be moved to .* The mailbox is full/, 'word about the other account');
  assert.equal((await x.find('Note 5')).account, u);
  await assert.rejects(x.sync.append(account, 'archive', text({ subject: 'Big' })), (e) => e.code === 'quota' && /mailbox is full/.test(e.message)); no.times = 0;
  // Busy is not a refusal: it is tried again and nobody hears of it.
  const before = x.toasts().length;
  p.rule(/UID STORE/, 'NO [INUSE] later', 1);
  await x.commit({ id: (await x.find('Note 7')).id, patch: { flagged: true } });
  await until(async () => (await c.subjects('INBOX', true)).includes('Note 7 \\Flagged'), 'the second attempt'); assert.equal((await x.find('Note 7')).flagged, true); assert.equal(x.toasts().length, before);
  assert.ok(!JSON.stringify(x.events).includes('secret words'), 'the words of the server are not repeated');
  assert.ok(!JSON.stringify(x.events).includes(PASS));
  assert.deepEqual([(await c.subjects('INBOX')).length, await d.subjects('INBOX')], [12, []]);
});

it('one message the server does not want does not stop the others', async (own) => {
  const u = newUser(), p = own(await proxy());
  store(u, 'INBOX', list(9));
  const x = own(await app({ user: u, port: p.port })), c = own(await other(u));
  await x.idle();
  // Whoever has UID 5 in the command is refused.
  p.rules.push({ on: { test: (l) => { const m = /UID MOVE (\S+)/.exec(l); return !!m && m[1].split(',').some((r) => { const [a, b = a] = r.split(':').map(Number); return a <= 5 && b >= 5; }); } }, do: 'NO [CANNOT] not this one', times: 99 });
  await x.commit(...(await x.all('inbox')).map((m) => ({ id: m.id, patch: { folder: 'archive' } })));
  await until(() => x.toasts().length, 'a toast');
  assert.match(x.toasts()[0], /so a message was put back/);
  assert.equal((await c.subjects('Archive')).length, 8); await agree(x, c);
});

it('a changed mind while a message is on its way to another account', async (own) => {
  const u = newUser(), v = newUser(), w = newUser(), p = own(await proxy()), q = own(await proxy());
  store(u, 'INBOX', list(3));
  const x = own(await app([{ user: u, port: p.port }, { user: v, port: q.port }, { user: w, port: q.port }])), [a, b, c] = [own(await other(u)), own(await other(v)), own(await other(w))];
  await x.idle();
  const ids = Object.fromEntries((await x.all()).map((m) => [m.subject, m.id])), hold = (act) => q.rule(/APPEND/, null, 1, () => { act().catch(() => {}); });
  hold(() => x.commit({ id: ids['Note 0'], patch: { account: u, folder: 'inbox' } })); // Undo, while the copy goes out
  await x.commit({ id: ids['Note 0'], patch: { account: v, folder: 'inbox' } });
  await until(() => q.rules[0].hit, 'the upload'); await agree(x, a, u); await agree(x, b, v);
  assert.deepEqual([(await a.subjects('INBOX')).length, await b.subjects('INBOX')], [3, []]);
  hold(() => x.commit({ id: ids['Note 1'], patch: { account: w, folder: 'inbox' } })); // no, to the third one
  await x.commit({ id: ids['Note 1'], patch: { account: v, folder: 'inbox' } });
  await until(async () => (await c.subjects('INBOX')).length === 1 && !(await b.subjects('INBOX')).length && (await a.subjects('INBOX')).length === 2, 'the third account to have it alone', 12000);
  hold(() => x.commit({ kind: 'remove', id: ids['Note 2'] })); // deleted meanwhile
  await x.commit({ id: ids['Note 2'], patch: { account: v, folder: 'inbox' } });
  await until(() => q.rules[2].hit, 'the third upload'); await sleep(200);
  await x.ctx.db.run('UPDATE messages SET wait = 1 WHERE deleted = 1');
  for (const [y, s] of [[a, u], [b, v], [c, w]]) await agree(x, y, s);
  assert.deepEqual(await Promise.all([a, b, c].map((y) => y.subjects('INBOX'))), [['Note 0'], [], ['Note 1']]);
});

it('an account is removed while mail is on its way to it or from it', async (own) => {
  const u = newUser(), v = newUser(), q = own(await proxy());
  store(u, 'INBOX', list(4)); store(v, 'INBOX', list(2, 'Other'));
  const x = own(await app([{ user: u, port: q.port }, { user: v, port: q.port }])), a = own(await other(u)), b = own(await other(v));
  await x.idle();
  q.rule(/APPEND/, 'cut-before', 99); // it never arrives
  await x.commit({ id: (await x.find('Note 0')).id, patch: { account: v, folder: 'archive' } }, { id: (await x.find('Other 0', v)).id, patch: { account: u, folder: 'archive' } });
  await sleep(900);
  await x.call('removeAccount', { id: v });
  assert.equal((await x.find('Note 0')).account, u); assert.equal((await x.find('Note 0')).folder, 'inbox');
  assert.equal(await x.find('Other 0'), undefined, 'it is still in the mailbox that was removed, so it is not shown here');
  assert.deepEqual([(await a.subjects('INBOX')).length, await b.subjects('INBOX')], [4, ['Other 0', 'Other 1']]);
  q.rules.length = 0; await agree(x, a, u);
  assert.equal((await x.ctx.db.all('SELECT 1 FROM places WHERE folder NOT IN (SELECT id FROM folders)')).length, 0);
  assert.equal((await x.ctx.db.all("SELECT 1 FROM meta WHERE k LIKE 'append:%' OR k LIKE 'discard:%'")).length, 0);
});

it('a large message is never passed on in half, and an empty answer does not make mail disappear', async (own) => {
  const u = newUser(), v = newUser(), p = own(await proxy()), c = own(await other(u));
  store(u, 'INBOX', [{ raw: letter({ subject: 'Huge', body: `${'x'.repeat(76)}\r\n`.repeat(130000) }) }]);
  const x = own(await app([{ user: u, port: p.port }, v])), d = own(await other(v));
  await x.idle();
  const id = (await x.find('Huge')).id;
  p.rule(/BODY\.PEEK\[\]<4194304/, 'OK but nothing came', 3);
  await assert.rejects(x.sync.raw(id), { code: 'server' });
  assert.ok(await x.find('Huge')); await agree(x, c);
  await x.commit({ id: (await x.find('Huge')).id, patch: { account: v, folder: 'inbox' } });
  await until(async () => (await d.subjects('INBOX')).length, 'the message', 20000);
  const size = await d.inside('INBOX', async () => (await d.fetchOne('1', { size: true })).size);
  assert.ok(size > 10_000_000, `it has ${size} bytes`);
  await until(async () => !(await c.subjects('INBOX')).length, 'the old copy to go');
});

it('a message that got lost on this side comes back by itself', async (own) => {
  const u = newUser(); store(u, 'INBOX', list(30));
  const x = own(await app(u, { arrivals: { arrived: (_, l) => assert.fail(`${l.length} old messages are taken for new ones`) } })), c = own(await other(u));
  await x.idle(); await x.pass();
  await x.ctx.db.run("DELETE FROM messages WHERE json LIKE '%Note 7\"%'", "DELETE FROM places WHERE message NOT IN (SELECT id FROM messages)");
  assert.equal((await x.all()).length, 29);
  await c.inside('INBOX', () => c.messageFlagsAdd('1', ['\\Seen'])); // any small change makes us look
  await agree(x, c); assert.equal((await x.all()).length, 30);
});

it('sent mail the provider filed before we noticed: one message, not two', async (own) => {
  const u = newUser(), x = own(await app(u)), c = own(await other(u)), account = await x.ctx.store.account(u), msgid = 'twin@example.test', raw = letter({ subject: 'Report', id: msgid });
  await x.idle();
  await c.append('Sent', raw.replace('Date:', 'X-By: provider\r\nDate:'), ['\\Seen']); await x.pass();
  assert.equal((await x.all('sent')).length, 1);
  await x.commit({ kind: 'add', item: { id: 'm-out', account: u, folder: 'sent', subject: 'Report', from: {}, to: [], date: Date.now(), msgid, unread: false, categories: ['c-blue'] } });
  await x.sync.append(account, 'sent', new TextEncoder().encode(raw), { flags: ['\\Seen'], message: 'm-out' });
  assert.deepEqual([await c.subjects('Sent'), (await x.all('sent')).map((m) => m.id)], [['Report'], ['m-out']]); await agree(x, c);
});

it('the app is killed again and again while it works, and loses nothing', async (own) => {
  const u = newUser(), dir = mkdtempSync(join(tmpdir(), 'aero-kill-')), names = [];
  store(u, 'INBOX', list(60)); store(u, 'Archive', list(20, 'Kept')); names.push(...list(60).map((_, i) => `Note ${i}`), ...list(20).map((_, i) => `Kept ${i}`));
  let commits = 0;
  for (let round = 0; round < 7; round++) {
    const child = fork(fileURLToPath(new URL('./sync-child.js', import.meta.url)), [dir, u, String(serverPort()), String(round * 7919 + 13)], { execArgv: ['--no-warnings'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    await new Promise((r) => { child.on('message', (m) => (m === 'started' ? setTimeout(r, 300 + round * 170) : commits++)); child.on('exit', r); });
    child.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null) await new Promise((r) => { child.on('exit', r); });
  }
  assert.ok(commits > 20, `${commits} changes were made`);
  const x = own(await app(u, { dir })), c = own(await other(u));
  await agree(x, c);
  assert.deepEqual(await x.subjects(), names.sort());
});

it('two programs change the same mailbox at random, over a bad line', async (own) => {
  const u = newUser(), p = own(await proxy());
  store(u, 'INBOX', list(80)); store(u, 'Projects', list(20, 'Work'));
  const x = own(await app({ user: u, port: p.port })), c = own(await other(u)), check = own(await other(u));
  await x.idle();
  let n = 4711; const random = (max) => { n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff; return (n >> 8) % max; };
  const f = (await x.folder('Projects')).id, places = ['inbox', 'archive', 'junk', f], paths = ['INBOX', 'Archive', 'Junk', 'Projects'], removed = new Set(), end = Date.now() + 7000;
  const person = async () => { while (Date.now() < end) { const all = await x.all(), m = all[random(all.length)], half = Number(m.subject.split(' ')[1]) % 2; await x.commit({ id: m.id, patch: [{ folder: places[random(4)] }, { unread: !m.unread }, { flagged: !m.flagged }][half ? random(3) : 1 + random(2)] }); await sleep(random(60)); } };
  const program = async () => {
    while (Date.now() < end) {
      const path = paths[random(4)];
      await c.inside(path, async () => {
        await c.noop(); if (!c.mailbox.exists) return;
        // When two programs move the same message in the same moment, Dovecot itself makes two of it. So each moves its own half.
        const seq = String(1 + random(c.mailbox.exists)), what = random(5), its = await c.fetchOne(seq, { envelope: true, uid: true }), mine = its && Number(its.envelope.subject.split(' ')[1]) % 2 === 0;
        if (what < 2) { if (mine) await c.messageMove(String(its.uid), paths[random(4)], { uid: true }).catch(() => {}); } else if (what === 2) await c.messageFlagsAdd(seq, ['\\Seen']); else if (what === 3) await c.messageFlagsRemove(seq, ['\\Flagged']);
        else if (removed.size < 5 && mine && (await c.messageDelete(String(its.uid), { uid: true }))) removed.add(its.envelope.subject);
      });
      await sleep(random(50));
    }
  };
  const line = async () => { while (Date.now() < end) { await sleep(300 + random(900)); p.cut(); } };
  await Promise.all([person(), program(), line()]);
  await agree(x, check);
  const all = [...list(80).map((_, i) => `Note ${i}`), ...list(20).map((_, i) => `Work ${i}`)], have = await x.subjects();
  assert.equal(new Set(have).size, have.length, 'no message is there twice');
  assert.deepEqual(all.filter((s) => !have.includes(s)).filter((s) => !removed.has(s)), [], 'only what somebody deleted is gone');
});

it('a wrong password is told once and not tried again and again', async (own) => {
  const u = newUser(), p = own(await proxy()), x = own(await app({ user: u, port: p.port, pass: 'very-wrong' }));
  await sleep(1500);
  assert.equal(x.events.filter(([n]) => n === 'status').at(-1)[1].state, 'signin');
  assert.ok(p.count <= 3, `${p.count} attempts`);
  assert.ok(!JSON.stringify(x.events).includes('very-wrong'));
  await assert.rejects(x.pass(), /signin/);
});
it('a short run in the background reads the news, carries out the wishes and hangs up', async (own) => {
  const u = newUser(), p = own(await proxy());
  store(u, 'INBOX', list(30));
  let x = await app({ user: u, port: p.port }); await x.idle();
  const c = own(await other(u)); await x.stop({ keep: true });
  await c.append('INBOX', letter({ subject: 'Fresh' }), []); p.log.length = 0;
  const got = [];
  x = own(await app({ user: u, port: p.port }, { dir: x.dir, start: false, arrivals: { arrived: (_, l) => { got.push(...l.map((m) => m.subject)); } } }));
  await x.commit({ id: (await x.find('Note 3')).id, patch: { folder: 'archive' } });
  await x.engine.start({ background: true });
  assert.deepEqual([got, await c.subjects('Archive')], [['Fresh'], ['Note 3']]);
  await until(() => !p.conns.size, 'every connection to be closed', 5000); assert.ok(!p.log.some((l) => /IDLE/.test(l)));
});

// Every case has its own mailbox, so they can run side by side.
test('trouble', { concurrency: 6, timeout: 100000 }, (t) => Promise.all(cases.map((c) => t.test(...c))));

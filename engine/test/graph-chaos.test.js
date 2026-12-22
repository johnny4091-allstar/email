// Changes on both sides at random, with cut connections, errors, expired tokens and restarts in between. In the end both
// sides must hold the same, nothing may be doubled, and only what the person deleted may have been deleted at the server.
// CHAOS=<seed> repeats one run, CHAOS_RUNS=<n> makes more of them.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeGraph, app } from './fake-graph.js';

const HOUR = 36e5, open = [];
after(async () => { for (const f of open.reverse()) await f().catch(() => {}); });
const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const FAULTS = ['cut', 'cut after', 'cut after', { status: 500 }, { status: 503, headers: { 'retry-after': '0' } }, { status: 429, headers: { 'retry-after': '0' } }, { status: 504 }];

async function run(seed, { two = false } = {}) {
  const next = random(seed), one = (list) => list[Math.floor(next() * list.length)], names = two ? ['ann', 'ben'] : ['ann'], boxes = {};
  for (const n of names) { boxes[n] = await new FakeGraph().start(); open.push(() => boxes[n].stop()); boxes[n].n = n === 'ben' ? 50000 : 0; }
  const { ann } = boxes, extra = ann.folder('Work').id, places = ['inbox', 'archive', 'deleteditems', 'junkemail', extra];
  if (one([true, false])) ann.rules.deleteTo = one(['trash', 'recoverable']);
  for (const b of Object.values(boxes)) { b.rules.thin = seed % 2 === 0; b.restless = seed % 3 === 0; }
  for (let i = 0; i < 25; i++) ann.add(one(places), { subject: `S${i}`, msgid: `s${i}@example.test`, at: Date.now() - i * HOUR, read: next() > 0.5 });
  let x = await app(boxes); open.push(() => x.stop());
  for (const n of names) await x.pass(n);
  const work = (await x.folder('Work')).id, uis = ['inbox', 'archive', 'trash', 'junk', work], removed = new Map(), purged = new Set(); let added = 25;
  for (let step = 0; step < 30; step++) {
    for (let k = 0; k < 3; k++) {
      const all = await x.all(null, null).catch(() => []), mine = all.length ? all : (await x.all()).concat(two ? await x.all(null, 'ben') : []), m = one(mine);
      const what = next();
      if (m && what < 0.2) await x.commit({ id: m.id, patch: { unread: !m.unread } });
      else if (m && what < 0.3) await x.commit({ id: m.id, patch: { flagged: !m.flagged, pinned: true } });
      else if (m && what < 0.45) await x.commit({ id: m.id, patch: { folder: one(m.account === 'ben' ? uis.slice(0, 4) : uis) } });
      else if (m && what < 0.52) { await x.commit({ kind: 'remove', id: m.id }); removed.set(m.msgid, m); }
      else if (what < 0.56 && removed.size) { const [msgid, item] = one([...removed]); if ((await x.store.row(item.id))?.deleted) { await x.commit({ kind: 'add', item }); removed.delete(msgid); } }
      else if (two && m && what < 0.66) { const to = m.account === 'ann' ? 'ben' : 'ann'; await x.commit({ id: m.id, patch: { account: to, folder: one(uis.slice(0, 4)) } }); }
      const box = one(Object.values(boxes)), there = one([...box.messages.values()].filter((v) => !box.folders.get(v.folder).hidden)), act = next();
      if (there && act < 0.15) box.set(there, { read: !there.read });
      else if (there && act < 0.25) box.set(there, { flag: there.flag === 'flagged' ? 'notFlagged' : 'flagged' });
      else if (there && act < 0.4) box.move(there, one(places.slice(0, 4)));
      else if (there && act < 0.44 && !two) { box.purge(there); purged.add(there.msgid); }
      else if (act < 0.5) box.add('inbox', { subject: `S${added}`, msgid: `s${added++}@example.test` });
      else if (act < 0.53) box.expire();
    }
    const box = one(Object.values(boxes));
    if (next() < 0.5) box.fault(one([/batch/, /delta/, /messages/, () => true]), one(FAULTS), 1 + Math.floor(next() * 4));
    if (next() < 0.3) await x.later();
    for (const n of names) if (next() < 0.8) await x.pass(n, one(['asked', 'background'])).catch((e) => { if (e.name !== 'MailError') throw e; });
    if (next() < 0.1) { x = await x.restart(); const y = x; open.push(() => y.stop()); }
  }
  for (const b of Object.values(boxes)) b.faults = [];
  await x.later();
  for (let i = 0; i < 4; i++) for (const n of names) await x.pass(n);
  const uiOf = (box, name, m) => ({ inbox: 'inbox', archive: 'archive', deleteditems: 'trash', junkemail: 'junk', drafts: 'drafts', sentitems: 'sent' })[box.folders.get(m.folder).well] || work;
  const line = (subject, account, folder, read, flag) => `${subject} ${account} ${folder} ${read ? 'read' : 'new'} ${flag ? 'flag' : '-'}`;
  const server = Object.entries(boxes).flatMap(([n, b]) => [...b.messages.values()].filter((m) => !b.folders.get(m.folder).hidden).map((m) => line(m.subject, n, uiOf(b, n, m), m.read, m.flag === 'flagged'))).sort();
  const here = (await Promise.all(names.map((n) => x.all(null, n)))).flat().filter((m) => !m.local).map((m) => line(m.subject, m.account, m.folder, !m.unread, m.flagged)).sort();
  assert.deepEqual(here, server, `both sides agree (seed ${seed})`);
  const have = new Set(server.map((s) => s.split(' ')[0])), only = new Set((await Promise.all(names.map((n) => x.all(null, n)))).flat().filter((m) => m.local).map((m) => m.subject)); // brought back after it was deleted for good
  assert.equal(have.size, server.length, `nothing twice (seed ${seed})`);
  for (let i = 0; i < added; i++) if (!have.has(`S${i}`) && !only.has(`S${i}`)) assert.ok(removed.has(`s${i}@example.test`) || purged.has(`s${i}@example.test`), `S${i} was lost (seed ${seed})`);
  const { twice, orphans, dirty } = await x.check();
  assert.deepEqual([twice, orphans, dirty, Object.values(boxes).flatMap((b) => b.trouble), x.logs], [0, 0, 0, [], []], `seed ${seed}`);
}

const seeds = process.env.CHAOS ? [Number(process.env.CHAOS)] : Array.from({ length: Number(process.env.CHAOS_RUNS) || 3 }, (_, i) => i + (Number(process.env.CHAOS_FROM) || 1));
for (const seed of seeds) test(`one mailbox, seed ${seed}`, () => run(seed));
for (const seed of seeds) test(`two mailboxes, seed ${seed}`, () => run(seed, { two: true }));

// Calendars and contacts with a real CalDAV and CardDAV server (Radicale). Skipped where the test provider cannot run.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { tuning as ledgerTimes } from '../src/planner/ledger.js';
import { device, provider, davAs, davAccount, event, at, skip, wait, HOUR, PASS } from './planner-kit.test.js';

let server, alice, bob; const open = [];
before(async () => { if (skip) return; server = await provider(); alice = davAs(server.dav, 'alice@aurora.test'); bob = davAs(server.dav, 'bob@aurora.test'); });
after(async () => { for (const d of open) await d.close().catch(() => {}); await server?.stop(); });
const phone = async (o = {}) => { const d = await device({ accounts: [davAccount('a', 'alice@aurora.test', server.dav)], ...o }); open.push(d); return d; };
const CAL = '/alice@aurora.test/calendar/', CARDS = '/alice@aurora.test/contacts/';
const wipe = async () => { for (const [ask, home] of [[alice, CAL], [alice, CARDS]]) for (const [, p] of (await ask('PROPFIND', home, undefined, { Depth: '1' })).text.matchAll(/<href>([^<]+\.(?:ics|vcf))<\/href>/g)) await ask('DELETE', p); };
const files = async (home) => [...(await alice('PROPFIND', home, undefined, { Depth: '1' })).text.matchAll(/<href>([^<]+\.(?:ics|vcf))<\/href>/g)].map((m) => m[1]);
const ics = (uid, lines) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//other//EN', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260101T000000Z', ...lines, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
const z = (t) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');

test('finds the calendar and the address book, and both directions work', { skip }, async () => {
  await wipe();
  const d = await phone(), start = at(2, 9);
  assert.equal((await alice('PUT', `${CAL}one.ics`, ics('one', [`DTSTART:${z(start)}`, `DTEND:${z(start + HOUR)}`, 'SUMMARY:From the server\\, really', 'X-KEEP;FOO=bar:me']))).status, 201);
  await alice('PUT', `${CARDS}ann.vcf`, 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ann\r\nFN:Ann Lee\r\nN:Lee;Ann;;;\r\nEMAIL;TYPE=WORK:ann@lee.test\r\nX-ODD:stays\r\nEND:VCARD\r\n', { 'Content-Type': 'text/vcard' });
  await d.sync();
  assert.deepEqual(d.logs, []);
  const cal = await d.calendar(), e = await d.one('events', 'From the server, really'), ann = await d.one('contacts', 'Ann Lee');
  assert.equal(cal.name, 'Calendar'); assert.equal(cal.readOnly, false);
  assert.equal(e.start, start); assert.equal(e.calendar, cal.id); assert.equal(ann.email, 'ann@lee.test'); assert.equal(ann.account, 'a');
  await d.set('events', e.id, { title: 'Changed here', start: start + HOUR, end: start + 2 * HOUR });
  await d.set('contacts', ann.id, { company: 'Lee & Co', groups: ['Friends'] });
  await d.add('events', event({ id: 'e-new', title: 'Made here', calendar: cal.id }));
  await d.add('contacts', { id: 'p-new', name: 'Bo Ek', email: 'bo@ek.test', emails: [{ label: 'Home', value: 'bo@ek.test' }], phones: [], company: '', title: '', birthday: '03-04', address: '', notes: '', favourite: false, groups: [], account: 'a' });
  await d.add('contacts', { id: 'p-own', name: 'Only here', email: 'x@y.test', emails: [], phones: [], groups: [] });
  await d.sync();
  assert.deepEqual(await d.dirty(), []);
  const raw = (await alice('GET', `${CAL}one.ics`)).text;
  assert.match(raw, /SUMMARY:Changed here/); assert.match(raw, /X-KEEP;FOO=bar:me/);
  assert.match((await alice('GET', `${CARDS}ann.vcf`)).text, /X-ODD:stays/);
  assert.equal((await files(CAL)).length, 2); assert.equal((await files(CARDS)).length, 2);
  const other = await phone(); await other.sync();
  const made = await other.one('events', 'Made here'), bo = await other.one('contacts', 'Bo Ek');
  assert.equal(made.start, at(1)); assert.equal(made.reminder, 10); assert.equal(bo.birthday, '03-04');
  assert.deepEqual((await other.one('contacts', 'Ann Lee')).groups, ['Friends']);
  assert.deepEqual(await other.list('contacts').then((l) => l.map((x) => x.name).sort()), ['Ann Lee', 'Bo Ek']);
  await d.sync(); await d.sync();
  assert.equal((await d.list('events')).length, 2);
});

test('the whole engine: a meeting goes to a guest by mail, the answer comes back, a change and the end of it too', { skip, timeout: 60000 }, async () => {
  await wipe(); const stops = [];
  const engine = async (email, name) => {
    const dir = mkdtempSync(join(tmpdir(), 'aero-plan-all-')), host = nodeHost({ dir, shell: { notify: async () => {} } }), errors = [], says = []; host.log = (l, t) => { if (l === 'error') errors.push(t); };
    const e = await createEngine(host), id = `a-${name}`; e.on((n, x) => { if (n === 'toast') says.push(x.text); }); await host.secrets.set(`${id}/password`, PASS); stops.push(async () => { await e.stop(); host.db.close(); rmSync(dir, { recursive: true, force: true }); });
    await e.ctx.store.apply([{ kind: 'add', c: 'accounts', item: { id, email, name, provider: 'imap', folders: [], private: { user: email, auth: 'password', imap: { host: '127.0.0.1', port: server.ports.imaps, security: 'SSL/TLS' }, smtp: { host: '127.0.0.1', port: server.ports.smtps, security: 'SSL/TLS' }, dav: { calendar: `${server.dav}/`, contacts: `${server.dav}/` }, sync: { days: 30, calendar: true, contacts: true } } } }], { from: 'server' });
    const call = async (m, p) => { const r = await e.call(m, p); if (r.error) throw new Error(`${m}: ${r.error.message}`); return r.result; }; await e.start();
    return { call, says, errors, commit: (...ops) => call('commit', { ops }), events: () => e.ctx.store.docs('events'), calendar: async () => (await e.ctx.store.docs('calendars')).find((c) => c.account === id), mail: async (test) => (await e.ctx.db.all('SELECT json FROM messages WHERE deleted = 0')).map((r) => JSON.parse(r.json)).filter(test), db: e.ctx.db };
  };
  const until = async (who, fn, what) => { for (const end = Date.now() + 15000; ;) { await who.call('sync'); const x = await fn(); if (x) return x; if (Date.now() > end) throw new Error(`Waited too long for ${what}: ${JSON.stringify([who.errors, who.says, (await who.mail(() => true)).map((m) => [m.subject, m.folder, !!m.hasInvite]), await who.events()])}`); await wait(100); } };
  try {
    const a = await engine('alice@aurora.test', 'Alice'), b = await engine('bob@aurora.test', 'Bob'), cal = await a.calendar(); assert.ok(cal && (await b.calendar()));
    await a.commit({ kind: 'add', c: 'events', item: event({ id: 'e-meet', title: 'Größere Runde', calendar: cal.id, start: at(3, 9), end: at(3, 10), guests: [{ name: 'Bob', email: 'bob@aurora.test', status: 'waiting' }] }) }); await a.call('notifyGuests', { event: 'e-meet', kind: 'request' });
    const m = await until(b, async () => (await b.mail((x) => x.invite && x.folder === 'inbox'))[0], 'the invitation'); assert.equal(m.subject, 'Invitation: Größere Runde'); assert.equal(m.invite.start, at(3, 9)); assert.equal((await b.events()).length, 0);
    const r = await b.call('invite', { message: m.id, response: 'yes', comment: 'See you' }); await until(b, async () => (await b.db.all('SELECT * FROM docs WHERE dirty = 1')).length === 0, 'the calendar of Bob'); const [mine] = await b.events(); assert.deepEqual([mine.id, mine.title, mine.response, mine.start, mine.calendar], [r.event, 'Größere Runde', 'yes', at(3, 9), (await b.calendar()).id]);
    await until(a, async () => (await a.events())[0]?.guests[0]?.status === 'yes', 'the answer');
    await a.commit({ kind: 'set', c: 'events', id: 'e-meet', patch: { start: at(4, 9), end: at(4, 10) } }); await a.call('notifyGuests', { event: 'e-meet', kind: 'request' }); await until(b, async () => (await b.events())[0].start === at(4, 9), 'the new time'); assert.equal((await b.events())[0].response, 'waiting');
    const now = (await a.events())[0]; await a.commit({ kind: 'remove', c: 'events', id: 'e-meet' }); await a.call('notifyGuests', { event: now, kind: 'cancel' });
    // Undo is possible for half a minute; the test does not wait for it
    ledgerTimes.undo = 0; await until(b, async () => (await b.events())[0].cancelled, 'the cancellation'); await until(a, async () => (await files(CAL)).length === 0, 'the empty calendar');
    assert.equal((await a.events()).length, 0); assert.equal((await b.mail((x) => x.hasInvite && x.folder === 'inbox')).length, 3); assert.equal((await a.mail((x) => x.hasInvite && x.folder === 'inbox')).length, 1); assert.deepEqual([a.errors, b.errors], [[], []]);
  } finally { ledgerTimes.undo = 30000; for (const s of stops) await s().catch(() => {}); }
});

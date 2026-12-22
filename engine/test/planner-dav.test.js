// Calendars and contacts with a real CalDAV and CardDAV server (Radicale). Skipped where the test provider cannot run.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MailError } from '../src/util.js';
import { device, provider, davAs, davAccount, event, at, skip, HOUR, DAY, MIN } from './planner-kit.test.js';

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

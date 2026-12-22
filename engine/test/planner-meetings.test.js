import test from 'node:test';
import assert from 'node:assert/strict';
import { device, event, at, HOUR, davAccount } from './planner-kit.test.js';
import { fakeDav } from './planner-fakes.test.js';
import { tuning as times } from '../src/planner/ledger.js';
import { letter } from '../src/planner/meetings.js';
import { MailError } from '../src/util.js';
import { readMessage } from '../src/mime/read.js';

Object.assign(times, { undo: 0, word: 0 });
const base = 'https://dav.home.test', me = 'ann@home.test';
const stamp = (t) => `${new Date(t).toISOString().replace(/[-:]|\.\d+/g, '')}`;
const invitation = ({ method = 'REQUEST', uid = 'party@x.test', seq = 0, sent = Date.now(), start = at(6, 20), title = 'Party', guests = [[me, 'NEEDS-ACTION'], ['di@x.test', 'ACCEPTED']], more = [], notes = '' } = {}) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//X//EN', `METHOD:${method}`, 'BEGIN:VEVENT', `UID:${uid}`, `SEQUENCE:${seq}`, `DTSTAMP:${stamp(sent)}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 2 * HOUR)}`, `SUMMARY:${title}`, ...(notes ? [`DESCRIPTION:${notes}`] : []), 'ORGANIZER;CN=Cy:mailto:cy@x.test', ...guests.map(([g, s]) => `ATTENDEE;PARTSTAT=${s}:mailto:${g}`), 'X-THEIRS:keep me', ...more, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
/** A mail with a calendar part, as the sync and content parts store it. */
let n = 0;
async function arrives(d, ics, { from = 'cy@x.test', account = 'a', folder = 'inbox', ...more } = {}) {
  const id = `m-${++n}`, json = { id, account, folder, thread: id, from: { name: 'Cy', email: from }, to: [{ name: '', email: me }], subject: 'x', date: Date.now(), msgid: `${id}@x.test`, hasInvite: true, ...more };
  await d.store.apply([{ kind: 'add', c: 'messages', item: { ...json, html: '', text: 'x' } }], { from: 'server' });
  await d.db.run(['UPDATE bodies SET extra = ? WHERE message = ?', [JSON.stringify({ ics }), id]]);
  return id;
}
const parsed = async (m) => { const r = await readMessage(m.raw); return { ...r, body: new TextDecoder().decode(m.raw) }; };
async function setup(options = {}) {
  const s = fakeDav(options); s.add('/cal/main/', 'calendar', { name: 'Main' });
  const make = (more) => device({ accounts: [davAccount('a', me, base)], http: (u, o) => s.http(u, o), ...more }), d = await make();
  await d.sync();
  return { s, d, make, objects: () => s.all('/cal/main/') };
}
const settle = async (d) => { await d.sync(); await d.sync(); };

test('an invitation is answered: the event keeps everything the organiser sent, and one reply goes out', async () => {
  const { s, d, make, objects } = await setup();
  const long = 'n'.repeat(1500), id = await arrives(d, invitation({ notes: long, more: ['RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3'] }));
  await d.sync(); assert.equal((await d.list('events')).length, 0, 'an invitation nobody answered is not put into the calendar');
  // the interface adds the event from the card, where long notes are cut and unusual repeats are missing, then calls invite
  const cal = await d.calendar('Main');
  await d.add('events', event({ id: 'e-ui', uid: 'party@x.test', calendar: cal.id, title: 'Party', start: at(6, 20), end: at(6, 22), notes: long.slice(0, 1000), organizer: { name: 'Cy', email: 'cy@x.test' }, guests: [{ name: '', email: me, status: 'yes' }], response: 'yes' }));
  const r = await d.planner.methods.invite({ message: id, response: 'yes', comment: 'Gladly; thanks' });
  assert.equal(r.event, 'e-ui'); assert.equal(r.state, 'sent'); assert.equal(d.sent.length, 1);
  await settle(d);
  assert.equal(objects().length, 1); assert.match(objects()[0], /X-THEIRS:keep me/); assert.match(objects()[0], /RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3/); assert.doesNotMatch(objects()[0], /METHOD/); assert.match(objects()[0].replace(/\r\n /g, ''), /ATTENDEE;PARTSTAT=ACCEPTED[^\r]*:mailto:ann@home.test/);
  const days = await d.list('events'); assert.deepEqual(days.map((e) => e.start), [6, 8, 10].map((x) => at(x, 20))); assert.ok(days.every((e) => e.response === 'yes' && e.notes === long));
  const [m] = d.sent, p = await parsed(m);
  assert.deepEqual(m.envelope, { from: me, to: ['cy@x.test'] }); assert.equal(p.entry.subject, 'Accepted: Party'); assert.equal(p.invite.method, 'REPLY'); assert.match(p.ics.replace(/\r\n /g, ''), /ATTENDEE[^\r]*PARTSTAT=ACCEPTED[^\r]*:mailto:ann@home.test/); assert.doesNotMatch(p.ics, /di@x.test|n{50}/); assert.match(p.ics, /COMMENT:Gladly\\; thanks/); assert.match(p.text, /has accepted this invitation/); assert.match(p.body, /In-Reply-To: <m-/);
  await settle(d); assert.equal(d.sent.length, 1); assert.equal((await d.db.all('SELECT * FROM planner_wishes')).length, 0); assert.equal((await d.dirty()).length, 0);
  // another answer is another letter; a second device sees both
  await d.planner.methods.invite({ message: id, response: 'no' }); await settle(d); assert.equal(d.sent.length, 2); assert.equal((await parsed(d.sent[1])).entry.subject, 'Declined: Party'); assert.ok((await d.list('events')).every((e) => e.response === 'no'));
  const o = await make(); await o.sync(); assert.ok((await o.list('events')).every((e) => e.response === 'no')); assert.equal(o.sent.length, 0);
  assert.equal(s.homes.get('/cal/main/').objects.size, 1); await d.close(); await o.close();
});

test('changed and cancelled meetings, forged ones, and one that comes late', async () => {
  const { d, objects } = await setup();
  const id = await arrives(d, invitation({ sent: Date.now() - 9 * HOUR })); await d.planner.methods.invite({ message: id, response: 'yes' }); await settle(d);
  const e = await d.one('events', 'Party'); await d.set('events', e.id, { reminder: 45 }); await settle(d);
  await arrives(d, invitation({ seq: 5, title: 'Forged', sent: Date.now() }), { from: 'evil@bad.test' }); await arrives(d, invitation({ method: 'CANCEL', seq: 6 }), { from: 'other@x.test' }); await arrives(d, invitation({ method: 'CANCEL', seq: 6 }), { from: 'evil@outlook.com', replyAddress: { name: 'Cy', email: 'cy@x.test' } }); await arrives(d, invitation({ method: 'CANCEL', seq: 6 }), { forged: true }); await d.sync(); assert.equal((await d.list('events'))[0].title, 'Party');
  await arrives(d, invitation({ seq: 2, title: 'Party at the lake', sent: Date.now() - 5 * HOUR })); await d.sync();
  let now = (await d.list('events'))[0]; assert.deepEqual([now.id, now.title, now.response, now.reminder], [e.id, 'Party at the lake', 'yes', 45]);
  await arrives(d, invitation({ seq: 1, title: 'Old news', sent: Date.now() - 7 * HOUR })); await d.sync(); assert.equal((await d.list('events'))[0].title, 'Party at the lake');
  await arrives(d, invitation({ seq: 3, title: 'Party at the lake', start: at(7, 18), sent: Date.now() - 4 * HOUR })); await d.sync(); now = (await d.list('events'))[0]; assert.deepEqual([now.start, now.response, now.reminder], [at(7, 18), 'waiting', 45]);
  await arrives(d, invitation({ method: 'CANCEL', seq: 4, start: at(7, 18), sent: Date.now() - 3 * HOUR })); await d.sync(); now = (await d.list('events'))[0]; assert.equal(now.cancelled, true); assert.equal(now.title, 'Cancelled: Party at the lake'); assert.match(objects()[0], /STATUS:CANCELLED/);
  assert.equal(objects().length, 1); assert.equal(d.sent.length, 1); await assert.rejects(d.planner.methods.invite({ message: `m-${n}`, response: 'yes' }), /was cancelled/);
  await d.close();
});

test('own meetings: guests get invitations, updates and cancellations, and their answers come back', async () => {
  for (const auto of [false, true]) {
    const { d, objects } = await setup({ auto }), cal = await d.calendar('Main');
    await d.add('events', event({ id: 'e-m', title: 'Größe; "Plan"', calendar: cal.id, reminder: 20, guests: [{ name: 'Bö, Berg', email: 'bo@x.test', status: 'waiting' }, { name: '', email: 'di@x.test', status: 'waiting' }] })); await settle(d);
    assert.equal(d.sent.length, 0); assert.equal(/SCHEDULE-AGENT=CLIENT/.test(objects()[0]), auto);
    await d.planner.methods.notifyGuests({ event: 'e-m', kind: 'request' }); await settle(d);
    assert.equal(d.sent.length, 1); let p = await parsed(d.sent[0]);
    assert.deepEqual(d.sent[0].envelope.to.sort(), ['bo@x.test', 'di@x.test']); assert.equal(p.entry.subject, 'Invitation: Größe; "Plan"'); assert.equal(p.entry.to[0].name, 'Bö, Berg'); assert.equal(p.invite.method, 'REQUEST'); assert.equal(p.invite.organizer.email, me); assert.doesNotMatch(p.ics, /VALARM|SCHEDULE-AGENT/);
    const uid = p.invite.uid, reply = (g, s2, more) => invitation({ method: 'REPLY', uid, guests: [[g, s2]], ...more }).replace('ORGANIZER;CN=Cy:mailto:cy@x.test', `ORGANIZER:mailto:${me}`);
    await arrives(d, reply('bo@x.test', 'ACCEPTED'), { from: 'bo@x.test' }); await arrives(d, reply('di@x.test', 'DECLINED'), { from: 'evil@bad.test' }); await arrives(d, reply('eve@bad.test', 'ACCEPTED'), { from: 'eve@bad.test' }); await arrives(d, reply('bo@x.test', 'DECLINED', { sent: Date.now() - HOUR }), { from: 'bo@x.test' }); await settle(d);
    let e = (await d.list('events'))[0]; assert.deepEqual(e.guests.map((g) => [g.email, g.status]), [['bo@x.test', 'yes'], ['di@x.test', 'waiting']]);
    // one guest less, another time: the one who left hears that too
    await d.set('events', 'e-m', { guests: e.guests.slice(0, 1), start: at(3), end: at(3, 11) }); await d.planner.methods.notifyGuests({ event: 'e-m', kind: 'request', comment: 'New time' }); await settle(d);
    assert.deepEqual(d.sent.slice(1).map((m) => m.envelope.to.join()), ['bo@x.test', 'di@x.test']); p = await parsed(d.sent[1]); assert.equal(p.invite.method, 'REQUEST'); assert.ok(p.invite.sequence > 0); assert.match(p.entry.subject, /^Updated invitation/); assert.match(p.text, /New time/); assert.match(p.ics.replace(/\r\n /g, ''), /PARTSTAT=NEEDS-ACTION[^\r]*bo@x.test/, 'another time: he is asked again'); assert.equal((await d.list('events'))[0].guests[0].status, 'waiting'); assert.equal((await parsed(d.sent[2])).invite.method, 'CANCEL');
    await d.remove('events', 'e-m'); await d.planner.methods.notifyGuests({ event: { ...e, id: 'e-m' }, kind: 'cancel' }); await settle(d); assert.equal(d.sent.length, 4); assert.equal((await parsed(d.sent[3])).invite.method, 'CANCEL'); assert.equal(objects().length, 0); assert.equal((await d.db.all('SELECT * FROM planner_wishes')).length, 0);
    await d.close();
  }
});

test('a calendar that writes to people by itself is not doubled by the app', async () => {
  const { s, d, objects } = await setup({ auto: true });
  s.put('/cal/main/theirs.ics', invitation().replace(/METHOD.*\r\n/, '')); await d.sync();
  const e = await d.one('events', 'Party'); await d.set('events', e.id, { response: 'yes' }); await d.planner.methods.invite({ event: e.id, response: 'yes' }); await settle(d);
  assert.match(objects()[0].replace(/\r\n /g, ''), /PARTSTAT=ACCEPTED[^\r]*ann@home.test/); assert.equal(d.sent.length, 0); assert.equal((await d.db.all('SELECT * FROM planner_wishes')).length, 0);
  await d.remove('events', e.id); await d.sync(); assert.equal(objects().length, 0); await d.close();
});

test('without a calendar on a server: events on the device, offline, a crash while sending', async () => {
  const plain = davAccount('a', me, base, { private: { user: me, auth: 'password', sync: { calendar: false, contacts: false } } }), d = await device({ accounts: [plain] });
  const id = await arrives(d, invitation()), r = await d.planner.methods.invite({ message: id, response: 'maybe' });
  let e = (await d.list('events'))[0]; assert.deepEqual([e.id, e.title, e.response, e.calendar], [r.event, 'Party', 'maybe', 'cal-device']); assert.equal(d.sent.length, 1);
  await arrives(d, invitation({ seq: 1, start: at(8, 9), sent: Date.now() + 1000 })); await d.sync(); e = (await d.list('events'))[0]; assert.deepEqual([e.start, e.response], [at(8, 9), 'waiting']);
  // answered on another device: its reply lies in Sent
  await arrives(d, invitation({ method: 'REPLY', guests: [[me, 'DECLINED']], sent: Date.now() + 5000 }), { from: me, folder: 'sent' }); await d.sync(); assert.equal((await d.list('events'))[0].response, 'no'); assert.equal(d.sent.length, 1);
  await arrives(d, invitation({ method: 'CANCEL', seq: 2, sent: Date.now() + 9000 })); await d.sync(); assert.equal((await d.list('events'))[0].cancelled, true);
  // an own meeting on the device
  await d.add('events', event({ id: 'e-own', title: 'Walk', calendar: 'cal-device', guests: [{ name: 'Bo', email: 'bo@x.test', status: 'waiting' }] })); await d.planner.methods.notifyGuests({ event: 'e-own' });
  const own = (await d.list('events')).find((x) => x.id === 'e-own'), uid = own.uid; assert.ok(uid); assert.equal(own.organizer.email, me);
  await d.set('events', 'e-own', { title: 'Long walk' }); await d.planner.methods.notifyGuests({ event: 'e-own' }); const second = await parsed(d.sent.at(-1)); assert.equal(second.invite.uid, uid); assert.equal(second.invite.sequence, 1);
  await arrives(d, invitation({ method: 'REPLY', uid, guests: [['bo@x.test', 'ACCEPTED']] }).replace('cy@x.test', me), { from: 'bo@x.test' }); await d.sync(); assert.equal((await d.list('events')).find((x) => x.id === 'e-own').guests[0].status, 'yes');
  const before = d.sent.length, snap = (await d.list('events')).find((x) => x.id === 'e-own'); await d.remove('events', 'e-own'); await d.planner.methods.notifyGuests({ event: snap, kind: 'cancel' }); assert.equal(d.sent.length, before + 1); assert.equal((await parsed(d.sent.at(-1))).invite.method, 'CANCEL');
  // the app stopped while a letter was handed over: it is not sent again, and the person hears of it
  await d.db.run(['INSERT INTO planner_wishes (doc, kind, json, at) VALUES (?, ?, ?, ?)', [e.id, 'reply', JSON.stringify({ account: 'a', uid: 'party@x.test', status: 'yes', title: 'Party', sending: 'x@y' }), 5]]);
  await d.sync(); assert.equal(d.sent.length, before + 1); assert.match(d.toasts().at(-1), /not certain whether your answer/);
  await d.close();
});

test('the person takes the cancellation back with Undo, and a letter the server refuses is reported', async () => {
  times.undo = 60; const { d, objects } = await setup(), cal = await d.calendar('Main'); await d.close();
  const refuse = await setup(); refuse.d.ctx.parts.outbox.sendRaw = async () => { throw new MailError('refused', 'The server does not accept this address.'); };
  const id = await arrives(refuse.d, invitation()); await refuse.d.planner.methods.invite({ message: id, response: 'yes' }); assert.match(refuse.d.toasts().at(-1), /Your answer to “Party” could not be sent\. The server/); await settle(refuse.d); assert.equal((await refuse.d.list('events'))[0].response, 'yes'); await refuse.d.close();
  const u = await setup(), c = await u.d.calendar('Main'), item = event({ id: 'e-u', title: 'Stay', calendar: c.id, guests: [{ name: '', email: 'bo@x.test', status: 'waiting' }] });
  await u.d.add('events', item); await settle(u.d); const full = (await u.d.list('events'))[0];
  await u.d.remove('events', 'e-u'); await u.d.planner.methods.notifyGuests({ event: full, kind: 'cancel' }); await u.d.add('events', full); await new Promise((r) => { setTimeout(r, 140); }); await settle(u.d);
  assert.equal(u.d.sent.length, 0); assert.equal(u.objects().length, 1); assert.equal((await u.d.db.all('SELECT * FROM planner_wishes')).length, 0); await u.d.close(); times.undo = 0; assert.ok(cal && objects);
});

test('nothing in a title or a name can add headers or people to a letter', async () => {
  const raw = letter({ from: { name: 'Ann\r\nBcc: x@evil.test', email: me }, to: [{ name: '"Bo" <x@evil.test>,', email: 'bo@x.test' }], subject: 'Hi\r\nBcc: y@evil.test\n\nBody', text: 'x', ics: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', method: 'REPLY', messageId: 'a@b', inReplyTo: 'x>\r\nBcc: z@evil.test' });
  const r = await readMessage(raw), text = new TextDecoder().decode(raw); assert.doesNotMatch(text, /^Bcc/im); assert.deepEqual(r.entry.to.map((p) => p.email), ['bo@x.test']); assert.equal(r.entry.bcc?.length || 0, 0);
});

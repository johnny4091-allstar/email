import test from 'node:test';
import assert from 'node:assert/strict';
import { device, event, at } from './planner-kit.test.js';
import { fakeGraph } from './planner-fakes.test.js';
import { tuning as times } from '../src/planner/ledger.js';
import { tuning as line } from '../src/graph/client.js';

const mail = 'ann@outlook.test', services = { microsoft: { endpoints: { graph: 'https://graph.test/v1.0' } } };
const account = { id: 'm', email: mail, provider: 'outlook', private: { user: mail, auth: 'oauth', oauth: 'microsoft', api: 'graph', sync: { calendar: true, contacts: true } } };
Object.assign(times, { undo: 0, word: 0 }); line.backoff = [1, 1, 1];
const pad = (n) => String(n).padStart(2, '0'), date = (t) => { const x = new Date(t); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; };
const when = (t) => ({ dateTime: new Date(t).toISOString().slice(0, 19), timeZone: 'UTC' }), local = (t, h) => ({ dateTime: `${date(t)}T${h}:00:00`, timeZone: 'W. Europe Standard Time' });
async function setup(options) {
  const g = fakeGraph({ user: mail, ...options });
  g.calendar('cal', { name: 'Calendar', isDefaultCalendar: true }); g.calendar('team', { name: 'Team', hexColor: '#0F766E' }); g.calendar('hol', { name: 'Holidays', canEdit: false });
  const make = (more) => device({ accounts: [account], services, http: (u, o) => g.http(u, o), ...more });
  return { g, make, d: await make() };
}

test('Microsoft: events come and go in both directions, a second attempt never doubles', async () => {
  const { g, d, make } = await setup();
  g.put('cal', { id: 'one', subject: 'Lunch', start: when(at(2, 12)), end: when(at(2, 13)), body: { contentType: 'text', content: 'Cake\r\n' }, location: { displayName: 'Cafe' } });
  g.put('hol', { id: 'hol', subject: 'New year', isAllDay: true, isReminderOn: false, start: { dateTime: '2027-01-01T00:00:00', timeZone: 'UTC' }, end: { dateTime: '2027-01-02T00:00:00', timeZone: 'UTC' } });
  await d.sync();
  const cals = await d.list('calendars');
  assert.deepEqual(cals.filter((c) => c.account).map((c) => [c.name, !!c.readOnly, !!c.primary]), [['Calendar', false, true], ['Team', false, false], ['Holidays', true, false]]);
  const lunch = await d.one('events', 'Lunch'), day = await d.one('events', 'New year');
  assert.deepEqual([lunch.start, lunch.notes, lunch.location, lunch.reminder], [at(2, 12), 'Cake', 'Cafe', 15]);
  assert.deepEqual([day.allDay, day.start, day.end], [true, new Date(2027, 0, 1).getTime(), new Date(2027, 0, 2).getTime()]);
  await d.set('events', lunch.id, { title: 'Late lunch', start: at(2, 13), end: at(2, 14) }); await d.sync();
  assert.equal(g.events.get('one').subject, 'Late lunch'); assert.equal(g.events.get('one').from, at(2, 13)); assert.equal(g.mails.length, 0);
  const team = await d.calendar('Team'); assert.equal(team.color, '#0f766e');
  let cut = true;
  const plain = d.host.http; d.host.http = async (u, o) => { const r = await plain(u, o); if (cut && o.method === 'POST') { cut = false; const { MailError } = await import('../src/util.js'); throw new MailError('timeout', 'cut'); } return r; };
  await d.add('events', event({ id: 'e-new', title: 'Planning', calendar: team.id, start: at(3, 9), end: at(3, 10), online: true, reminder: null })); await d.add('events', event({ id: 'e-day', title: 'Trip', calendar: team.id, allDay: true, start: at(5, 0), end: at(7, 0), reminder: null }));
  await d.sync(); d.ledger.tries.clear(); await d.sync();
  assert.deepEqual([...g.events.values()].filter((e) => e.cal === 'team').map((e) => e.subject).sort(), ['Planning', 'Trip']); assert.equal((await d.dirty()).length, 0);
  const planning = await d.one('events', 'Planning'), trip = await d.one('events', 'Trip');
  assert.equal(planning.link, 'https://teams.microsoft.com/l/meetup-join/1'); assert.equal(planning.reminder, null); assert.deepEqual([trip.allDay, trip.start, trip.end], [true, at(5, 0), at(7, 0)]);
  await d.set('events', 'e-new', { calendar: lunch.calendar }); await d.sync(); await d.sync();
  assert.deepEqual([...g.events.values()].filter((e) => e.subject === 'Planning').map((e) => e.cal), ['cal']); assert.equal((await d.one('events', 'Planning')).id, 'e-new');
  await d.remove('events', 'e-new'); await d.sync(); assert.equal([...g.events.values()].some((e) => e.subject === 'Planning'), false);
  g.drop('one'); await d.sync(); assert.deepEqual((await d.list('events')).map((e) => e.title).sort(), ['New year', 'Trip']);
  await d.set('events', day.id, { title: 'Mine' }); await d.sync(); assert.equal((await d.list('events')).find((e) => e.id === day.id).title, 'New year'); assert.match(d.toasts().at(-1), /can only be read/);
  g.put('cal', { id: 'two', subject: 'Two', start: when(at(4)), end: when(at(4, 11)) }); await d.sync(); g.events.delete('two'); g.put('cal', { id: 'three', subject: 'Three', start: when(at(5)), end: when(at(5, 11)) }); g.forget(); await d.sync();
  assert.deepEqual((await d.list('events')).map((e) => e.title).sort(), ['New year', 'Three', 'Trip']);
  const other = await make(); await other.sync(); assert.deepEqual((await other.list('events')).map((e) => e.title).sort(), ['New year', 'Three', 'Trip']);
  assert.ok(![...d.logs, ...other.logs].some((l) => /token-/.test(l)));
  await d.close(); await other.close();
});

test('Microsoft: repeating events, changed and deleted days', async () => {
  const { g, d } = await setup();
  const weekly = (t) => ({ pattern: { type: 'weekly', interval: 1, daysOfWeek: [['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date(t).getDay()]], firstDayOfWeek: 'monday' }, range: { type: 'noEnd', startDate: date(t), recurrenceTimeZone: 'W. Europe Standard Time' } });
  g.put('cal', { id: 'week', subject: 'Standup', start: local(at(-7), '09'), end: local(at(-7), '10'), recurrence: weekly(at(-7)) });
  g.put('cal', { id: 'odd', subject: 'Odd', start: local(at(1), '15'), end: local(at(1), '16'), recurrence: { pattern: { type: 'daily', interval: 3 }, range: { type: 'numbered', numberOfOccurrences: 5, startDate: date(at(1)), recurrenceTimeZone: 'W. Europe Standard Time' } } });
  g.day('week', at(7, 9), { subject: 'Standup, later', start: when(at(7, 10)), end: when(at(7, 11)) });
  await d.sync();
  const top = (await d.list('events')).find((e) => e.repeat === 'weekly'), odd = (await d.list('events')).filter((e) => e.title === 'Odd');
  assert.equal(top.title, 'Standup'); assert.deepEqual(top.skip, [date(at(7))]); assert.equal((await d.one('events', 'Standup, later')).start, at(7, 10)); assert.deepEqual(odd.map((e) => e.start).sort(), [1, 4, 7, 10, 13].map((n) => at(n, 15)));
  g.day('week', at(21, 9), null); await d.sync(); // Graph names only the day that went, not its series
  assert.deepEqual((await d.list('events')).find((e) => e.id === top.id).skip.sort(), [date(at(7)), date(at(21))].sort());
  const now = (await d.list('events')).find((e) => e.id === top.id);
  await d.set('events', top.id, { skip: [...now.skip, date(at(14))] }); await d.set('events', odd.find((e) => e.start === at(4, 15)).id, { title: 'Odd one' }); await d.remove('events', odd.find((e) => e.start === at(7, 15)).id); await d.sync(); await d.sync();
  assert.equal((await d.dirty()).length, 0); assert.equal(g.events.get('week').off.size, 2); assert.equal([...g.events.get('odd').changed.values()].map((e) => e.subject).join(), 'Odd one'); assert.equal(g.events.get('odd').off.size, 1);
  assert.deepEqual((await d.list('events')).find((e) => e.id === top.id).skip.sort(), [7, 14, 21].map((n) => date(at(n))).sort()); assert.equal((await d.list('events')).filter((e) => /^Odd/.test(e.title)).length, 4);
  // Microsoft has no way to take the changed days along, so the series stays where it is
  await d.set('events', top.id, { calendar: (await d.calendar('Team')).id }); await d.sync(); await d.sync(); assert.equal((await d.list('events')).find((e) => e.id === top.id).calendar, top.calendar); assert.match(d.toasts().at(-1), /has changed days/); assert.equal((await d.one('events', 'Standup, later')).start, at(7, 10)); assert.equal(g.events.get('week').cal, 'cal');
  await d.set('events', top.id, { title: 'Daily talk' }); await d.sync(); assert.equal(g.events.get('week').subject, 'Daily talk'); assert.equal(g.events.get('week').off.size, 2); assert.equal((await d.one('events', 'Standup, later')).start, at(7, 10));
  await d.add('events', event({ id: 'e-w', title: 'Choir', calendar: top.calendar, start: at(2, 19), end: at(2, 20), repeat: 'weekly', skip: [date(at(9))] })); await d.sync();
  const choir = [...g.events.values()].find((e) => e.subject === 'Choir'); assert.equal(choir.recurrence.pattern.type, 'weekly'); assert.equal(choir.off.size, 1); assert.deepEqual((await d.one('events', 'Choir')).skip, [date(at(9))]);
  await d.close();
});

test('Microsoft: both sides change an event, and guests hear nothing before the person wants it', async () => {
  const { g, d } = await setup();
  g.put('cal', { id: 'x1', subject: 'Call', start: when(at(2, 12)), end: when(at(2, 13)), location: { displayName: 'Here' } }); await d.sync();
  const e = await d.one('events', 'Call');
  g.put('cal', { id: 'x1', location: { displayName: 'There' } }); await d.set('events', e.id, { title: 'Long call' }); await d.sync();
  assert.deepEqual([g.events.get('x1').subject, g.events.get('x1').location.displayName], ['Long call', 'There']);
  g.put('cal', { id: 'x1', subject: 'Theirs' }); await d.set('events', e.id, { title: 'Ours' }); await d.sync(); await d.sync();
  assert.deepEqual([...g.events.values()].map((x) => x.subject).sort(), ['Ours (your change)', 'Theirs']); assert.equal((await d.dirty()).length, 0);
  // guests stay here until they may be told, because Microsoft writes to them at once
  await d.add('events', event({ id: 'e-m', title: 'Review', calendar: e.calendar, guests: [{ name: 'Bo', email: 'bo@x.test', status: 'waiting' }] })); await d.sync(); await d.sync();
  const made = [...g.events.values()].find((x) => x.subject === 'Review');
  assert.deepEqual([g.mails.length, made.attendees.length, (await d.one('events', 'Review')).guests.length, (await d.dirty()).length], [0, 0, 1, 0]);
  await d.planner.methods.notifyGuests({ event: 'e-m', kind: 'request' }); await d.sync();
  assert.deepEqual(g.mails.map((m) => [m.what, m.to.join()]), [['change', 'bo@x.test']]); assert.equal(d.sent.length, 0); assert.equal((await d.db.all('SELECT * FROM planner_wishes')).length, 0);
  assert.equal(JSON.parse((await d.db.get("SELECT remote FROM docs WHERE id = 'e-m'")).remote).kept, undefined);
  made.attendees[0].status = { response: 'accepted' }; g.put('cal', { id: made.id }); await d.sync(); assert.equal((await d.one('events', 'Review')).guests[0].status, 'yes');
  await d.remove('events', 'e-m'); await d.planner.methods.notifyGuests({ event: 'e-m', kind: 'cancel', comment: 'Sorry' }); await d.sync(); assert.deepEqual([g.mails.at(-1).what, g.mails.at(-1).comment], ['cancel', 'Sorry']);
  // an answer, with the organiser told by Microsoft
  g.put('cal', { id: 'inv', subject: 'Party', uid: 'party@x.test', start: when(at(6, 20)), end: when(at(6, 23)), isOrganizer: false, organizer: { emailAddress: { name: 'Cy', address: 'cy@x.test' } }, attendees: [{ type: 'required', emailAddress: { name: 'Ann', address: mail }, status: { response: 'none' } }], responseStatus: { response: 'notResponded' } }); await d.sync();
  const p = await d.one('events', 'Party'); assert.deepEqual([p.response, p.organizer.email], ['waiting', 'cy@x.test']);
  await d.planner.methods.invite({ event: p.id, response: 'maybe', comment: 'Perhaps' }); await d.sync();
  assert.deepEqual(g.mails.at(-1), { what: 'tentativelyAccept', title: 'Party', to: ['cy@x.test'], comment: 'Perhaps' }); assert.equal((await d.one('events', 'Party')).response, 'maybe'); assert.equal(g.mails.filter((m) => m.title === 'Party').length, 1); assert.equal(d.sent.length, 0);
  await d.close();
});

test('Microsoft: contacts in folders, categories as groups, and what Microsoft has no room for', async () => {
  const { g, d } = await setup(); g.folders.set('f2', { id: 'f2', displayName: 'Suppliers', parentFolderId: 'root' });
  g.contact({ id: 'c1', displayName: 'Bo Berg', givenName: 'Bo', surname: 'Berg', emailAddresses: [{ name: 'Bo', address: 'bo@x.test' }], businessPhones: ['123'], homePhones: [], mobilePhone: '456', birthday: '1604-05-04T11:59:00Z', categories: ['Friends'], homeAddress: { street: 'Road 1', city: 'Oslo', postalCode: '0150' }, nickName: 'Bobo', picture: new Uint8Array([1, 2, 3]) });
  g.contact({ id: 'c2', displayName: 'Wood Ltd', companyName: 'Wood Ltd', emailAddresses: [] }, 'f2'); await d.sync();
  const bo = await d.one('contacts', 'Bo Berg'); assert.deepEqual([bo.email, bo.birthday, bo.groups, bo.phones, bo.address], ['bo@x.test', '05-04', ['Friends'], [{ label: 'Mobile', value: '456' }, { label: 'Work', value: '123' }], 'Road 1\n0150 Oslo']);
  assert.deepEqual(await d.planner.methods.contactPhoto({ id: bo.id }), { url: 'data:image/jpeg;base64,AQID' }); assert.equal(await d.planner.methods.contactPhoto({ id: (await d.one('contacts', 'Wood Ltd')).id }), null);
  await d.set('contacts', bo.id, { title: 'Baker', birthday: '1990-05-04', favourite: true, emails: ['a', 'b', 'c', 'd'].map((x) => ({ label: 'Email', value: `${x}@x.test` })) }); await d.sync(); await d.sync();
  assert.deepEqual([g.people.get('c1').jobTitle, g.people.get('c1').birthday.slice(0, 10), g.people.get('c1').nickName, g.people.get('c1').emailAddresses.length], ['Baker', '1990-05-04', 'Bobo', 3]);
  const now = await d.one('contacts', 'Bo Berg'); assert.equal(now.emails.length, 4); assert.equal(now.favourite, true); assert.equal((await d.dirty()).length, 0); assert.equal(g.log.filter((l) => /^PATCH/.test(l)).length, 1);
  let cut = true; const plain = d.host.http; d.host.http = async (u, o) => { const r = await plain(u, o); if (cut && o.method === 'POST') { cut = false; const { MailError } = await import('../src/util.js'); throw new MailError('timeout', 'cut'); } return r; };
  await d.add('contacts', { id: 'p-new', account: 'm', name: 'Cleo de Wit', email: '', emails: [], phones: [{ label: 'Fax', value: '9' }] }); await d.sync(); d.ledger.tries.clear(); await d.sync();
  assert.equal([...g.people.values()].filter((x) => x.displayName === 'Cleo de Wit').length, 1); assert.equal((await d.one('contacts', 'Cleo de Wit')).id, 'p-new'); assert.equal((await d.dirty()).length, 0);
  g.uncontact('c1'); await d.remove('contacts', 'p-new'); await d.sync(); assert.deepEqual((await d.list('contacts')).map((c) => c.name), ['Wood Ltd']); assert.equal(g.people.size, 1);
  g.forget(); await d.sync(); assert.equal((await d.list('contacts')).length, 1);
  await d.close();
});

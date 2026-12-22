import test from 'node:test';
import assert from 'node:assert/strict';
import { device, event, at, HOUR, DAY } from './planner-kit.test.js';
import { fakeGoogle } from './planner-fakes.test.js';
import { MailError } from '../src/util.js';
import { tuning as times } from '../src/planner/ledger.js';
import { tuning as google } from '../src/planner/google.js';

const mail = 'ann@gmail.test', services = { google: { endpoints: { calendar: 'https://calendar.test', people: 'https://people.test' } } };
const account = { id: 'g', email: mail, provider: 'gmail', private: { user: mail, auth: 'oauth', oauth: 'google', imap: {}, smtp: {}, sync: { calendar: true, contacts: true } } };
Object.assign(times, { undo: 0, word: 0 }); Object.assign(google, { backoff: [1, 1], settle: 0 });
const iso = (t) => new Date(t).toISOString(), zone = 'Europe/Berlin', when = (t) => ({ dateTime: iso(t), timeZone: zone });
async function setup(options) {
  const g = fakeGoogle({ user: mail, ...options });
  g.calendar(mail, { primary: true, summary: 'Ann' }); g.calendar('team', { summary: 'Team' }); g.calendar('holidays', { summary: 'Holidays', accessRole: 'reader' });
  const make = (more) => device({ accounts: [account], services, http: (u, o) => g.http(u, o), ...more });
  return { g, make, d: await make() };
}

test('Google: events come and go in both directions, a second attempt never doubles', async () => {
  const { g, d, make } = await setup();
  g.put(mail, { id: 'one', summary: 'Lunch', start: when(at(2, 12)), end: when(at(2, 13)), description: 'Bring <b>cake</b><br>please', location: 'Cafe' });
  g.put('holidays', { id: 'hol', summary: 'New year', start: { date: '2027-01-01' }, end: { date: '2027-01-02' } });
  await d.sync();
  const cals = await d.list('calendars');
  assert.deepEqual(cals.filter((c) => c.account).map((c) => [c.name, !!c.readOnly, !!c.primary]), [['Ann', false, true], ['Team', false, false], ['Holidays', true, false]]);
  const lunch = await d.one('events', 'Lunch');
  assert.equal(lunch.start, at(2, 12)); assert.equal(lunch.notes, 'Bring cake\nplease'); assert.equal(lunch.reminder, 30); assert.equal(lunch.calendar, cals.find((c) => c.name === 'Ann').id);
  const day = await d.one('events', 'New year');
  assert.equal(day.allDay, true); assert.equal(day.start, new Date(2027, 0, 1).getTime()); assert.equal(day.end, new Date(2027, 0, 2).getTime()); assert.equal(day.reminder, null);

  // from here: only the changed field is sent, and what Google knows more about the event stays
  await d.set('events', lunch.id, { title: 'Late lunch' });
  await d.sync();
  assert.equal(g.cals.get(mail).events.get('one').summary, 'Late lunch'); assert.equal(g.cals.get(mail).events.get('one').description, 'Bring <b>cake</b><br>please');
  // the answer to a creation gets lost: the next attempt finds the first one
  const team = await d.calendar('Team');
  let cut = true;
  const plain = d.host.http; d.host.http = async (u, o) => { const r = await plain(u, o); if (cut && o.method === 'POST') { cut = false; const { MailError } = await import('../src/util.js'); throw new MailError('timeout', 'cut'); } return r; };
  await d.add('events', event({ id: 'e-new', title: 'Planning', calendar: team.id, start: at(3, 9), end: at(3, 10), online: true, reminder: 5 }));
  await d.sync(); d.ledger.tries.clear(); await d.sync();
  const made = [...g.cals.get('team').events.values()];
  assert.equal(made.length, 1); assert.equal(made[0].summary, 'Planning'); assert.equal(made[0].hangoutLink, 'https://meet.google.com/abc-defg-hij');
  assert.deepEqual(made[0].reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] });
  assert.deepEqual((await d.dirty()).length, 0); assert.equal((await d.one('events', 'Planning')).link, 'https://meet.google.com/abc-defg-hij');
  // moved to another calendar in one step, removed here, removed there
  await d.set('events', 'e-new', { calendar: lunch.calendar }); await d.sync();
  assert.ok(g.log.some((l) => /POST calendars\/team\/events\/\w+\/move/.test(l))); assert.equal((await d.one('events', 'Planning')).id, 'e-new');
  await d.remove('events', 'e-new'); await d.sync();
  assert.equal(g.cals.get(mail).events.get(made[0].id).status, 'cancelled');
  g.cancel(mail, 'one'); await d.sync();
  assert.equal((await d.list('events')).some((e) => e.title === 'Late lunch'), false);
  // read-only calendars refuse, and the event goes back
  await d.set('events', day.id, { title: 'Mine' }); await d.sync();
  assert.equal((await d.list('events')).find((e) => e.id === day.id).title, 'New year'); assert.match(d.toasts().at(-1), /can only be read/);
  assert.ok(!g.log.some((l) => /PATCH calendars\/holidays/.test(l)));
  // Google forgets the token: everything is compared again, and what is gone there goes here
  g.put(mail, { id: 'two', summary: 'Two', start: when(at(4)), end: when(at(4, 11)) }); await d.sync();
  g.cals.get(mail).events.delete('two'); g.put(mail, { id: 'three', summary: 'Three', start: when(at(5)), end: when(at(5, 11)) }); g.forget(); await d.sync();
  assert.deepEqual((await d.list('events')).map((e) => e.title).sort(), ['New year', 'Three']);
  const e2 = await make(); await e2.sync(); assert.deepEqual((await e2.list('events')).map((e) => e.title).sort(), ['New year', 'Three']);
  assert.ok(![...d.logs, ...e2.logs].some((l) => /token-/.test(l)));
  await d.close(); await e2.close();
});

test('Google: repeating events, changed and deleted days, repeats the interface cannot show', async () => {
  const { g, d } = await setup();
  const s = at(-7, 9), week = g.put(mail, { id: 'week', summary: 'Standup', start: when(s), end: when(s + HOUR / 2), recurrence: ['RRULE:FREQ=WEEKLY'] });
  const z = iso(at(7, 9)).replace(/[-:]|\.\d+/g, ''); // seven days ahead, one hour later
  g.put(mail, { ...week, id: `week_${z}`, recurrence: undefined, recurringEventId: 'week', originalStartTime: when(at(7, 9)), start: when(at(7, 10)), end: when(at(7, 11)), summary: 'Standup, later' });
  g.put(mail, { id: 'odd', summary: 'Odd', start: when(at(1, 15)), end: when(at(1, 16)), recurrence: ['RRULE:FREQ=DAILY;INTERVAL=3;COUNT=5'] });
  await d.sync();
  const top = (await d.list('events')).find((e) => e.repeat === 'weekly'), odd = (await d.list('events')).filter((e) => e.title === 'Odd');
  assert.equal(top.title, 'Standup'); assert.equal(top.skip.length, 1); assert.equal((await d.one('events', 'Standup, later')).start, at(7, 10));
  assert.deepEqual(odd.map((e) => e.start).sort(), [1, 4, 7, 10, 13].map((n) => at(n, 15))); assert.ok(odd.every((e) => e.complexRepeat && e.repeatText));
  // delete one day of the plain series; change one day of the other
  const gone = at(14, 9), pad = (n) => String(n).padStart(2, '0'), date = (t) => { const x = new Date(t); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; };
  await d.set('events', top.id, { skip: [...top.skip, date(gone)] }); await d.set('events', odd.find((e) => e.start === at(4, 15)).id, { title: 'Odd one' });
  await d.sync(); await d.sync();
  assert.equal((await d.dirty()).length, 0);
  assert.match(g.cals.get(mail).events.get('week').recurrence.join(), /EXDATE/); assert.ok(!g.cals.get(mail).events.get('week').recurrence.join().includes('EXDATE:' + z));
  assert.equal([...g.cals.get(mail).events.values()].filter((e) => e.recurringEventId === 'odd').map((e) => e.summary).join(), 'Odd one');
  assert.equal(g.cals.get(mail).events.get('odd').summary, 'Odd'); assert.equal((await d.list('events')).filter((e) => /^Odd/.test(e.title)).length, 5);
  const now = (await d.list('events')).find((e) => e.id === top.id);
  assert.deepEqual(now.skip.sort(), [date(at(7, 9)), date(gone)].sort()); assert.equal((await d.one('events', 'Standup, later')).start, at(7, 10));
  // the deleted day of an odd series is cancelled there
  await d.remove('events', odd.find((e) => e.start === at(7, 15)).id); await d.sync();
  assert.equal([...g.cals.get(mail).events.values()].filter((e) => e.recurringEventId === 'odd' && e.status === 'cancelled').length, 1);
  assert.equal((await d.list('events')).filter((e) => /^Odd/.test(e.title)).length, 4);
  // a new weekly event made here keeps its hour in summer and winter: it has a zone and not a UTC time
  await d.add('events', event({ id: 'e-w', title: 'Choir', calendar: top.calendar, start: at(2, 19), end: at(2, 20), repeat: 'weekly' })); await d.sync();
  const choir = [...g.cals.get(mail).events.values()].find((e) => e.summary === 'Choir');
  assert.equal(choir.start.timeZone, zone); assert.match(choir.recurrence[0], /^RRULE:FREQ=WEEKLY/);
  await d.close();
});

test('Google: both sides change an event', async () => {
  const { g, d } = await setup();
  g.put(mail, { id: 'x1', summary: 'Call', start: when(at(2, 12)), end: when(at(2, 13)), location: 'Here' }); await d.sync();
  const e = await d.one('events', 'Call');
  g.put(mail, { id: 'x1', location: 'There' }); await d.set('events', e.id, { title: 'Long call' }); await d.sync();
  assert.deepEqual([g.cals.get(mail).events.get('x1').summary, g.cals.get(mail).events.get('x1').location], ['Long call', 'There']);
  g.put(mail, { id: 'x1', summary: 'Theirs' }); await d.set('events', e.id, { title: 'Ours' }); await d.sync(); await d.sync();
  assert.deepEqual((await d.list('events')).map((x) => x.title).sort(), ['Ours (your change)', 'Theirs']);
  assert.deepEqual([...g.cals.get(mail).events.values()].map((x) => x.summary).sort(), ['Ours (your change)', 'Theirs']); assert.equal((await d.dirty()).length, 0);
  await d.close();
});

test('Google: an event that another device moved to another calendar is found there, never copied', async () => {
  for (const known of [true, false]) {
    const { g, d } = await setup(); let lose = !known;
    if (known) { g.put(mail, { id: 'm1', summary: 'Plan', start: when(at(2, 12)), end: when(at(2, 13)) }); await d.sync(); } else { // the answer to its creation gets lost
      await d.sync(); const own = d.ctx.host.http; d.ctx.host.http = async (u, o) => { const r = await own(u, o); if (lose && o.method === 'POST') { lose = false; d.state.online = false; throw new MailError('timeout', 'line'); } return r; };
      await d.add('events', event({ id: 'e-new', title: 'Plan', calendar: (await d.calendar('Ann')).id })); await d.sync(); d.state.online = true;
    }
    const [from, to] = ['Ann', 'Team'].map((n) => g.cals.get(n === 'Ann' ? mail : 'team').events), [x] = from.values(); assert.equal(x.summary, 'Plan');
    g.put('team', { ...structuredClone(x), organizer: { email: 'team', self: true } }); g.cancel(mail, x.id); // moved on the other device
    const e = await d.one('events', 'Plan'), team = (await d.calendar('Team')).id; if (known) await d.set('events', e.id, { calendar: team }); else await d.set('events', e.id, { title: 'Plan B' });
    await d.sync(); await d.sync(); const live = [...from.values(), ...to.values()].filter((y) => y.status !== 'cancelled');
    assert.deepEqual(live.map((y) => y.summary), [known ? 'Plan' : 'Plan B']); const all = await d.list('events'); assert.deepEqual(all.map((y) => [y.id, y.calendar]), [[e.id, team]]); assert.equal((await d.dirty()).length, 0); await d.close();
  }
});

test('Google: guests hear of it only when the person wants that, and answers go to the organiser', async () => {
  const { g, d } = await setup(), cal = async () => (await d.calendar('Ann')).id;
  await d.sync();
  await d.add('events', event({ id: 'e-m', title: 'Review', calendar: await cal(), guests: [{ name: 'Bo', email: 'bo@x.test', status: 'waiting' }] })); await d.sync();
  assert.deepEqual(g.mails, []); assert.equal([...g.cals.get(mail).events.values()][0].attendees[0].email, 'bo@x.test');
  await d.set('events', 'e-m', { location: 'Room 1' });
  assert.equal((await d.planner.methods.notifyGuests({ event: 'e-m', kind: 'request' })).state, 'waiting'); await d.sync();
  assert.deepEqual(g.mails.map((m) => [m.what, m.to.join()]), [['change', 'bo@x.test']]); assert.equal(d.sent.length, 0); assert.equal((await d.db.all('SELECT * FROM planner_wishes')).length, 0);
  // Bo answers at Google; the time then changes without a word to anybody
  const id = [...g.cals.get(mail).events.keys()][0], was = g.cals.get(mail).events.get(id);
  g.put(mail, { id, attendees: was.attendees.map((a) => ({ ...a, responseStatus: 'accepted' })) }); await d.sync();
  assert.equal((await d.one('events', 'Review')).guests[0].status, 'yes');
  await d.set('events', 'e-m', { title: 'Big review' }); await d.sync(); assert.equal(g.mails.length, 1); assert.equal(g.cals.get(mail).events.get(id).attendees[0].responseStatus, 'accepted');
  await d.remove('events', 'e-m'); await d.planner.methods.notifyGuests({ event: 'e-m', kind: 'cancel' }); await d.sync();
  assert.deepEqual(g.mails.map((m) => m.what), ['change', 'cancel']);
  // somebody else's meeting: the answer goes out, the rest stays the organiser's
  g.put(mail, { id: 'inv', summary: 'Party', iCalUID: 'party@x.test', start: when(at(6, 20)), end: when(at(6, 23)), organizer: { email: 'cy@x.test', displayName: 'Cy' }, attendees: [{ email: mail, self: true, responseStatus: 'needsAction' }, { email: 'di@x.test', responseStatus: 'accepted' }] });
  await d.sync();
  const p = await d.one('events', 'Party'); assert.equal(p.response, 'waiting'); assert.equal(p.organizer.email, 'cy@x.test');
  await d.planner.methods.invite({ event: p.id, response: 'yes', comment: 'With pleasure' }); await d.sync();
  assert.equal(g.cals.get(mail).events.get('inv').attendees[0].responseStatus, 'accepted'); assert.equal(g.mails.at(-1).title, 'Party'); assert.equal((await d.one('events', 'Party')).response, 'yes');
  await d.set('events', p.id, { title: 'My party' }); await d.sync();
  assert.equal((await d.one('events', 'Party')).id, p.id); assert.match(d.toasts().at(-1), /Only the organiser/); assert.equal((await d.dirty()).length, 0);
  await d.close();
});

test('Google: contacts with groups, stars, birthdays and photos', async () => {
  const { g, d } = await setup();
  const friends = g.group('Friends');
  g.person({ resourceName: 'people/c1', names: [{ displayName: 'Bo Berg', givenName: 'Bo', familyName: 'Berg', metadata: { primary: true } }], emailAddresses: [{ value: 'bo@x.test', type: 'work' }], birthdays: [{ date: { month: 5, day: 4 } }], memberships: [{ contactGroupMembership: { contactGroupResourceName: friends } }, { contactGroupMembership: { contactGroupResourceName: 'contactGroups/starred' } }], photos: [{ url: 'https://lh3.googleusercontent.com/abc=s100', metadata: { primary: true } }], nicknames: [{ value: 'Bobo' }] });
  await d.sync();
  const bo = await d.one('contacts', 'Bo Berg');
  assert.deepEqual([bo.email, bo.birthday, bo.favourite, bo.groups, bo.emails], ['bo@x.test', '05-04', true, ['Friends'], [{ label: 'Work', value: 'bo@x.test' }]]); assert.ok(bo.photo);
  await d.set('contacts', bo.id, { title: 'Baker', groups: ['Friends', 'Climbing'], favourite: false, birthday: '1990-05-04' }); await d.sync();
  const p = g.people.get('people/c1'), names = p.memberships.map((m) => g.groups.get(m.contactGroupMembership.contactGroupResourceName).name).sort();
  assert.deepEqual([p.organizations[0].title, p.birthdays[0].date, names, p.nicknames[0].value], ['Baker', { year: 1990, month: 5, day: 4 }, ['Climbing', 'Friends', 'myContacts'], 'Bobo']);
  await d.add('contacts', { id: 'p-new', account: 'g', name: 'Cleo de Wit', email: 'cleo@x.test', emails: [{ label: 'Home', value: 'cleo@x.test' }], phones: [], groups: [], company: '', title: '', birthday: '', address: '', notes: '', favourite: false }); await d.sync(); await d.sync();
  assert.equal([...g.people.values()].filter((x) => x.names?.[0].displayName === 'Cleo de Wit').length, 1); assert.equal((await d.list('contacts')).length, 2);
  // a contact without an account stays here
  await d.add('contacts', { id: 'p-own', name: 'Private', email: '', emails: [], phones: [] }); await d.sync(); assert.equal(g.people.size, 2); assert.equal((await d.dirty()).length, 0);
  g.unperson('people/c1'); await d.sync(); assert.deepEqual((await d.list('contacts')).map((c) => c.name).sort(), ['Cleo de Wit', 'Private']);
  g.forget(); await d.sync(); assert.deepEqual((await d.list('contacts')).map((c) => c.name).sort(), ['Cleo de Wit', 'Private']);
  await d.remove('contacts', 'p-new'); await d.sync(); assert.equal([...g.people.values()].filter((x) => !x.metadata.deleted).length, 0);
  await d.close();
});

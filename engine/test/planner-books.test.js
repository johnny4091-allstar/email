// The careful part: conflicts, deletions, crashes, calendars that come and go. Against a small server in memory that can be difficult.
import test from 'node:test';
import assert from 'node:assert/strict';
import { device, event, at, davAccount, HOUR, DAY, MIN, wait } from './planner-kit.test.js';
import { fakeDav, badLine, dice } from './planner-fakes.test.js';
import { tuning as times } from '../src/planner/ledger.js';
import { pace } from '../src/planner/books.js';
import { tuning as remind, remindersOf } from '../src/planner/reminders.js';
import { parseStamp, timeStamp } from '../src/planner/rules.js';
import { zoneOf } from '../src/planner/zones.js';
import { MailError } from '../src/util.js';

Object.assign(times, { undo: 0, word: 0, retry: [0, 0, 0, 0] });
const base = 'https://dav.home.test', me = 'ann@home.test', z = (t) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
const ics = (uid, title, start = at(2, 9), more = []) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//o//EN', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260101T000000Z', `DTSTART:${z(start)}`, `DTEND:${z(start + HOUR)}`, `SUMMARY:${title}`, ...more, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
/** The same with wall time in Berlin instead of UTC. */
const local = (raw) => raw.replace(/(DTSTART|DTEND):(\S+)/g, (_, k, v) => `${k};TZID=Europe/Berlin:${timeStamp(zoneOf('Europe/Berlin').offset(parseStamp(v).wall) + parseStamp(v).wall)}`);
const card = (uid, name, more = []) => ['BEGIN:VCARD', 'VERSION:3.0', `UID:${uid}`, `FN:${name}`, `N:${name.split(' ').reverse().join(';')};;;`, ...more, 'END:VCARD', ''].join('\r\n');
async function setup(options = {}, more = {}) {
  const s = fakeDav(options); s.add('/cal/main/', 'calendar', { name: 'Main', color: '#0F766EFF' }); s.add('/cal/work/', 'calendar', { name: 'Work' }); s.add('/cal/ro/', 'calendar', { name: 'Shared', readOnly: true }); s.add('/card/main/', 'addressbook');
  const line = { way: null }, make = (x = {}) => device({ accounts: [davAccount('a', me, base)], http: (u, o) => (line.way ? line.way(s.http) : s.http)(u, o), ...x });
  return { s, line, make, d: await make(more) };
}
const names = async (d, c = 'events') => (await d.list(c)).map((e) => (c === 'contacts' ? e.name : e.title)).sort();
const quiet = async (d) => { assert.equal((await d.dirty()).length, 0); const n = d.s0.log.length; await d.sync(); assert.deepEqual(d.s0.log.slice(n).filter((l) => /^(PUT|DELETE|MOVE)/.test(l)), []); };

test('the first look: several calendars, colours, read-only, a server without lists of changes, and pages', async () => {
  for (const options of [{}, { sync: false }, { page: 2 }, { quiet: true }]) {
    const { s, d } = await setup(options); d.s0 = s;
    for (let i = 0; i < 5; i++) s.put(`/cal/main/e${i}.ics`, ics(`e${i}`, `E${i}`, at(i + 1)));
    s.put('/cal/ro/h.ics', ics('h', 'Holiday')); s.put('/cal/main/old.ics', ics('old', 'Long ago', Date.now() - 900 * DAY)); s.put('/cal/main/bad.ics', 'this is not a calendar'); s.put('/card/main/a.vcf', card('a', 'Bo Berg'));
    await d.sync();
    assert.deepEqual(await names(d), ['E0', 'E1', 'E2', 'E3', 'E4', 'Holiday']); assert.deepEqual(await names(d, 'contacts'), ['Bo Berg']);
    const main = await d.calendar('Main'); assert.equal(main.color, '#0f766e'); assert.equal((await d.calendar('Shared')).readOnly, true);
    s.remove('/cal/main/e0.ics'); s.put('/cal/main/e1.ics', ics('e1', 'E1 later', at(9))); s.put('/cal/main/e9.ics', ics('e9', 'E9')); await d.sync(); assert.deepEqual(await names(d), ['E1 later', 'E2', 'E3', 'E4', 'E9', 'Holiday']);
    s.forget(); s.remove('/cal/main/e2.ics'); await d.sync(); assert.deepEqual(await names(d), ['E1 later', 'E3', 'E4', 'E9', 'Holiday']);
    const h = await d.one('events', 'Holiday'); await d.set('events', h.id, { title: 'Mine' }); await d.sync(); await d.remove('events', h.id); await d.sync(); await d.add('events', event({ title: 'New here', calendar: h.calendar })); await d.sync();
    assert.equal((await d.one('events', 'Holiday')).id, h.id); assert.equal(s.all('/cal/ro/').length, 1); assert.equal((await d.one('events', 'New here')).calendar, 'cal-device', 'nothing written is lost');
    await quiet(d); await d.close();
  }
});

test('conflicts: other fields are joined, the same field keeps both, deleted here and changed there comes back', async () => {
  const { s, d } = await setup(); d.s0 = s;
  for (const [k, t] of [['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma'], ['x', 'Delta']]) s.put(`/cal/main/${k}.ics`, ics(k, t, at(2, 9), ['X-OWN:1', 'LOCATION:Here']));
  await d.sync(); const id = async (t) => (await d.one('events', t)).id, ids = { a: await id('Alpha'), b: await id('Beta'), c: await id('Gamma'), x: await id('Delta') };
  s.put('/cal/main/a.ics', ics('a', 'Alpha', at(2, 9), ['X-OWN:2', 'LOCATION:There'])); await d.set('events', ids.a, { title: 'Alpha 2' });
  s.put('/cal/main/b.ics', ics('b', 'Beta theirs', at(2, 9), ['LOCATION:Here'])); await d.set('events', ids.b, { title: 'Beta mine' });
  s.put('/cal/main/c.ics', ics('c', 'Gamma changed')); await d.remove('events', ids.c);
  s.remove('/cal/main/x.ics'); await d.set('events', ids.x, { title: 'Delta mine' });
  await d.sync(); await d.sync();
  assert.deepEqual(await names(d), ['Alpha 2', 'Beta mine (your change)', 'Beta theirs', 'Delta mine', 'Gamma changed']);
  const a = s.homes.get('/cal/main/').objects.get('/cal/main/a.ics').raw; assert.match(a, /SUMMARY:Alpha 2/); assert.match(a, /LOCATION:There/); assert.match(a, /X-OWN:2/);
  assert.equal(s.all('/cal/main/').length, 5); assert.ok(d.toasts().some((t) => /Both versions were kept/.test(t)) && d.toasts().some((t) => /changed on another device after you deleted it/.test(t)) && d.toasts().some((t) => /deleted on another device while you changed it/.test(t)));
  await quiet(d); await d.close();
});

test('moved to another calendar elsewhere while it was changed here: one event, also when the look at the calendars got lost', async () => {
  for (const options of [{ sync: false }, {}]) {
    const { s, line, d } = await setup(options); d.s0 = s; s.put('/cal/work/x.ics', ics('x', 'Plan')); await d.sync();
    const e = await d.one('events', 'Plan'), raw = s.all('/cal/work/')[0]; s.remove('/cal/work/x.ics'); s.put('/cal/main/x.ics', raw);
    await d.set('events', e.id, { title: 'Better plan' });
    line.way = (next) => async (url, o) => { if (o.method === 'PROPFIND') throw new MailError('timeout', 'line'); return next(url, o); }; await d.sync(); line.way = null; await d.sync(); await d.sync();
    assert.deepEqual([s.all('/cal/work/').length, s.all('/cal/main/').length], [0, 1]); assert.match(s.all('/cal/main/')[0], /SUMMARY:Better plan/);
    const now = await d.one('events', 'Better plan'); assert.equal(now.calendar, (await d.calendar('Main')).id); assert.equal((await d.list('events')).length, 1); await quiet(d); await d.close();
  }
});

test('Undo, no connection, a crash in the middle and an unclear answer never double or lose an event', async () => {
  const { s, d, make, line } = await setup(), cal = await (async () => { await d.sync(); return d.calendar('Main'); })(); d.s0 = s;
  times.undo = 80; const e = event({ id: 'e-1', title: 'Once', calendar: cal.id }); await d.add('events', e); await d.sync(); const full = (await d.list('events'))[0];
  await d.remove('events', 'e-1'); await d.sync(); assert.equal(s.all('/cal/main/').length, 1, 'the server hears of it when Undo is over'); await d.add('events', full); await wait(100); await d.sync(); assert.equal(s.all('/cal/main/').length, 1); assert.equal((await d.dirty()).length, 0);
  await d.remove('events', 'e-1'); await wait(100); await d.sync(); assert.equal(s.all('/cal/main/').length, 0); await d.add('events', full); await d.sync(); assert.equal(s.all('/cal/main/').length, 1); assert.deepEqual(await names(d), ['Once']); times.undo = 0;
  d.state.online = false; await d.set('events', 'e-1', { title: 'Offline' }); await d.add('events', event({ id: 'e-2', title: 'Two', calendar: cal.id })); await d.sync(); assert.equal((await d.dirty()).length, 2);
  // the app ends without a goodbye, and starts again; the answers to the next requests get lost
  await d.close(); const e2 = await make({ dir: d.dir }); e2.s0 = s; let n = 0; line.way = (next) => async (u, o) => { const r = await next(u, o); if (o.method === 'PUT' && n++ < 2) throw new MailError('timeout', 'cut'); return r; };
  for (let i = 0; i < 5; i++) await e2.sync(); line.way = null; assert.deepEqual(await names(e2), ['Offline', 'Two']); assert.equal(s.all('/cal/main/').length, 2); await quiet(e2);
  // made and deleted before anything was sent
  await e2.add('events', event({ id: 'e-3', title: 'Never', calendar: cal.id })); await e2.remove('events', 'e-3'); await e2.sync(); assert.equal(s.all('/cal/main/').length, 2); assert.ok(!s.history.some((x) => /Never/.test(x)));
  // to another calendar, and back to the device
  await e2.set('events', 'e-2', { calendar: (await e2.calendar('Work')).id }); await e2.sync(); await e2.sync(); assert.equal(s.all('/cal/work/').length, 1); assert.equal(s.all('/cal/main/').length, 1);
  await e2.set('events', 'e-2', { calendar: 'cal-device' }); await e2.sync(); await e2.sync(); assert.equal(s.all('/cal/work/').length, 0); assert.deepEqual(await names(e2), ['Offline', 'Two']); await quiet(e2); await e2.close();
});

test('an account or a calendar that leaves the app never deletes anything on the server', async () => {
  const { s, d, make } = await setup(); for (let i = 0; i < 3; i++) s.put(`/cal/main/e${i}.ics`, ics(`e${i}`, `E${i}`)); s.put('/card/main/a.vcf', card('a', 'Bo Berg')); await d.sync();
  const count = () => s.all('/cal/main/').length + s.all('/card/main/').length + s.all('/cal/work/').length;
  // the interface takes the calendars out with their events, as when an account is dropped
  const evs = await d.list('events'), cals = (await d.list('calendars')).filter((c) => c.account); await d.ui(...evs.map((e) => ({ kind: 'remove', c: 'events', id: e.id })), ...cals.map((c) => ({ kind: 'remove', c: 'calendars', id: c.id })));
  await d.planner.books.sync('a', { pushOnly: true }); await d.sync(); await d.sync(); assert.equal(count(), 4); assert.ok(!s.log.some((l) => /^DELETE/.test(l)));
  await d.planner.removeAccount((await d.store.accounts())[0]); assert.equal(count(), 4); assert.equal((await d.list('contacts')).length, 0); assert.equal((await d.db.all('SELECT * FROM planner_items')).length, 0); assert.deepEqual((await d.list('calendars')).map((c) => c.id), ['cal-device']); await d.close();
  // sync is switched off: what was changed here goes out first, then everything leaves this device
  const o = await make(); await o.sync(); await o.set('events', (await o.one('events', 'E1')).id, { title: 'E1 mine' }); const a = davAccount('a', me, base); a.private.sync = { calendar: false, contacts: true };
  await o.db.run(['UPDATE accounts SET private = ? WHERE id = ?', [JSON.stringify(a.private), 'a']]); await o.sync(); assert.equal((await o.list('events')).length, 0); assert.equal((await o.list('contacts')).length, 1); assert.equal(count(), 4); assert.ok(s.all('/cal/main/').some((x) => /E1 mine/.test(x)));
  a.private.sync.calendar = true; await o.db.run(['UPDATE accounts SET private = ? WHERE id = ?', [JSON.stringify(a.private), 'a']]); await o.sync(); assert.deepEqual(await names(o), ['E0', 'E1 mine', 'E2']);
  // a calendar vanishes at the server: once may be a slip, later its events go, and what was changed here stays on the device
  const main = s.homes.get('/cal/main/'); s.homes.delete('/cal/main/'); await o.set('events', (await o.one('events', 'E2')).id, { title: 'E2 mine' }); await o.sync(); assert.equal((await o.list('events')).length, 3); const was = pace.vanish; pace.vanish = 0; await o.sync(); pace.vanish = was; assert.deepEqual((await o.list('events')).map((e) => [e.title, e.calendar]), [['E2 mine', 'cal-device']]);
  s.homes.set('/cal/main/', main); await o.sync(); assert.equal(main.objects.size, 3); assert.equal((await o.list('events')).length, 4); await o.close();
});

test('contacts: groups as cards, a photo, the same number changed twice, and other people’s fields', async () => {
  const { s, d } = await setup(); d.s0 = s;
  s.put('/card/main/a.vcf', card('a', 'Bo Berg', ['TEL;TYPE=CELL:1', 'PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=', 'X-ODD:keep', 'NOTE:one'])); s.put('/card/main/b.vcf', card('b', 'Di Dahl')); s.put('/card/main/g.vcf', card('g', 'Climbers', ['X-ADDRESSBOOKSERVER-KIND:group', 'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a']));
  await d.sync(); assert.deepEqual(await names(d, 'contacts'), ['Bo Berg', 'Di Dahl']); const bo = await d.one('contacts', 'Bo Berg'), di = await d.one('contacts', 'Di Dahl'); assert.deepEqual(bo.groups, ['Climbers']);
  assert.deepEqual(await d.planner.methods.contactPhoto({ id: bo.id }), { url: 'data:image/png;base64,iVBORw0KGgo=' }); assert.equal(await d.planner.methods.contactPhoto({ id: di.id }), null);
  await d.set('contacts', di.id, { groups: ['Climbers', 'Family'], favourite: true }); await d.set('contacts', bo.id, { groups: [], title: 'Baker' }); await d.sync(); await d.sync();
  const all = s.all('/card/main/').join(''), climbers = s.all('/card/main/').find((x) => /FN:Climbers/.test(x)); assert.match(climbers, /MEMBER:urn:uuid:b/); assert.doesNotMatch(climbers, /MEMBER:urn:uuid:a/); assert.match(all, /FN:Family/); assert.match(all, /X-ODD:keep/); assert.match(all, /TITLE:Baker/);
  const now = await d.one('contacts', 'Di Dahl'); assert.deepEqual([now.groups.sort(), now.favourite], [['Climbers', 'Family'], true]); assert.equal((await d.one('contacts', 'Bo Berg')).groups.length, 0); await quiet(d);
  s.put('/card/main/g.vcf', card('g', 'Hikers', ['X-ADDRESSBOOKSERVER-KIND:group', 'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a'])); await d.sync(); assert.deepEqual((await d.one('contacts', 'Bo Berg')).groups, ['Hikers']);
  await d.remove('contacts', bo.id); await d.sync(); assert.equal(s.homes.get('/card/main/').objects.has('/card/main/a.vcf'), false); assert.ok(s.homes.get('/card/main/').objects.has('/card/main/g.vcf')); await d.close();
});

test('a picture that a card only names is fetched from the own server and from nowhere else', async () => {
  const { s, line, d } = await setup(), asked = [], png = new Uint8Array([137, 80, 78, 71]);
  for (const [k, url] of [['a', 'https://dav.home.test/photos/a'], ['b', 'https://spy.test/b.png?who=ann'], ['c', 'http://dav.home.test/photos/c'], ['d', 'https://dav.home.test.spy.test/d'], ['e', 'https://dav.home.test/photos/page']]) s.put(`/card/main/${k}.vcf`, card(k, `P ${k}`, [`PHOTO;VALUE=uri:${url}`]));
  await d.sync(); line.way = () => async (url, o) => { asked.push([url, Object.keys(o.headers || {}).some((h) => /^authorization$/i.test(h))]); return { status: 200, headers: { 'content-type': url.endsWith('page') ? 'text/html' : 'image/png' }, body: png }; };
  const get = async (n) => d.planner.methods.contactPhoto({ id: (await d.one('contacts', n)).id });
  assert.deepEqual(await get('P a'), { url: 'data:image/png;base64,iVBORw==' }); for (const n of ['P b', 'P c', 'P d', 'P e']) assert.equal(await get(n), null, n);
  assert.deepEqual(asked, [['https://dav.home.test/photos/a', true], ['https://dav.home.test/photos/page', true]]); await d.close();
});

test('a repeating event with changed days survives edits here; one day can change or go', async () => {
  const { s, d } = await setup(); d.s0 = s; const t = at(1, 9);
  s.put('/cal/main/r.ics', ics('r', 'Odd', t, ['RRULE:FREQ=DAILY;INTERVAL=2;COUNT=6', 'X-OWN:1'])); s.put('/cal/main/w.ics', local(ics('w', 'Every day', at(-3, 8), ['RRULE:FREQ=DAILY', 'BEGIN:VALARM', 'ACTION:AUDIO', 'TRIGGER:-PT7M', 'END:VALARM']))); await d.sync();
  const days = (await d.list('events')).filter((e) => e.title === 'Odd').sort((a, b) => a.start - b.start); assert.equal(days.length, 6); assert.ok(days.every((e) => e.complexRepeat && e.series));
  await d.set('events', days[1].id, { title: 'Odd one' }); await d.remove('events', days[2].id); const w = await d.one('events', 'Every day'); assert.deepEqual([w.repeat, w.reminder], ['daily', 7]); const pad = (n) => String(n).padStart(2, '0'), tomorrow = new Date(at(1, 8)), key = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
  await d.set('events', w.id, { skip: [key], location: 'Hall' }); await d.sync(); await d.sync(); const raw = s.homes.get('/cal/main/').objects.get('/cal/main/r.ics').raw, own = s.homes.get('/cal/main/').objects.get('/cal/main/w.ics').raw;
  assert.match(raw, /RRULE:FREQ=DAILY;INTERVAL=2;COUNT=6/); assert.match(raw, /EXDATE/); assert.match(raw, /RECURRENCE-ID/); assert.match(raw, /X-OWN:1/); assert.match(own, /EXDATE/); assert.match(own, /TRIGGER:-PT7M/); assert.match(own, /ACTION:AUDIO/);
  assert.equal((await d.list('events')).filter((e) => /^Odd/.test(e.title)).length, 5); await quiet(d); await d.close();
});

test('trouble with a calendar: said once, never marks the mail, no secrets anywhere, and it goes on by itself', async () => {
  const { s, d, line } = await setup(); line.way = () => async () => ({ status: 401, headers: {}, body: new Uint8Array() }); await d.sync(); await d.sync();
  const trouble = await d.planner.methods.calendarTrouble(); assert.deepEqual(trouble.map((x) => x.what).sort(), ['calendar', 'contacts']); assert.equal(d.toasts().filter((t) => /calendar of/.test(t)).length, 1); assert.doesNotMatch(JSON.stringify([d.toasts(), d.logs, trouble]), /app-password/);
  line.way = null; await d.sync(); assert.deepEqual(await d.planner.methods.calendarTrouble(), []); assert.ok((await d.list('calendars')).length > 1); assert.ok(s.log.length); await d.close();
});

test('a calendar server that does not answer never holds up the mail for long', async () => {
  const { s, line, d } = await setup(), before = pace.wait; s.put('/cal/main/a.ics', ics('a', 'Late')); let go; const gate = new Promise((r) => { go = r; });
  try {
    pace.wait = 50; line.way = (next) => async (u, o) => { await gate; return next(u, o); };
    const t = Date.now(); await d.sync(); await d.sync(); assert.ok(Date.now() - t < 1500); assert.equal((await d.list('events')).length, 0);
    pace.wait = before; go(); await d.sync(); assert.deepEqual(await names(d), ['Late']); assert.equal(s.log.filter((l) => l === 'PROPFIND /cal/').length, 1, 'one pass, not three');
  } finally { pace.wait = before; go(); await d.close(); }
});

test('two devices, a bad line, many changes: both end the same as the server, nothing lost', async () => {
  for (const seed of [11, 12, 13]) {
    const { s, make, d, line } = await setup(seed === 12 ? { sync: false } : seed === 13 ? { move: false } : {}), r = dice(seed), D = [d, await make()], made = []; for (const x of D) await x.sync();
    line.way = badLine(0.2, r, () => new MailError('timeout', 'line'));
    for (let i = 0; i < 40; i++) {
      const x = D[Math.floor(r() * 2)], l = await x.list('events'), cals = (await x.list('calendars')).filter((c) => c.account && !c.readOnly), e = l[Math.floor(r() * l.length)], k = r();
      if (k < 0.3 || !e) { made.push(`N${i}`); await x.add('events', event({ id: `e-${seed}-${i}`, title: `N${i}`, calendar: cals[Math.floor(r() * cals.length)].id, start: at(i, 9), end: at(i, 10) })); } else if (k < 0.5) await x.set('events', e.id, { location: `L${i}` }); else if (k < 0.6) await x.set('events', e.id, { calendar: cals.find((c) => c.id !== e.calendar).id }); else await x.sync();
    }
    line.way = null; for (let i = 0; i < 5; i++) for (const x of D) await x.sync();
    const plain = (t) => t.replace(/( \(your change\))+$/, ''), a = await names(D[0]), b = await names(D[1]), there = [...s.all('/cal/main/'), ...s.all('/cal/work/')].map((x) => /SUMMARY:(.*)\r/.exec(x)[1]).sort(); assert.deepEqual(a, b); assert.deepEqual(a, there); assert.deepEqual([...new Set(a.map(plain))].sort(), [...made].sort()); for (const x of D) { assert.equal((await x.dirty()).length, 0); await x.close(); }
  }
});

test('reminders: once, in time, for each day of a repeating event, silent for what is old or declined', async () => {
  Object.assign(remind, { settle: 5, set: 0 }); const { s, d } = await setup(), soon = Date.now() + 10 * MIN; s.put('/cal/main/old.ics', ics('old', 'Known already', soon - 5 * MIN, ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM'])); await d.sync(); assert.equal(d.notes.length, 0, 'the first calendar arrives in silence');
  const wakes = []; d.host.wakeAt = async (k, t) => { wakes.push([k, t]); }; const cal = (await d.calendar('Main')).id;
  s.put('/cal/main/new.ics', ics('new', 'Dentist', soon, ['LOCATION:Road 1', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM'])); await d.sync(); await d.planner.reminders.check(); await d.planner.reminders.check();
  assert.equal(d.notes.length, 1); const n = d.notes[0], e = await d.one('events', 'Dentist'); assert.deepEqual([n.title, n.event, n.start, n.account, n.id], ['Dentist', e.id, soon - (soon % 1000), 'a', `event/${e.id}`]); assert.match(n.body, /Starts in \d+ minutes · Road 1/);
  // made by the person a moment ago for a time that is near: they know. The next one is asked for from the system.
  await d.add('events', event({ id: 'e-near', title: 'Near', calendar: cal, start: Date.now() + 5 * MIN, end: Date.now() + HOUR, reminder: 30 })); await d.add('events', event({ id: 'e-next', title: 'Next', calendar: cal, start: Date.now() + 40 * MIN, end: Date.now() + 2 * HOUR, reminder: 30 })); await wait(40); await d.planner.reminders.check(); assert.equal(d.notes.length, 1); const [k, t] = wakes.at(-1); assert.equal(k, 'planner'); assert.ok(Math.abs(t - Date.now() - 10 * MIN) < 5000);
  const all = [{ id: 'r', title: 'R', start: at(-9, 9), repeat: 'daily', skip: [], reminder: 10 }, { id: 'no', start: at(1, 9), reminder: 10, response: 'no' }, { id: 'off', start: at(1, 9), reminder: 10, cancelled: true }, { id: 'none', start: at(1, 9), reminder: null }]; assert.deepEqual(remindersOf(all, at(1, 0), at(4, 0)).map((x) => [x.event.id, x.at]), [1, 2, 3].map((i) => ['r', at(i, 8, 50)]));
  await d.remove('events', 'e-next'); await wait(40); assert.notEqual(wakes.at(-1)[1], t); await d.close();
});

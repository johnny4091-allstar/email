// Calendar in the app: which calendar gets a new event, what can be joined, and answers that are letters.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let say, invite;
const calls = [];
globalThis.document = { querySelector: () => null }; // for the toasts
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const at = (h) => Date.UTC(2026, 11, 23, h);
const start = () => ({
  accounts: [{ id: 'a1', email: 'me@x.example', name: 'Me', label: 'X', folders: [] }, { id: 'a2', email: 'two@y.example', name: 'Me', label: 'Y', folders: [] }],
  calendars: [{ id: 'dev', name: 'On this device', visible: true }, { id: 'ro', account: 'a1', name: 'Holidays', readOnly: true, primary: true, visible: true }, { id: 'hid', account: 'a1', name: 'Hidden', visible: false }, { id: 'w', account: 'a1', name: 'Work', visible: true }, { id: 'y', account: 'a2', name: 'Two', visible: true, primary: true }],
  events: [{ id: 'e1', uid: 'u1', calendar: 'w', title: 'Lunch', start: at(12), end: at(13), organizer: { name: 'Bo', email: 'bo@x.example' }, response: 'waiting', guests: [{ email: 'me@x.example', status: 'waiting' }] }],
  messages: [{ id: 'm1', account: 'a1', folder: 'inbox', thread: 't1', from: { name: 'Bo', email: 'bo@x.example' }, to: [], subject: 'Lunch', preview: '', date: 1, invite: { uid: 'u1', method: 'REQUEST', title: 'Lunch', start: at(12), end: at(13), organizer: { name: 'Bo', email: 'bo@x.example' }, guests: [{ email: 'me@x.example', status: 'waiting' }] } }],
  settings: {}, status: [],
});
globalThis.aerogram = {
  platform: 'windows', listen: (fn) => { say = (m) => fn(JSON.stringify(m)); },
  async post(text) {
    const { id, method, params } = JSON.parse(text);
    calls.push([method, params]);
    if (method === 'init') return say({ id, result: start() });
    if (method === 'invite') return say({ id, ...invite });
    say({ id, result: { ok: true } });
  },
};
const s = await import('../js/store.js'), live = await import('../js/live.js');
const { answer, calendarChoices, defaultCalendar, joinOf, occurrences } = await import('../js/views/calendar.js');
beforeEach(async () => { await live.delivered(); await live.start(); calls.length = 0; });

test('a new event goes to a calendar that is shown and can be written in', () => {
  assert.equal(defaultCalendar('a1').id, 'w');
  assert.equal(defaultCalendar('a2').id, 'y');
  assert.equal(defaultCalendar().id, 'w', 'without a chosen account it is the first one');
  assert.deepEqual(calendarChoices().map((c) => c.v), ['hid', 'w', 'y', 'dev']);
  s.transact(null, (t) => { for (const id of ['hid', 'w', 'y']) t.set('calendars', id, { readOnly: true }); });
  assert.equal(defaultCalendar('a1').id, 'dev', 'and to this device when the accounts only show theirs');
});
test('a meeting can be joined by its link or by the web address in its place', () => {
  assert.equal(joinOf({ link: 'https://meet.example.com/a', location: 'Room 4' }).url, 'https://meet.example.com/a');
  assert.deepEqual(joinOf({ location: 'Online: https://talk.example.org/x.' }), { url: 'https://talk.example.org/x', host: 'talk.example.org' });
  for (const e of [{ location: 'Mill Street 4' }, { location: 'javascript:alert(1)' }, { link: 'file:///etc/passwd' }]) assert.ok(!joinOf(e)?.url, JSON.stringify(e));
});
test('cancelled and declined events do not keep the time taken', () => {
  s.transact(null, (t) => { t.set('events', 'e1', { response: 'yes' }); t.add('events', { id: 'e2', calendar: 'w', title: 'Off', start: at(12), end: at(13), cancelled: true }); t.add('events', { id: 'e3', calendar: 'w', title: 'Not me', start: at(12), end: at(13), organizer: { email: 'bo@x.example' }, response: 'no' }); });
  assert.deepEqual(Object.fromEntries(occurrences(at(0), at(23)).map((o) => [o.e.id, !!o.gone])), { e1: false, e2: true, e3: true });
});
test('an answer is saved first, then sent, and cannot be undone', async () => {
  invite = { result: { state: 'sent' } };
  await answer('maybe', { message: s.byId('messages', 'm1'), comment: 'Perhaps late' });
  assert.equal(s.byId('events', 'e1').response, 'maybe');
  assert.equal(s.byId('messages', 'm1').invite.guests[0].status, 'maybe');
  assert.deepEqual(calls.map(([m]) => m).filter((m) => ['commit', 'invite'].includes(m)), ['commit', 'invite']);
  assert.deepEqual(calls.at(-1)[1], { message: 'm1', response: 'maybe', comment: 'Perhaps late' });
  assert.equal(s.canUndo(), false);
});
test('an answer that could not be sent is taken back', async () => {
  invite = { error: { code: 'offline', message: 'There is no connection.' } };
  await answer('yes', { event: s.byId('events', 'e1') });
  assert.equal(s.byId('events', 'e1').response, 'waiting');
  assert.equal(s.byId('messages', 'm1').invite.guests[0].status, 'waiting');
});

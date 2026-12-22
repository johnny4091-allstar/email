import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matches, parseQuery, plain, words } from '../js/search.js';

const now = new Date(2026, 2, 18, 14, 0).getTime(); // Wed 18 March 2026, 14:00
const on = (month, day, h = 12, min = 0) => new Date(2026, month - 1, day, h, min).getTime();
const me = { name: 'Robin Hale', email: 'robin@northline.example' };
const mail = [
  { id: 'elevations', folder: 'inbox', account: 'work', from: { name: 'Priya Nair', email: 'priya@northline.example' }, to: [me], cc: [{ name: 'Tomas Berg', email: 'tomas@northline.example' }], subject: 'Fjord cabin: final elevations', html: '<p>Hi Robin, the <b>window schedule</b> is <a href="https://x.example">here</a>.</p>', date: on(3, 18, 9), unread: true, flagged: true, importance: 'high', categories: ['c1'], attachments: [{ name: 'Elevations rev C.pdf' }] },
  { id: 'invoice', folder: 'archive', account: 'work', from: { name: 'Amara Osei', email: 'amara@northline.example' }, to: [me], cc: [], subject: 'Invoice 204', html: '<p>Timber &amp; fixings, &pound;1,200.</p>', date: on(3, 2), unread: false, categories: [], attachments: [] },
  { id: 'lunch', folder: 'inbox', account: 'home', from: { name: 'Ingrid Hale', email: 'ingrid@icloud.example' }, to: [me], cc: [], bcc: [{ name: 'Jonas Hale', email: 'jonas@icloud.example' }], subject: 'Sunday lunch', html: '<p>Bring bread. schedule a window if you can</p>', date: on(3, 17, 23, 59), unread: false, pinned: true, snoozedUntil: now + 864e5, categories: ['c2'], attachments: [], invite: { title: 'Lunch' } },
  { id: 'offer', folder: 'junk', account: 'home', from: { name: 'Prize desk', email: 'win@prizes.example' }, to: [me], cc: [], subject: 'You won', html: '<style>.x{color:red}</style><p>Claim</p>', date: on(1, 5), unread: true, attachments: [] },
];
const ctx = {
  now,
  folderName: (m) => ({ inbox: 'Inbox', archive: 'Archive', junk: 'Junk' })[m.folder],
  categoryName: (id) => ({ c1: 'Client', c2: 'Family' })[id],
  accountName: (m) => ({ work: 'Northline robin@northline.example microsoft365', home: 'Family robin.hale@icloud.example icloud' })[m.account],
};
const find = (q, c = ctx) => mail.filter((m) => matches(m, q, c)).map((m) => m.id);

test('an empty query matches everything', () => {
  assert.equal(find('').length, mail.length);
  assert.equal(find('   ').length, mail.length);
});

test('plain words must all appear, in any order and any case', () => {
  assert.deepEqual(find('WINDOW schedule'), ['elevations', 'lunch']);
  assert.deepEqual(find('schedule robin elevations'), ['elevations']);
  assert.deepEqual(find('schedule nothing'), []);
});

test('plain words also look at people and attachment names', () => {
  assert.deepEqual(find('priya'), ['elevations']);
  assert.deepEqual(find('rev'), ['elevations']);
});

test('quotes keep words together', () => {
  assert.deepEqual(find('"window schedule"'), ['elevations']);
  assert.deepEqual(find('from:"priya nair"'), ['elevations']);
  assert.deepEqual(find('from:"nair amara"'), []);
});

test('an unclosed quote still searches for what was typed', () => {
  assert.deepEqual(find('"window sched'), ['elevations']);
});

test('minus leaves things out, for words, phrases and operators', () => {
  assert.deepEqual(find('schedule -bread'), ['elevations']);
  assert.deepEqual(find('schedule -"window schedule"'), ['lunch']);
  assert.deepEqual(find('-from:priya -in:junk'), ['invoice', 'lunch']);
  assert.deepEqual(find('-is:unread'), ['invoice', 'lunch']);
});

test('a dash inside a word does not negate it', () => {
  assert.deepEqual(parseQuery('follow-up'), [[{ neg: false, key: null, value: 'follow-up', phrase: false }]]);
});

test('OR joins its neighbours and the rest must still match', () => {
  assert.deepEqual(find('invoice OR lunch'), ['invoice', 'lunch']);
  assert.deepEqual(find('from:priya OR from:amara OR from:ingrid'), ['elevations', 'invoice', 'lunch']);
  assert.deepEqual(find('invoice OR lunch is:pinned'), ['lunch']);
  assert.deepEqual(find('OR invoice'), ['invoice'], 'a leading OR is ignored');
  assert.deepEqual(find('invoice OR'), ['invoice'], 'so is a trailing one');
});

test('lower-case "or" and a quoted "OR" are ordinary words', () => {
  assert.equal(parseQuery('invoice or lunch').length, 3);
  assert.equal(parseQuery('invoice "OR" lunch').length, 3);
});

test('people operators', () => {
  assert.deepEqual(find('from:hale'), ['lunch']);
  assert.deepEqual(find('to:tomas'), ['elevations'], 'to: covers Cc');
  assert.deepEqual(find('to:jonas'), ['lunch'], 'to: covers Bcc');
  assert.deepEqual(find('cc:tomas'), ['elevations']);
  assert.deepEqual(find('cc:robin'), []);
});

test('subject, folder, category, account and file name operators', () => {
  assert.deepEqual(find('subject:final'), ['elevations']);
  assert.deepEqual(find('subject:bread'), []);
  assert.deepEqual(find('in:archive'), ['invoice']);
  assert.deepEqual(find('folder:inbox'), ['elevations', 'lunch']);
  assert.equal(find('in:anywhere').length, mail.length);
  assert.deepEqual(find('label:client'), ['elevations']);
  assert.deepEqual(find('category:FAMILY'), ['lunch']);
  assert.deepEqual(find('account:icloud'), ['lunch', 'offer']);
  assert.deepEqual(find('filename:pdf'), ['elevations']);
});

test('has: and is: operators', () => {
  assert.deepEqual(find('has:attachment'), ['elevations']);
  assert.deepEqual(find('has:attachments'), ['elevations']);
  assert.deepEqual(find('has:link'), ['elevations']);
  assert.deepEqual(find('has:invite'), ['lunch']);
  assert.deepEqual(find('is:unread'), ['elevations', 'offer']);
  assert.deepEqual(find('is:read'), ['invoice', 'lunch']);
  assert.deepEqual(find('is:flagged'), ['elevations']);
  assert.deepEqual(find('is:starred'), ['elevations']);
  assert.deepEqual(find('is:pinned'), ['lunch']);
  assert.deepEqual(find('is:important'), ['elevations']);
  assert.deepEqual(find('is:snoozed'), ['lunch']);
  assert.deepEqual(find('is:nonsense'), []);
  assert.deepEqual(find('has:nonsense'), []);
});

test('dates: before is exclusive, after and on include the day', () => {
  assert.deepEqual(find('before:2026-03-17'), ['invoice', 'offer']);
  assert.deepEqual(find('after:2026-03-17'), ['elevations', 'lunch']);
  assert.deepEqual(find('since:2026/03/18'), ['elevations']);
  assert.deepEqual(find('on:2026-03-17'), ['lunch'], '23:59 still belongs to the day');
  assert.deepEqual(find('on:today'), ['elevations']);
  assert.deepEqual(find('on:yesterday'), ['lunch']);
  assert.deepEqual(find('after:2026-03 before:2026-03-10'), ['invoice'], 'a month stands for its first day');
});

test('older_than and newer_than count back from now', () => {
  assert.deepEqual(find('newer_than:1d'), ['elevations', 'lunch']);
  assert.deepEqual(find('older_than:2w'), ['invoice', 'offer']);
  assert.deepEqual(find('older_than:1m'), ['offer']);
  assert.deepEqual(find('older_than:1y'), []);
});

test('unknown operators are searched as text', () => {
  const m = { ...mail[0], subject: 'Re: ticket:4411 and https://x.example/a' };
  assert.ok(matches(m, 'ticket:4411', ctx));
  assert.ok(matches(m, 'https://x.example/a', ctx));
  assert.ok(!matches(m, 'ticket:9', ctx));
});

test('works without a context and with bare messages', () => {
  assert.deepEqual(find('in:junk', { now }), ['offer']);
  assert.ok(!matches({ subject: 'Hi', from: { email: 'a@b.example' }, folder: 'inbox', account: 'x', date: now }, 'cc:me has:attachment'));
});

test('markup is never matched as text', () => {
  assert.deepEqual(find('color:red'), []);
  assert.equal(plain('<p>A &amp; B</p><script>evil()</script>&nbsp;<i>c</i>'), 'A & B c');
  assert.equal(plain('&amp;lt;'), '&lt;');
});

test('words() gives the terms worth highlighting', () => {
  assert.deepEqual(words('cabin from:priya -draft is:unread "final elevations"'), ['cabin', 'priya', 'final elevations']);
});

test('an operator with nothing after it yet does not hide every result', () => {
  assert.equal(find('from:').length, mail.length);
  assert.deepEqual(find('lunch from:'), ['lunch']);
});

test('a space after the operator still names its value', () => {
  assert.deepEqual(find('from: priya'), ['elevations']);
});

test('words are found in the preview while the text of a message has not come', () => {
  const m = { ...mail[0], id: 'later', html: undefined, preview: 'The roof slates are here' };
  assert.ok(matches(m, 'slates', ctx));
  assert.ok(!matches(m, 'schedule', ctx));
  assert.ok(!matches({ ...m, preview: undefined }, 'slates', ctx));
});

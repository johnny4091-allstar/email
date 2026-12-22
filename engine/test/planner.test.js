// The formats: iCalendar, repeats, time zones, contact cards, and the merge of two versions. No server and no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { at, DAY, HOUR, PASS } from './planner-kit.test.js'; // sets the time zone of the tests
import { parse, write, textOf, escape, unescape, prop, block } from '../src/planner/lines.js';
import { parseRule, expand, ruleFor, wordFor, describe, parseStamp } from '../src/planner/rules.js';
import { zoneOf, zoneName, describeZoneText } from '../src/planner/zones.js';
import { parseIcs, readSeries, editIcs, newIcs, writeIcs, whoIs, eventsOf, duration } from '../src/planner/ical.js';
import { cardOf, readCard, editCard, newCard, writeCard, splitName } from '../src/planner/vcard.js';
import { spread, merge, windowAround } from '../src/planner/model.js';
import { parseXml, childrenOf, textAt } from '../src/planner/xml.js';

const who = whoIs('ann@home.test', 'Ann', ['ann@home.test']), span = { from: Date.UTC(2026, 0, 1), to: Date.UTC(2027, 0, 1) };
const cal = (...lines) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n');
const ev = (...lines) => ['BEGIN:VEVENT', 'UID:u1', 'DTSTAMP:20260101T000000Z', ...lines, 'END:VEVENT'];
const entries = (raw, window = span) => { const s = readSeries(parseIcs(raw), who); return [...spread(Array.isArray(s) ? s[0] : s, window).values()].sort((a, b) => a.start - b.start); };
const utc = (...a) => Date.UTC(...a), berlin = (y, m, d, h, min = 0) => new Date(y, m, d, h, min).getTime();

test('lines: folding, escaping, quoted parameters, and text nobody can break out of', () => {
  const long = 'Größe 😀 '.repeat(40), raw = write(block('VCALENDAR', [prop('X-A', escape(long), { CN: 'a "b"; c:d\r\nX-EVIL:1' })]));
  for (const l of raw.split('\r\n')) assert.ok(new TextEncoder().encode(l).length <= 75, l);
  const back = parse(raw).blocks[0].props[0];
  assert.equal(unescape(back.value), long); assert.equal(parse(raw).blocks[0].props.length, 1);
  assert.equal(unescape(escape('a,b;c\\n\nd')), 'a,b;c\\n\nd');
  // broken files: wrong ends, bare line feeds, tabs as folds, a file that never ends, nothing at all
  for (const s of ['', 'BEGIN:VEVENT', 'END:VEVENT\nBEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:a\n\tb\nEND:VCALENDAR', ':::\n;;;=\nBEGIN:', '\u0000'.repeat(9)]) assert.doesNotThrow(() => parse(s));
  assert.equal(textOf(Uint8Array.from([0xef, 0xbb, 0xbf, 0x41])), 'A');
  const deep = `${'BEGIN:X\r\n'.repeat(50000)}`; assert.doesNotThrow(() => parse(deep));
});

test('repeats: rules, the words of the interface, and what it has no word for', () => {
  const days = (rule, start, n) => { const out = []; for (const w of expand(parseRule(rule), start, { from: start, to: start + 4000 * DAY, max: 5000 })) { out.push(new Date(w).toISOString().slice(0, 10)); if (out.length === n) break; } return out; };
  assert.deepEqual(days('FREQ=MONTHLY;BYDAY=-1FR', utc(2026, 0, 30, 9), 3), ['2026-01-30', '2026-02-27', '2026-03-27']);
  assert.deepEqual(days('FREQ=MONTHLY;BYMONTHDAY=31', utc(2026, 0, 31), 3), ['2026-01-31', '2026-03-31', '2026-05-31']);
  assert.deepEqual(days('FREQ=YEARLY', utc(2024, 1, 29), 2), ['2024-02-29', '2028-02-29']);
  assert.deepEqual(days('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;COUNT=4', utc(2026, 0, 5), 9), ['2026-01-05', '2026-01-09', '2026-01-19', '2026-01-23']);
  assert.deepEqual(days('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', utc(2026, 0, 30), 2), ['2026-01-30', '2026-02-27']);
  for (const w of ['daily', 'weekdays', 'weekly', 'monthly', 'yearly']) assert.equal(wordFor(parseRule(ruleFor(w, utc(2026, 0, 5, 9)))), w);
  assert.equal(wordFor(parseRule('FREQ=WEEKLY;INTERVAL=2')), null); assert.ok(describe(parseRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO'), utc(2026, 0, 5)));
  // a rule that never matches, or that somebody made to keep the app busy, ends in time
  const t = Date.now(); for (const r of ['FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30', 'FREQ=SECONDLY', 'FREQ=MINUTELY;INTERVAL=1', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;COUNT=999999999', 'FREQ=NONSENSE', 'FREQ=YEARLY;BYSETPOS=366']) { const p = parseRule(r); if (p) for (const _ of expand(p, utc(1900, 0, 1), { from: span.from, to: span.to, max: 5000 })) void _; }
  assert.ok(Date.now() - t < 3000);
});

test('time zones: names of Windows, own definitions, summer time', () => {
  assert.equal(zoneName('W. Europe Standard Time'), 'Europe/Berlin'); assert.equal(zoneName('/mozilla.org/20050126_1/Europe/Oslo'), 'Europe/Oslo'); assert.equal(zoneName('America/New_York'), 'America/New_York');
  const ny = zoneOf('America/New_York'); assert.equal(ny.moment(utc(2026, 6, 1, 9)), utc(2026, 6, 1, 13)); assert.equal(ny.moment(utc(2026, 0, 1, 9)), utc(2026, 0, 1, 14));
  assert.equal(ny.moment(utc(2026, 2, 8, 2, 30)), utc(2026, 2, 8, 7, 30), 'an hour that does not exist moves on');
  // ten o'clock stays ten o'clock through the change of the clocks
  const [week] = entries(cal(...ev('DTSTART;TZID=W. Europe Standard Time:20260323T100000', 'DTEND;TZID=W. Europe Standard Time:20260323T110000', 'RRULE:FREQ=WEEKLY')));
  assert.equal(week.repeat, 'weekly'); assert.equal(week.start, berlin(2026, 2, 23, 10));
  // from another zone, whose clocks change on other days, the interface cannot repeat it: the days are written out
  const far = entries(cal(...ev('DTSTART;TZID=America/New_York:20260302T100000', 'DTEND;TZID=America/New_York:20260302T110000', 'RRULE:FREQ=WEEKLY;COUNT=5')));
  assert.deepEqual(far.map((e) => new Date(e.start).toISOString().slice(0, 13)), ['2026-03-02T15', '2026-03-09T14', '2026-03-16T14', '2026-03-23T14', '2026-03-30T14']); assert.ok(far.every((e) => e.complexRepeat));
  // a name nobody knows, with its definition in the file
  const own = ['BEGIN:VTIMEZONE', 'TZID:Home', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'END:STANDARD', 'END:VTIMEZONE'];
  assert.equal(entries(cal(...own, ...ev('DTSTART;TZID=Home:20260110T120000', 'DURATION:PT1H')))[0].start, utc(2026, 0, 10, 6, 30));
  assert.match(describeZoneText('Europe/Berlin', utc(2026, 5, 1)), /BEGIN:DAYLIGHT[^]*TZOFFSETTO:\+0200/);
});

test('events: whole days, changed days, alarms, guests; an edit keeps what it does not know', () => {
  const [d] = entries(cal(...ev('DTSTART;VALUE=DATE:20260329', 'DTEND;VALUE=DATE:20260331', 'SUMMARY:Trip'))); // the clocks change on the first of these days
  assert.deepEqual([d.allDay, d.start, d.end], [true, berlin(2026, 2, 29, 0), berlin(2026, 2, 31, 0)]);
  assert.equal(duration('-PT1H30M'), -90 * 60000); assert.equal(duration('P1W'), 7 * DAY);
  const raw = cal(
    ...ev('DTSTART;TZID=Europe/Berlin:20260105T090000', 'DTEND;TZID=Europe/Berlin:20260105T100000', 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=4', 'EXDATE;TZID=Europe/Berlin:20260107T090000', 'SUMMARY:Odd', 'X-FOO;A=b:keep', 'CATEGORIES:RED,BLUE', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'X-SOUND:ping', 'END:VALARM'),
    ...ev('RECURRENCE-ID;TZID=Europe/Berlin:20260109T090000', 'DTSTART;TZID=Europe/Berlin:20260109T140000', 'DTEND;TZID=Europe/Berlin:20260109T150000', 'SUMMARY:Odd, moved', 'X-DAY:keep'));
  const all = entries(raw); assert.deepEqual(all.map((e) => [e.title, e.start]), [['Odd', berlin(2026, 0, 5, 9)], ['Odd, moved', berlin(2026, 0, 9, 14)], ['Odd', berlin(2026, 0, 11, 9)]]); assert.equal(all[0].reminder, 15);
  const changed = writeIcs(editIcs(parseIcs(raw), 'u1', [{ sub: '@20260111T090000', set: { ...all[2], title: 'Only this' }, base: all[2] }], who)), after = entries(changed);
  assert.deepEqual(after.map((e) => e.title), ['Odd', 'Odd, moved', 'Only this']); assert.match(changed, /RRULE:FREQ=DAILY;INTERVAL=2;COUNT=4/); for (const x of ['X-FOO;A=b:keep', 'X-SOUND:ping', 'X-DAY:keep', 'CATEGORIES:RED,BLUE']) assert.ok(changed.includes(x), x);
  assert.equal(eventsOf(parseIcs(changed)).length, 3);
  const made = writeIcs(newIcs({ uid: 'n1', title: 'A;B,C\nD', start: at(1), end: at(1) + HOUR, allDay: false, guests: [{ name: 'X"Y', email: 'x@y.test', status: 'waiting' }], reminder: 5, repeat: 'weekly', location: '', notes: 'BEGIN:VEVENT\nEND:VCALENDAR' }, who)), [m] = entries(made, windowAround());
  assert.deepEqual([m.title, m.notes, m.start, m.repeat, m.reminder, m.guests[0].email], ['A;B,C D', 'BEGIN:VEVENT\nEND:VCALENDAR', at(1), 'weekly', 5, 'x@y.test']);
  assert.equal(parseIcs(made).blocks.filter((b) => b.name === 'VEVENT').length, 1); assert.match(made, /TZID=Europe\/Berlin/);
});

test('contact cards: groups of Apple, both versions, names, photos, and what the interface has no place for', () => {
  const raw = ['BEGIN:VCARD', 'VERSION:3.0', 'UID:c1', 'FN:Bo Berg', 'N:Berg;Bo;Nils;Dr.;', 'item1.EMAIL;TYPE=INTERNET:bo@x.test', 'item1.X-ABLabel:_$!<Other>!$_', 'EMAIL;TYPE=WORK,PREF:work@x.test', 'TEL;TYPE=CELL:+49 1', 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-05-04', 'ORG:Wood;Sales', 'X-SOCIAL;X=y:z', 'PHOTO;ENCODING=b;TYPE=JPEG:/9j/AAAA', 'END:VCARD', ''].join('\r\n');
  const c = readCard(cardOf(raw), ['Friends']); // the order of the card is kept
  assert.deepEqual([c.name, c.email, c.birthday, c.groups], ['Bo Berg', 'bo@x.test', '05-04', ['Friends']]); assert.equal(c.phones[0].label, 'Mobile'); assert.ok(c.photo);
  const next = writeCard(editCard(cardOf(raw), { ...c, title: 'Chef', phones: [...c.phones, { label: 'Home', value: '2' }] }, c)); for (const x of ['X-SOCIAL;X=y:z', 'item1.X-ABLabel', 'N:Berg;Bo;Nils;Dr.;', 'ORG:Wood;Sales', '/9j/AAAA', 'TITLE:Chef']) assert.ok(next.includes(x), x);
  assert.deepEqual(readCard(cardOf(next), ['Friends']).phones.map((p) => p.value), ['+49 1', '2']);
  const fresh = readCard(newCard({ name: 'Cleo de Wit', email: 'c@x.test', emails: [{ label: 'Home', value: 'c@x.test' }], phones: [], birthday: '1990-02-03', address: 'Road 1\n0150 Oslo', notes: 'a;b\nc', company: 'K', title: '' }, 'u')); assert.deepEqual([fresh.name, fresh.birthday, fresh.notes, fresh.address], ['Cleo de Wit', '1990-02-03', 'a;b\nc', 'Road 1\n0150 Oslo']);
  assert.ok(splitName('Cleo')); for (const s of ['', 'BEGIN:VCARD\nEND:VCARD', 'BEGIN:VCARD\nN:\nBDAY:never\nEND:VCARD']) assert.doesNotThrow(() => { const x = cardOf(s); if (x) readCard(x); });
});

test('two versions of an event: different fields are joined, the same field is a conflict', () => {
  const a = { title: 'A', location: '', notes: '', start: 1, end: 2, guests: [], skip: ['2026-01-01'], repeat: 'daily' };
  const r = merge('events', a, { ...a, title: 'B', skip: ['2026-01-01', '2026-01-02'] }, { ...a, location: 'L', skip: ['2026-01-01', '2026-01-03'] });
  assert.equal(r.json.title, 'B'); assert.equal(r.json.location, 'L'); assert.deepEqual([...r.json.skip].sort(), ['2026-01-01', '2026-01-02', '2026-01-03']); assert.deepEqual(r.clash, []);
  assert.deepEqual(merge('events', a, { ...a, title: 'B' }, { ...a, title: 'C' }).clash, ['title']);
  assert.ok(windowAround(0).from < 0 && parseStamp('20260101T000000Z').utc && PASS);
});

test('XML: names, text and entities; nothing is fetched and nothing explodes', () => {
  const x = parseXml('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]><D:r xmlns:D="DAV:"><D:h>a&amp;b&#x41;</D:h><D:h><![CDATA[<z>]]></D:h></D:r>');
  assert.deepEqual(childrenOf(x.children[0], 'h', 'DAV:').map((c) => c.text), ['a&bA', '<z>']); assert.equal(textAt(x.children[0], 'none'), '');
  for (const s of ['', '<', '<a', '<a><b></a>', 'text', '<a>'.repeat(20000)]) assert.doesNotThrow(() => parseXml(s));
});

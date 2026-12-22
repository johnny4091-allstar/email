import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const s = await import('../js/store.js');
const { moveSkips, occurrences } = await import('../js/views/calendar.js');
const { nextDate, nextRepeat, understand } = await import('../js/views/todo.js');
const { toDateInput, fromInputs, addDays, startOfDay } = await import('../js/lib/dates.js');

const day = (x) => fromInputs(x), on = (t) => (t == null ? t : toDateInput(t));

// --- calendar ---
beforeEach(() => s.reset(() => ({ accounts: [{ id: 'work', email: 'robin@northline.example' }], calendars: [{ id: 'c1', account: 'work' }, { id: 'c2', account: 'work', visible: false }], messages: [], contacts: [], settings: {}, events: [
  { id: 'e1', calendar: 'c1', title: 'Weekly', start: fromInputs('2026-12-08', '14:00'), end: fromInputs('2026-12-08', '15:00'), repeat: 'weekly', skip: ['2026-12-29'] },
  { id: 'e2', calendar: 'c1', title: 'End of month', start: fromInputs('2027-01-31', '09:00'), end: fromInputs('2027-01-31', '10:00'), repeat: 'monthly' },
  { id: 'e3', calendar: 'c2', title: 'Hidden', start: fromInputs('2026-12-30', '09:00'), end: fromInputs('2026-12-30', '10:00') },
] })));

test('occurrences leaves deleted repeats out', () => {
  const list = occurrences(day('2026-12-22'), day('2027-01-13'));
  assert.deepEqual(list.map((o) => on(o.start)), ['2026-12-22', '2027-01-05', '2027-01-12']);
});
test('occurrences can look at some events only, and at hidden calendars', () => {
  assert.deepEqual(occurrences(day('2026-12-22'), day('2027-06-01'), { events: [s.byId('events', 'e2')] }).map((o) => on(o.start)), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  assert.equal(occurrences(day('2026-12-30'), day('2026-12-31')).length, 0);
  assert.equal(occurrences(day('2026-12-30'), day('2026-12-31'), { hidden: true }).length, 1);
});

const moved = (repeat, from, to, ...skip) => moveSkips(skip, repeat, day(from), day(to));
test('deleted repeats: a weekly series moved within the week takes them along', () => {
  assert.deepEqual(moved('weekly', '2026-12-09', '2026-12-10', '2026-12-23'), ['2026-12-24']);
  assert.deepEqual(moved('weekly', '2026-12-09', '2026-12-07', '2026-12-23', '2027-01-06'), ['2026-12-21', '2027-01-04']);
});
test('deleted repeats: a weekly series that starts weeks later or earlier keeps the same week deleted', () => {
  assert.deepEqual(moved('weekly', '2026-12-09', '2026-12-16', '2026-12-23'), ['2026-12-23']);
  assert.deepEqual(moved('weekly', '2026-12-09', '2026-12-17', '2026-12-23'), ['2026-12-24']);
  assert.deepEqual(moved('weekly', '2026-12-09', '2026-11-24', '2026-12-23'), ['2026-12-22']);
});
test('deleted repeats: every day and every weekday keep their dates', () => {
  assert.deepEqual(moved('daily', '2026-12-01', '2026-12-04', '2026-12-23'), ['2026-12-23']);
  assert.deepEqual(moved('weekdays', '2026-12-01', '2026-11-30', '2026-12-23'), ['2026-12-23']);
});
test('deleted repeats: monthly and yearly follow the new day', () => {
  assert.deepEqual(moved('monthly', '2027-01-15', '2027-01-31', '2027-02-15', '2027-03-15'), ['2027-02-28', '2027-03-31']);
  assert.deepEqual(moved('monthly', '2027-01-30', '2027-02-02', '2027-03-30'), ['2027-04-02']); // the same repeat, a few days on
  assert.deepEqual(moved('monthly', '2027-01-15', '2027-03-16', '2027-05-15'), ['2027-05-16']); // the same month
  assert.deepEqual(moved('yearly', '2026-05-04', '2026-06-01', '2028-05-04'), ['2028-06-01']);
  assert.deepEqual(moved('yearly', '2026-05-04', '2027-05-05', '2028-05-04'), ['2028-05-05']);
});
test('deleted repeats go when the event no longer repeats', () => {
  assert.equal(moved('', '2026-12-09', '2026-12-09', '2026-12-09'), null);
  assert.equal(moveSkips(undefined, 'weekly', 0, 0), null);
});

// --- to do ---
const quick = (text, skip) => { const u = understand(text, skip); return [u.title, u.due == null ? null : on(u.due)]; };
const weekday = (n) => { const now = startOfDay(); return on(addDays(now, ((n - new Date(now).getDay() + 7) % 7) || 7)); };
const MON = 1, FRI = 5;

test('quick add: the words that lead up to a date go with it', () => {
  assert.deepEqual(quick('Prepare slides for Monday'), ['Prepare slides', weekday(MON)]);
  assert.deepEqual(quick('Buy paint before Friday'), ['Buy paint', weekday(FRI)]);
  assert.deepEqual(quick('Meet Leo this friday'), ['Meet Leo', weekday(FRI)]);
  assert.deepEqual(quick('Plan next monday'), ['Plan', weekday(MON)]);
  assert.deepEqual(quick('Finish report by end of Friday'), ['Finish report', weekday(FRI)]);
  assert.deepEqual(quick('Finish report by the end of this Friday'), ['Finish report', weekday(FRI)]);
  assert.deepEqual(quick('Call Ana tomorrow'), ['Call Ana', on(addDays(startOfDay(), 1))]);
  assert.equal(understand('Report until next week').title, 'Report');
  assert.equal(understand('Report until next week').word, 'next week');
});
test('quick add: words that belong to the title stay', () => {
  assert.deepEqual(quick('Read about Black Friday'), ['Read about Black Friday', null]);
  assert.deepEqual(quick('Ask what comes next today'), ['Ask what comes next', on(startOfDay())]);
  assert.deepEqual(quick('Friday'), ['Friday', null]);
});
test('quick add: a date that was turned down returns with all its words', () => {
  assert.deepEqual(quick('Prepare slides for next Monday', ['monday']), ['Prepare slides for next Monday', null]);
  assert.deepEqual(understand('Pay by this Friday!!', ['friday']), { title: 'Pay by this Friday', due: null, word: null, important: true });
});

const run = (task, times) => { const out = []; for (let i = 0; i < times; i++) { task = { ...task, ...nextRepeat(task, task.due) }; out.push(on(task.due)); } return out; };
test('a monthly task on the last day comes back to it after a short month', () => {
  assert.deepEqual(run({ due: day('2027-01-31'), repeat: 'monthly' }, 4), ['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  assert.deepEqual(run({ due: day('2027-01-30'), repeat: 'monthly' }, 3), ['2027-02-28', '2027-03-30', '2027-04-30']);
  assert.deepEqual(run({ due: day('2027-02-28'), repeat: 'monthly' }, 2), ['2027-03-28', '2027-04-28']); // the 28th was meant
});
test('a yearly task on the 29th of February comes back to it', () => {
  assert.deepEqual(run({ due: day('2028-02-29'), repeat: 'yearly' }, 4), ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
});
test('only months keep a day in mind', () => {
  assert.equal(nextRepeat({ due: day('2027-01-31'), repeat: 'weekly' }, day('2027-01-31')).repeatDay, null);
  assert.equal(nextRepeat({ due: day('2027-01-31'), repeat: null }), null);
  assert.equal(on(nextDate(day('2027-01-31'), 'monthly', day('2027-04-01'))), '2027-04-30');
});

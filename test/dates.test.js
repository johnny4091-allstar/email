import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../js/lib/dates.js';

const on = (y, m, day, h = 0, min = 0) => new Date(y, m - 1, day, h, min).getTime();
const at = (now, fn) => { mock.timers.enable({ apis: ['Date'], now }); try { return fn(); } finally { mock.timers.reset(); } };

test('adding months keeps to the end of shorter months', () => {
  assert.equal(d.addMonths(on(2026, 1, 31, 9, 30), 1), on(2026, 2, 28, 9, 30));
  assert.equal(d.addMonths(on(2028, 1, 31), 1), on(2028, 2, 29), 'leap year');
  assert.equal(d.addMonths(on(2026, 3, 31), -1), on(2026, 2, 28));
  assert.equal(d.addMonths(on(2026, 5, 31), 1), on(2026, 6, 30));
  assert.equal(d.addMonths(on(2026, 7, 31), 1), on(2026, 8, 31));
  assert.equal(d.addMonths(on(2026, 12, 31), 2), on(2027, 2, 28));
  assert.equal(d.addMonths(on(2026, 1, 31), -2), on(2025, 11, 30));
  assert.equal(d.addMonths(on(2026, 4, 15), 0), on(2026, 4, 15));
});

test('adding days keeps the clock time across month ends and clock changes', () => {
  let t = on(2026, 1, 1, 8, 15);
  for (let i = 0; i < 366; i++, t = d.addDays(t, 1)) assert.equal(d.toTimeInput(t), '08:15', d.toDateInput(t));
  assert.equal(d.toDateInput(t), '2027-01-02');
  assert.equal(d.addDays(on(2026, 3, 1), -1), on(2026, 2, 28));
});

test('weeks start on Sunday or Monday', () => {
  for (let i = 0; i < 14; i++) {
    const day = on(2026, 3, 1 + i, 15);
    for (const start of [0, 1]) {
      const w = d.startOfWeek(day, start);
      assert.equal(new Date(w).getDay(), start);
      assert.equal(new Date(w).getHours(), 0);
      assert.ok(w <= day && d.dayDiff(day, w) < 7);
    }
  }
  assert.equal(d.startOfWeek(on(2026, 3, 1), 1), on(2026, 2, 23), 'a Sunday belongs to the week that began on Monday');
  assert.equal(d.startOfWeek(on(2026, 3, 1), 0), on(2026, 3, 1));
});

test('start of day and month, day differences', () => {
  assert.equal(d.startOfMonth(on(2026, 3, 31, 23, 59)), on(2026, 3, 1));
  assert.ok(d.sameDay(on(2026, 3, 31, 0, 0), on(2026, 3, 31, 23, 59)));
  assert.ok(!d.sameDay(on(2026, 3, 31, 23, 59), on(2026, 4, 1)));
  assert.equal(d.dayDiff(on(2026, 3, 30, 0, 5), on(2026, 3, 28, 23, 55)), 2, 'counts midnights, not hours');
  assert.equal(d.dayDiff(on(2026, 1, 1), on(2027, 1, 1)), -365);
});

test('at() counts from today', () => at(on(2026, 2, 28, 22, 10), () => {
  assert.equal(d.at(0), on(2026, 2, 28, 9));
  assert.equal(d.at(1, 8, 30), on(2026, 3, 1, 8, 30));
  assert.equal(d.at(-28, 0), on(2026, 1, 31));
}));

test('later presets are ahead of now and in order, on every weekday and hour', () => {
  for (let day = 1; day <= 7; day++) for (let h = 0; h < 24; h++) {
    const now = on(2026, 3, day, h, 59), dow = new Date(now).getDay();
    at(now, () => {
      const list = d.laterPresets(), by = Object.fromEntries(list.map((p) => [p.id, p.at])), where = `${d.toDateInput(now)} ${h}:59`;
      for (const p of list) assert.ok(p.at > now, `${p.label} is in the past at ${where}`);
      assert.ok(list.every((p, i) => !i || p.at >= list[i - 1].at), `out of order at ${where}`);
      assert.equal(d.dayDiff(by.tomorrow), 1);
      if (by.week) assert.ok(new Date(by.week).getDay() === 1 && d.dayDiff(by.week) <= 7, 'next week means the coming Monday');
      assert.equal('week' in by, dow !== 0, 'on a Sunday that is tomorrow');
      if (by.weekend) assert.equal(new Date(by.weekend).getDay(), 6);
      assert.equal('weekend' in by, dow >= 1 && dow <= 4);
      if (by.later) assert.ok(d.sameDay(by.later, now), `Later today is another day at ${where}`);
      assert.equal('later' in by, h < 17);
    });
  }
});

test('later presets never offer the same time twice', () => {
  for (let day = 1; day <= 7; day++) at(on(2026, 3, day, 10), () => {
    const times = d.laterPresets().map((p) => p.at);
    assert.equal(new Set(times).size, times.length, `on ${d.toDateInput(Date.now())}`);
  });
});

test('date and time inputs round trip', () => {
  for (const t of [on(2026, 1, 1), on(2026, 12, 31, 23, 59), on(2028, 2, 29, 7, 5), on(2026, 10, 9, 0, 1)]) assert.equal(d.fromInputs(d.toDateInput(t), d.toTimeInput(t)), t);
  assert.equal(d.toDateInput(on(2026, 3, 4)), '2026-03-04');
  assert.equal(d.toTimeInput(on(2026, 3, 4, 7, 5)), '07:05');
  assert.equal(d.fromInputs('2026-03-04'), on(2026, 3, 4));
  assert.equal(d.fromInputs('2026-03-04', ''), on(2026, 3, 4), 'an empty time means the start of the day');
  assert.ok(Number.isNaN(d.fromInputs('', '')), 'an empty date is not a time');
});

test('stamps and headings', () => at(on(2026, 3, 18, 14), () => {
  assert.equal(d.fmtStamp(on(2026, 3, 18, 9)), d.fmtTime(on(2026, 3, 18, 9)));
  assert.equal(d.fmtStamp(on(2026, 3, 16, 9)), d.fmtWeekday(on(2026, 3, 16)));
  assert.equal(d.fmtStamp(on(2026, 3, 11, 9)), d.fmtDay(on(2026, 3, 11)));
  assert.equal(d.fmtStamp(on(2025, 3, 18, 9)), d.fmtDayYear(on(2025, 3, 18)));
  assert.match(d.fmtWhen(on(2026, 3, 18, 18)), /^Today, /);
  assert.match(d.fmtWhen(on(2026, 3, 19, 8)), /^Tomorrow, /);
  assert.match(d.fmtWhen(on(2026, 3, 17, 8)), /^Yesterday, /);
  assert.equal(d.groupOf(on(2026, 3, 18, 0, 0)), 'Today');
  assert.equal(d.groupOf(on(2026, 3, 17, 23, 59)), 'Yesterday');
  assert.equal(d.groupOf(on(2026, 3, 16)), 'Earlier this week');
  assert.equal(d.groupOf(on(2026, 3, 11)), 'Last week');
  assert.equal(d.groupOf(on(2026, 1, 11)), d.fmtMonth(on(2026, 1, 11)));
}));

test('mail from last week is not headed "Earlier this week"', () => at(on(2026, 3, 16, 9), () => {
  assert.equal(d.groupOf(on(2026, 3, 12)), 'Last week');
  assert.equal(d.groupOf(on(2026, 3, 8)), d.fmtMonth(on(2026, 3, 8)), 'the Sunday before that week');
  assert.equal(d.groupOf(on(2026, 3, 8), 0), 'Last week', 'unless weeks start on Sunday');
}));

test('scheduled mail is not headed "Today" before its day', () => at(on(2026, 3, 16, 9), () => {
  assert.equal(d.groupOf(on(2026, 3, 16, 23)), 'Today');
  for (const day of [17, 20, 30]) assert.notEqual(d.groupOf(on(2026, 3, day)), 'Today');
}));

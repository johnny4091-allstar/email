import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, FIELDS, OPS, applyRules, ruleMatches, testCondition } from '../js/rules.js';

const mail = (over) => ({
  id: 'm1', account: 'gmail', folder: 'inbox', from: { name: 'Trailhead Supply', email: 'News@Trailhead.example' },
  to: [{ name: 'Robin Hale', email: 'robin@gmail.example' }], cc: [{ name: 'Amara Osei', email: 'amara@northline.example' }],
  subject: 'Receipt for order 88', html: '<p>Thanks &amp; <b>total</b> 40</p>', unread: true, flagged: false, pinned: false, categories: ['c-money'], bucket: 'focused', attachments: [], ...over,
});
const rule = (over) => ({ id: 'r', name: 'r', on: true, match: 'all', stop: false, when: [{ field: 'subject', op: 'contains', value: 'receipt' }], then: [{ do: 'flag' }], ...over });
const is = (field, op, value, m = mail()) => testCondition(m, { field, op, value });

test('sender conditions look at name and address, ignoring case', () => {
  assert.ok(is('from', 'contains', 'trailhead'));
  assert.ok(is('from', 'contains', '@TRAILHEAD.'));
  assert.ok(is('from', 'is', 'news@trailhead.example'));
  assert.ok(is('from', 'is', 'Trailhead Supply'));
  assert.ok(!is('from', 'is', 'trailhead'));
  assert.ok(is('from', 'excludes', 'priya'));
  assert.ok(!is('from', 'excludes', 'supply'));
});

test('recipient conditions cover To and Cc', () => {
  assert.ok(is('to', 'contains', 'robin'));
  assert.ok(is('to', 'is', 'amara@northline.example'));
  assert.ok(!is('to', 'contains', 'trailhead'));
  assert.ok(!is('to', 'excludes', 'amara'), 'excludes means nobody matches');
  assert.ok(is('to', 'excludes', 'leo'));
});

test('subject conditions', () => {
  assert.ok(is('subject', 'contains', 'ORDER'));
  assert.ok(is('subject', 'is', 'receipt for order 88'));
  assert.ok(!is('subject', 'is', 'receipt'));
  assert.ok(is('subject', 'starts', 'receipt for'));
  assert.ok(!is('subject', 'starts', 'order'));
  assert.ok(is('subject', 'excludes', 'invoice'));
});

test('message text is matched without its markup', () => {
  assert.ok(is('body', 'contains', 'thanks & total'));
  assert.ok(!is('body', 'contains', '<b>'));
  assert.ok(is('body', 'excludes', 'refund'));
});

test('attachment and account conditions', () => {
  const file = mail({ attachments: [{ id: 'a', name: 'x.pdf' }] });
  assert.ok(is('attachment', 'present', '', file));
  assert.ok(!is('attachment', 'absent', '', file));
  assert.ok(is('attachment', 'absent', ''));
  assert.ok(is('attachment', 'absent', '', mail({ attachments: undefined })));
  assert.ok(is('account', 'is', 'gmail'));
  assert.ok(!is('account', 'is', 'work'));
});

test('an unfinished condition never matches, whatever the operator', () => {
  for (const f of FIELDS) for (const op of f.ops) {
    if (f.id === 'attachment') continue;
    for (const v of ['', '   ', undefined, null]) assert.equal(is(f.id, op, v), false, `${f.id} ${op} ${JSON.stringify(v)}`);
  }
});

test('all and any, and a rule with no conditions', () => {
  const when = [{ field: 'subject', op: 'contains', value: 'receipt' }, { field: 'from', op: 'contains', value: 'priya' }];
  assert.ok(!ruleMatches(mail(), rule({ when })));
  assert.ok(ruleMatches(mail(), rule({ when, match: 'any' })));
  assert.ok(!ruleMatches(mail(), rule({ when: [] })));
  assert.ok(!ruleMatches(mail(), rule({ when: undefined })));
  assert.ok(!ruleMatches(mail(), rule({ when: [], match: 'any' })));
});

test('every operator a field offers has a label', () => {
  for (const f of FIELDS) for (const op of f.ops) assert.ok(OPS[op], `${f.id} ${op}`);
});

test('every action does what it says', () => {
  const does = { move: { folder: 'f-receipts', account: 'outlook' }, category: { categories: ['c-money', 'c-travel'] }, flag: { flagged: true }, pin: { pinned: true }, read: { unread: false }, archive: { folder: 'archive' }, trash: { folder: 'trash' }, other: { bucket: 'other' } };
  const value = { move: 'f-receipts', category: 'c-travel' };
  for (const a of ACTIONS) assert.deepEqual(applyRules(mail(), [rule({ then: [{ do: a.id, value: value[a.id] }] })], () => 'outlook'), does[a.id], a.id);
});

test('nothing changes when no rule matches, a rule is off, or a value is missing', () => {
  assert.equal(applyRules(mail({ subject: 'Hello' }), [rule()]), null);
  assert.equal(applyRules(mail(), [rule({ on: false })]), null);
  assert.equal(applyRules(mail(), []), null);
  assert.deepEqual(applyRules(mail(), [rule({ then: [{ do: 'move', value: '' }, { do: 'category' }] })]), {});
});

test('moving to a folder without an owner keeps the account', () => {
  assert.deepEqual(applyRules(mail(), [rule({ then: [{ do: 'move', value: 'archive' }] })]), { folder: 'archive' });
});

test('rules run in order, add up, and the last move wins', () => {
  const rules = [
    rule({ then: [{ do: 'category', value: 'c-travel' }, { do: 'archive' }] }),
    rule({ then: [{ do: 'category', value: 'c-family' }, { do: 'category', value: 'c-travel' }, { do: 'trash' }] }),
  ];
  const m = mail(), copy = structuredClone(m);
  assert.deepEqual(applyRules(m, rules), { categories: ['c-money', 'c-travel', 'c-family'], folder: 'trash' });
  assert.deepEqual(m, copy, 'the message itself is left alone');
});

test('stop ends the run, but only when that rule matched', () => {
  const after = rule({ then: [{ do: 'pin' }] });
  assert.deepEqual(applyRules(mail(), [rule({ stop: true }), after]), { flagged: true });
  assert.deepEqual(applyRules(mail(), [rule({ stop: true, on: false }), after]), { pinned: true });
  assert.deepEqual(applyRules(mail(), [rule({ stop: true, when: [{ field: 'subject', op: 'is', value: 'other' }] }), after]), { pinned: true });
});

test('a later rule that archives or deletes keeps the message in its own account', () => {
  const p = applyRules(mail(), [rule({ then: [{ do: 'move', value: 'f-receipts' }] }), rule({ then: [{ do: 'archive' }] })], (id) => (id === 'f-receipts' ? 'outlook' : null));
  assert.equal(p.folder, 'archive');
  assert.equal(p.account ?? 'gmail', 'gmail');
});

test('a body condition looks at the preview while the text has not come', () => {
  assert.ok(is('body', 'contains', 'slates', mail({ html: undefined, preview: 'Roof slates' })));
  assert.ok(!is('body', 'contains', 'slates', mail({ html: undefined })));
});

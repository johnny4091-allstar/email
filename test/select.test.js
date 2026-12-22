import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badge, conversations, customFolders, folderAccount, folderName, hasTabs, inLoc, isSnoozed, knownPeople, listMessages, strays, tabUnread, threadMessages } from '../js/select.js';

const HOUR = 36e5, now = Date.now();
const priya = { name: 'Priya Nair', email: 'priya@northline.example' }, amara = { name: 'Amara Osei', email: 'amara@northline.example' };
const me = { name: 'Robin Hale', email: 'robin@northline.example' };
let seq = 0;
const mail = (over) => ({ id: `m${++seq}`, account: 'work', folder: 'inbox', thread: `t${seq}`, from: priya, to: [me], cc: [], bcc: [], subject: `Subject ${seq}`, html: '<p>Hi</p>', date: now - seq * HOUR, unread: false, flagged: false, pinned: false, categories: [], bucket: 'focused', tab: 'primary', attachments: [], ...over });
const world = (messages, settings) => ({
  accounts: [
    { id: 'work', name: 'Robin Hale', email: me.email, provider: 'microsoft365', folders: [{ id: 'f-fjord', name: 'Fjord cabin' }] },
    { id: 'gmail', name: 'Robin Hale', email: 'robin@gmail.example', provider: 'gmail', folders: [{ id: 'f-trips', name: 'Trips' }] },
    { id: 'icloud', name: 'Robin Hale', email: 'robin@icloud.example', provider: 'icloud' },
  ],
  categories: [{ id: 'c-client', name: 'Client' }], contacts: [], messages,
  settings: { conversations: true, inboxStyle: 'plain', ...settings },
});
const screen = (over) => ({ loc: { account: 'all', folder: 'inbox' }, tab: 'focused', filter: 'all', sort: 'date', sortDir: -1, query: '', ...over });
const ids = (rows) => rows.map((r) => r.id);

test('inLoc: folder and account', () => {
  const m = mail({ folder: 'inbox', account: 'work' });
  assert.ok(inLoc(m, { account: 'all', folder: 'inbox' }));
  assert.ok(inLoc(m, { account: 'work', folder: 'inbox' }));
  assert.ok(!inLoc(m, { account: 'gmail', folder: 'inbox' }));
  assert.ok(!inLoc(m, { account: 'all', folder: 'archive' }));
  assert.ok(inLoc(mail({ folder: 'f-fjord' }), { account: 'work', folder: 'f-fjord' }));
});

test('inLoc: Flagged and categories gather from everywhere except Deleted and Junk', () => {
  for (const loc of [{ account: 'all', folder: 'flagged' }, { account: 'all', category: 'c-client' }]) {
    const has = (folder) => inLoc(mail({ folder, flagged: true, categories: ['c-client'] }), loc);
    assert.ok(has('inbox') && has('archive') && has('sent') && has('f-fjord'));
    assert.ok(!has('trash') && !has('junk') && !has('outbox'));
    assert.ok(!inLoc(mail(), loc));
  }
});

test('snoozed mail leaves its folder until it is due', () => {
  const later = mail({ snoozedUntil: now + HOUR }), due = mail({ snoozedUntil: now - HOUR });
  assert.ok(isSnoozed(later) && !isSnoozed(due) && !isSnoozed(mail({ snoozedUntil: null })));
  assert.ok(!inLoc(later, { account: 'all', folder: 'inbox' }));
  assert.ok(inLoc(later, { account: 'all', folder: 'snoozed' }));
  assert.ok(inLoc(due, { account: 'all', folder: 'inbox' }));
  assert.ok(!inLoc(due, { account: 'all', folder: 'snoozed' }));
  assert.ok(inLoc(later, { account: 'all', folder: 'inbox' }, now + 2 * HOUR), 'the clock can be given');
});

test('snoozed mail that was deleted shows in Deleted only', () => {
  const m = mail({ folder: 'trash', snoozedUntil: now + HOUR });
  assert.ok(inLoc(m, { account: 'all', folder: 'trash' }));
  assert.ok(!inLoc(m, { account: 'all', folder: 'snoozed' }));
});

test('conversations group by thread and sum up their messages', () => {
  const s = world([
    mail({ id: 'a1', thread: 'a', date: now - 5 * HOUR, subject: 'Windows', from: amara, categories: ['c-client'], attachments: [{ name: 'x.pdf', size: 100 }] }),
    mail({ id: 'b1', thread: 'b', date: now - 3 * HOUR }),
    mail({ id: 'a2', thread: 'a', date: now - 1 * HOUR, subject: 'Re: Windows', unread: true, flagged: true, attachments: [{ name: 'y.pdf', size: 50 }] }),
    mail({ id: 'a3', thread: 'a', date: now - 2 * HOUR, folder: 'sent', from: me }),
    mail({ id: 'a4', thread: 'a', date: now - 1 * HOUR, folder: 'trash' }),
  ]);
  const rows = conversations(s, screen()), [a] = rows;
  assert.deepEqual(ids(rows), ['a', 'b']);
  assert.deepEqual(a.messages.map((m) => m.id), ['a1', 'a2'], 'only this folder, oldest first');
  assert.equal(a.latest.id, 'a2');
  assert.equal(a.subject, 'Re: Windows');
  assert.equal(a.count, 3, 'the sent reply counts, the deleted one does not');
  assert.ok(a.unread && a.flagged && !a.pinned);
  assert.deepEqual(a.categories, ['c-client']);
  assert.equal(a.attachments.length, 2);
  assert.ok(a.size >= 150);
});

test('with conversations off every message is a row', () => {
  const s = world([mail({ id: 'a1', thread: 'a' }), mail({ id: 'a2', thread: 'a', date: now })], { conversations: false });
  const rows = conversations(s, screen());
  assert.deepEqual(ids(rows), ['a2', 'a1']);
  assert.deepEqual(rows.map((r) => [r.thread, r.count]), [['a', 1], ['a', 1]]);
});

test('pinned conversations stay on top in every order', () => {
  const s = world([
    mail({ thread: 'new', date: now, subject: 'Beta', from: amara, html: 'x'.repeat(300) }),
    mail({ thread: 'pin', date: now - 90 * HOUR, subject: 'Re: middle', pinned: true, from: { name: 'Mo', email: 'mo@x.example' } }),
    mail({ thread: 'old', date: now - 9 * HOUR, subject: 'Fwd: alpha', from: priya, html: 'x' }),
  ]);
  const order = (sort, sortDir) => ids(conversations(s, screen({ sort, sortDir })));
  assert.deepEqual(order('date', -1), ['pin', 'new', 'old']);
  assert.deepEqual(order('date', 1), ['pin', 'old', 'new']);
  assert.deepEqual(order('from', 1), ['pin', 'new', 'old']);
  assert.deepEqual(order('from', -1), ['pin', 'old', 'new']);
  assert.deepEqual(order('subject', 1), ['pin', 'old', 'new'], 'Fwd: does not count');
  assert.deepEqual(order('size', -1), ['pin', 'new', 'old']);
});

test('equal sort keys fall back to newest first, whichever way the list runs', () => {
  const s = world([mail({ thread: 'old', date: now - HOUR, subject: 'Same' }), mail({ thread: 'new', date: now, subject: 'same' })]);
  for (const sortDir of [1, -1]) assert.deepEqual(ids(conversations(s, screen({ sort: 'subject', sortDir }))), ['new', 'old']);
});

test('filters', () => {
  const s = world([mail({ thread: 'u', unread: true }), mail({ thread: 'f', flagged: true }), mail({ thread: 'a', attachments: [{ name: 'x', size: 1 }] }), mail({ thread: 'm', mention: true })]);
  const show = (filter) => ids(conversations(s, screen({ filter })));
  assert.deepEqual([show('unread'), show('flagged'), show('attachments'), show('mentions'), show('all').length], [['u'], ['f'], ['a'], ['m'], 4]);
});

test('Focused and Other, or tabs, split the inbox only', () => {
  const list = [mail({ thread: 'f' }), mail({ thread: 'o', bucket: 'other', tab: 'promotions', unread: true }), mail({ thread: 'x', bucket: undefined, tab: undefined, unread: true })];
  const show = (style, tab, over) => ids(conversations(world(list, { inboxStyle: style }), screen({ tab, ...over })));
  assert.deepEqual(show('focused', 'focused'), ['f', 'x']);
  assert.deepEqual(show('focused', 'other'), ['o']);
  assert.deepEqual(show('tabs', 'primary'), ['f', 'x']);
  assert.deepEqual(show('tabs', 'promotions'), ['o']);
  assert.deepEqual(show('tabs', 'focused'), ['f', 'x'], 'a tab from the other style falls back to the first');
  assert.equal(show('plain', 'other').length, 3);
  const s = world(list, { inboxStyle: 'focused' });
  assert.ok(hasTabs(s, screen()) && !hasTabs(s, screen({ query: 'x' })) && !hasTabs(s, screen({ loc: { account: 'all', folder: 'archive' } })));
  assert.equal(tabUnread(s, screen(), 'other'), 1);
  const known = { ...s, counts: Object.fromEntries(s.accounts.map((a, i) => [a.id, i ? {} : { inbox: { unread: 40, total: 900, parts: { focused: 10, other: 30 } } }])) };
  assert.equal(tabUnread(known, screen(), 'other'), 30 + s.messages.filter((m) => m.unread && m.folder === 'inbox' && m.bucket === 'other' && m.account !== s.accounts[0].id).length, 'apps: unread mail that is not loaded counts too');
  assert.equal(tabUnread(s, screen(), 'focused'), 1);
});

test('badges count unread, or everything that waits', () => {
  const s = world([
    mail({ unread: true }), mail({ unread: true, account: 'gmail' }), mail(), mail({ unread: true, snoozedUntil: now + HOUR }),
    mail({ folder: 'drafts' }), mail({ folder: 'scheduled' }), mail({ folder: 'scheduled' }), mail({ folder: 'junk', unread: true }),
    mail({ folder: 'trash', unread: true }), mail({ folder: 'archive', unread: true }), mail({ folder: 'f-fjord', unread: true, categories: ['c-client'] }),
  ]);
  const n = (folder, account = 'all') => badge(s, { account, folder });
  assert.equal(n('inbox'), 2, 'snoozed mail is not counted in the inbox');
  assert.equal(n('inbox', 'gmail'), 1);
  assert.deepEqual([n('drafts'), n('scheduled'), n('snoozed'), n('junk'), n('f-fjord')], [1, 2, 1, 1, 1]);
  assert.deepEqual([n('trash'), n('archive'), n('sent'), n('flagged')], [0, 0, 0, 0]);
  assert.equal(badge(s, { account: 'all', category: 'c-client' }), 1);
});

test('search covers every folder but Deleted and Junk, within the chosen account', () => {
  const s = world([
    mail({ id: 'in', subject: 'Cabin' }), mail({ id: 'arch', subject: 'Cabin', folder: 'archive', account: 'gmail' }), mail({ id: 'sent', subject: 'Cabin', folder: 'sent' }),
    mail({ id: 'gone', subject: 'Cabin', folder: 'trash' }), mail({ id: 'spam', subject: 'Cabin', folder: 'junk' }), mail({ id: 'other', subject: 'Lunch' }),
  ], { inboxStyle: 'focused' });
  const hits = (query, account = 'all') => listMessages(s, screen({ query, loc: { account, folder: 'inbox' } })).map((m) => m.id);
  assert.deepEqual(hits('cabin'), ['in', 'arch', 'sent']);
  assert.deepEqual(hits('cabin', 'gmail'), ['arch']);
  assert.deepEqual(hits('cabin in:deleted'), ['gone'], 'Deleted goes by the name people see');
  assert.deepEqual(hits('cabin in:junk'), ['spam']);
  assert.deepEqual(hits('cabin in:anywhere').length, 5);
  assert.deepEqual(hits('in:"fjord cabin"'), []);
});

test('leaving one folder out of a search does not bring Junk back in', () => {
  const s = world([mail({ id: 'in', subject: 'Cabin' }), mail({ id: 'sent', subject: 'Cabin', folder: 'sent' }), mail({ id: 'spam', subject: 'Cabin', folder: 'junk' })]);
  assert.deepEqual(listMessages(s, screen({ query: 'cabin -in:sent' })).map((m) => m.id), ['in']);
});

test('in: understands the Flagged and Snoozed folders shown in the side pane', () => {
  const s = world([mail({ id: 'z', snoozedUntil: now + HOUR }), mail({ id: 'f', flagged: true })]);
  assert.deepEqual(listMessages(s, screen({ query: 'in:snoozed' })).map((m) => m.id), ['z']);
  assert.deepEqual(listMessages(s, screen({ query: 'in:flagged' })).map((m) => m.id), ['f']);
});

test('threadMessages hides deleted messages unless they are being viewed', () => {
  const s = world([mail({ id: 'b', thread: 't', date: 2 }), mail({ id: 'a', thread: 't', date: 1, folder: 'sent' }), mail({ id: 'c', thread: 't', date: 3, folder: 'trash' }), mail({ id: 'only', thread: 'u', folder: 'trash' })]);
  const t = (thread, folder) => threadMessages(s, thread, { account: 'all', folder }).map((m) => m.id);
  assert.deepEqual(t('t', 'inbox'), ['a', 'b']);
  assert.deepEqual(t('t', 'trash'), ['a', 'b', 'c']);
  assert.deepEqual(t('u', 'inbox'), ['only'], 'a conversation is never empty');
  assert.deepEqual(s.messages.map((m) => m.id), ['b', 'a', 'c', 'only'], 'the store keeps its order');
});

test('folders know their names and owners', () => {
  const s = world([]);
  assert.equal(folderName(s, 'trash'), 'Deleted');
  assert.equal(folderName(s, 'f-trips'), 'Trips');
  assert.equal(folderAccount(s, 'f-trips'), 'gmail');
  assert.equal(folderAccount(s, 'inbox'), null);
  assert.deepEqual(customFolders(s, 'work').map((f) => [f.id, f.account]), [['f-fjord', 'work']]);
  assert.equal(customFolders(s, 'all').length, 2);
  assert.deepEqual(customFolders(s, 'icloud'), [], 'an account without folders is fine');
});

test('known people: contacts first, no duplicates, not yourself, no robots', () => {
  const s = { ...world([mail({ from: { name: 'Priya N', email: 'Priya@northline.example' }, cc: [amara] }), mail({ from: { name: 'Bank', email: 'no-reply@bank.example' } })]), contacts: [{ id: 'p1', name: 'Priya Nair', email: priya.email }, { id: 'p2', name: 'No address' }] };
  assert.deepEqual(knownPeople(s), [{ name: 'Priya Nair', email: priya.email, contact: 'p1' }, { name: 'Amara Osei', email: amara.email }]);
});

test('text that has not come yet: rows are drawn from the preview and the size', () => {
  const state = world([mail({ html: undefined, preview: 'About timber', size: 5000 })]);
  const [row] = conversations(state, screen());
  assert.equal(row.size, 5000);
  assert.equal(conversations(state, screen({ query: 'timber' })).length, 1);
});

test('rows are remembered until something they are made from changes', () => {
  const state = world([mail(), mail()]), ui = screen(), first = conversations(state, ui);
  assert.equal(conversations(state, ui), first);
  assert.notEqual(conversations(state, screen({ sort: 'from', sortDir: 1 })), first);
  state.messages = [...state.messages, mail()];
  assert.equal(conversations(state, ui).length, 3);
});

test('strays: mail in a folder that its account does not have', () => {
  const state = world([mail({ folder: 'f-fjord' }), mail({ folder: 'f-fjord', account: 'gmail' }), mail({ folder: 'f-gone' }), mail()]);
  assert.deepEqual(strays(state).map((m) => m.folder), ['f-fjord', 'f-gone']);
});

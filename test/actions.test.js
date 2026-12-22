import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const disk = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k) => disk.get(k) ?? null, setItem: (k, v) => disk.set(k, String(v)), removeItem: (k) => disk.delete(k) } });
globalThis.requestAnimationFrame ??= () => 0;
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {} });
const later = globalThis.setTimeout; // notices close by themselves later on, which must not keep the tests waiting
globalThis.setTimeout = (...a) => { const t = later(...a); t.unref?.(); return t; };
const s = await import('../js/store.js'), act = await import('../js/actions.js'), sel = await import('../js/select.js');

const HOUR = 36e5, now = Date.now();
const P = { me: { name: 'Robin Hale', email: 'robin@northline.example' }, home: { name: 'Robin Hale', email: 'robin@home.example' }, priya: { name: 'Priya Nair', email: 'priya@northline.example' }, leo: { name: 'Leo Fontaine', email: 'leo@fontaine.example' } };
const mail = (id, over) => ({ id, account: 'work', folder: 'inbox', thread: `t-${id}`, from: P.priya, to: [P.me], cc: [], bcc: [], subject: `Subject ${id}`, html: '<p>Hi</p>', date: now - HOUR, unread: false, flagged: false, pinned: false, categories: [], bucket: 'focused', tab: 'primary', attachments: [], importance: 'normal', snoozedUntil: null, sendAt: null, ...over });
const world = (messages) => () => ({
  accounts: [{ id: 'work', label: 'Work', name: P.me.name, email: P.me.email, provider: 'imap', signature: '<p>Robin</p>', folders: [{ id: 'f-a', name: 'Alpha' }] }, { id: 'home', label: 'Home', name: P.me.name, email: P.home.email, provider: 'imap', signature: '', folders: [] }],
  messages, categories: [{ id: 'c-1', name: 'Client', color: '#2a7f62' }], contacts: [], events: [], calendars: [], tasks: [], taskLists: [], templates: [], blocked: [],
  rules: [{ id: 'r-1', name: 'Alpha mail', on: true, match: 'all', when: [{ field: 'subject', op: 'contains', value: 'alpha' }], then: [{ do: 'move', value: 'f-a' }], stop: false }],
  settings: { conversations: true, inboxStyle: 'focused', defaultAccount: 'work', undoSend: 10, readingPane: 'right', notifications: true },
});
const toasts = [];
const load = (...messages) => { s.reset(world(messages)); toasts.length = 0; s.setUI({ loc: { account: 'all', folder: 'inbox' }, tab: 'focused', filter: 'all', query: '', thread: null, picked: [], composers: [], view: 'mail' }); };
const get = (id) => s.byId('messages', id), folder = (id) => get(id)?.folder;
beforeEach(() => { disk.clear(); s.setToaster((label, opts) => { toasts.push({ label, ...opts }); return () => {}; }); });

test('mail that is not sent yet is neither moved nor snoozed', () => {
  load(mail('s', { folder: 'scheduled', sendAt: now + HOUR, from: P.me }), mail('d', { folder: 'drafts', from: P.me }), mail('a'));
  act.goTo({ account: 'all', folder: 'scheduled' });
  assert.deepEqual(act.fileable(['t-s']), []);
  act.archive(['t-s']); act.move(['t-s'], 'f-a'); act.snooze(['t-s'], now + HOUR);
  assert.equal(folder('s'), 'scheduled');
  assert.equal(get('s').snoozedUntil, null);
});

test('snoozed mail waits in the inbox, and deleted mail cannot be snoozed', () => {
  load(mail('a', { folder: 'archive' }), mail('x', { folder: 'trash' }), mail('j', { folder: 'junk' }));
  act.goTo({ account: 'all', folder: 'archive' });
  act.snooze(['t-a'], now + HOUR);
  assert.equal(folder('a'), 'inbox');
  assert.ok(sel.isSnoozed(get('a')));
  for (const [id, f] of [['x', 'trash'], ['j', 'junk']]) { act.goTo({ account: 'all', folder: f }); assert.deepEqual(act.snoozable([`t-${id}`]), []); act.snooze([`t-${id}`], now + HOUR); assert.equal(get(id).snoozedUntil, null); }
});

test('flags and pins go off when any of the rows has one', () => {
  load(mail('a', { flagged: true, pinned: true }), mail('b'));
  act.toggleFlag(['t-a', 't-b']); assert.deepEqual(['a', 'b'].map((x) => get(x).flagged), [false, false]);
  act.toggleFlag(['t-a', 't-b']); assert.deepEqual(['a', 'b'].map((x) => get(x).flagged), [true, true]);
  act.togglePin(['t-a', 't-b']); assert.deepEqual(['a', 'b'].map((x) => get(x).pinned), [false, false]);
});

test('blocking the sender of one message leaves the others alone', () => {
  load(mail('1', { thread: 't', from: P.leo }), mail('2', { thread: 't' }));
  act.junk(['t'], { block: true, sender: P.priya });
  assert.deepEqual(s.state.blocked.map((b) => b.id), [P.priya.email]);
  assert.equal(folder('1'), 'inbox'); assert.equal(folder('2'), 'junk');
  s.undo(); assert.deepEqual([s.state.blocked.length, folder('2')], [0, 'inbox']);
});

test('a new folder and the mail moved into it are one step', () => {
  load(mail('a'));
  act.addFolder('work', 'Beta', undefined, ['t-a']);
  const made = s.state.accounts[0].folders.at(-1);
  assert.deepEqual([made.name, folder('a')], ['Beta', made.id]);
  s.undo(); assert.deepEqual([s.state.accounts[0].folders.length, folder('a')], [1, 'inbox']);
});

test('taking back a folder brings its mail to the inbox, also when the mail came later', () => {
  load(mail('a'));
  act.addFolder('work', 'Beta'); const id = s.state.accounts[0].folders.at(-1).id;
  act.move(['t-a'], id); assert.equal(folder('a'), id);
  toasts.find((t) => /created/.test(t.label)).onAction();
  assert.equal(folder('a'), 'inbox');
});

test('arriving mail: rules never file it in a folder that is gone', () => {
  load();
  act.receive({ account: 'work', from: P.leo, to: [P.me], subject: 'alpha one', html: '' });
  assert.equal(s.state.messages.at(-1).folder, 'f-a');
  s.transact(null, (t) => t.set('accounts', 'work', { folders: [] }));
  act.receive({ account: 'work', from: P.leo, to: [P.me], subject: 'alpha two', html: '' });
  assert.equal(s.state.messages.at(-1).folder, 'inbox');
  assert.ok(s.state.messages.at(-1).thread, 'every message belongs to a conversation');
});

test('arriving mail: blocked senders and "Always move to Other" hold, whatever the letter case', () => {
  load(mail('a'));
  act.moveBucket(['t-a'], 'other', true); assert.equal(get('a').bucket, 'other');
  act.receive({ account: 'work', from: { ...P.priya, email: 'Priya@Northline.example' }, to: [P.me], subject: 'Later', html: '' });
  assert.equal(s.state.messages.at(-1).bucket, 'other');
  s.transact(null, (t) => t.add('blocked', { id: P.leo.email }));
  act.receive({ account: 'work', from: { ...P.leo, email: 'LEO@fontaine.example' }, to: [P.me], subject: 'x', html: '' });
  assert.equal(s.state.messages.at(-1).folder, 'junk');
});

test('a reply goes to your other address, and never back to the account that writes it', () => {
  load();
  const m = mail('a', { from: P.home, to: [P.me], cc: [P.leo] });
  assert.deepEqual(act.replyPeople(m, 'reply'), { to: [P.home], cc: [] });
  assert.deepEqual(act.replyPeople(m, 'replyAll'), { to: [P.home], cc: [P.leo] });
  assert.deepEqual(act.replyPeople(mail('b', { from: P.me, to: [P.leo] }), 'reply').to, [P.leo], 'your own message is continued to the same people');
});

test('Reply all keeps what was written in Reply, and people the writer added', () => {
  load(mail('a', { cc: [P.leo] })); const m = get('a'), extra = { name: 'Ana', email: 'ana@x.example' };
  const id = act.reply(m), c = () => s.ui.composers.find((x) => x.id === id);
  act.patchComposer(id, { draft: { ...c().draft, html: `<p>Yes</p>${c().draft.html}`, cc: [extra] } });
  assert.equal(act.reply(m, true), id);
  assert.match(c().draft.html, /^<p>Yes<\/p>/);
  assert.deepEqual([c().draft.kind, c().draft.to, c().draft.cc], ['replyAll', [P.priya], [P.leo, extra]]);
  act.forward(m);
  assert.equal(s.ui.composers.length, 1);
  assert.ok(s.state.messages.some((x) => x.folder === 'drafts' && x.html.startsWith('<p>Yes</p>')), 'the reply is in Drafts');
});

test('an untouched reply leaves no draft', () => {
  load(mail('a')); act.closeCompose(act.reply(get('a')));
  assert.equal(s.state.messages.length, 1);
});

test('the draft of an inline reply opens as a window', () => {
  load(mail('a')); const id = act.reply(get('a')), c = () => s.ui.composers.find((x) => x.id === id);
  act.saveDraft(id, { ...c().draft, html: '<p>Half</p>' });
  act.editDraft(get(c().draft.id));
  assert.equal(c().mode, 'open'); assert.equal(s.ui.composers.length, 1);
});

test('a quote can be made before the text of the message has come', () => {
  assert.match(act.quoteHtml(mail('a', { html: undefined, preview: 'First <words>', to: undefined })), /First &lt;words&gt;/);
  assert.match(act.quoteHtml(mail('a', { html: undefined, to: undefined }), true), /Forwarded message/);
  assert.equal(act.textHtml('a <b>\n\nc'), '<p>a &lt;b&gt;</p><p><br></p><p>c</p>');
});

test('the message you opened stays in a filtered list until you move on', () => {
  load(mail('a', { unread: true }), mail('b', { unread: true, date: now - 2 * HOUR }));
  s.setUI({ filter: 'unread' }); const rows = () => sel.conversations(s.state, s.ui).map((r) => r.id);
  act.openThread('t-a'); assert.equal(get('a').unread, false); assert.deepEqual(rows(), ['t-a', 't-b']);
  act.openThread('t-b'); assert.deepEqual(rows(), ['t-b']);
  act.archive(['t-b']); assert.deepEqual(rows(), [], 'moved mail leaves at once');
});

test('ending a search returns to where it started', () => {
  load(mail('a')); s.setUI({ query: 'subject', before: { account: 'all', folder: 'inbox' }, loc: { account: 'home', folder: 'inbox' } });
  act.endSearch(); assert.deepEqual([s.ui.query, s.ui.loc, s.ui.before], ['', { account: 'all', folder: 'inbox' }, null]);
});

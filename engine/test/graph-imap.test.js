// Mail that moves between a Microsoft account and an IMAP account: both sides of the engine have to work together.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { FakeGraph, app } from './fake-graph.js';
import { PASS, letter, newUser, skip, startServer, stopServer, store } from './sync-kit.js';

const open = [];
let server;
before(async () => { if (!skip) server = await startServer('graph'); });
after(async () => { for (const f of open.reverse()) await f().catch(() => {}); if (!skip) await stopServer(); });

test('messages move between Microsoft and IMAP in both directions, once and whole', { skip }, async () => {
  const box = await new FakeGraph().start(), user = newUser(); open.push(() => box.stop());
  store(user, 'INBOX', [{ raw: letter({ subject: 'From IMAP', body: 'Text from the other side' }), flags: 'S' }]);
  box.add('inbox', { subject: 'From Microsoft', text: 'Hällo', read: true, flag: true, files: [{ id: 'f', name: 'a.txt', contentType: 'text/plain', contentBytes: 'aGVsbG8=' }] });
  const x = await app({ ann: box }); open.push(() => x.stop());
  const { token, login } = x.ctx.parts.accounts; assert.ok(token && login);
  x.ctx.parts.accounts.login = async () => ({ user, pass: PASS });
  await x.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'imap', email: user, name: 'I', folders: [], private: { user, imap: { host: '127.0.0.1', port: server.port, secure: false }, sync: { days: 90 } } } }], { from: 'server' });
  const both = async () => { for (const id of ['ann', 'imap']) await x.pass(id); };
  await both();
  const m = await x.find('From Microsoft'), i = await x.find('From IMAP', 'imap');
  await x.call('body', { id: i.id }); // the entry now knows the part numbers of the IMAP server
  await x.commit({ id: m.id, patch: { account: 'imap', folder: 'inbox', pinned: true } }, { id: i.id, patch: { account: 'ann', folder: 'archive' } });
  await both(); await both();
  assert.deepEqual([box.in('inbox').length, box.in('archive').map((v) => [v.subject, v.read, v.draft])], [0, [['From IMAP', true, false]]]);
  assert.deepEqual([(await x.all(null, 'imap')).map((v) => [v.id, v.subject, v.folder, v.flagged, v.pinned, v.unread]), (await x.all()).map((v) => [v.id, v.folder])], [[[m.id, 'From Microsoft', 'inbox', true, true, false]], [[i.id, 'archive']]]);
  const text = await x.call('body', { id: i.id }); assert.match(text.text || text.html, /other side/);
  const file = await x.call('fileData', { message: m.id, attachment: (await x.find('From Microsoft', 'imap')).attachments[0].id }); assert.match(JSON.stringify(file), /aGVsbG8=|hello/);
  const { twice, orphans, dirty } = await x.check();
  assert.deepEqual([twice, orphans, dirty, x.logs.filter((l) => l.startsWith('error')), x.toasts()], [0, 0, 0, [], []]);
  await x.commit({ id: m.id, patch: { account: 'ann', folder: 'inbox' } }); // and back again
  await both(); await both();
  assert.deepEqual([box.in('inbox').map((v) => [v.subject, v.flag, v.files.length]), (await x.all(null, 'imap')).length, (await x.all('inbox')).map((v) => v.id)], [[['From Microsoft', 'flagged', 1]], 0, [m.id]]);
});

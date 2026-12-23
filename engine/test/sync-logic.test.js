// The rules of the sync that need no mail server: folders, names, conversations, search, and who is allowed to be talked to.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFile, readdir } from 'node:fs/promises';
import { arrange, cleanName } from '../src/sync/folders.js';
import { follow, gmailFolder } from '../src/sync/pull.js';
import { toSearch } from '../src/sync/read.js';
import { connect, explain, pauseAfter, sure } from '../src/sync/line.js';
import { pack } from '../src/sync/wire.js';
import { findPart, headersOf, idsIn } from '../src/sync/shape.js';
import { createSync } from '../src/sync/index.js';
import { specialUse } from '../../node_modules/imapflow/dist/esm/special-use.js';

/** A LIST answer as the library hands it over. */
const listed = (paths, delimiter = '/') => paths.map((p) => {
  const [path, special, ...flags] = [].concat(p), cut = delimiter ? path.lastIndexOf(delimiter) : -1, f = { path, name: path.slice(cut + 1), parentPath: cut > 0 ? path.slice(0, cut) : '', delimiter, flags: new Set(flags) };
  if (special) { f.specialUse = special; f.specialUseSource = 'extension'; f.flags.add(special); } else { const g = specialUse(false, { ...f, parent: f.parentPath ? f.parentPath.split(delimiter) : [] }); if (g?.flag) { f.specialUse = g.flag; f.specialUseSource = g.source || 'name'; } }
  return f;
});
const roles = (...args) => Object.fromEntries(arrange(...args).filter((f) => f.role).map((f) => [f.role, f.path]));

test('the standard folders are found by what the server says, then by their names in many languages', () => {
  assert.deepEqual(roles(listed(['INBOX', ['Verschickt', '\\Sent'], 'Sent', ['Müll', '\\Trash'], ['Spam', '\\Junk'], ['Ablage', '\\Archive'], ['Entwürfe', '\\Drafts']])), { inbox: 'INBOX', sent: 'Verschickt', trash: 'Müll', junk: 'Spam', archive: 'Ablage', drafts: 'Entwürfe' });
  for (const [sent, trash, drafts] of [['Sent Items', 'Deleted Items', 'Drafts'], ['Gesendet', 'Papierkorb', 'Entwürfe'], ['Envoyés', 'Corbeille', 'Brouillons'], ['Enviados', 'Papelera', 'Borradores'], ['Posta inviata', 'Cestino', 'Bozze']]) {
    const r = roles(listed(['INBOX', sent, trash, drafts, 'Projects']));
    assert.deepEqual([r.sent, r.trash, r.drafts], [sent, trash, drafts]);
  }
});

test('a folder of the person that only sounds like a standard one stays theirs', () => {
  const list = arrange(listed(['INBOX', 'Projects', 'Projects/Archive', 'Projects/Sent Mail', 'Projects/Trash', 'Sent']));
  assert.deepEqual(list.filter((f) => !f.role).map((f) => f.path), ['Projects', 'Projects/Archive', 'Projects/Sent Mail', 'Projects/Trash']);
  assert.equal(arrange(listed(['INBOX', ['A', '\\Sent'], ['B', '\\Sent']])).filter((f) => f.role === 'sent').length, 1, 'a role is given once');
});

test('separators, namespaces, containers, any depth', () => {
  const dots = arrange(listed(['INBOX', 'INBOX.Sent', 'INBOX.Work', 'INBOX.Work.A.B'], '.'), { prefix: 'INBOX.' });
  assert.deepEqual(dots.map((f) => [f.path, f.role, !!f.noselect]), [['INBOX', 'inbox', false], ['INBOX.Sent', 'sent', false], ['INBOX.Work', null, false], ['INBOX.Work.A', null, true], ['INBOX.Work.A.B', null, false]]);
  const box = arrange(listed(['INBOX', ['Empty', null, '\\Noselect'], ['Home', null, '\\Noselect'], 'Home/Bills']));
  assert.deepEqual(box.map((f) => f.path), ['INBOX', 'Home', 'Home/Bills'], 'a container without anything inside is not shown');
  assert.equal(arrange(listed(['INBOX', 'plain'], '')).length, 2, 'a server without folders inside folders');
  const odd = ['INBOX', 'Loop'].map((path) => ({ path, name: path, parentPath: path === 'Loop' ? 'Loop' : '', delimiter: '/', flags: new Set() })); assert.equal(arrange(odd).length, 2, 'a senseless answer does not stop the app');
  const deep = Array.from({ length: 60 }, (_, i) => Array.from({ length: i + 1 }, (_, k) => `d${k}`).join('/'));
  assert.equal(arrange(listed(['INBOX', ...deep])).length, 61);
});

test('names for new folders cannot reach another folder or carry anything odd', () => {
  assert.equal(cleanName('a/b', '/'), 'a-b'); assert.equal(cleanName('a.b', '.'), 'a-b'); assert.equal(cleanName('a-b', '-'), 'a_b');
  assert.equal(cleanName('x\r\nA1 DELETE INBOX', '/'), 'xA1 DELETE INBOX'); assert.equal(cleanName('  ', '/'), 'New folder'); assert.equal(cleanName('inbox', '/'), 'inbox 2');
  assert.equal(cleanName('fdp\u202egnp', '/'), 'fdpgnp'); assert.equal([...cleanName('ü'.repeat(500), '/')].length, 120);
});

test('Gmail: where a message with many labels is shown', () => {
  const names = new Map([['Work', 'f-w'], ['Home', 'f-h']]);
  assert.equal(gmailFolder(['\\Inbox', 'Work'], names), 'inbox'); assert.equal(gmailFolder(['\\Important'], names), 'archive'); assert.equal(gmailFolder(['\\Sent'], names), 'sent');
  assert.equal(gmailFolder(['Work', 'Home'], names, 'f-h', ['Work', 'Home']), 'f-h', 'it stays where the person saw it');
  assert.equal(gmailFolder(['Work'], names, 'archive', ['Work']), 'archive', 'archived with its label'); assert.equal(gmailFolder(['Work', 'Home'], names, 'archive', ['Work']), 'f-w', 'a new label counts');
});

test('a wish that is not carried out yet wins over what the server says; everything else follows the server', () => {
  const srv = { unread: true, flagged: false, folder: 'inbox' };
  assert.deepEqual(follow({ unread: false, flagged: false, folder: 'inbox' }, srv, { unread: true, flagged: true, folder: 'f-1' }), { flagged: true, folder: 'f-1' });
  assert.deepEqual(follow({ unread: true, flagged: false, folder: 'trash' }, srv, { unread: false, flagged: false, folder: 'archive' }), { unread: false });
});

test('a search never carries a second command, and asks for too much rather than too little', () => {
  const s = JSON.stringify(toSearch([[{ key: 'subject', value: 'a"\r\nA9 DELETE INBOX' }]])); assert.ok(!/\\r|\\n/.test(s));
  assert.deepEqual(toSearch([[{ key: 'from', value: 'ann' }], [{ key: null, value: 'plan' }], [{ key: 'colour', value: 'red' }]]), { from: 'ann', text: 'plan' }, 'what the server does not know is left to the device');
  assert.deepEqual(toSearch([[{ key: 'from', value: 'a' }, { key: 'from', value: 'b' }]]), { or: [{ from: 'a' }, { from: 'b' }] });
  assert.deepEqual(toSearch([[{ key: 'subject', value: 'x', neg: true }]]), { not: { subject: 'x' } });
  assert.equal(toSearch([[{ key: 'is', value: 'constructor' }]]), null); assert.equal(toSearch([[{ key: 'constructor', value: 'x' }]]), null); assert.equal(toSearch([]), null);
});

test('small things: UID sets, headers, parts', () => {
  assert.equal(pack([5, 1, 2, 3, 3, 9]), '1:3,5,9'); assert.equal(pack([]), '');
  assert.deepEqual(idsIn('<a@x> junk <b@x>\r\n <a@x>'), ['a@x', 'b@x']);
  assert.deepEqual(headersOf(new TextEncoder().encode('References: <a@x>\r\n <b@x>\r\nX: 1\r\n\r\nReferences: <no@x>')).get('references').length, 1);
  const alone = { part: '1', type: 'text/plain' }; assert.equal(findPart(alone, '1'), alone); assert.ok(!findPart(alone, '2'));
  for (let i = 1; i < 30; i++) assert.ok(pauseAfter(i) >= 1500 && pauseAfter(i) <= 750000);
});

test('what goes wrong is told in plain words, without anything the server or the person said', async () => {
  const secret = 'hunter2', chat = `NO [AUTHENTICATIONFAILED] user ann password ${secret}`;
  for (const e of [{ authenticationFailed: true, response: chat }, { code: 'CERT_HAS_EXPIRED', message: chat }, { tlsFailed: true, message: chat }, { code: 'ECONNRESET', message: chat }, { code: 'ETIMEDOUT', message: chat }, new Error(chat)]) {
    const m = explain(e, 'mail.example.test'); assert.ok(!m.message.includes(secret) && !/AUTHENTICATIONFAILED/.test(m.message)); assert.ok(m.message.length > 30);
  }
  assert.equal(explain({ authenticationFailed: true, response: chat }).code, 'signin');
  assert.equal(explain({ authenticationFailed: true, response: 'NO [LIMIT] Too many simultaneous connections' }).code, 'busy', 'a full server is not a wrong password');
  await assert.rejects(sure({ context: {}, usable: false }, async () => false), { code: 'NoConnection' }); await assert.rejects(sure({ context: {}, usable: true }, async () => false), { name: 'Refused' });
});

/** Everything connect() needs, with a password that must never be seen where it does not belong. */
const PASS = 'open-sesame-42';
const ctxFor = (imap, seen = {}) => ({ host: { version: '1', platform: 'test' }, store: { account: async () => ({ id: 'a', private: { imap } }) }, parts: { accounts: { login: async () => { seen.login = (seen.login || 0) + 1; return { user: 'ann', pass: PASS }; }, rejected: async () => { seen.rejected = (seen.rejected || 0) + 1; return seen.again || false; } } } });
/** A server that says hello, answers with `reply(line)`, and remembers every byte it gets. */
async function talker(reply = () => null, host = 'localhost') {
  const got = [], sockets = new Set(), server = net.createServer((s) => {
    sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); s.write('* OK ready\r\n');
    s.on('data', (d) => { got.push(String(d)); for (const line of String(d).split('\r\n').filter(Boolean)) { const [tag, ...rest] = line.split(' '), r = reply(rest.join(' ')); if (r) s.write(`${r[0] ? `${r[0]}\r\n` : ''}${tag} ${r[1]}\r\n`); } });
  });
  await new Promise((r) => { server.listen(0, host, r); });
  return { port: server.address().port, got, close: () => { sockets.forEach((s) => s.destroy()); server.close(); } };
}

test('without encryption nothing is sent anywhere but to this computer itself', async () => {
  for (const security of ['none', '', undefined, 'PLAIN', 'ssl/tls']) {
    const seen = {};
    await assert.rejects(connect(ctxFor({ host: 'mail.example.test', port: 143, security }, seen), 'a'), { code: 'tls' }); assert.equal(seen.login, undefined, 'the password is not even asked for');
  }
  // "localhost" is a name like any other: only the address itself is this computer for certain.
  await assert.rejects(connect(ctxFor({ host: 'localhost', port: 143, security: 'none' }), 'a'), { code: 'tls' });
});

test('a server that offers no STARTTLS, or takes it back, never sees the password', async () => {
  for (const reply of [
    (l) => (l === 'CAPABILITY' ? ['* CAPABILITY IMAP4rev1 AUTH=PLAIN LOGIN', 'OK done'] : ['', 'OK done']),
    (l) => (l === 'CAPABILITY' ? ['* CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN', 'OK done'] : l === 'STARTTLS' ? ['', 'NO not now'] : ['', 'OK done']),
  ]) {
    const s = await talker(reply);
    try {
      await assert.rejects(connect(ctxFor({ host: 'localhost', port: s.port, security: 'STARTTLS' }), 'a'), (e) => e.name === 'MailError' && !e.message.includes(PASS));
      const all = s.got.join(''); assert.ok(!all.includes(PASS) && !all.includes(Buffer.from(`\0ann\0${PASS}`).toString('base64')) && !/LOGIN|AUTHENTICATE/i.test(all), all);
    } finally { s.close(); }
  }
});

test('a refused login is tried once more with a new token, and then no more', async () => {
  const reply = (l) => (/^CAPABILITY/.test(l) ? ['* CAPABILITY IMAP4rev1', 'OK done'] : /^LOGIN|^AUTH/i.test(l) ? ['', 'NO [AUTHENTICATIONFAILED] no'] : ['', 'OK done']);
  for (const [again, logins] of [[true, 2], [false, 1]]) {
    const s = await talker(reply, '127.0.0.1'), seen = { again };
    try {
      await assert.rejects(connect(ctxFor({ host: '127.0.0.1', port: s.port, security: 'none' }, seen), 'a'), { code: 'signin' });
      assert.equal(s.got.join('').match(/ LOGIN /g)?.length, logins); assert.equal(seen.rejected, 1);
    } finally { s.close(); }
  }
});

test('accounts of the Graph part are left alone', async () => {
  const touched = [], graph = { id: 'g', private: { api: 'graph', imap: { host: 'x', port: 1, security: 'SSL/TLS' } }, folders: [] }, never = (what) => async () => { touched.push(what); return []; };
  const ctx = { db: { all: never('db.all'), get: never('db.get'), run: never('db.run') }, store: { account: async () => graph, accounts: async () => [graph] }, host: { on: () => () => {} }, parts: { accounts: { login: never('login') } }, lock: (_, f) => f(), change: never('change'), status: never('status'), fail: never('fail'), log: never('log'), emit: never('emit') };
  const sync = createSync(ctx);
  await sync.start(); await sync.syncAccount(graph, { reason: 'asked' });
  const m = { id: 'm', account: 'g', folder: 'inbox', unread: true };
  await sync.onCommit([{ op: { c: 'messages', id: 'm' }, before: m, after: { ...m, folder: 'trash', unread: false } }, { op: { c: 'accounts', id: 'g' }, before: { ...graph, folders: [{ id: 'f-1', name: 'A' }] }, after: graph }]);
  await new Promise((r) => { setTimeout(r, 700); }); await sync.stop();
  assert.deepEqual(touched, []);
});

test('the code of this part runs on every platform and writes nothing to a console', async () => {
  const dir = new URL('../src/sync/', import.meta.url);
  for (const f of await readdir(dir)) { const code = (await readFile(new URL(f, dir), 'utf8')).replace(/\/\/.*|\/\*[^]*?\*\//g, ''); assert.ok(!/\bfrom ['"]node:|\bBuffer\b|\bprocess\.|\brequire\(|\bconsole\.|\bdocument\.|\bwindow\./.test(code), f); }
});

test('a line that breaks off says nothing about the password or the settings, a refusal does', async () => {
  const { createServer } = net, { MailError } = await import('../src/util.js');
  for (const [way, expected] of [['login', 'offline'], ['bye', 'offline'], ['greeting', 'offline'], ['closed', 'offline'], ['no', 'auth']]) {
    const server = createServer((s) => {
      s.on('error', () => {});
      if (way === 'greeting') return s.destroy();
      s.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR] hello\r\n');
      s.on('data', (d) => { for (const line of String(d).split('\r\n').filter(Boolean)) {
        const tag = line.split(' ')[0];
        if (!/LOGIN|AUTHENTICATE/i.test(line)) s.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR\r\n${tag} OK done\r\n`);
        else if (way === 'no') s.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        else if (way === 'bye') s.end('* BYE down for a moment\r\n'); else s.destroy();
      } });
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const { port } = server.address(), asked = [];
    if (way === 'closed') await new Promise((r) => { server.close(r); });
    const ctx = { host: { platform: 'android' }, store: { account: async () => ({ id: 'a', private: { imap: { host: '127.0.0.1', port, security: 'None' } } }) }, parts: { accounts: { login: async () => ({ user: 'a', pass: 'b' }), rejected: async () => false, explain: async (id, e) => { asked.push(e); return new MailError('auth', 'Wrong password.'); } } } };
    await assert.rejects(connect(ctx, 'a'), (e) => e.code === expected, way);
    assert.equal(asked.length, way === 'no' ? 1 : 0, way);
    server.close();
  }
});

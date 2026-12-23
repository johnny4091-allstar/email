// Reading messages of every kind, and writing ones that others can read.
import test from 'node:test';
import assert from 'node:assert/strict';
import PostalMime from 'postal-mime';
import { MailError, sleep } from '../src/util.js';
import { readMessage, readEntry } from '../src/mime/read.js';
import { readInvite } from '../src/mime/invite.js';
import { buildMessage } from '../src/mime/build.js';
import { outgoing, incoming } from '../src/mime/clean.js';
import { safeName, runs, sniff } from '../src/mime/names.js';
import { isPrivate, pictureAddress, fetchPicture } from '../src/mime/net.js';
import { decodeCharset, toBase64, utf8 } from '../src/mime/bytes.js';
import { bare, headersOf, phishing } from '../src/mime/message.js';
import { setup, until } from './outbox-kit.test.js';

const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
const mail = (head, body = '') => utf8(crlf(`From: Bob <bob@aurora.test>\nTo: Alice <alice@aurora.test>\nSubject: Hello\nDate: Tue, 01 Dec 2026 10:00:00 +0100\nMessage-ID: <x1@aurora.test>\nMIME-Version: 1.0\n${head}\n\n${body}`));
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const png64 = toBase64(PNG);

// --- reading -----------------------------------------------------------------------------------------------------------------
test('plain text becomes HTML and the other way round', async () => {
  const a = await readMessage(mail('Content-Type: text/plain; charset=utf-8', 'Hi Alice,\n\nsee https://example.com/a?b=1&c=2 <b>now</b>\n\n> old\n> words\n'));
  assert.match(a.html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2"/);
  assert.match(a.html, /&lt;b&gt;now/);
  assert.match(a.html, /<blockquote/);
  assert.equal(a.designed, false);
  const b = await readMessage(mail('Content-Type: text/html', '<p>One</p><ul><li>two</li></ul><style>p{color:red}</style>'));
  assert.match(b.text, /One\s+.*two/s);
  assert.ok(!/color/.test(b.text));
});
test('charsets: named, wrongly named and not named', async () => {
  const latin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0)), read = async (head, bytes) => (await readMessage(new Uint8Array([...mail(head), ...bytes]))).text.trim();
  assert.equal(await read('Content-Type: text/plain; charset=iso-8859-1\nContent-Transfer-Encoding: 8bit', latin('Gr\xfc\xdfe')), 'Grüße');
  assert.equal(await read('Content-Type: text/plain; charset=windows-1252', latin('\x80 5')), '€ 5');
  assert.equal(await read('Content-Type: text/plain; charset=us-ascii', utf8('Grüße aus Köln, naïve café')), 'Grüße aus Köln, naïve café');
  assert.equal(await read('Content-Type: text/plain; charset=no-such-thing', utf8('Zürich – schön')), 'Zürich – schön');
  assert.equal(await read('Content-Type: text/plain; charset=koi8-r', latin('\xf0\xd2\xc9\xd7\xc5\xd4')), 'Привет');
  assert.equal(await read('Content-Type: text/plain; charset=iso-2022-jp', latin('\x1b$B$3$s\x1b(B')), 'こん');
  assert.equal(await read('Content-Type: text/plain; charset="utf-8"\nContent-Transfer-Encoding: quoted-printable', latin('Gr=C3=BC=C3=9Fe=20=\r\nda')), 'Grüße da');
  assert.equal(decodeCharset(latin('ok'), 'utf-7\u0000'), 'ok');
});
test('format=flowed: long lines are put together, quotes keep their depth', async () => {
  const { text, html } = await readMessage(mail('Content-Type: text/plain; charset=utf-8; format=flowed', 'This is a long \nsentence in two lines.\n> quoted and \n> also long\n-- \nBob'));
  assert.match(text, /This is a long sentence in two lines\./);
  assert.match(text, /quoted and also long/);
  assert.match(html, /<blockquote/);
});
test('designed mail is told from letters', async () => {
  const html = async (body) => (await readMessage(mail('Content-Type: text/html; charset=utf-8', body))).designed;
  assert.equal(await html('<div>Hi,<br>see you <b>tomorrow</b>.</div>'), false);
  assert.equal(await html('<html><head><style><!-- p.MsoNormal{margin:0;font-size:11.0pt;font-family:"Calibri",sans-serif} --></style></head><body lang=EN><div class=WordSection1><p class=MsoNormal>Hello</p></div></body></html>'), false);
  assert.equal(await html('<table width="600" bgcolor="#eeeeee"><tr><td style="background:#0a6952;padding:20px">Sale</td></tr></table>'), true);
  assert.equal(await html('<style>.hero{background:#123;color:#fff;padding:40px}.btn{border-radius:8px}</style><div class="hero">Hi</div><a class="btn">Go</a>'), true);
});
test('nothing in a message runs or fetches', async () => {
  const { html, remote } = await readMessage(mail('Content-Type: text/html', '<script>alert(1)</script><img src="https://t.example/p.gif?u=1" width="1" height="1"><img src="https://x.example/big.png" width="300"><img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a><div style="background:url(https://x.example/a.png)">y</div><iframe src="https://x.example"></iframe><form action="https://x.example"><input name=p></form><style>@import "https://x.example/s.css";</style><svg onload=alert(1)></svg>'));
  assert.ok(!/<script|onerror|onload|javascript:|<iframe|<form|<input|@import/i.test(html), html);
  assert.ok(!/ src="http/i.test(html), html);
  assert.match(html, /data-remote="https:\/\/x\.example\/big\.png"/);
  assert.ok(!/t\.example/.test(html), 'a tracker is not even offered');
  assert.equal(remote, true);
});
test('alternatives, pictures inside the text, files and an attached message', async () => {
  const inner = 'From: Carol <carol@other.test>\nSubject: Inner\nContent-Type: text/plain\n\nInside';
  const r = await readMessage(mail('Content-Type: multipart/mixed; boundary=m', `--m
Content-Type: multipart/related; boundary=r

--r
Content-Type: multipart/alternative; boundary=a

--a
Content-Type: text/plain; charset=utf-8

Plain words of this letter, long enough to be real.
--a
Content-Type: text/html; charset=utf-8

<p>Rich <img src="cid:pic@x"></p>
--a--
--r
Content-Type: image/png; name=pic.png
Content-ID: <pic@x>
Content-Transfer-Encoding: base64

${png64}
--r
Content-Type: image/png; name=unused.png
Content-ID: <unused@x>
Content-Transfer-Encoding: base64

${png64}
--r--
--m
Content-Type: application/pdf
Content-Disposition: attachment; filename*=utf-8''..%2F..%2Fr%C3%A9sum%C3%A9.pdf

%PDF-1.4
--m
Content-Type: message/rfc822

${inner}
--m
Content-Type: application/ms-tnef; name="winmail.dat"
Content-Transfer-Encoding: base64

eJ8+
--m--
`));
  assert.match(r.html, /Rich <img src="cid:pic@x"/);
  assert.ok(!/Plain words/.test(r.html));
  assert.match(r.text, /Plain words/);
  assert.deepEqual(r.files.map((f) => [f.name, f.type, !!f.inline]), [['pic.png', 'image/png', true], ['unused.png', 'image/png', false], ['résumé.pdf', 'application/pdf', false], ['Inner.eml', 'message/rfc822', false], ['winmail.dat', 'application/ms-tnef', false]]);
  assert.deepEqual([...r.files[0].bytes], [...PNG]);
  assert.equal((await readMessage(r.files[3].bytes)).text.trim(), 'Inside');
});
test('an invitation, also with the time zones of Outlook', async () => {
  const ics = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:e1@x\r\nSEQUENCE:2\r\nSUMMARY:Lunch\\, late\r\nDTSTART;TZID=W. Europe Standard Time:20260701T123000\r\nDURATION:PT45M\r\nLOCATION:Caf\r\n é\r\nORGANIZER;CN=Bob:mailto:bob@aurora.test\r\nATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@aurora.test\r\nRRULE:FREQ=WEEKLY;BYDAY=WE\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const r = await readMessage(mail('Content-Type: multipart/alternative; boundary=a', `--a\nContent-Type: text/plain\n\nLunch?\n--a\nContent-Type: text/calendar; method=REQUEST; charset=utf-8\n\n${ics}\n--a--\n`));
  const { invite } = r;
  assert.deepEqual([invite.method, invite.uid, invite.sequence, invite.title, invite.location, invite.organizer.email, invite.guests[0].email], ['REQUEST', 'e1@x', 2, 'Lunch, late', 'Café', 'bob@aurora.test', 'alice@aurora.test']);
  assert.equal(invite.start, Date.UTC(2026, 6, 1, 10, 30));
  assert.equal(invite.end - invite.start, 45 * 60000);
  assert.ok(invite.repeat);
  assert.match(r.ics, /BEGIN:VCALENDAR/, 'the planner gets the original');
  assert.equal(r.files.filter((f) => !f.inline).length, 0, 'the invitation is not a file as well');
  assert.equal(readInvite('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:d\r\nSUMMARY:Day\r\nDTSTART;VALUE=DATE:20260301\r\nEND:VEVENT\r\nEND:VCALENDAR').allDay, true);
  assert.equal(readInvite('no calendar'), null);
});
test('headers the app needs', async () => {
  const { entry, headers } = await readMessage(mail('Reply-To: List <list@aurora.test>\nIn-Reply-To: <a@x>\nReferences: <r1@x>\n <a@x>\nImportance: high\nList-Unsubscribe: <mailto:out@aurora.test?subject=out>, <https://aurora.test/u?1>\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\nAuto-Submitted: auto-generated\nAuthentication-Results: mx.aurora.test; dmarc=pass\nDisposition-Notification-To: bob@aurora.test\nContent-Type: text/plain', 'x'));
  assert.equal(entry.msgid, 'x1@aurora.test');
  assert.deepEqual([entry.inReplyTo, entry.references], ['a@x', ['r1@x', 'a@x']]);
  assert.equal(entry.importance, 'high');
  assert.equal(entry.replyAddress.email ?? entry.replyAddress, 'list@aurora.test');
  assert.deepEqual([entry.unsubscribe.url, entry.unsubscribe.oneClick], ['https://aurora.test/u?1', true]);
  assert.match(entry.unsubscribe.mailto, /out@aurora\.test/);
  assert.equal(entry.wantsReceipt.email, 'bob@aurora.test');
  assert.match(headers['authentication-results'].toString(), /dmarc=pass/);
});
test('the preview is the first real sentence', async () => {
  const preview = async (type, body) => (await readMessage(mail(`Content-Type: ${type}; charset=utf-8`, body))).entry.preview;
  assert.equal(await preview('text/plain', '> old\n\nHello Alice, the plan is ready.\nhttps://example.com/very/long\n'), 'Hello Alice, the plan is ready.');
  assert.match(await preview('text/html', `<div style="display:none">${'&#847;&zwnj;&nbsp;'.repeat(80)}</div><div style="display:none;max-height:0">Preheader</div><p>Your order is on its way.</p>`), /^(Preheader )?Your order is on its way\.$/);
  assert.match(await preview('text/plain', 'On Tuesday, Bob wrote:\n> hi\n\nThanks, that works.'), /Thanks, that works/);
});
test('a warning about a forged sender needs strong evidence', () => {
  const known = { person: (e) => e === 'boss@firm.test', domain: (d) => d === 'firm.test' }, from = (name, email, more = {}) => ({ from: { name, email }, ...more });
  assert.ok(phishing(from('Boss', 'boss@firm.test', { forged: true }), known));
  assert.ok(phishing(from('boss@firm.test', 'x9@evil.test'), known));
  assert.ok(!phishing(from('Boss', 'boss@firm.test'), known));
  assert.ok(!phishing(from('News', 'news@unknown.test', { forged: true }), known), 'broken newsletters are not an attack');
  assert.ok(!phishing(from('boss@firm.test', 'boss@firm.test'), known));
});
test('broken and hostile messages are read without an error, and quickly', async () => {
  const began = Date.now(), deep = Array.from({ length: 300 }, (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\n\n--b${i}\n`).join('') + 'Content-Type: text/plain\n\ndeep';
  for (const raw of [new Uint8Array(), utf8('nonsense'), utf8('\r\n\r\n\r\n'), utf8('From: \u0000\r\nSubject: =?utf-8?B?////?=\r\n\r\nx'), crypto.getRandomValues(new Uint8Array(20000)), mail('Content-Type: multipart/mixed', '--x\n'), utf8(crlf(deep)), mail('Content-Type: text/html', '<div>'.repeat(60000)), mail('Content-Type: text/html', '<a '.repeat(80000)), mail('Content-Type: text/plain', '>'.repeat(200000)), mail('Content-Type: text/plain', 'http://'.repeat(30000)), mail(`To: ${'"a" <a@b.test>, '.repeat(8000)}\nContent-Type: text/plain`, 'x')]) {
    const r = await readMessage(raw);
    assert.equal(typeof r.html, 'string');
    assert.ok(r.entry && Array.isArray(r.files));
  }
  assert.ok(Date.now() - began < 15000, `took ${Date.now() - began} ms`);
});
test('file names cannot leave their folder, pretend, or run', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('C:\\Windows\\a.txt'), 'a.txt');
  assert.ok(!/[\u202e\u0000/\\:]/.test(safeName('invoice\u202efdp.exe\u0000')));
  assert.match(safeName('invoice\u202efdp.exe'), /\.exe$/);
  assert.ok(!/^con\b/i.test(safeName('CON.txt')));
  assert.ok(safeName('x'.repeat(5000) + '.pdf').length < 200 && safeName('x'.repeat(5000) + '.pdf').endsWith('.pdf'));
  assert.ok(safeName('') && safeName('...') && !safeName('...').startsWith('.'));
  assert.ok(runs('invoice.pdf.exe') && runs('a.SCR') && runs('a.js') && !runs('a.pdf'));
  assert.equal(sniff(PNG), 'image/png');
});

// --- the list entry from IMAP -----------------------------------------------------------------------------------------------------
test('an entry is made without the text', () => {
  const structure = { type: 'multipart/mixed', childNodes: [{ part: '1', type: 'multipart/alternative', childNodes: [{ part: '1.1', type: 'text/plain', parameters: { charset: 'utf-8', format: 'flowed' }, encoding: 'quoted-printable', size: 40 }, { part: '1.2', type: 'text/html', parameters: { charset: 'utf-8' }, size: 90 }] }, { part: '2', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' }, encoding: 'base64', size: 4000 }] };
  const m = readEntry({ uid: 7, envelope: { subject: 'Hi', from: [{ name: 'Bob', address: 'bob@aurora.test' }], to: [{ name: '', address: 'alice@aurora.test' }], date: new Date(1000), messageId: '<z@x>' }, internalDate: new Date(2000), size: 5000, bodyStructure: structure, headers: utf8('References: <y@x>\r\nMessage-ID: <z@x>\r\n\r\n'), bodyParts: new Map([['1.1', utf8('Gr=C3=BC=C3=9Fe aus =\r\nBonn')]]) }, {});
  assert.equal(m.preview, 'Grüße aus Bonn');
  assert.deepEqual(m.attachments.map((a) => [a.name, a.type, a.part]), [['a.pdf', 'application/pdf', '2']]);
  assert.deepEqual(m.parts.map((p) => p.split(' ').slice(0, 2).join(' ')), ['1.1 plain', '1.2 html']);
  assert.equal(m.msgid, 'z@x');
});

// --- writing --------------------------------------------------------------------------------------------------------------------------
const build = (more) => buildMessage({ from: { name: 'Alice', email: 'alice@aurora.test' }, to: [{ name: 'Bob', email: 'bob@aurora.test' }], subject: 'Hi', html: '<p>Hi</p>', messageId: 'm@aurora.test', date: 1000, ...more });
test('names and subjects with any characters, and nothing slips into a header', async () => {
  const evil = 'Eve\r\nBcc: victim@x.test', { raw } = await build({ from: { name: 'Älice "A" <x>', email: 'alice@aurora.test' }, to: [{ name: evil, email: 'bob@aurora.test' }, { name: '山田, 太郎', email: 'yamada@例え.test' }], subject: `Grüße 🎉\r\nX-Evil: 1` });
  const heads = headersOf(raw), m = await PostalMime.parse(raw);
  assert.ok(!heads.has('bcc') && !heads.has('x-evil'));
  assert.equal(m.from.name, 'Älice "A" <x>');
  assert.equal(m.to[1].name, '山田, 太郎');
  assert.match(m.to[1].address, /@xn--/);
  assert.equal(m.subject, 'Grüße 🎉 X-Evil: 1');
  assert.ok(raw.every((b) => b < 128), 'also old servers can take it');
  await assert.rejects(build({ to: [{ name: '', email: 'a b@x' }] }), MailError);
});
test('the marks of the editor become styles that other apps show', async () => {
  const { raw } = await build({ html: '<p><font data-ink="red">red</font> <mark>mark</mark></p><div data-signature="1">Alice</div><blockquote data-quote="1">old</blockquote><script>x</script><p onclick="x()">y</p>' }), m = await PostalMime.parse(raw);
  assert.match(m.html, /style="[^"]*color:\s*#[0-9a-f]{3,6}[^"]*"[^>]*>red/i);
  assert.match(m.html, /background[^"]*"[^>]*>mark/i);
  assert.ok(!/data-ink|<script|onclick/.test(m.html), m.html);
  assert.match(m.text, /red mark/);
  // Read back as a draft, the marks the editor knows are still there.
  const again = incoming(outgoing('<p>One</p><blockquote data-quote="1">old</blockquote>', { draft: true })).html;
  assert.match(again, /data-quote/);
});
test('compose: pictures travel inside, files get their part numbers, and web pictures stay links', async (t) => {
  const e = await setup();
  t.after(() => e.stop());
  const [file] = await e.content.methods.attachData([{ name: 'résumé.pdf', type: 'application/pdf', bytes: toBase64(utf8('%PDF-1.4')) }]);
  await e.write('m1', { folder: 'drafts', attachments: [file], html: `<p>See <img src="data:image/png;base64,${png64}"> and <img data-remote="https://x.example/a.png"> <img src="data:image/svg+xml,<svg onload=x>"></p>`, bcc: [{ name: '', email: 'b@x.test' }] });
  const made = await e.content.compose('m1', { msgid: 'keep@aurora.test' }), again = await e.content.compose('m1', { msgid: 'keep@aurora.test' }), m = await PostalMime.parse(made.raw);
  assert.equal(made.messageId, again.messageId);
  assert.equal(m.messageId, '<keep@aurora.test>');
  assert.deepEqual(m.attachments.map((a) => [a.filename, a.mimeType, a.disposition]).sort(), [['picture-1.png', 'image/png', 'inline'], ['résumé.pdf', 'application/pdf', 'attachment']]);
  assert.ok(m.html.includes(`cid:${m.attachments.find((a) => a.contentId).contentId.replace(/[<>]/g, '')}`));
  assert.match(m.html, /src="https:\/\/x\.example\/a\.png"/);
  assert.ok(!/svg|data:/.test(m.html));
  assert.deepEqual(made.envelope, { from: 'alice@aurora.test', to: ['bob@aurora.test', 'b@x.test'] });
  assert.ok(!headersOf(made.raw).has('bcc') && headersOf(made.copy).has('bcc'));
  assert.match(made.attachments[0].part, /^\d/);
  assert.notEqual((await e.content.compose('m1')).messageId, 'keep@aurora.test');
  assert.ok(!/localhost|aerogram/i.test(new TextDecoder().decode(made.raw)), 'nothing about this computer');
  await assert.rejects(e.content.compose('none'), MailError);
});

// --- the text of a message, from the device or the server ------------------------------------------------------------------------------
const inbox = async (e, id, item = {}, raw = null) => {
  if (raw) e.server.push({ folder: 'inbox', raw, message: id, msgid: bare(headersOf(raw).get('message-id')?.[0]), uid: 1 });
  await e.ctx.change([{ kind: 'add', c: 'messages', item: { id, account: 'a1', folder: 'inbox', thread: `t-${id}`, from: { name: 'Bob', email: 'bob@aurora.test' }, to: [], subject: 'Hello', date: Date.now(), unread: true, attachments: [], ...item }, srv: { folder: 'inbox', unread: true } }], { from: 'server' });
};
test('body: the text parts only, then from the device', async (t) => {
  const asked = [], parts = { '1.1': { bytes: utf8('Hello \nAlice'), charset: 'utf-8', type: 'text/plain' }, '1.2': { bytes: utf8('<p>Hello <img src="cid:p@x"></p>'), charset: 'utf-8', type: 'text/html' }, 2: { bytes: PNG, type: 'image/png' }, 3: { bytes: new Uint8Array(2.5e6).fill(65), type: 'application/zip' } };
  const e = await setup({ sync: { part: async (id, n, { progress } = {}) => { asked.push(n); await sleep(20); progress?.(1.2e6, 2.5e6); return parts[n]; }, raw: async () => { throw new Error('not needed'); } } });
  t.after(() => e.stop());
  await inbox(e, 'm1', { parts: ['1.1 plain a1 flowed', '1.2 html a1'], attachments: [{ id: 'a-zip', name: 'x.zip', type: 'application/zip', size: 2.5e6, part: '3' }], inline: [{ id: 'a-pic', name: 'p.png', type: 'image/png', size: PNG.length, part: '2', cid: 'p@x' }] });
  const [one, two] = await Promise.all([e.content.methods.body({ id: 'm1' }), e.content.methods.body({ id: 'm1' })]);
  assert.deepEqual(asked, ['1.1', '1.2'], 'asked once, and not for the files');
  assert.deepEqual(one, two);
  assert.match(one.html, /cid:p@x/);
  assert.deepEqual([one.attachments.map((a) => a.id), one.inline.map((a) => a.id)], [['a-zip'], ['a-pic']]);
  e.state.online = false;
  assert.equal((await e.content.methods.body({ id: 'm1' })).html, one.html, 'also without a connection');
  await assert.rejects(e.content.methods.fileData({ message: 'm1', attachment: 'a-zip' }), (x) => x.code === 'offline');
  e.state.online = true;
  assert.equal((await e.content.methods.fileData({ message: 'm1', attachment: 'p@x' })).data, png64, 'a picture by its Content-ID');
  asked.length = 0;
  await Promise.all([1, 2].map(() => e.content.methods.fileData({ message: 'm1', attachment: 'a-zip' })));
  await e.content.methods.fileData({ message: 'm1', attachment: 'a-zip' });
  assert.deepEqual(asked, ['3'], 'fetched once, then kept');
  const steps = e.events.filter(([k]) => k === 'file').map(([, d]) => d);
  assert.deepEqual([steps[0].done, steps.at(-1).done, steps.at(-1).total], [0, 2.5e6, 2.5e6]);
});
test('body: the whole message when the parts are not known, and files that open safely', async (t) => {
  const opened = [], saved = [], e = await setup();
  e.host.files.open = async (id, name, type) => { opened.push([name, type]); }; e.host.files.save = async (id, name) => { saved.push(name); };
  t.after(() => e.stop());
  const b64 = (s) => toBase64(utf8(s)), part = (type, name, data) => `--m\nContent-Type: ${type}\nContent-Disposition: attachment; filename="${name}"\nContent-Transfer-Encoding: base64\n\n${data}\n`;
  await inbox(e, 'm1', {}, mail('Content-Type: multipart/mixed; boundary=m', `--m\nContent-Type: text/plain\n\nFiles\n${part('application/pdf', 'invoice.pdf.exe', b64('MZ'))}${part('text/html', 'page.html', b64('<script>1</script>'))}${part('application/pdf', 'real.pdf', b64('%PDF-1.4 x'))}${part('image/png', 'fake.png', b64('<html><script>1</script>'))}${part('image/svg+xml', 'x.svg', b64('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>'))}--m--\n`));
  const { attachments } = await e.content.methods.body({ id: 'm1' }), of = (name) => ({ message: 'm1', attachment: attachments.find((a) => a.name === name).id });
  for (const name of ['invoice.pdf.exe', 'page.html', 'x.svg']) await assert.rejects(e.content.methods.openFile(of(name)), (x) => x.code === 'refused' && /does not open it/.test(x.message));
  await e.content.methods.openFile(of('real.pdf'));
  await e.content.methods.saveFile(of('invoice.pdf.exe'));
  assert.deepEqual([opened, saved], [[['real.pdf', 'application/pdf']], ['invoice.pdf.exe']]);
  assert.equal((await e.content.methods.fileData(of('page.html'))).type, 'text/plain');
  assert.equal((await e.content.methods.fileData(of('x.svg'))).type, 'text/plain');
  assert.notEqual((await e.content.methods.fileData(of('fake.png'))).type, 'image/png', 'the first bytes decide');
  assert.equal((await e.content.methods.fileData(of('real.pdf'))).type, 'application/pdf');
  await e.content.files.drop((await e.content.files.row('m1', of('real.pdf').attachment)).file);
  assert.equal(atob((await e.content.methods.fileData(of('real.pdf'))).data), '%PDF-1.4 x', 'fetched again after it was cleaned up');
  await assert.rejects(e.content.methods.fileData({ message: 'm1', attachment: '../../x' }), MailError);
  await assert.rejects(e.content.methods.body({ id: 'nope' }), (x) => x.code === 'notfound');
});
test('nothing in a message can stop the window: nesting, style sheets, giant cells', () => {
  const deep = incoming(`${'<div>'.repeat(5000)}deep${'</div>'.repeat(5000)}<p>after</p>`).html;
  assert.ok((deep.match(/<div/g) || []).length <= 300 && /deep/.test(deep) && /<p>after/.test(deep));
  assert.equal((deep.match(/<div/g) || []).length, (deep.match(/<\/div/g) || []).length);
  assert.ok(!/a\{a\{/.test(incoming(`<style>${'a{'.repeat(20000)}</style><p>x`).html));
  assert.match(incoming('<style>@media (max-width:600px){.a{color:red}}</style><p class="a">x').html, /@media/, 'ordinary rules stay');
  const cells = incoming('<table><tr><td rowspan="65534" colspan="1000">a<td colspan="3">b</table>').html;
  assert.match(cells, /rowspan="100"/); assert.match(cells, /colspan="100"/); assert.match(cells, /colspan="3"/);
});
test('an invitation is handed to the calendar once its message has been read', async (t) => {
  const e = await setup(), told = [];
  t.after(() => e.stop());
  e.ctx.parts.planner = { incoming: async (id) => { told.push(id); } };
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:e9@x', 'DTSTART:20260701T103000Z', 'DTEND:20260701T113000Z', 'SUMMARY:Lunch', 'ORGANIZER:mailto:bob@aurora.test', 'ATTENDEE:mailto:alice@aurora.test', 'END:VEVENT', 'END:VCALENDAR'].join('\n');
  await inbox(e, 'i1', {}, mail('Content-Type: text/calendar; method=REQUEST; charset=utf-8', ics));
  await inbox(e, 'i2', {}, mail('Content-Type: text/plain', 'Just a letter'));
  assert.equal((await e.content.methods.body({ id: 'i1' })).invite.title, 'Lunch');
  await e.content.methods.body({ id: 'i2' });
  assert.deepEqual(told, ['i1']);
});
const withFiles = (...list) => mail('Content-Type: multipart/mixed; boundary=m', `--m\nContent-Type: text/plain\n\nFiles\n${list.map(([name, words, more = '']) => `--m\nContent-Type: application/octet-stream\nContent-Disposition: attachment${name ? `; filename="${name}"` : ''}\n${more}Content-Transfer-Encoding: base64\n\n${toBase64(utf8(words))}\n`).join('')}--m--\n`);
const words = async (e, id) => atob((await e.content.methods.fileData({ message: 'm1', attachment: id })).data);
test('files that are known keep their ids, also when the server writes their names in another way', async (t) => {
  const e = await setup(); t.after(() => e.stop());
  // Some servers shorten a name, write it in another charset, or give a name to a file without one.
  const attachments = [{ id: 'k1', name: 'R?sum?.bin', type: 'application/octet-stream', size: 3 }, { id: 'k2', name: 'plan.bin', type: 'application/octet-stream', size: 3 }, { id: 'k3', name: 'ATT00001', type: 'application/octet-stream', size: 5 }];
  await inbox(e, 'm1', { attachments, msgid: 'other@aurora.test' }, withFiles(['Resume.bin', 'one'], ['plan.bin', 'two'], ['', 'three']));
  const { attachments: now } = await e.content.methods.body({ id: 'm1' });
  assert.deepEqual(now.map((a) => a.id), ['k1', 'k2', 'k3']);
  assert.deepEqual(await Promise.all(['k1', 'k2', 'k3'].map((id) => words(e, id))), ['one', 'two', 'three']);
});
test('a file is taken out of the whole message by its place when the names differ, and never a wrong one', async (t) => {
  const e = await setup({ sync: { part: async () => null } }); t.after(() => e.stop());
  const file = (id, name) => ({ id, name, type: 'application/octet-stream', size: 3 });
  const put = async (list, raw) => { // the text is here already, the files are not
    for (const r of await e.db.all("SELECT file FROM cache")) await e.content.files.drop(r.file);
    await e.ctx.change([{ kind: 'remove', c: 'messages', id: 'm1' }], { from: 'server' });
    await inbox(e, 'm1', { attachments: list, msgid: 'other@aurora.test', html: '<p>Files</p>', text: 'Files' }, raw);
  };
  await put([file('k1', 'a?.bin'), file('k2', 'b?.bin'), file('k3', 'c.bin')], withFiles(['c.bin', 'sea'], ['aa.bin', 'one'], ['bb.bin', 'two']));
  assert.deepEqual([await words(e, 'k3'), await words(e, 'k1'), await words(e, 'k2')], ['sea', 'one', 'two'], 'a name that fits goes first, the rest keep their order');
  await put([file('k1', 'same.bin'), file('k2', 'same.bin')], withFiles(['same.bin', 'one'], ['same.bin', 'two']));
  assert.deepEqual([await words(e, 'k2'), await words(e, 'k1')], ['two', 'one']);
  await put([file('k1', 'gone.bin'), file('k2', 'plan.bin')], withFiles(['new.bin', 'new'], ['more.bin', 'xyz'], ['plan.bin', 'two']));
  assert.equal(await words(e, 'k2'), 'two');
  await assert.rejects(words(e, 'k1'), MailError, 'the message has other files now');
});
test('body never writes over a draft somebody is typing in', async (t) => {
  let go;
  const e = await setup({ sync: { raw: () => new Promise((r) => { go = () => r(mail('Content-Type: text/plain', 'Old words from the server')); }) } });
  t.after(() => e.stop());
  await inbox(e, 'd1', { folder: 'drafts' });
  const slow = e.content.methods.body({ id: 'd1' });
  await until(() => go, 'the question');
  await e.set('d1', { html: '<p>New words</p>' });
  go();
  assert.match((await slow).html, /New words/);
  assert.match((await e.store.body('d1')).html, /New words/);
});
test('the cache keeps its limit, and never lets go of the only copy', async (t) => {
  const { createFiles } = await import('../src/mime/files.js'), e = await setup(), files = createFiles(e.ctx, { limit: 5000 });
  t.after(() => e.stop());
  await inbox(e, 'm1'); await e.write('d1', { folder: 'drafts' });
  for (let i = 0; i < 6; i++) await files.keep('m1', { id: `a${i}`, name: 'x', type: 'x/y', part: `${i + 2}` }, new Uint8Array(1000));
  await files.keep('m1', { id: 'only', name: 'x', type: 'x/y' }, new Uint8Array(1000)); // no part number: it could not be fetched again
  await files.keep('d1', { id: 'mine', name: 'x', type: 'x/y', part: '2' }, new Uint8Array(3000));
  await files.sweep(Date.now() + 3600000);
  const left = (await e.db.all('SELECT id FROM files WHERE file IS NOT NULL')).map((r) => r.id);
  assert.ok(left.includes('m1/only') && left.includes('d1/mine'));
  assert.ok((await e.db.get('SELECT SUM(size) AS n FROM cache')).n <= 5000);
  await e.content.removeAccount({ id: 'a1' });
  assert.equal((await e.db.get('SELECT COUNT(*) AS n FROM cache')).n, 0);
});
test('recent mail is read ahead, invitations first, and not for ever', async (t) => {
  const asked = [], e = await setup({ sync: { part: async (id) => { asked.push(id); if (id === 'bad') throw new MailError('notfound', 'x'); return { bytes: utf8('Hi'), charset: 'utf-8' }; }, raw: async () => null } });
  t.after(() => e.stop());
  for (const id of ['m1', 'm2', 'bad']) await inbox(e, id, { parts: ['1 plain'] });
  await inbox(e, 'inv', { parts: ['1 plain'], hasInvite: true, date: Date.now() - 1000 });
  await inbox(e, 'old', { parts: ['1 plain'], date: Date.now() - 40 * 86400000 });
  const account = await e.store.account('a1');
  await e.content.syncAccount(account, { reason: 'background' });
  assert.equal(asked[0], 'inv');
  assert.deepEqual([...asked].sort(), ['bad', 'inv', 'm1', 'm2']);
  await e.content.syncAccount(account, { reason: 'background' });
  assert.equal(asked.length, 4, 'one that failed is not tried at once');
});

// --- pictures from the web --------------------------------------------------------------------------------------------------------------
test('pictures from the web: only public addresses, only pictures, no traces', async () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '172.20.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '224.0.0.1']) assert.ok(isPrivate(a), a);
  for (const a of ['93.184.216.34', '2606:2800:220:1::1']) assert.ok(!isPrivate(a), a);
  for (const u of ['ftp://x.example/a', 'https://localhost/a', 'https://127.0.0.1/a', 'https://2130706433/a', 'https://0x7f.1/', 'https://u:p@x.example/', 'https://router/', 'https://x.example:22/', 'file:///etc/passwd', 'nonsense']) assert.equal(pictureAddress(u), null, u);
  assert.equal(pictureAddress('http://x.example/a').href, 'https://x.example/a');
  const calls = [], answer = {}, host = { resolve: async (name) => (name === 'inside.example' ? ['10.0.0.5'] : ['93.184.216.34']), http: async (url, options) => { calls.push([url, options]); return answer[url] || { status: 200, headers: { 'content-type': 'image/png' }, body: PNG }; } };
  assert.equal((await fetchPicture(host, 'https://x.example/a.png')).type, 'image/png');
  assert.ok(!/cookie|referer|authorization/i.test(JSON.stringify(calls[0][1])));
  await assert.rejects(fetchPicture(host, 'https://inside.example/a.png'), MailError);
  answer['https://x.example/r'] = { status: 302, headers: { location: 'https://inside.example/x' }, body: new Uint8Array() };
  await assert.rejects(fetchPicture(host, 'https://x.example/r'), MailError);
  answer['https://x.example/loop'] = { status: 302, headers: { location: '/loop' }, body: new Uint8Array() };
  await assert.rejects(fetchPicture(host, 'https://x.example/loop'), MailError);
  answer['https://x.example/html'] = { status: 200, headers: { 'content-type': 'image/png' }, body: utf8('<html>') };
  await assert.rejects(fetchPicture(host, 'https://x.example/html'), MailError);
  assert.ok(!calls.some(([u]) => /inside/.test(u)), 'never even asked');
});
test('a remote picture is fetched once', async (t) => {
  let n = 0;
  const e = await setup();
  t.after(() => e.stop());
  e.host.resolve = async () => ['93.184.216.34']; e.host.http = async () => { n++; return { status: 200, headers: {}, body: PNG }; };
  const got = await Promise.all([1, 2, 3].map(() => e.content.methods.remotePicture({ url: 'https://x.example/a.png' })));
  assert.deepEqual([got[2].type, got[2].data, n], ['image/png', png64, 1]);
  e.state.online = false;
  assert.equal((await e.content.methods.remotePicture({ url: 'https://x.example/a.png' })).data, png64);
});

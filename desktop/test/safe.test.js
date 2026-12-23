import test from 'node:test';
import assert from 'node:assert/strict';
import { canRun, isWeb, readMailto, safeName } from '../safe.mjs';

test('names from messages cannot leave the folder or pretend to be something else', () => {
  assert.equal(safeName('../../Windows/System32/evil.dll'), '_.._Windows_System32_evil.dll');
  assert.equal(safeName('C:\\Users\\x\\a.txt'), 'C__Users_x_a.txt');
  assert.equal(safeName('invoice\u202efdp.exe'), 'invoice_fdp.exe');
  assert.equal(safeName('report.pdf:Zone.Identifier'), 'report.pdf_Zone.Identifier');
  assert.equal(safeName('CON.txt'), '_CON.txt');
  assert.equal(safeName('com¹.log'), '_com¹.log');
  assert.equal(safeName('evil.exe. . '), 'evil.exe');
  assert.equal(safeName('photo.jpg                         .exe'), 'photo.jpg .exe');
  for (const n of ['', null, '...', '   ']) assert.equal(safeName(n), 'file');
  const long = safeName(`${'a'.repeat(400)}.pdf`);
  assert.ok(long.length === 150 && long.endsWith('.pdf'));
  assert.equal(safeName('Übersicht 2026 (final).xlsx'), 'Übersicht 2026 (final).xlsx');
});

test('files that can run something are never opened', () => {
  for (const n of ['a.exe', 'a.pyzw', 'a.rbw', 'a.pyo', 'a.ahk', 'a.accde', 'a.vsto', 'a.xla', 'a.wll', 'a.pdf.scr', 'a.JS', 'a.lnk', 'a.url', 'a.iso', 'a.vhdx', 'a.settingcontent-ms', 'a.library-ms', 'a.ps1', 'a.hta', 'a.xll', 'a.jar', 'a.svg', 'file']) assert.ok(canRun(safeName(n)), n);
  for (const n of ['a.pdf', 'a.docx', 'a.xlsx', 'a.jpg', 'a.png', 'a.txt', 'a.zip', 'a.csv', 'a.ics', 'a.mp4']) assert.ok(!canRun(safeName(n)), n);
});

test('only web and mail addresses reach the browser', () => {
  for (const u of ['https://example.com/a', 'http://example.com', 'mailto:a@b.example']) assert.ok(isWeb(u), u);
  for (const u of ['file:///c:/windows', 'ms-msdt:/id', 'javascript:alert(1)', 'search-ms:query=x', '\\\\server\\share', 'https://', '']) assert.ok(!isWeb(u), u);
});

test('mail links', () => {
  assert.deepEqual(readMailto('mailto:ann+news@a.example,bo@b.example?cc=c%40c.example&subject=Hi%20there&body=One%0D%0ATwo'), { to: ['ann+news@a.example', 'bo@b.example'], cc: ['c@c.example'], bcc: [], subject: 'Hi there', body: 'One\nTwo' });
  assert.equal(readMailto('mailto:?subject=1+1%0D%0ABcc: x@y.example').subject, '1+1 Bcc: x@y.example');
  assert.deepEqual(Object.keys(readMailto('mailto:a@b.example?attach=c:/secret.txt&attachment=x')), ['to', 'cc', 'bcc', 'subject', 'body']);
  assert.deepEqual(readMailto('mailto:%ZZ').to, ['%ZZ']);
  assert.equal(readMailto('https://example.com'), null);
  assert.equal(readMailto('nonsense'), null);
});

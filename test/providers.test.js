import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALL_PROVIDERS, PROVIDERS, discover, parseAddress, providerById, providerFor, settingsFor } from '../js/data/providers.js';

const id = (email) => discover(email)?.provider.id ?? null;

test('known addresses find their service and its servers', () => {
  const known = { 'robin@gmail.com': 'gmail', 'robin@googlemail.com': 'gmail', 'robin@outlook.com': 'outlook', 'robin@hotmail.com': 'outlook', 'robin@live.com': 'outlook', 'robin@me.com': 'icloud', 'robin@yahoo.co.uk': 'yahoo', 'robin@aol.com': 'aol', 'robin@proton.me': 'proton', 'robin@fastmail.com': 'fastmail', 'robin@zoho.com': 'zoho', 'robin@gmx.de': 'gmx', 'robin@northline.example': 'microsoft365' };
  for (const [email, want] of Object.entries(known)) {
    const found = discover(email);
    assert.equal(found.provider.id, want, email);
    assert.equal(found.guessed, false);
    assert.deepEqual(found.imap, found.provider.imap);
    assert.deepEqual(found.smtp, found.provider.smtp);
  }
});

test('every listed domain leads back to its own service, once', () => {
  const all = PROVIDERS.flatMap((p) => p.domains);
  assert.equal(new Set(all).size, all.length, 'no domain belongs to two services');
  for (const p of PROVIDERS) for (const domain of p.domains) assert.equal(id(`robin@${domain}`), p.id);
});

test('capitals and stray spaces do not matter', () => {
  assert.equal(id('  Robin.Hale@GMail.COM '), 'gmail');
});

test('an unknown domain falls back to IMAP with guessed servers', () => {
  const found = discover('robin@mail.hale-family.co.uk');
  assert.equal(found.provider.id, 'imap');
  assert.equal(found.guessed, true);
  assert.deepEqual(found.imap, { host: 'imap.mail.hale-family.co.uk', port: 993, security: 'SSL/TLS' });
  assert.deepEqual(found.smtp, { host: 'smtp.mail.hale-family.co.uk', port: 587, security: 'STARTTLS' });
});

test('a look-alike domain is not taken for the real one', () => {
  assert.equal(id('robin@notgmail.com'), 'imap');
  assert.equal(id('robin@gmail.com.example'), 'imap');
});

test('unfinished and malformed addresses give nothing', () => {
  for (const bad of ['', ' ', 'robin', 'robin@', 'robin@gmail', 'robin@gmail.', 'robin@.com', 'robin@gmail..com', 'robin@@gmail.com', 'robin@gmail com', null, undefined]) assert.equal(discover(bad), null, JSON.stringify(bad));
});

test('providerById falls back to plain IMAP', () => {
  assert.equal(providerById('gmail').name, 'Gmail');
  assert.equal(providerById('nope').id, 'imap');
  assert.equal(providerById(undefined).id, 'imap');
});

test('an address needs something before the @, and only one @', () => {
  for (const bad of ['@gmail.com', 'robin hale@gmail.com', 'robin@example.com@gmail.com']) assert.equal(discover(bad), null, bad);
});

test('a pasted "Name <address>" never yields a server name with a bracket in it', () => {
  assert.ok(!discover('Robin Hale <robin@gmail.com>')?.imap.host.includes('>'));
  assert.ok(!discover('robin@hale.example,')?.imap.host.includes(','));
});

test('regional Hotmail, Live, Outlook and Yahoo addresses are recognised', () => {
  for (const [email, want] of [['a@hotmail.co.uk', 'outlook'], ['a@live.nl', 'outlook'], ['a@outlook.fr', 'outlook'], ['a@yahoo.fr', 'yahoo']]) assert.equal(id(email), want, email);
});

test('services that are not offered in the list are still recognised from the address', () => {
  assert.ok(PROVIDERS.every((p) => p.listed !== false) && ALL_PROVIDERS.length > PROVIDERS.length);
  assert.equal(PROVIDERS.at(-1).id, 'imap');
  const known = { 'a@web.de': 'webde', 'a@mail.com': 'mailcom', 'a@sbcglobal.net': 'att', 'a@comcast.net': 'comcast', 'a@cox.net': 'cox', 'a@verizon.net': 'verizon', 'a@yandex.com': 'yandex', 'a@t-online.de': 'tonline', 'a@orange.fr': 'orange', 'a@libero.it': 'libero', 'a@tuta.com': 'tuta', 'a@yahoo.co.jp': 'imap' };
  for (const [email, want] of Object.entries(known)) assert.equal(id(email), want, email);
});

test('no domain belongs to two services, and every entry is complete', () => {
  const all = ALL_PROVIDERS.flatMap((p) => [...p.domains, ...(p.zones || []).flatMap((z) => z.domains.filter((d) => !p.domains.includes(d)))]);
  assert.deepEqual(all.filter((d, i) => all.indexOf(d) !== i), []);
  assert.equal(new Set(ALL_PROVIDERS.map((p) => p.id)).size, ALL_PROVIDERS.length);
  const right = (s) => s === null || s === undefined || (Number.isInteger(s.port) && ['SSL/TLS', 'STARTTLS'].includes(s.security) && ({ 993: 'SSL/TLS', 465: 'SSL/TLS', 587: 'STARTTLS', 1143: 'STARTTLS', 1025: 'STARTTLS' })[s.port] === s.security);
  for (const p of ALL_PROVIDERS) {
    assert.ok(p.name && p.hint && p.mark && /^#[0-9a-f]{6}$/.test(p.color) && ['oauth', 'imap', 'server'].includes(p.auth), p.id);
    for (const place of [p, ...(p.zones || [])]) assert.ok([place.imap, place.smtp, place.smtpAlso].every(right), p.id);
    for (const x of [p.help?.password, p.help?.enable]) if (x) assert.ok(x.url.startsWith('https://') && x.steps.length && x.steps.every((s) => s.endsWith('.')), p.id);
    for (const url of Object.values(settingsFor(p).dav || {})) assert.ok(url === null || new URL(url.replace('{email}', 'x')).protocol === 'https:', p.id);
    if (p.appPassword) assert.equal(p.help.password.when, 'always', p.id);
  }
});

test('mail servers tell where an own domain keeps its mail', () => {
  const of = (...mx) => providerFor('hale.example', mx)?.id ?? null;
  assert.equal(of('aspmx.l.google.com'), 'gmail');
  assert.equal(of('hale-example.mail.protection.outlook.com'), 'microsoft365');
  assert.equal(of('mx01.mail.icloud.com'), 'icloud');
  assert.equal(of('in1-smtp.messagingengine.com'), 'fastmail');
  assert.equal(of('mx.hale.example'), null);
  assert.equal(of('google.com.evil.example'), null);
  assert.equal(of('evilgoogle.com'), null);
  assert.equal(settingsFor(providerById('zoho'), 'hale.example', ['mx.zoho.eu']).imap.host, 'imappro.zoho.eu');
  assert.equal(settingsFor(providerById('zoho'), 'zoho.eu').imap.host, 'imap.zoho.eu');
});

test('what a service needs from the person is written down', () => {
  assert.deepEqual(discover('a@icloud.com').user, { imap: ['local', 'address'], smtp: ['address'] });
  for (const p of ['yahoo', 'aol', 'icloud', 'att']) assert.ok(providerById(p).appPassword, p);
  for (const p of ['gmail', 'outlook', 'microsoft365', 'zoho']) assert.ok(providerById(p).savesSent, p);
  assert.ok(!providerById('icloud').savesSent && !providerById('imap').savesSent);
  assert.ok(providerById('proton').cannot.android && !providerById('proton').cannot.any && providerById('proton').imap.host === '127.0.0.1');
  assert.ok(providerById('tuta').cannot.any);
  assert.equal(providerById('comcast').moved.to, 'yahoo');
  assert.deepEqual(parseAddress(' Robin Hale <Robin@GMail.com> '), { address: 'Robin@gmail.com', local: 'Robin', domain: 'gmail.com' });
});

test('the table stays free of imports, so the web preview and the engine can both read it', () => {
  assert.ok(!/^\s*import\b|\bimport\(/m.test(readFileSync(new URL('../js/data/providers.js', import.meta.url), 'utf8')));
});

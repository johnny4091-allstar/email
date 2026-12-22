import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS, discover, providerById } from '../js/data/providers.js';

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

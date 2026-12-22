import test from 'node:test';
import assert from 'node:assert/strict';
import { base32, hotp, matches, newSecret, otpauth, totp, unbase32 } from '../src/totp.js';

test('HOTP: the values of RFC 4226, appendix D', () => {
  const secret = Buffer.from('12345678901234567890');
  assert.deepEqual(Array.from({ length: 10 }, (_, i) => hotp(secret, i)), ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489']);
});

test('TOTP: the values of RFC 6238, appendix B', () => {
  const key = (n) => Buffer.from('1234567890'.repeat(7).slice(0, n));
  const rows = [[59, '94287082', '46119246', '90693936'], [1111111109, '07081804', '68084774', '25091201'], [1111111111, '14050471', '67062674', '99943326'], [1234567890, '89005924', '91819424', '93441116'], [2000000000, '69279037', '90698825', '38618901'], [20000000000, '65353130', '77737706', '47863826']];
  for (const [at, a, b, c] of rows) {
    assert.equal(totp(key(20), at * 1000, { digits: 8 }), a);
    assert.equal(totp(key(32), at * 1000, { digits: 8, algorithm: 'sha256' }), b);
    assert.equal(totp(key(64), at * 1000, { digits: 8, algorithm: 'sha512' }), c);
  }
});

test('base32: the values of RFC 4648 without padding, and back', () => {
  for (const [plain, text] of [['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']]) {
    assert.equal(base32(Buffer.from(plain)), text);
    assert.equal(unbase32(text.toLowerCase()).toString(), plain);
  }
});

test('a code is good one step early or late, and never twice', () => {
  const secret = newSecret(), t = 1766400000000, key = unbase32(secret), step = Math.floor(t / 30000);
  assert.equal(matches(secret, totp(key, t), t), step);
  assert.equal(matches(secret, totp(key, t - 30000), t), step - 1);
  assert.equal(matches(secret, totp(key, t + 30000), t), step + 1);
  assert.equal(matches(secret, totp(key, t - 90000), t), 0);
  assert.equal(matches(secret, totp(key, t), t, step), 0);
  assert.equal(matches(secret, 'abcdef', t), 0);
  assert.match(otpauth(secret, 'mara@aurora.example'), /^otpauth:\/\/totp\/Aerogram%20updates:mara%40aurora\.example\?secret=[A-Z2-7]{32}&issuer=Aerogram%20updates$/);
});

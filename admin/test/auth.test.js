import test from 'node:test';
import assert from 'node:assert/strict';
import { browser, codeNow, held, joined, newKey, OWNER, pause, ready, serve } from './help.js';
import { hashPassword, samePassword } from '../src/auth.js';
import { crowd, limits } from '../src/limits.js';

const MIN = 60000, HOUR = 60 * MIN;

test('the first owner needs the code from the output of the server', async () => {
  const s = await serve(), b = browser(s);
  try {
    assert.match(s.app.setupCode, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    assert.equal((await b.get('/state')).body.setup, true);
    assert.equal((await b.post('/setup', { code: 'AAAA-AAAA-AAAA', ...OWNER })).code, 'code');
    assert.equal((await b.post('/setup', { code: s.app.setupCode, ...OWNER, password: 'short' })).code, 'weak');
    assert.equal((await b.post('/setup', { code: s.app.setupCode, ...OWNER, password: 'aaaaaaaaaaaaaaaa' })).code, 'weak');
    assert.equal((await b.post('/setup', { code: s.app.setupCode, ...OWNER, email: 'mara' })).code, 'email');
    const done = await b.post('/setup', { code: s.app.setupCode.toLowerCase().replaceAll('-', ' '), ...OWNER });
    assert.equal(done.body.me.role, 'owner');
    const set = done.headers.getSetCookie().find((c) => c.startsWith('__Host-session='));
    for (const part of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/']) assert.ok(set.includes(part), part);
    // Only hashes are kept.
    const token = b.jar.get('__Host-session'), rows = JSON.stringify([s.app.db.all('SELECT * FROM sessions'), s.app.db.all('SELECT * FROM people'), s.app.db.all('SELECT * FROM devices')]);
    assert.ok(!rows.includes(token) && !rows.includes(OWNER.password) && !rows.includes(b.jar.get('__Host-device')));
    assert.equal((await browser(s).post('/setup', { code: s.app.setupCode, ...OWNER, email: 'b@aurora.example' })).code, 'done');
  } finally { await s.close(); }
  const again = await serve({ folder: s.folder }); // the folder is new again, so there is a code again
  assert.ok(again.app.setupCode);
  await again.close();
});

test('two first owners at once: one wins', async () => {
  const s = await serve();
  try {
    const all = await Promise.all([1, 2, 3].map((i) => browser(s).post('/setup', { code: s.app.setupCode, ...OWNER, email: `p${i}@aurora.example` })));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 409, 409]);
  } finally { await s.close(); }
});

test('scrypt: right, wrong, and the stored form carries its parameters', async () => {
  const hash = await hashPassword('seven quiet lanterns');
  assert.match(hash, /^scrypt\$65536\$8\$2\$/);
  assert.equal(await samePassword('seven quiet lanterns', hash), true);
  assert.equal(await samePassword('seven quiet lantern', hash), false);
});

test('signing in, out, and what a request needs', async () => {
  const { s, owner } = await ready();
  try {
    const b = browser(s);
    assert.equal((await b.get('/overview')).code, 'signin');
    const no = await b.post('/signin', { email: OWNER.email, password: 'wrong wrong wrong' }), nobody = await b.post('/signin', { email: 'nobody@aurora.example', password: 'wrong wrong wrong' });
    assert.deepEqual([no.status, no.body], [nobody.status, nobody.body]); // does not say whether the address exists
    assert.equal((await b.post('/signin', { email: ' MARA@aurora.example ', password: OWNER.password })).body.me.name, 'Mara Lind');
    assert.equal((await b.get('/overview')).status, 200);

    // Another site, a missing origin, a missing or foreign token: nothing happens.
    assert.equal((await b.post('/me/name', { name: 'X' }, { origin: 'https://evil.example' })).code, 'origin');
    assert.equal((await b.post('/me/name', { name: 'X' }, { origin: '' })).code, 'origin');
    assert.equal((await b.post('/signin', { email: OWNER.email, password: OWNER.password }, { origin: 'null' })).code, 'origin');
    assert.equal((await b.post('/me/name', { name: 'X' }, { 'x-csrf': '' })).code, 'csrf');
    assert.equal((await b.post('/me/name', { name: 'X' }, { 'x-csrf': owner.csrf })).code, 'csrf');
    assert.equal((await b.post('/me/name', { name: 'X' }, { 'content-type': 'text/plain' })).code, 'type');
    assert.equal((await b.post('/me/name', { name: 'Mara L.' })).status, 204);

    const token = b.jar.get('__Host-session');
    await b.post('/signout');
    b.jar.set('__Host-session', token);
    assert.equal((await b.get('/overview')).code, 'signin');
    s.clock.t += 3 * 24 * HOUR; // two days without use end a session
    assert.equal((await owner.get('/overview')).code, 'signin');
  } finally { await s.close(); }
});

test('wrong tries slow down strangers, never the owner on a known device', async () => {
  const { s, owner } = await ready({ proxy: 'x-forwarded-for' });
  try {
    const one = browser(s, { ip: '198.51.100.1' }), bad = { email: OWNER.email, password: 'wrong wrong wrong' };
    for (let i = 0; i < 5; i++) assert.equal((await one.post('/signin', bad)).status, 401);
    const slow = await one.post('/signin', bad);
    assert.equal(slow.status, 429);
    assert.equal(slow.headers.get('retry-after'), '15');
    assert.equal((await one.post('/signin', { email: OWNER.email, password: OWNER.password })).status, 429); // also the right one has to wait
    s.clock.t += 15000;
    assert.equal((await one.post('/signin', bad)).status, 401);
    assert.equal((await one.post('/signin', bad)).body.error.wait, 30);

    // Many addresses at once: the account lets some hundred through and then one every ten seconds. Whoever tries again gets in, also on a new device.
    const crowd = await Promise.all(Array.from({ length: 320 }, (_, i) => browser(s, { ip: `203.0.${i >> 8}.${i & 255}` }).post('/signin', bad).then((r) => r.status)));
    assert.ok(crowd.includes(429) || crowd.includes(503));
    const fresh = browser(s, { ip: '192.0.2.7' }), right = { email: OWNER.email, password: OWNER.password };
    let tries = 0;
    for (let sec = 0; sec < 600 && (await fresh.post('/signin', right)).status !== 200; sec += 10, tries++) { s.clock.t += 9000; await browser(s, { ip: `2001:db9:${sec}::1` }).post('/signin', bad); s.clock.t += 1000; }
    assert.ok(tries < 10, `let in after ${tries} tries`);

    await owner.post('/signout');
    for (let i = 0; i < 20; i++) await browser(s, { ip: `203.0.113.${i + 100}` }).post('/signin', bad);
    assert.equal((await owner.post('/signin', right)).status, 200); // has signed in here before
  } finally { await s.close(); }
});

test('without a proxy the forwarded address means nothing', async () => {
  const { s } = await ready();
  try {
    const bad = { email: 'x@aurora.example', password: 'wrong wrong wrong' };
    for (let i = 0; i < 5; i++) await browser(s, { ip: `203.0.113.${i}` }).post('/signin', bad);
    assert.equal((await browser(s, { ip: '203.0.113.99' }).post('/signin', bad)).status, 429);
  } finally { await s.close(); }
});

test('the second step: setting up, signing in, recovery codes, turning off', async () => {
  const { s, owner } = await ready({ proxy: 'x-forwarded-for' });
  let n = 0;
  const fresh = () => browser(s, { ip: `198.51.100.${++n}` });
  try {
    const { secret, uri } = (await owner.post('/me/second/start')).body;
    assert.ok(uri.includes(secret));
    assert.equal((await owner.post('/me/second/finish', { code: '000000' })).code, 'code');
    const { codes } = (await owner.post('/me/second/finish', { code: codeNow(s, secret) })).body;
    assert.equal(codes.length, 10);
    assert.ok(!JSON.stringify(s.app.db.all('SELECT codes FROM people')).includes(codes[0].replace('-', '')));

    const b = fresh(), who = { email: OWNER.email, password: OWNER.password };
    assert.equal((await b.post('/signin', who)).code, 'second');
    assert.equal((await b.post('/signin', { ...who, password: 'wrong wrong wrong', code: codeNow(s, secret, 1) })).code, 'wrong');
    assert.equal((await b.post('/signin', { ...who, code: codeNow(s, secret) })).code, 'code'); // was used to set it up
    s.clock.t += 30000;
    const code = codeNow(s, secret);
    assert.equal((await b.post('/signin', { ...who, code })).status, 200);
    assert.equal((await fresh().post('/signin', { ...who, code })).code, 'code'); // seen over the shoulder: too late

    const c = fresh(), r = await c.post('/signin', { ...who, code: codes[3].toLowerCase() });
    assert.equal(r.body.left, 9);
    assert.equal((await fresh().post('/signin', { ...who, code: codes[3] })).code, 'code');
    const more = (await c.post('/me/codes', { password: OWNER.password })).body.codes;
    assert.equal((await fresh().post('/signin', { ...who, code: codes[4] })).code, 'code');
    assert.equal((await fresh().post('/signin', { ...who, code: more[0] })).status, 200);

    // Another phone: the password, then the new code. Until that is typed, the old phone goes on working.
    assert.equal((await c.post('/me/second/start')).code, 'password');
    const other = (await c.post('/me/second/start', { password: OWNER.password })).body.secret;
    s.clock.t += 30000;
    assert.equal((await fresh().post('/signin', { ...who, code: codeNow(s, secret) })).status, 200);
    assert.equal((await c.post('/me/second/finish', { code: codeNow(s, other) })).body.codes.length, 10);
    s.clock.t += 30000;
    assert.equal((await fresh().post('/signin', { ...who, code: codeNow(s, secret) })).code, 'code');
    assert.equal((await fresh().post('/signin', { ...who, code: more[1] })).code, 'code');

    assert.equal((await c.post('/me/second/off', {})).code, 'password');
    assert.equal((await c.post('/me/second/off', { password: OWNER.password })).status, 204);
    assert.equal((await fresh().post('/signin', who)).status, 200);
  } finally { await s.close(); }
});

test('a session that is not fresh needs the password to set up a second step', async () => {
  const { s, owner } = await ready();
  try {
    s.clock.t += 20 * MIN;
    assert.equal((await owner.post('/me/second/start')).code, 'password');
    assert.equal((await owner.post('/me/second/start', { password: OWNER.password })).status, 200);
  } finally { await s.close(); }
});

test('a new password ends every session', async () => {
  const { s, owner } = await ready();
  try {
    const other = browser(s);
    await other.post('/signin', { email: OWNER.email, password: OWNER.password });
    assert.equal((await owner.post('/me/password', { password: 'wrong wrong wrong', next: 'eight loud lanterns' })).code, 'password');
    const old = owner.jar.get('__Host-session');
    assert.equal((await owner.post('/me/password', { password: OWNER.password, next: 'eight loud lanterns' })).status, 200);
    assert.equal((await owner.get('/overview')).status, 200);
    assert.equal((await other.get('/overview')).code, 'signin');
    other.jar.set('__Host-session', old);
    assert.equal((await other.get('/overview')).code, 'signin');
    assert.equal((await browser(s).post('/signin', { email: OWNER.email, password: OWNER.password })).code, 'wrong');
  } finally { await s.close(); }
});

test('invitations: once, for 48 hours, only by an owner with the password', async () => {
  const { s, owner } = await ready(), password = OWNER.password;
  try {
    assert.equal((await owner.post('/people/invite', { email: 'tom@aurora.example', role: 'editor' })).code, 'password');
    assert.equal((await owner.post('/people/invite', { email: 'tom@aurora.example', role: 'king', password })).code, 'role');
    const first = (await owner.post('/people/invite', { email: 'tom@aurora.example', role: 'editor', password })).body.link;
    const link = (await owner.post('/people/invite', { email: 'Tom@aurora.example', role: 'editor', password })).body.link.split('#join=')[1];
    const tom = browser(s);
    assert.equal((await tom.post('/link', { link: first.split('#join=')[1] })).code, 'link'); // a newer one replaces it
    assert.equal((await tom.post('/link', { link })).body.email, 'tom@aurora.example');
    assert.equal((await tom.post('/join', { link, name: '', password: 'three green boats' })).code, 'name');
    const both = await Promise.all([tom.post('/join', { link, name: 'Tom Berg', password: 'three green boats' }), browser(s).post('/join', { link, name: 'Tim', password: 'three green boats' })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 410]);

    const editor = browser(s);
    await editor.post('/signin', { email: 'tom@aurora.example', password: 'three green boats' });
    assert.equal((await editor.get('/releases')).status, 200);
    for (const path of ['/people']) assert.equal((await editor.get(path)).code, 'role');
    for (const path of ['/people/invite', '/people/1/role', '/people/1/remove', '/settings/keys', '/settings/keys/x/remove', '/uploads/elsewhere', '/settings/second']) assert.equal((await editor.post(path, { password: 'three green boats' })).code, 'role', path);

    const late = (await owner.post('/people/invite', { email: 'eva@aurora.example', role: 'owner', password })).body.link.split('#join=')[1];
    s.clock.t += 48 * HOUR + 1000;
    assert.equal((await tom.post('/join', { link: late, name: 'Eva', password: 'three green boats' })).code, 'link');
  } finally { await s.close(); }
});

test('people: roles, removing, a lost password, a lost phone, the last owner', async () => {
  const { s, owner } = await ready(), password = OWNER.password, tom = browser(s);
  try {
    const link = (await owner.post('/people/invite', { email: 'tom@aurora.example', role: 'editor', password })).body.link.split('#join=')[1];
    await tom.post('/join', { link, name: 'Tom Berg', password: 'three green boats' });
    const { secret } = (await tom.post('/me/second/start')).body;
    await tom.post('/me/second/finish', { code: codeNow(s, secret) });
    const id = (await owner.get('/people')).body.people.find((p) => p.name === 'Tom Berg').id;

    assert.equal((await owner.post('/people/1/role', { role: 'editor', password })).code, 'last');
    assert.equal((await owner.post('/people/1/remove', { password })).code, 'last');
    assert.equal((await owner.post(`/people/${id}/remove`, { password: 'wrong wrong wrong' })).code, 'password');

    // A lost password: the link sets a new one, the code from the phone is still asked for.
    const lost = (await owner.post(`/people/${id}/link`, { password })).body.link.split('#join=')[1];
    const joined = await browser(s).post('/join', { link: lost, password: 'four green boats' });
    assert.deepEqual([joined.body.me, joined.body.signin], [null, true]);
    assert.equal((await tom.get('/overview')).code, 'signin');
    assert.equal((await tom.post('/signin', { email: 'tom@aurora.example', password: 'four green boats' })).code, 'second');
    // A lost phone.
    assert.equal((await owner.post(`/people/${id}/second-off`, { password })).status, 204);
    assert.equal((await tom.post('/signin', { email: 'tom@aurora.example', password: 'four green boats' })).status, 200);

    assert.equal((await owner.post(`/people/${id}/role`, { role: 'owner', password })).status, 204);
    assert.equal((await owner.post('/people/1/role', { role: 'editor', password })).status, 204);
    assert.equal((await owner.get('/people')).code, 'role');
    assert.equal((await tom.post('/people/1/remove', { password: 'four green boats' })).status, 204);
    assert.equal((await owner.get('/overview')).code, 'signin');
  } finally { await s.close(); }
});

test('an owner can demand the second step from everybody', async () => {
  const { s, owner } = await ready(), password = OWNER.password, tom = browser(s);
  try {
    const link = (await owner.post('/people/invite', { email: 'tom@aurora.example', role: 'editor', password })).body.link.split('#join=')[1];
    await tom.post('/join', { link, name: 'Tom Berg', password: 'three green boats' });
    assert.equal((await owner.post('/settings/second', { on: true, password })).code, 'first');
    const { secret } = (await owner.post('/me/second/start')).body;
    await owner.post('/me/second/finish', { code: codeNow(s, secret) });
    assert.equal((await owner.post('/settings/second', { on: true, password })).status, 204);
    assert.equal((await tom.get('/releases')).code, 'needs-second');
    assert.equal((await tom.get('/state')).body.demanded, true);
    const mine = (await tom.post('/me/second/start')).body.secret;
    await tom.post('/me/second/finish', { code: codeNow(s, mine) });
    assert.equal((await tom.get('/releases')).status, 200);
    assert.equal((await tom.post('/me/second/off', { password: 'three green boats' })).code, 'demanded');
  } finally { await s.close(); }
});

test('the link made on the server itself lets an owner back in who lost everything', async () => {
  const { s, owner } = await ready();
  try {
    const { secret } = (await owner.post('/me/second/start')).body;
    await owner.post('/me/second/finish', { code: codeNow(s, secret) });
    assert.equal(s.app.auth.resetLink('nobody@aurora.example'), undefined);
    const { link } = s.app.auth.resetLink(OWNER.email), b = browser(s);
    const back = await b.post('/join', { link, password: 'nine small islands' });
    assert.equal(back.body.me.second, false);
    assert.equal((await b.get('/overview')).status, 200);
    assert.equal((await owner.get('/overview')).code, 'signin');
    assert.equal((await b.get('/activity')).body.entries[0].what, 'me.reset');
  } finally { await s.close(); }
});

test('a request that was held open has the rights of its end, not of its beginning', async () => {
  const { s, owner } = await ready();
  try {
    const rogue = await joined(s, owner, { email: 'rogue@aurora.example', name: 'Rogue', role: 'owner', password: 'three green boats' });
    const late = held(s, rogue, '/people/invite', { email: 'late@elsewhere.example', role: 'owner', password: 'three green boats' });
    const old = browser(s), stranger = newKey();
    await old.post('/signin', { email: OWNER.email, password: OWNER.password });
    const key = held(s, old, '/settings/keys', { key: stranger.raw, password: OWNER.password });
    await pause(100);
    const id = (await owner.get('/people')).body.people.find((p) => p.name === 'Rogue').id;
    assert.equal((await owner.post(`/people/${id}/remove`, { password: OWNER.password })).status, 204);
    assert.equal((await owner.post('/me/password', { password: OWNER.password, next: 'eight loud lanterns' })).status, 200);
    assert.match(await late.finish(), /^HTTP\/1.1 401 /);
    assert.match(await key.finish(), /^HTTP\/1.1 401 /);
    assert.equal((await owner.get('/settings')).body.keys.length, 1);
    assert.deepEqual((await owner.get('/people')).body.links, []);
  } finally { await s.close(); }
});

test('rights that end while the password is being checked', async () => {
  const { s, owner } = await ready(), { auth, db } = s.app;
  try {
    const eva = await joined(s, owner, { email: 'eva@aurora.example', name: 'Eva', role: 'owner', password: 'three green boats' });
    const hash = await hashPassword('four green boats', { N: 1024, r: 8, p: 1 }), mara = auth.who(owner.jar.get('__Host-session')), who = auth.who(eva.jar.get('__Host-session'));
    let check = auth.confirm(who, 'three green boats');
    auth.setRole(mara, who.id, 'editor');
    await assert.rejects(check, { code: 'role' });
    check = auth.confirm(auth.who(eva.jar.get('__Host-session')), 'three green boats');
    const inside = assert.rejects(auth.signIn({ email: 'eva@aurora.example', password: 'three green boats' }, { ip: '192.0.2.1' }), { code: 'wrong' });
    db.run('UPDATE people SET password = ? WHERE id = ?', hash, who.id); // as when she sets a new one elsewhere
    await assert.rejects(check, { code: 'signin' });
    await inside;
    const last = auth.setPassword(mara, { password: OWNER.password, next: 'eight loud lanterns' });
    auth.signOut(mara);
    await assert.rejects(last, { code: 'signin' });
  } finally { await s.close(); }
});

test('nobody keeps a request open', async () => {
  const { s, owner } = await ready({ patience: 150 });
  try {
    const began = Date.now(), slow = held(s, owner, '/me/name', { name: 'Mara L.' });
    assert.equal(await slow.answer(), '');
    assert.ok(Date.now() - began < 3000);
  } finally { await s.close(); }
});

test('links end with the rights of the person who made them, and with a new password', async () => {
  const { s, owner } = await ready(), password = OWNER.password, boats = 'three green boats';
  const link = async (b, path, body) => (await b.post(path, body)).body.link.split('#join=')[1], use = async (l) => (await browser(s).post('/link', { link: l })).status;
  try {
    const rogue = await joined(s, owner, { email: 'rogue@aurora.example', name: 'Rogue', role: 'owner', password: boats }), id = async (name) => (await owner.get('/people')).body.people.find((p) => p.name === name).id;
    const spare = await link(rogue, '/people/invite', { email: 'spare@elsewhere.example', role: 'owner', password: boats }), mine = await link(owner, '/people/invite', { email: 'olu@aurora.example', role: 'editor', password });
    assert.equal((await owner.get('/people')).body.links.find((l) => l.email === 'spare@elsewhere.example').maker, await id('Rogue'));
    assert.equal(await use(spare), 200);
    await owner.post(`/people/${await id('Rogue')}/role`, { role: 'editor', password });
    assert.deepEqual([await use(spare), await use(mine)], [410, 200]);
    assert.deepEqual((await owner.get('/activity')).body.entries[0].before, { role: 'owner', links: 'spare@elsewhere.example' });
    await owner.post(`/people/${await id('Rogue')}/role`, { role: 'owner', password });
    const again = await link(rogue, '/people/invite', { email: 'spare@elsewhere.example', role: 'owner', password: boats });
    await owner.post(`/people/${await id('Rogue')}/remove`, { password });
    assert.equal(await use(again), 410);

    const eva = await joined(s, owner, { email: 'eva@aurora.example', name: 'Eva', password: boats }), lost = await link(owner, `/people/${await id('Eva')}/link`, { password });
    assert.equal((await eva.post('/me/password', { password: boats, next: 'four green boats' })).status, 200);
    assert.equal(await use(lost), 410); // she found it again herself
    const other = await link(owner, `/people/${await id('Eva')}/link`, { password }), reset = s.app.auth.resetLink('eva@aurora.example').link;
    assert.equal((await browser(s).post('/join', { link: reset, password: 'five green boats' })).status, 200);
    assert.equal(await use(other), 410);
  } finally { await s.close(); }
});

test('a crowd at the door does not keep out people the server knows', async () => {
  const { s, owner } = await ready({ proxy: 'x-forwarded-for', cost: { N: 16384, r: 8, p: 1 } });
  try {
    const right = { email: OWNER.email, password: OWNER.password };
    const wrong = (ip) => browser(s, { ip }).post('/signin', { email: `${ip}@nobody.example`, password: 'wrong wrong wrong' }).then((r) => r.status);
    const crowd = Array.from({ length: 120 }, (_, i) => wrong(`203.0.113.${i}`));
    await pause(60);
    const same = await Promise.all(Array.from({ length: 8 }, () => wrong('192.0.2.9')));
    await owner.post('/signout');
    assert.equal((await owner.post('/signin', right)).status, 200);
    assert.equal((await owner.post('/people/invite', { email: 'tom@aurora.example', role: 'editor', password: OWNER.password })).status, 200);
    const all = await Promise.all(crowd);
    assert.ok(all.includes(503) && same.includes(503), `${all} ${same}`);
    assert.equal(await wrong('192.0.2.9'), 401); // was sent away eight times because the server was busy: not counted as wrong
  } finally { await s.close(); }
});

test('signing in does not wipe out the wrong tries at others from the same address', async () => {
  const { s, owner } = await ready({ proxy: 'x-forwarded-for' });
  try {
    await joined(s, owner, { email: 'ed@aurora.example', name: 'Ed', password: 'three green boats', ip: '203.0.113.200' });
    let guesses = 0;
    const from = s.clock.t, ip = '203.0.113.5';
    for (let i = 0; i < 2000 && s.clock.t < from + HOUR; i++) {
      const own = i % 3 === 2, r = await browser(s, { ip }).post('/signin', own ? { email: 'ed@aurora.example', password: 'three green boats' } : { email: `x${i}@aurora.example`, password: 'guess guess guess' });
      if (r.status === 401) guesses++; else if (r.status === 429) s.clock.t += r.body.error.wait * 1000;
    }
    assert.ok(guesses < 25, `${guesses} guesses in an hour`);
  } finally { await s.close(); }
});

test('names in the activity log: one person each, with the address', async () => {
  const { s, owner } = await ready();
  try {
    const ed = await joined(s, owner, { email: 'ed@aurora.example', name: 'Ed', password: 'three green boats' });
    for (const name of [OWNER.name, ' mara  LIND ', 'The server', 'the plan']) assert.equal((await ed.post('/me/name', { name })).code, 'name', name);
    assert.equal((await ed.post('/me/name', { name: 'Ed Stone' })).status, 204);
    const { link } = (await owner.post('/people/invite', { email: 'mal@aurora.example', role: 'editor', password: OWNER.password })).body;
    assert.equal((await browser(s).post('/join', { link: link.split('#join=')[1], name: 'Mara Lind', password: 'three green boats' })).code, 'name');
    const [first] = (await ed.get('/activity')).body.entries.filter((e) => e.what === 'me.name');
    assert.deepEqual([first.who, first.email, first.person], ['Ed', 'ed@aurora.example', 2]);
  } finally { await s.close(); }
});

test('limits: a clock that was wrong for a moment locks nobody out', () => {
  let t = 1e12;
  const l = limits(() => t), year = 365 * 24 * HOUR;
  t += year;
  for (let i = 0; i < 9; i++) { l.take('a', 5, 6e5); l.wrong('b', 5, 15 * MIN); l.drip('c', 5, 1000); }
  assert.ok(l.take('a', 5, 6e5) && l.wait('b') && l.drip('c', 5, 1000));
  t -= year;
  assert.deepEqual([l.take('a', 5, 6e5), l.wait('b'), l.drip('c', 5, 1000)], [0, 0, 0]);
});

test('limits: a try that is taken back leaves the others, and time forgives', () => {
  let t = 1e12;
  const l = limits(() => t), own = l.wrong('a', 5, 15 * MIN);
  for (let i = 0; i < 4; i++) l.wrong('a', 5, 15 * MIN);
  assert.equal(l.wait('a'), 15);
  own();
  assert.equal(l.wait('a'), 0);
  l.wrong('a', 5, 15 * MIN);
  assert.equal(l.wait('a'), 15); // four are still there
  t += 2 * HOUR; l.wrong('a', 5, 15 * MIN);
  assert.equal(l.wait('a'), 0);
  const c = crowd();
  for (let i = 0; i < 49; i++) c.add('10.0.0.1');
  assert.equal(c.one(), false);
  c.add('10.0.0.1');
  assert.equal(c.one(), true);
  for (let i = 0; i < 20; i++) c.add(`192.0.2.${i}`);
  assert.equal(c.one(), false);
});

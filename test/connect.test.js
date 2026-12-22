// Adding a mailbox in the apps, without the screen: a stand-in engine that can be slow, refuse, and name another person.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const calls = []; // [method, params]
let say, answers = {}, accounts = [];
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.aerogram = {
  platform: 'windows', listen: (fn) => { say = (m) => fn(JSON.stringify(m)); },
  async post(text) {
    const { id, method, params } = JSON.parse(text);
    calls.push([method, params]);
    if (method === 'init') return say({ id, result: { accounts, messages: [], settings: {} } });
    try { say({ id, result: (typeof answers[method] === 'function' ? await answers[method](params) : answers[method]) ?? null }); } catch (error) { say({ id, error }); }
  },
};
const live = await import('../js/live.js');
const { Connecting, fieldOf, valid, badServer, freeLabel, secretName } = await import('../js/views/connect.js');
const { providerById } = await import('../js/data/providers.js');
await live.start();

const SECRET = 'app-password-1', srv = (host, port, security = 'SSL/TLS') => ({ host, port, security });
const own = { provider: 'imap', name: 'Other (IMAP)', signIn: false, password: true, cannot: null, guessed: true, source: 'none', help: {}, others: [], imap: srv('imap.x.example', 993), smtp: srv('smtp.x.example', 465), dav: {} };
const google = { provider: 'gmail', name: 'Gmail', signIn: true, password: true, cannot: null, source: 'table', help: { password: { when: 'always', name: 'app password' } }, others: [], imap: srv('imap.gmail.com', 993), smtp: srv('smtp.gmail.com', 465), dav: {} };
const later = () => { let done, fail; const p = new Promise((a, b) => { done = a; fail = b; }); return { p, done, fail }; };
const tick = () => new Promise((r) => { setTimeout(r, 3); });
const sent = (method) => calls.filter(([m]) => m === method).map(([, p]) => p);
const begin = async (a = {}, have = []) => { answers = a; accounts = have; await live.start(); calls.length = 0; return new Connecting(); };

test('a password mailbox: guessed servers are shown, tested, added, and the password is gone', async () => {
  const j = await begin({ discover: own, test: { ok: true }, addAccount: { id: 'a9', needs: [] } });
  j.type('me@x.example');
  await j.look();
  assert.deepEqual([j.step, j.form, j.imap.host], ['password', true, 'imap.x.example']);
  await j.check();
  assert.match(j.errors.password.message, /Enter the password/);
  assert.equal(sent('test').length, 0);
  j.set({ password: SECRET, imap: srv(' mail.x.example ', '143', 'STARTTLS'), dav: { calendar: 'https://dav.x.example/', contacts: '' } });
  assert.equal(await j.check(), true);
  assert.equal(j.step, 'options');
  assert.deepEqual(sent('test')[0], { email: 'me@x.example', provider: 'imap', user: '', password: SECRET, imap: srv('mail.x.example', 143, 'STARTTLS'), smtp: srv('smtp.x.example', 465), dav: { calendar: 'https://dav.x.example/', contacts: null } });
  assert.deepEqual([j.offers('calendar'), j.offers('contacts')], [true, false]);
  await j.add();
  assert.deepEqual([j.step, j.id, j.password], ['done', 'a9', '']);
  assert.deepEqual(sent('addAccount')[0].sync, { range: 'quarter', calendar: true, contacts: false });
  assert.ok(!JSON.stringify(j).includes(SECRET));
});

test('what is wrong stands at its field', async () => {
  const j = await begin({ discover: own });
  j.type('me@x.example'); await j.look(); j.password = SECRET;
  const refusals = [
    [{ ok: false, where: 'imap', server: 'imap.x.example', code: 'signin', reason: 'password', message: 'No.' }, 'password'],
    [{ ok: false, where: 'smtp', server: 'smtp.x.example', code: 'server', reason: 'port', message: 'No port.' }, 'smtp'],
    [{ ok: false, where: 'imap', code: 'server', reason: 'name', message: 'No server.' }, 'imap'],
    [{ ok: false, code: 'offline', reason: 'offline', message: 'You are offline.' }, 'step'],
  ];
  for (const [r, at] of refusals) { answers.test = r; assert.equal(await j.check(), false); assert.deepEqual(Object.keys(j.errors), [at], r.message); assert.equal(j.errors[at].message, r.message); assert.equal(j.step, 'password'); }
  j.set({ imap: srv('imap x', 993), dav: { calendar: 'calendar.x.example', contacts: '' } });
  calls.length = 0; await j.check();
  assert.deepEqual([Object.keys(j.errors).sort(), sent('test').length], [['dav', 'imap'], 0]);
});

test('a thrown answer finds its field by the server it names', () => {
  const servers = { imap: srv('in.x.example', 993), smtp: srv('out.x.example', 465) };
  assert.equal(fieldOf({ message: 'There is no server called out.x.example. Check the spelling.', reason: 'name' }, servers), 'smtp');
  assert.equal(fieldOf({ message: 'There is no server called in.x.example. Check the spelling.', reason: 'name' }, servers), 'imap');
  assert.equal(fieldOf({ message: 'Something else.' }, servers), 'step');
  assert.equal(fieldOf({ message: 'No.', reason: 'password', where: 'smtp' }, servers), 'password');
});

test('looking up can be stopped, and its late answer changes nothing', async () => {
  const slow = later(), j = await begin({ discover: () => slow.p });
  j.type('me@x.example');
  const looking = j.look();
  assert.equal(j.busy, 'look');
  j.stop();
  slow.done(own); await looking;
  assert.deepEqual([j.step, j.busy, j.found], ['address', '', null]);
  assert.equal(sent('cancelDiscover').length, 1);
});

test('an address that is wrong or already here never reaches the engine', async () => {
  const j = await begin({ discover: own }, [{ id: 'a1', email: 'Me@X.example', label: 'Work', color: '#0a63c9', folders: [] }]);
  for (const [email, text] of [['', /Enter the address/], ['me@', /full address/], ['me@x.example', /already added as Work/]]) { j.type(email); await j.look(); assert.match(j.errors.email.message, text); }
  assert.equal(sent('discover').length, 0);
});

test('Google: the browser opens at once, another person is asked about, calendar and contacts follow', async () => {
  const more = later(), j = await begin({ discover: google, signIn: { ticket: 't1', email: 'other@gmail.com', name: 'Other' }, addAccount: { id: 'a2', needs: ['calendar', 'contacts'] }, allow: () => more.p });
  j.type('me@gmail.com'); await j.look();
  assert.deepEqual([j.step, j.address], ['other', 'other@gmail.com']);
  answers.signIn = { ticket: 't2', email: 'ME@gmail.com', name: 'Me' };
  await j.signIn();
  assert.deepEqual(sent('cancelSignIn'), [{ ticket: 't1' }]);
  assert.deepEqual([j.step, j.opts.name], ['options', 'Me']);
  await j.add(); await tick();
  assert.deepEqual([j.step, j.busy], ['done', 'allow']);
  more.done({ calendar: true, contacts: false }); await tick();
  assert.deepEqual([j.busy, j.missing], ['', ['contacts']]);
  assert.deepEqual(sent('addAccount')[0].ticket, 't2');
});

test('stop waiting for the browser: the next try waits for the end of the first, a late ticket is thrown away', async () => {
  const first = later(), end = later(), j = await begin({ discover: google, signIn: () => first.p, cancelSignIn: () => end.p });
  j.type('me@gmail.com'); const one = j.look(); await tick();
  assert.equal(j.busy, 'browser');
  j.stop();
  answers.signIn = { ticket: 't2', email: 'me@gmail.com' };
  const two = j.signIn(); await tick();
  assert.equal(sent('signIn').length, 1); // not yet
  end.done({ ok: true }); await two;
  assert.equal(sent('signIn').length, 2);
  first.done({ ticket: 't1', email: 'me@gmail.com' }); await one; await tick();
  assert.deepEqual(sent('cancelSignIn').map((p) => p?.ticket), [undefined, 't1']);
  assert.deepEqual([j.step, j.ticket.ticket], ['options', 't2']);
});

test('a refusal in the browser is said, a stop is not', async () => {
  const no = (e) => () => { throw e; }, j = await begin({ discover: google, signIn: no({ code: 'cancelled', reason: 'denied', message: 'You did not allow access at Google.' }) });
  j.type('me@gmail.com'); await j.look();
  assert.match(j.errors.step.message, /did not allow/);
  answers.signIn = no({ code: 'cancelled', reason: 'cancelled', message: 'Signing in was stopped.' });
  await j.signIn();
  assert.deepEqual([j.step, j.errors, j.busy], ['sign-in', {}, '']);
});

test('no way in: the reason stays on the screen, and there is a way back', async () => {
  const j = await begin({ providers: { outlook: { signIn: false, password: false, cannot: 'This version of the app cannot sign in with Microsoft yet.' }, icloud: { signIn: false, password: true, cannot: null } } });
  await j.pick('outlook');
  assert.deepEqual([j.step, j.found.cannot], ['cannot', 'This version of the app cannot sign in with Microsoft yet.']);
  j.back();
  assert.deepEqual([j.step, j.provider], ['address', null]);
  await j.pick('icloud'); // needs the address first
  assert.deepEqual([j.step, j.provider], ['address', 'icloud']);
});

test('a sign-in that ended after the app was started again goes on at the choices', async () => {
  const j = await begin();
  j.came({ for: 'add', provider: 'gmail', ticket: 't7', email: 'me@gmail.com', name: 'Me' });
  assert.deepEqual([j.step, j.address, j.params().ticket], ['options', 'me@gmail.com', 't7']);
  const twin = await begin({}, [{ id: 'a1', email: 'me@gmail.com', label: 'Mine', color: '#0a63c9', folders: [] }]);
  twin.came({ provider: 'gmail', ticket: 't8', email: 'me@gmail.com' }); await tick();
  assert.match(twin.errors.step.message, /already added as Mine/);
  assert.deepEqual(sent('cancelSignIn'), [{ ticket: 't8' }]);
});

test('a closed dialog finishes adding, says how it ended, and then forgets the secrets', async () => {
  const slow = later(), told = [], j = await begin({ discover: own, test: { ok: true }, addAccount: () => slow.p });
  j.told = (text) => told.push(text);
  j.type('me@x.example'); await j.look(); j.password = SECRET; await j.check();
  const adding = j.add(); j.leave();
  assert.equal(j.busy, 'add');
  slow.done({ id: 'a5', needs: [] }); await adding;
  assert.deepEqual([told, j.password], [['me@x.example added'], '']);
  answers.addAccount = () => { throw { code: 'offline', message: 'You are offline.' }; };
  const k = new Connecting(); k.told = (text) => told.push(text);
  k.type('you@x.example'); await k.look(); k.password = SECRET; await k.check(); k.leave(); await k.add();
  assert.match(told[1], /you@x\.example was not added/);
  assert.equal(k.password, '');
});

test('names, ports and addresses are read as people write them', () => {
  for (const [email, ok] of [[' me@x.example ', true], ['me x@y.example', false], ['me@', false], ['@x.example', false], ['<me@x.example>', false]]) assert.equal(valid(email), ok, email);
  assert.equal(badServer(srv('imap.x.example', '993')), '');
  assert.match(badServer(srv('https://x', 993)), /server name/);
  assert.match(badServer(srv('x.example', 'abc')), /port/);
  assert.equal(freeLabel(providerById('imap'), 'me@boats.example'), 'Boats');
  assert.equal(secretName({ password: { when: 'always', name: 'app password' } }), 'app password');
  assert.equal(secretName({}), 'password');
});

test('the preview has no field for a password, a code or a key', () => {
  const src = readFileSync(new URL('../js/views/accounts.js', import.meta.url), 'utf8'), cut = (name) => { const i = src.search(new RegExp(`function ${name}\\b`)); assert.ok(i > 0, name); return src.slice(i, src.indexOf('\n}\n', i)); };
  assert.doesNotMatch(cut('AddAccount'), /<\$\{(Password|Servers)\}|type="password"/);
  const places = [...src.matchAll(/type="password"|<\$\{Password\}/g)].map((m) => [...src.slice(0, m.index).matchAll(/^(?:export )?(?:function|const) ([A-Z]\w+)/gm)].at(-1)[1]);
  assert.deepEqual([...new Set(places)].sort(), ['AccountServers', 'Connect', 'Password', 'SignInAgain']); // all four are opened only `if (backend)`
});

test('the licences: every library of the interface and the engine is named with its text', async () => {
  const { LICENCES } = await import('../js/data/licences.js'), at = (n) => LICENCES.find((x) => x.name === n), root = new URL('../', import.meta.url);
  for (const x of LICENCES) assert.ok(x.name && x.licence && x.text.length > 100, x.name);
  const own = [...readFileSync(new URL('vendor/LICENSES.md', root), 'utf8').matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  for (const h of own) assert.ok(LICENCES.some((x) => h.startsWith(x.name)), `${h} is missing in js/data/licences.js`);
  for (const name of Object.keys(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).dependencies || {})) {
    const dir = new URL(`node_modules/${name}/`, root), file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
    assert.ok(at(name), `${name} is missing in js/data/licences.js`);
    if (file) assert.equal(at(name).text, readFileSync(new URL(file, dir), 'utf8').trim(), name);
  }
});

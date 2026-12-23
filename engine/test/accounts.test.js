// Accounts and sign-in without a network: made-up Google and Microsoft endpoints, DNS and web servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nodeHost } from '../host/node.js';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { keyedLock, MailError, sleep } from '../src/util.js';
import { createAccounts } from '../src/accounts.js';
import { createDiscovery, isPublic, publicName, readConfig } from '../src/discover.js';
import { oauthProblem, serviceOf } from '../src/auth/oauth.js';
import { explain, namesFor, reasonOf, tlsFor } from '../src/auth/check.js';
import { providerById, settingsFor } from '../../js/data/providers.js';

const SERVICES = { google: { desktop: { clientId: 'g-id', clientSecret: 'g-secret' }, android: { clientId: 'g-phone' } }, microsoft: { clientId: 'm-id' } };
const bytes = (x) => new TextEncoder().encode(typeof x === 'string' ? x : JSON.stringify(x));
const answer = (status, body, headers = {}) => ({ status, headers, body: bytes(body) });
const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
const code = (c, reason) => (e) => { assert.ok(e instanceof MailError, String(e?.stack)); assert.equal(e.code, c, e.message); if (reason) assert.equal(e.reason, reason, e.message); return true; };

/** The part with a real database, and a web and browser played by the test. */
async function setup({ services = SERVICES, platform = 'test', web = async () => answer(404, {}), browser, resolve = async () => [], more = {}, vault = new Map(), dir = mkdtempSync(join(tmpdir(), 'aero-acc-')) } = {}) {
  const base = nodeHost({ dir, services, platform }), asked = [], logs = [], events = [], passes = [];
  const host = {
    ...base, resolve,
    http: async (url, options = {}) => { const form = options.body ? Object.fromEntries(new URLSearchParams(options.body)) : null; asked.push({ url, ...options, form }); return web(url, form, options); },
    secrets: { get: async (k) => vault.get(k) ?? null, set: async (k, v) => { vault.set(k, v); }, remove: async (k) => { vault.delete(k); } },
    redirectFor: async (p) => (p === 'microsoft' ? 'http://localhost:4711' : 'http://127.0.0.1:4711'),
    signIn: async (url, redirect) => (browser || allow)(new URL(url), redirect), cancelled: 0, cancelSignIn() { this.cancelled++; }, log: (level, text) => logs.push(text), ...more,
  };
  const db = await openDb(host), store = createStore({ db, emit: (e, d) => events.push([e, d]) }), lock = keyedLock(), parts = { sync: { syncAccount: async (a) => { passes.push(a.id); } } };
  await store.firstRun();
  const ctx = { host, db, store, lock, parts, emit: (e, d) => events.push([e, d]), log: host.log, change: (ops, o) => store.apply(ops, o), status: (id, state) => events.push(['status', { id, state }]), fail: (id, e) => events.push(['fail', e]) };
  const accounts = parts.accounts = createAccounts(ctx);
  await accounts.start();
  return { dir, host, db, store, ctx, accounts, asked, logs, events, passes, vault, m: accounts.methods, tokens: () => asked.filter((x) => x.form?.grant_type) };
}
/** The browser of somebody who agrees to everything. */
function allow(url, redirect) { const back = new URL(redirect); back.searchParams.set('code', 'the-code'); back.searchParams.set('state', url.searchParams.get('state')); allow.last = url; return back.href; }

/** Google: remembers PKCE, hands out numbered tokens. */
function google({ email = 'robin@gmail.com', scope, life = 3600 } = {}) {
  const g = { n: 0, refreshes: 0, fail: null, email, revoked: [], profile: 200 };
  g.web = async (url, form) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      if (g.wait) await g.wait;
      if (g.fail) return g.fail;
      if (form.grant_type === 'refresh_token') { g.refreshes++; return answer(200, { access_token: `at-${++g.n}`, expires_in: life, token_type: 'Bearer', ...(g.rotate && { refresh_token: `rt-${g.n}` }) }); }
      g.verifier = form.code_verifier;
      const asked = allow.last.searchParams.get('scope'), who = asked.includes('openid') ? { id_token: jwt({ email: g.email, sub: 'g-1', aud: 'g-id', nonce: allow.last.searchParams.get('nonce') }) } : {};
      return answer(200, { access_token: `at-${++g.n}`, refresh_token: `rt-${g.n}`, expires_in: life, scope: g.scope ?? scope ?? asked, ...who });
    }
    if (url.startsWith('https://gmail.googleapis.com/')) return answer(g.profile, g.profile === 200 ? { emailAddress: g.email } : { error: { status: 'FAILED_PRECONDITION' } });
    if (url === 'https://oauth2.googleapis.com/revoke') { g.revoked.push(form.token); return answer(200, {}); }
    return answer(404, {});
  };
  return g;
}
function microsoft({ mail = 'robin@northline.example', upn = 'r.hale@northline.example', oid = 'o-1' } = {}) {
  const g = { n: 0, inbox: 200, fail: null, mail, upn, oid };
  g.web = async (url, form) => {
    if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
      if (g.fail) return g.fail;
      return answer(200, { access_token: `mt-${++g.n}`, refresh_token: `mr-${g.n}`, expires_in: 3600, scope: 'Mail.ReadWrite Mail.Send User.Read Calendars.ReadWrite Contacts.ReadWrite', id_token: jwt({ preferred_username: g.upn, name: 'Robin', oid: g.oid }) });
    }
    if (url.includes('/me?')) return answer(200, { mail: g.mail, userPrincipalName: g.upn, displayName: 'Robin Hale' });
    if (url.includes('/me/mailFolders/inbox')) return answer(g.inbox, g.inbox === 200 ? { id: 'x' } : { error: { code: g.problem || '' } });
    return answer(404, {});
  };
  return g;
}
/** A Google account that is already in the app (adding one for real needs a mail server, see accounts-server.test.js). */
async function saved(x, { id = 'acc-1', email = 'robin@gmail.com', set = {}, priv = {} } = {}) {
  const got = Date.now() - 600000;
  x.vault.set(`${id}/tokens`, JSON.stringify({ service: 'google', access: 'at-old', refresh: 'rt-old', got, expires: got + 3600000, scope: 'https://mail.google.com/', asked: ['https://mail.google.com/'], can: { mail: true, calendar: false, contacts: false }, ...set }));
  await x.store.apply([{ kind: 'add', c: 'accounts', item: { id, provider: 'gmail', email, label: 'Gmail', sync: {}, private: { user: email, auth: 'oauth', oauth: 'google', imap: { host: 'imap.gmail.com', port: 993, security: 'SSL/TLS' }, smtp: { host: 'smtp.gmail.com', port: 465, security: 'SSL/TLS' }, dav: { calendar: 'https://c.example/', contacts: 'https://k.example/' }, sync: { days: 90, calendar: false, contacts: false }, ...priv } } }], { from: 'server' });
  return id;
}

// --- signing in ------------------------------------------------------------------------------------------------
test('signing in uses PKCE and state, asks Google for mail only, and keeps the tokens in the engine', async () => {
  const g = google(), x = await setup({ web: g.web }), got = await x.m.signIn({ provider: 'gmail', email: ' Robin@gmail.com' }), q = allow.last.searchParams;
  assert.deepEqual([got.email, got.name], ['robin@gmail.com', '']);
  assert.equal(q.get('scope'), 'https://mail.google.com/');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.ok(g.verifier.length >= 43 && g.verifier.length <= 128);
  assert.equal(q.get('code_challenge'), createHash('sha256').update(g.verifier).digest('base64url'));
  assert.ok(q.get('state').length >= 32 && q.get('login_hint') === 'Robin@gmail.com' && q.get('prompt') === 'select_account');
  assert.ok(!JSON.stringify([got, x.logs, x.events]).match(/at-1|rt-1|g-secret/), 'nothing secret leaves');
  assert.equal(x.vault.size, 0, 'nothing is saved before the account is');
  assert.equal(allow.last.href.includes('g-secret'), false);
});
test('Microsoft: public client without a secret, Graph rights, and the address from the mailbox instead of the typed one', async () => {
  const g = microsoft(), x = await setup({ web: g.web }), got = await x.m.signIn({ provider: 'microsoft365', email: 'someone.else@northline.example' });
  assert.deepEqual([got.email, got.name], ['robin@northline.example', 'Robin Hale']);
  assert.match(allow.last.searchParams.get('scope'), /offline_access.*Mail\.ReadWrite.*Mail\.Send.*Calendars\.ReadWrite.*Contacts\.ReadWrite/);
  assert.equal(x.tokens()[0].form.client_secret, undefined);
});
test('a wrong state, a foreign address, a refusal and an organisation that must approve are told apart', async () => {
  const back = (redirect, o) => `${redirect}/?${new URLSearchParams(o)}`, state = (u) => u.searchParams.get('state');
  let how;
  const g = microsoft(), x = await setup({ web: g.web, browser: (u, r) => how(u, r) }), go = () => x.m.signIn({ provider: 'outlook' });
  how = (u, r) => back(r, { code: 'c', state: 'other' }); await assert.rejects(go(), code('refused', 'state'));
  how = (u) => back('http://127.0.0.1:9', { code: 'c', state: state(u) }); await assert.rejects(go(), code('refused', 'state'));
  how = (u, r) => back(r, { error: 'access_denied', error_description: 'the user <b>said</b> no', state: 'other' }); await assert.rejects(go(), code('refused', 'state'));
  assert.equal(x.tokens().length, 0, 'no code was used');
  how = (u, r) => back(r, { error: 'access_denied', error_description: 'the user <b>said</b> no', state: state(u) });
  await assert.rejects(go(), (e) => code('cancelled', 'denied')(e) && !/<b>/.test(e.message));
  how = (u, r) => back(r, { error: 'access_denied', error_description: 'AADSTS90094: Admin consent is required', state: state(u) });
  await assert.rejects(go(), (e) => {
    const link = new URL(e.help.url);
    assert.ok(e.message.includes(e.help.url));
    assert.deepEqual([link.host, link.searchParams.get('client_id'), link.searchParams.get('redirect_uri')], ['login.microsoftonline.com', 'm-id', 'http://localhost']);
    return code('refused', 'organisation')(e);
  });
  how = () => { throw new MailError('cancelled', 'closed'); }; await assert.rejects(go(), code('cancelled'));
  how = () => null; await assert.rejects(go(), code('cancelled'));
  assert.ok(x.host.cancelled >= 6, 'the listener is closed after every failure');
});
test('without a client id there is no sign-in, and the app says what is possible instead', async () => {
  const x = await setup({ services: {} }), ways = await x.m.providers();
  assert.deepEqual([ways.gmail.signIn, ways.gmail.auth, ways.gmail.password], [false, 'password', true]);
  assert.deepEqual([ways.outlook.auth, ways.outlook.password], ['none', false]);
  assert.match(ways.outlook.cannot, /Microsoft/);
  await assert.rejects(x.m.signIn({ provider: 'gmail' }), (e) => code('unsupported')(e) && /app password/.test(e.message));
  await assert.rejects(x.m.signIn({ provider: 'outlook' }), code('unsupported'));
  assert.equal((await x.m.test({ provider: 'outlook', email: 'a@outlook.com', password: 'p' })).ok, false);
  assert.equal(x.asked.length, 0);
  const y = await setup();
  assert.deepEqual([(await y.m.providers()).gmail.auth, (await y.m.providers()).outlook.password, (await y.m.providers()).tuta.auth], ['oauth', false, 'none']);
});
test('only one sign-in at a time: a second one stops the first, and cancelling stops the wait', async () => {
  let open = 0;
  const g = google(), x = await setup({ web: g.web, browser: (u, r) => (++open === 1 ? new Promise(() => {}) : allow(u, r)) }), first = x.m.signIn({ provider: 'gmail' });
  const stopped = assert.rejects(first, code('cancelled'));
  await sleep(20);
  assert.equal((await x.m.signIn({ provider: 'gmail' })).email, 'robin@gmail.com');
  await stopped;
  open = 0;
  const third = x.m.signIn({ provider: 'gmail' });
  const gone = assert.rejects(third, code('cancelled'));
  await sleep(20);
  await x.m.cancelSignIn(); await gone;
});
test('a ticket ends with the dialog and after ten minutes', async (t) => {
  const g = microsoft(), x = await setup({ web: g.web }), one = await x.m.signIn({ provider: 'outlook' });
  assert.equal((await x.m.test({ ticket: one.ticket })).ok, true);
  await x.m.cancelSignIn({ ticket: one.ticket });
  await assert.rejects(x.m.addAccount({ ticket: one.ticket }), code('timeout'));
  const two = await x.m.signIn({ provider: 'outlook' }), real = Date.now;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + 10 * 60 * 1000 + 1;
  await assert.rejects(x.m.addAccount({ ticket: two.ticket }), code('timeout'));
  Date.now = real;
  assert.equal((await x.store.accounts()).length, 0);
});
test('unticking mail at Google, or an account without a mailbox, is said plainly', async () => {
  const g = google({ scope: 'openid email' }), x = await setup({ web: g.web });
  await assert.rejects(x.m.signIn({ provider: 'gmail' }), code('refused', 'scope'));
  g.scope = undefined; const h = google(); h.profile = 400;
  await assert.rejects((await setup({ web: h.web })).m.signIn({ provider: 'gmail' }), code('unsupported', 'no-mailbox'));
});
test('on Android the phone gives the Google tokens, silently later on', async () => {
  const calls = [], more = { googleToken: async (o) => { calls.push(o); return { accessToken: `pt-${calls.length}`, email: 'robin@gmail.com', expires: Date.now() + 3600000 }; } };
  const x = await setup({ platform: 'android', more }), got = await x.m.signIn({ provider: 'gmail' });
  assert.equal(got.email, 'robin@gmail.com');
  assert.deepEqual([calls[0].ask, calls[0].scopes], [true, ['https://mail.google.com/']]);
  await saved(x, { set: { phone: true, refresh: null, access: 'pt-old', expires: Date.now() - 1 } });
  assert.equal(await x.accounts.token('acc-1'), 'pt-2');
  assert.equal(calls[1].ask, false);
  // The phone must be told that Google refused its token, or it would hand out the same one again.
  assert.equal(await x.accounts.rejected('acc-1', 'mail', { accessToken: 'pt-2' }), true);
  assert.equal(await x.accounts.token('acc-1'), 'pt-3');
  assert.equal(calls[2].refused, 'pt-2');
  x.host.googleToken = async () => { throw new MailError('offline', 'x'); };
  const z = await saved(x, { id: 'acc-3', email: 'c@gmail.com', set: { phone: true, refresh: null, expires: 1 } });
  await assert.rejects(x.accounts.token(z), code('offline'), 'being offline is no reason to sign in again');
  x.host.googleToken = async () => { throw new MailError('signin', 'x'); };
  const y = await saved(x, { id: 'acc-2', email: 'b@gmail.com', set: { phone: true, refresh: null, expires: 1 } });
  await assert.rejects(x.accounts.token(y), code('signin'));
});

// --- Android stops the app while the person is in the browser ----------------------------------------------------
/** The app until Android stops it: `begin` opens the browser. -> what is left on the phone, and where the browser goes afterwards */
async function stopped(begin, options = {}) {
  let back;
  const opened = new Promise((r) => { back = r; }), x = await setup({ ...options, browser: (u, r) => { back(allow(u, r)); return new Promise(() => {}); } });
  begin(x).catch(() => {});
  const url = await opened, vault = new Map(x.vault);
  allow.challenge = allow.last.searchParams.get('code_challenge');
  await x.accounts.stop(); // only so that this test leaves no timer behind; the next start gets the copy
  return { dir: x.dir, vault, url };
}
const told = (x) => x.events.filter((e) => e[0] === 'signedIn').map((e) => e[1]);
const later = (t, ms) => { const real = Date.now; Date.now = () => real() + ms; t.after(() => { Date.now = real; }); };
const wrong = (url, name = 'state') => { const u = new URL(url); u.searchParams.set(name, `${u.searchParams.get(name).slice(0, -1)}!`); return u.href; };

test('Android stops the app during the sign-in: the next start finishes it, once', async () => {
  const g = microsoft(), { dir, vault, url } = await stopped((a) => a.m.signIn({ provider: 'outlook', email: 'robin@outlook.com' }), { web: g.web });
  const [[key, text]] = vault, kept = JSON.parse(text);
  assert.equal(vault.size, 1);
  assert.deepEqual([kept.service, kept.wants, kept.provider, kept.email, kept.redirect], ['microsoft', ['mail'], 'outlook', 'robin@outlook.com', 'http://localhost:4711']);
  assert.ok(kept.state && kept.nonce && kept.verifier && Date.now() - kept.started < 5000);
  const y = await setup({ web: g.web, dir, vault }), got = await y.m.signedIn({ url });
  assert.deepEqual(got, { for: 'add', provider: 'outlook', ticket: got.ticket, email: 'robin@northline.example', name: 'Robin Hale' });
  assert.equal(createHash('sha256').update(y.tokens()[0].form.code_verifier).digest('base64url'), allow.challenge);
  assert.ok(!y.vault.has(key));
  assert.deepEqual(told(y), [got]);
  assert.deepEqual(await y.m.signedIn({}), got, 'kept for an interface that was not ready');
  assert.equal(await y.m.signedIn(), null, 'and only once');
  await assert.rejects(y.m.signedIn({ url }), (e) => code('refused', 'state')(e) && /has already ended/.test(e.message));
  assert.equal(y.tokens().length, 1);
  const { id } = await y.m.addAccount({ ticket: got.ticket });
  assert.deepEqual([...y.vault.keys()], [`${id}/tokens`]);
  assert.ok(!/mt-\d|mr-\d|the-code/.test(JSON.stringify([got, y.events, y.logs])), 'no token and no code leaves the engine');
});
test('the same for an account that signs in again, and for more rights', async () => {
  const g = google(), first = await stopped(async (a) => a.m.signInAgain({ id: await saved(a) }), { web: g.web }), y = await setup({ web: g.web, dir: first.dir, vault: first.vault });
  assert.deepEqual(await y.m.signedIn({ url: first.url }), { for: 'again', id: 'acc-1', ok: true, needs: [] });
  assert.equal(await y.accounts.token('acc-1'), 'at-1');
  const second = await stopped((a) => a.m.allow({ id: 'acc-1', calendar: true }), { web: g.web, dir: y.dir, vault: y.vault }), z = await setup({ web: g.web, ...second });
  assert.deepEqual(await z.m.signedIn({ url: second.url }), { for: 'allow', id: 'acc-1', calendar: true, contacts: false, settings: false });
  assert.deepEqual((await z.store.account('acc-1')).private.sync, { days: 90, calendar: true, contacts: false });
  assert.deepEqual([await z.accounts.token('acc-1', 'calendar'), await z.accounts.token('acc-1')], ['at-2', 'at-1']);
  // Signing in again because only the calendar was refused.
  const more = JSON.parse(z.vault.get('acc-1/tokens-more')); z.vault.set('acc-1/tokens-more', JSON.stringify({ ...more, refresh: null, expires: 1 }));
  const third = await stopped((a) => a.m.signInAgain({ id: 'acc-1' }), { web: g.web, dir: y.dir, vault: z.vault }), w = await setup({ web: g.web, ...third });
  assert.deepEqual(await w.m.signedIn({ url: third.url }), { for: 'again', id: 'acc-1', ok: true, needs: [] });
  assert.deepEqual([await w.accounts.token('acc-1', 'calendar'), await w.accounts.token('acc-1')], ['at-3', 'at-1']);
  assert.deepEqual([...w.vault.keys()].sort(), ['acc-1/tokens', 'acc-1/tokens-more']);
  // Somebody else signed in: the account stays as it was.
  const fourth = await stopped((a) => a.m.signInAgain({ id: 'acc-1' }), { web: g.web, dir: y.dir, vault: w.vault }), v = await setup({ web: g.web, ...fourth }), before = v.vault.get('acc-1/tokens');
  g.email = 'other@gmail.com';
  await assert.rejects(v.m.signedIn({ url: fourth.url }), code('invalid', 'other-account'));
  assert.equal(v.vault.get('acc-1/tokens'), before);
});
test('an address that belongs to no waiting sign-in is refused and changes nothing', async () => {
  const g = microsoft(), { dir, vault, url } = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web }), y = await setup({ web: g.web, dir, vault }), kept = [...vault];
  const { searchParams: q } = new URL(url);
  for (const bad of [wrong(url), 'http://localhost:4711/?code=c', `http://localhost:4711/?code=c&state=${q.get('state')}x`, `http://127.0.0.1:9/?${q}`, 'http://localhost:4711/?error=access_denied&state=', '', 'x', 7]) {
    await assert.rejects(y.m.signedIn({ url: bad }), code('refused', 'state'));
    assert.deepEqual([...y.vault], kept);
  }
  assert.equal(y.tokens().length, 0);
  const got = await y.m.signedIn({ url });
  assert.equal(got.for, 'add', 'the right answer still works');
  await assert.rejects(y.m.signedIn({ url: wrong(url) }), code('refused', 'state'));
  const { error } = told(y).at(-1);
  assert.deepEqual([error.code, error.message.endsWith('Please sign in again.')], ['refused', true]);
  assert.deepEqual(await y.m.signedIn({}), got, 'a forged address cannot push aside the real answer');
  await assert.rejects(y.m.signedIn({ url }), code('refused', 'state'));
  assert.equal((await y.m.signedIn({})).error.code, 'refused', 'with nothing waiting it is told');
  assert.equal(await y.m.signedIn({}), null);
});
test('ten minutes: later the answer is refused, and what nobody fetched is forgotten', async (t) => {
  const g = microsoft(), { dir, vault, url } = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web }), y = await setup({ web: g.web, dir, vault: new Map(vault) }), z = await setup({ web: g.web, dir, vault: new Map(vault) });
  assert.ok(await z.m.signedIn({ url }));
  later(t, 10 * 60 * 1000 + 1);
  assert.equal(await z.m.signedIn({}), null);
  await assert.rejects(y.m.signedIn({ url }), code('timeout', 'late'));
  assert.deepEqual([y.vault.size, y.tokens().length], [0, 0]);
  assert.equal((await y.m.signedIn({})).error.code, 'timeout');
  assert.equal((await setup({ dir, vault })).vault.size, 0, 'an old one is cleared away at the next start');
});
test('whatever ends a sign-in in the living app leaves nothing behind', async () => {
  let how, kept;
  const g = microsoft(), x = await setup({ web: g.web, browser: (u, r) => { kept = x.vault.size; return how(u, r); } }), go = () => x.m.signIn({ provider: 'outlook' });
  how = allow; await go(); assert.deepEqual([kept, x.vault.size], [1, 0], 'kept before the page opens, gone afterwards');
  how = (u, r) => `${r}/?error=access_denied&state=${u.searchParams.get('state')}`; await assert.rejects(go(), code('cancelled', 'denied')); assert.equal(x.vault.size, 0);
  how = () => { throw new Error('no browser'); }; await assert.rejects(go(), code('unsupported')); assert.equal(x.vault.size, 0);
  how = () => { throw new MailError('cancelled', 'closed'); }; await assert.rejects(go(), code('cancelled')); assert.equal(x.vault.size, 0);
  how = allow; g.fail = answer(400, { error: 'invalid_grant' }); await assert.rejects(go(), code('timeout')); assert.equal(x.vault.size, 0); g.fail = null;
  how = () => new Promise(() => {}); const waits = assert.rejects(go(), code('cancelled')); await sleep(20); assert.equal(x.vault.size, 1);
  const next = go(); await waits; await sleep(20); assert.equal(x.vault.size, 1, 'the second one took its place');
  const gone = assert.rejects(next, code('cancelled')); await x.accounts.stop(); await gone; assert.equal(x.vault.size, 0);
  assert.deepEqual(told(x), [], 'the one who asked got the answer');
  // Stopped while the phone is still writing it down.
  const { set } = x.host.secrets; let pages = 0;
  how = () => { pages++; return new Promise(() => {}); };
  x.host.secrets.set = async (k, v) => { await sleep(40); return set(k, v); };
  const slow = assert.rejects(go(), code('cancelled')); await sleep(20); await x.m.cancelSignIn(); await slow; await sleep(60);
  assert.deepEqual([x.vault.size, pages], [0, 0], 'and no page opens any more');
  // A phone that cannot write it down can still sign in, as long as the app lives.
  x.host.secrets.set = async () => { throw new MailError('busy', 'x'); }; x.host.secrets.remove = async () => { throw new MailError('busy', 'x'); }; how = allow;
  assert.ok((await go()).ticket);
});
test('cancelling after a new start: the answer that comes back is not used, one that is being used is dropped', async () => {
  const g = microsoft(), one = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web }), y = await setup({ web: g.web, ...one });
  await y.m.cancelSignIn(); assert.equal(y.vault.size, 0);
  await assert.rejects(y.m.signedIn({ url: one.url }), code('refused', 'state')); assert.equal(y.tokens().length, 0);
  const two = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web });
  let go; const wait = new Promise((r) => { go = r; }), z = await setup({ web: async (u, f) => { await wait; return g.web(u, f); }, ...two });
  const late = assert.rejects(z.m.signedIn({ url: two.url }), code('cancelled')); await sleep(20); await z.m.cancelSignIn(); go(); await late;
  assert.equal((await z.m.signedIn({})).error.code, 'cancelled');
});
test('the interface that asked is gone but the engine lives: the answer is used once and the old wait ends', async () => {
  let url;
  const g = microsoft(), x = await setup({ web: g.web, browser: (u, r) => { url = allow(u, r); return new Promise(() => {}); } }), first = assert.rejects(x.m.signIn({ provider: 'outlook' }), code('cancelled'));
  await sleep(20);
  await assert.rejects(x.m.signedIn({ url: wrong(url) }), code('refused', 'state')); // does not disturb the one that waits
  const all = await Promise.allSettled([x.m.signedIn({ url }), x.m.signedIn({ url })]);
  await first;
  assert.deepEqual(all.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual([x.tokens().length, x.vault.size, all[0].value.for], [1, 0, 'add']);
});
test('what was fetched, used or thrown away is not told again', async () => {
  const g = microsoft(), next = async () => { const { dir, vault, url } = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web }), y = await setup({ web: g.web, dir, vault }); return { y, got: await y.m.signedIn({ url }) }; };
  const one = await next(); await one.y.m.addAccount({ ticket: one.got.ticket }); assert.equal(await one.y.m.signedIn({}), null);
  const two = await next(); await two.y.m.cancelSignIn({ ticket: two.got.ticket }); assert.equal(await two.y.m.signedIn({}), null);
  const three = await next(); await three.y.m.cancelSignIn(); assert.equal(await three.y.m.signedIn({}), null);
});
test('an account that was removed while the app was stopped gets no secrets, and a busy store loses nothing', async () => {
  const g = google(), { dir, vault, url } = await stopped(async (a) => a.m.signInAgain({ id: await saved(a) }), { web: g.web }), y = await setup({ web: g.web, dir, vault }), { get } = y.host.secrets;
  y.host.secrets.get = async () => { throw new MailError('busy', 'The phone could not open its password store. Please try again.'); };
  await assert.rejects(y.m.signedIn({ url }), code('busy'));
  y.host.secrets.get = get; await y.accounts.removeAccount(await y.store.account('acc-1')); await y.db.run(['DELETE FROM accounts']);
  await assert.rejects(y.m.signedIn({ url }), code('notfound'));
  assert.equal(y.vault.size, 0);
});
test('a refusal at the provider and a trouble of our own reach a new start as plain sentences', async () => {
  const g = microsoft(), one = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web }), y = await setup({ web: g.web, ...one }), u = new URL(one.url);
  u.searchParams.delete('code'); u.searchParams.set('error', 'access_denied'); u.searchParams.set('error_description', '<b>no</b>');
  await assert.rejects(y.m.signedIn({ url: u.href }), code('cancelled', 'denied'));
  assert.match(told(y)[0].error.message, /^You did not allow access/); assert.equal(y.vault.size, 0);
  const two = await stopped((a) => a.m.signIn({ provider: 'outlook' }), { web: g.web }), z = await setup({ web: async () => { throw new TypeError('the-code broke it'); }, ...two });
  await assert.rejects(z.m.signedIn({ url: two.url }));
  assert.deepEqual((await z.m.signedIn({})).error, { code: 'server', message: 'Something went wrong. Please try again.' });
  assert.ok(!z.logs.join().includes('the-code'));
});

// --- tokens ----------------------------------------------------------------------------------------------------
test('mail, sending and calendar asking together cause one renewal, and the new refresh token is kept', async () => {
  const g = google(), x = await setup({ web: g.web }); g.rotate = true;
  const id = await saved(x, { set: { expires: Date.now() - 1 } });
  const got = await Promise.all(['mail', 'smtp', 'mail', 'imap'].map((s) => x.accounts.login(id, s)));
  assert.deepEqual([...new Set(got.map((a) => a.accessToken))], ['at-1']);
  assert.equal(g.refreshes, 1);
  assert.equal(JSON.parse(x.vault.get(`${id}/tokens`)).refresh, 'rt-1');
  assert.ok(!x.vault.has(`${id}/tokens/new`));
});
test('a provider that sends no new refresh token leaves the old one in place', async () => {
  const g = google(), x = await setup({ web: g.web }), id = await saved(x, { set: { expires: 1 } });
  assert.equal(await x.accounts.token(id), 'at-1');
  assert.equal(JSON.parse(x.vault.get(`${id}/tokens`)).refresh, 'rt-old');
});
test('a crash between the two copies of a token loses neither', async () => {
  const g = google(), x = await setup({ web: g.web }), id = await saved(x, { set: { expires: 1 } }); g.rotate = true;
  const set = x.host.secrets.set, order = [];
  x.host.secrets.set = async (k, v) => { order.push(k); if (order.length === 2) throw new Error('power cut'); return set(k, v); };
  assert.equal(await x.accounts.token(id), 'at-1', 'the token works although it could not be saved');
  assert.deepEqual(order.slice(0, 2), [`${id}/tokens/new`, `${id}/tokens`]);
  x.host.secrets.set = set;
  const again = createAccounts(x.ctx); // the app starts again
  assert.equal(await again.token(id), 'at-1');
  assert.equal(JSON.parse(x.vault.get(`${id}/tokens`)).refresh, 'rt-1');
  assert.ok(!x.vault.has(`${id}/tokens/new`));
  assert.ok(!x.logs.join().includes('at-1'));
});
test('an ended access asks the person once and does not hammer the provider; a new sign-in repairs it', async () => {
  const g = google(), x = await setup({ web: g.web }), id = await saved(x, { set: { expires: 1 } });
  g.fail = answer(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
  await assert.rejects(x.accounts.token(id), code('signin'));
  await assert.rejects(x.accounts.login(id, 'smtp'), code('signin'));
  assert.equal(x.tokens().length, 1);
  g.fail = null;
  assert.deepEqual(await x.m.signInAgain({ id }), { ok: true, needs: [] });
  assert.equal(await x.accounts.token(id), 'at-1');
});
test('no connection while renewing: a token that still works is used, otherwise it is not called a sign-in problem', async () => {
  const x = await setup({ web: async () => { throw new MailError('offline', 'Could not reach it.'); } });
  const id = await saved(x, { set: { got: Date.now() - 3500000, expires: Date.now() + 60000 } });
  assert.equal(await x.accounts.token(id), 'at-old');
  const other = await saved(x, { id: 'acc-2', email: 'b@gmail.com', set: { expires: Date.now() - 1 } });
  await assert.rejects(x.accounts.token(other), code('offline'));
  assert.ok(x.vault.get('acc-2/tokens').includes('rt-old'));
});
test('a refused token is renewed once; a brand-new one that is refused is not worth another try', async () => {
  const g = google(), x = await setup({ web: g.web }), id = await saved(x), first = await x.accounts.login(id);
  assert.equal(first.accessToken, 'at-old');
  assert.equal(await x.accounts.rejected(id, 'mail', first), true);
  const second = await x.accounts.login(id);
  assert.equal(second.accessToken, 'at-1');
  assert.equal(await x.accounts.rejected(id, 'mail', first), true, 'a late report about the old one');
  assert.equal(await x.accounts.rejected(id, 'mail', second), false);
  assert.equal(await x.accounts.token(id), 'at-1');
  assert.equal(g.refreshes, 1);
  let more = 0; while (await x.accounts.rejected(id)) more++;
  assert.ok(more < 6, 'without the token it ends after a few times');
});
test('a renewal that is still running cannot bring back the secrets of a removed account', async () => {
  const g = google(), x = await setup({ web: g.web }), id = await saved(x, { set: { expires: 1 } });
  let go; g.wait = new Promise((r) => { go = r; });
  const renewing = x.accounts.token(id).catch((e) => e);
  await sleep(10);
  const removing = x.accounts.removeAccount(await x.store.account(id));
  go(); await Promise.all([renewing, removing]); await sleep(10);
  assert.equal(x.vault.size, 0);
  assert.equal(g.revoked.length, 1);
});
test('an account removed while the browser is open gets no new secrets', async () => {
  let x, id;
  const g = google();
  x = await setup({ web: g.web, browser: async (u, r) => { await x.accounts.removeAccount(await x.store.account(id)); return allow(u, r); } }); id = await saved(x);
  await assert.rejects(x.m.signInAgain({ id }), code('notfound'));
  assert.equal(x.vault.size, 0);
});
test('closing the dialog while the provider still answers leaves no ticket', async () => {
  const g = google(); let go; g.wait = new Promise((r) => { go = r; });
  const x = await setup({ web: g.web }), one = assert.rejects(x.m.signIn({ provider: 'gmail' }), code('cancelled'));
  await sleep(20); await x.m.cancelSignIn(); go(); await one;
  const late = google(), y = await setup({ web: async (u, f) => { if (u.includes('/profile')) await y.m.cancelSignIn(); return late.web(u, f); } });
  await assert.rejects(y.m.signIn({ provider: 'gmail' }), code('cancelled'));
});
test('removing an account offline or with a failing provider still deletes every secret', async () => {
  const x = await setup({ web: async () => { throw new MailError('timeout', 'x'); } }), id = await saved(x);
  x.vault.set(`${id}/tokens-more`, x.vault.get(`${id}/tokens`)); x.vault.set(`${id}/password`, 'p');
  await x.accounts.removeAccount(await x.store.account(id));
  assert.equal(x.vault.size, 0);
  const other = await saved(x, { id: 'acc-2' });
  const [change] = await x.store.apply([{ kind: 'remove', c: 'accounts', id: other }]);
  await x.accounts.onCommit([change]);
  assert.equal(x.vault.size, 0, 'also when the account goes another way');
});

// --- rights asked for later ----------------------------------------------------------------------------------------
test('Google calendar and contacts are asked for separately and kept apart from mail', async () => {
  const g = google(), x = await setup({ web: g.web }), id = await saved(x);
  await assert.rejects(x.accounts.token(id, 'calendar'), code('signin'));
  assert.deepEqual((await x.m.updateAccount({ id, sync: { calendar: true } })).needs, ['calendar']);
  const got = await x.m.allow({ id, calendar: true, contacts: true });
  assert.deepEqual([got.calendar, got.contacts], [true, true]);
  assert.match(allow.last.searchParams.get('scope'), /^openid email .*auth\/calendar .*auth\/contacts$/);
  assert.equal(await x.accounts.token(id, 'calendar'), 'at-1');
  assert.equal(await x.accounts.token(id, 'mail'), 'at-old');
  const a = await x.store.account(id);
  assert.deepEqual([a.private.sync, a.sync], [{ days: 90, calendar: true, contacts: true }, { range: 'quarter', calendar: true, contacts: true }]);
  // One box left unticked at a second visit.
  g.scope = 'openid email https://www.googleapis.com/auth/calendar';
  assert.equal((await x.m.allow({ id, contacts: true })).contacts, false);
  assert.deepEqual((await x.store.account(id)).private.sync, { days: 90, calendar: true, contacts: false });
  // Somebody else's account is not mixed in.
  g.scope = undefined; g.email = 'other@gmail.com';
  const before = x.vault.get(`${id}/tokens-more`);
  await assert.rejects(x.m.allow({ id, calendar: true }), code('invalid', 'other-account'));
  assert.equal(x.vault.get(`${id}/tokens-more`), before);
});
test('signing in again as somebody else is refused and keeps the old tokens', async () => {
  const g = google({ email: 'other@gmail.com' }), x = await setup({ web: g.web }), id = await saved(x), before = x.vault.get(`${id}/tokens`);
  await assert.rejects(x.m.signInAgain({ id }), code('invalid', 'other-account'));
  assert.equal(x.vault.get(`${id}/tokens`), before);
});

// --- adding a Microsoft account ------------------------------------------------------------------------------------
test('a Microsoft account is added once, uses Graph, and starts its first pass', async () => {
  const g = microsoft(), x = await setup({ web: g.web }), one = await x.m.signIn({ provider: 'microsoft365' }), two = await x.m.signIn({ provider: 'microsoft365' });
  const results = await Promise.allSettled([x.m.addAccount({ ticket: one.ticket, label: 'Work', color: 'red;}', sync: { range: 'year' } }), x.m.addAccount({ ticket: two.ticket })]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.match(results[1].reason.message, /already in the app/);
  const { id, needs } = results[0].value, a = await x.store.account(id);
  assert.deepEqual([needs, a.label, a.email, a.color, a.private.api, a.private.user, a.private.savesSent, a.private.imap], [[], 'Work', 'robin@northline.example', '#0f766e', 'graph', 'r.hale@northline.example', true, null]);
  assert.deepEqual(a.private.sync, { days: 365, calendar: true, contacts: true });
  assert.deepEqual([...x.vault.keys()], [`${id}/tokens`]);
  await sleep(20);
  assert.deepEqual(x.passes, [id]);
  const shown = JSON.stringify([x.events, x.logs, a]);
  assert.ok(!/mt-\d|mr-\d/.test(shown), 'no token in the database, the events or the log');
  assert.equal(await x.db.meta('adding'), null);
  assert.equal(await x.accounts.token(id, 'graph'), 'mt-1');
});
test('a Microsoft account without a mailbox is not added', async () => {
  const g = microsoft(), x = await setup({ web: g.web }); g.inbox = 404; g.problem = 'MailboxNotEnabledForRESTAPI';
  const { ticket } = await x.m.signIn({ provider: 'outlook' }), r = await x.m.test({ ticket });
  assert.deepEqual([r.ok, r.reason], [false, 'no-mailbox']);
  await assert.rejects(x.m.addAccount({ ticket }), code('unsupported', 'no-mailbox'));
  assert.equal(x.vault.size, 0);
});
test('a crash while adding leaves no secret behind', async () => {
  const x = await setup();
  await x.db.setMeta('adding', 'acc-half'); x.vault.set('acc-half/password', 'p');
  await createAccounts(x.ctx).start();
  assert.equal(x.vault.size, 0);
  const id = await saved(x); await x.db.setMeta('adding', id); // the account itself was saved: keep it
  await createAccounts(x.ctx).start();
  assert.ok(x.vault.has(`${id}/tokens`));
});
test('unprotected and malformed servers are refused before anything is sent', async () => {
  const x = await setup(), imap = { host: 'mail.example', port: 143, security: 'STARTTLS' }, smtp = { host: 'mail.example', port: 587, security: 'STARTTLS' }, go = (o) => x.m.test({ provider: 'imap', email: 'a@hale.example', password: 'p', imap, smtp, ...o });
  await assert.rejects(go({ imap: { ...imap, security: 'None' } }), code('refused'));
  await assert.rejects(go({ smtp: { ...smtp, security: undefined } }), code('refused'));
  for (const host of ['', 'a b', 'user@mail.example', 'mail.example/x', 'mail.example:99', 'https://mail.example']) await assert.rejects(go({ imap: { ...imap, host } }), code('invalid'), host);
  for (const port of [0, 70000, 'x', 1.5]) await assert.rejects(go({ imap: { ...imap, port } }), code('invalid'));
  await assert.rejects(go({ password: '' }), code('invalid'));
  await assert.rejects(go({ email: 'nobody' }), code('invalid'));
});

// --- reading errors --------------------------------------------------------------------------------------------------
test('provider error codes become clear messages', () => {
  const of = (o, more) => { const e = oauthProblem('microsoft', o, more); return [e.code, e.reason]; }, aad = (n, error = 'invalid_grant') => ({ error, error_description: `AADSTS${n}: text`, });
  assert.deepEqual(of(aad(65001, 'invalid_grant')), ['refused', 'organisation']);
  assert.deepEqual(of(aad(65001, 'invalid_grant'), { renewing: true }), ['signin', 'revoked']);
  assert.deepEqual(of(aad(53003), { renewing: true }), ['refused', 'organisation']);
  assert.deepEqual(of(aad(700082), { renewing: true }), ['signin', 'expired']);
  assert.deepEqual(of(aad(50173), { renewing: true }), ['signin', 'password-changed']);
  assert.deepEqual(of(aad(65004, 'access_denied')), ['cancelled', 'denied']);
  assert.deepEqual(of({ error: 'invalid_client' }), ['unsupported', 'app']);
  assert.deepEqual(of({ error: 'temporarily_unavailable' }), ['busy', 'busy']);
  assert.deepEqual([oauthProblem('google', { error: 'admin_policy_enforced' }).reason, serviceOf('imap')], ['organisation', null]);
  assert.ok(!oauthProblem('google', { error: 'zzz', error_description: 'secret words' }).message.includes('secret'));
});
test('mail server errors become reasons', () => {
  const no = (response, more = {}) => ({ authenticationFailed: true, message: 'Command failed', response, ...more });
  const cases = [
    [no('A1 NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)'), 'password'],
    [no('NO [ALERT] Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)'), 'app-password'],
    [no('NO [WEBALERT https://accounts.google.com] Web login required.'), 'locked'],
    [no('NO User is authenticated but not connected.'), 'switched-off'],
    [no('NO [ALERT] Your account is not enabled for IMAP use. Please visit your Gmail settings page and enable your account for IMAP access.'), 'switched-off'],
    [no('NO [UNAVAILABLE] Temporary problem', { serverResponseCode: 'UNAVAILABLE' }), 'busy'],
    [no('NO Too many login attempts'), 'busy'],
    [{ code: 'EAUTH', responseCode: 535, response: '535-5.7.8 Username and Password not accepted.', message: 'Invalid login: 535' }, 'password'],
    [{ code: 'EAUTH', responseCode: 534, response: '534-5.7.9 Application-specific password required.', message: 'Invalid login' }, 'app-password'],
    [{ code: 'EAUTH', responseCode: 535, response: '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.', message: 'x' }, 'switched-off'],
    [{ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND imap.x' }, 'no-server'], [{ code: 'ESOCKET', originalCode: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }, 'closed'],
    [{ code: 'CONNECT_TIMEOUT', message: 'Failed to establish connection in required time' }, 'silent'], [{ code: 'ENETUNREACH', message: 'x' }, 'offline'],
    [{ code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: 'self-signed certificate' }, 'certificate'], [{ code: 'CERT_HAS_EXPIRED', message: 'certificate has expired' }, 'expired'],
    [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID', message: "Hostname/IP does not match certificate's altnames" }, 'other-name'], [{ code: 'ETLS', message: "Error initiating TLS - Hostname/IP does not match certificate's altnames" }, 'other-name'],
    [{ code: 'ERR_SSL_WRONG_VERSION_NUMBER', message: 'wrong version number' }, 'protocol'], [{ message: 'unprotected', code: 'NO_TLS' }, 'unprotected'],
  ];
  for (const [e, want] of cases) assert.equal(reasonOf(e, { host: 'h' }), want, e.response || e.message);
  const why = (e, id, more) => explain(e, { server: { host: 'imap.x.example', port: 993, security: 'SSL/TLS' }, provider: providerById(id), help: settingsFor(providerById(id)).help, ...more });
  const y = why(no('NO [AUTHENTICATIONFAILED] LOGIN Invalid credentials'), 'yahoo');
  assert.deepEqual([y.code, y.reason], ['auth', 'app-password']);
  assert.ok(y.help.url.startsWith('https://login.yahoo.com/') && y.help.steps.length && !/Invalid credentials/.test(y.message));
  assert.match(why(no('NO x'), 'gmx').message, /IMAP/);
  assert.equal(why(no('NO x'), 'gmail', { oauth: true }).code, 'signin');
  assert.equal(why({ code: 'ENOTFOUND', message: '' }, 'gmail', { online: false }).reason, 'offline');
});
test('user names are tried in the order the provider wants, and a typed one is respected', () => {
  const names = (kind, id, user, email = 'robin@icloud.com') => namesFor(kind, { email, user, settings: settingsFor(providerById(id), email.split('@')[1]), provider: providerById(id) });
  assert.deepEqual([names('imap', 'icloud'), names('smtp', 'icloud')], [['robin', 'robin@icloud.com'], ['robin@icloud.com']]);
  assert.deepEqual(names('imap', 'imap', 'HALE\\robin', 'robin@hale.example'), ['HALE\\robin']);
  assert.deepEqual(names('imap', 'imap', '', 'robin@hale.example'), ['robin@hale.example', 'robin']);
});
test('a kept certificate is used for this computer only', () => {
  assert.deepEqual(tlsFor({ host: '127.0.0.1', ca: 'PEM' }).ca, ['PEM']);
  assert.equal(tlsFor({ host: 'mail.example', ca: 'PEM' }).ca, undefined);
  assert.equal(tlsFor({ host: '127.0.0.1.example', ca: 'PEM' }).checkServerIdentity, undefined);
  assert.ok(!('rejectUnauthorized' in tlsFor({ host: '127.0.0.1' })));
});

// --- discovery ----------------------------------------------------------------------------------------------------------
test('private and special addresses are recognised however they are written', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', 'x', '1.2.3', '::ffff:10.0.0.1%eth0']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['9.9.9.9', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:9.9.9.9', '64:ff9b::909:909']) assert.equal(isPublic(ip), true, ip);
  for (const name of ['localhost', 'a.local', '10.0.0.1', '[::1]', '0x7f.1', '2130706433', 'intranet', 'x.internal', 'x.home.arpa', 'a.b/c', 'a.b:80', 'u@a.b', '']) assert.equal(publicName(name), '', name);
  assert.equal(publicName('Mail.Hale.Example.'), 'mail.hale.example');
  assert.equal(publicName('m\u00fcller.example'), 'xn--mller-kva.example');
});
const FILE = (host, { sock = 'SSL', user = '%EMAILADDRESS%', extra = '' } = {}) => `<?xml version="1.0"?><clientConfig version="1.1"><!-- <incomingServer type="imap"><hostname>evil.example</hostname></incomingServer> --><emailProvider id="x"><displayName>Hale &amp; Co</displayName>
<incomingServer type="pop3"><hostname>pop.${host}</hostname><port>995</port><socketType>SSL</socketType><username>x</username></incomingServer>
<incomingServer type="imap"><hostname>imap.${host}</hostname><port>143</port><socketType>STARTTLS</socketType><username>${user}</username></incomingServer>
<incomingServer type="imap"><hostname>imap.${host}</hostname><port>993</port><socketType>${sock}</socketType><username>${user}</username><authentication>password-cleartext</authentication></incomingServer>
<outgoingServer type="smtp"><hostname>smtp.${host}</hostname><port>587</port><socketType>STARTTLS</socketType><username>${user}</username></outgoingServer>${extra}</emailProvider></clientConfig>`;
test('a configuration file is read carefully', () => {
  const got = readConfig(FILE('hale.example', { user: '%EMAILLOCALPART%' }), { domain: 'hale.example' });
  assert.deepEqual([got.name, got.imap, got.smtp, got.user.imap], ['Hale & Co', { host: 'imap.hale.example', port: 993, security: 'SSL/TLS' }, { host: 'smtp.hale.example', port: 587, security: 'STARTTLS' }, ['local', 'address']]);
  assert.equal(readConfig(FILE('hale.example').replaceAll('STARTTLS', 'plain').replaceAll('>SSL<', '>plain<'), { domain: 'x.example' }), null, 'only protected servers');
  assert.equal(readConfig(`<!DOCTYPE x [<!ENTITY a "b">]>${FILE('hale.example')}`, { domain: 'x.example' }), null);
  assert.equal(readConfig(FILE('localhost').replaceAll('.localhost', '.local'), { domain: 'x.example' }), null, 'no servers of the local network');
  assert.equal(readConfig('<html>not found</html>', { domain: 'x.example' }), null);
});
/** DNS and web for discovery. records: { 'MX hale.example': [...] }, pages: { url: text | { to } } */
async function net({ records = {}, pages = {}, silent = false } = {}) {
  const asked = [], looked = [];
  const host = {
    online: () => true, services: {}, platform: 'test',
    resolve: async (name, type) => { looked.push(`${type} ${name}`); if (silent) await new Promise(() => {}); return records[`${type} ${name}`] ?? (type === 'A' && Object.keys(pages).some((u) => new URL(u).hostname === name) ? ['9.9.9.9'] : []); },
    http: async (url, o) => { asked.push(url); assert.equal(o.redirect, 'manual'); if (silent) await new Promise(() => {}); const p = pages[url]; return p?.to ? answer(302, '', { location: p.to }) : p ? answer(200, p) : answer(404, ''); },
  };
  return { asked, looked, d: createDiscovery({ host }) };
}
const LIST = 'https://autoconfig.thunderbird.net/v1.1/hale.example';
test('known services come from the table, without asking anybody', async () => {
  const { d, asked, looked } = await net(), got = await d.find('robin@gmail.com');
  assert.deepEqual([got.provider.id, got.guessed, got.source, asked.length, looked.length], ['gmail', false, 'table', 0, 0]);
});
test('an own domain at Google or Microsoft is recognised by its mail servers and marked guessed', async () => {
  const { d } = await net({ records: { 'MX hale.example': [{ exchange: 'aspmx2.googlemail.com', priority: 20 }, { exchange: 'aspmx.l.google.com', priority: 1 }], 'MX work.example': [{ exchange: 'work-example.mail.protection.outlook.com', priority: 0 }] } });
  const [a] = [await d.find('robin@hale.example')], b = await d.find('robin@work.example');
  assert.deepEqual([a.provider.id, a.guessed, a.source, a.imap.host], ['gmail', true, 'mx', 'imap.gmail.com']);
  assert.deepEqual([b.provider.id, b.guessed], ['microsoft365', true]);
});
test('the domain\'s own file wins over the list, https only, and the address is never sent', async () => {
  const { d, asked } = await net({ pages: { 'https://hale.example/.well-known/autoconfig/mail/config-v1.1.xml': FILE('hale.example'), [LIST]: FILE('list.example') } }), got = await d.find('robin.secret@hale.example');
  assert.deepEqual([got.source, got.imap.host, got.guessed, got.provider.id, got.name], ['autoconfig', 'imap.hale.example', true, 'imap', 'Hale & Co']);
  assert.ok(asked.length && asked.every((u) => u.startsWith('https://') && !/robin|secret|@|%40/.test(u)), asked.join(' '));
  await d.find('other@hale.example');
  assert.equal(new Set(asked).size, asked.length, 'a second address of the domain asks nobody again');
});
test('a web host that publishes its servers for mail kept at Microsoft offers both', async () => {
  const { d } = await net({ records: { 'MX hale.example': [{ exchange: 'x.mail.protection.outlook.com', priority: 0 }] }, pages: { [LIST]: FILE('host.example') } }), got = await d.find('a@hale.example');
  assert.deepEqual([got.source, got.others.map((o) => o.provider.id)], ['list', ['microsoft365']]);
});
test('nothing inside the network is contacted: not by name, by address, or through a redirect', async () => {
  const at = 'https://autoconfig.hale.example/mail/config-v1.1.xml';
  for (const setup of [
    { pages: { [at]: FILE('hale.example') }, records: { 'A autoconfig.hale.example': ['192.168.1.1'] } },
    { pages: { [at]: FILE('hale.example') }, records: { 'A autoconfig.hale.example': ['9.9.9.9', '127.0.0.1'] } },
  ]) { const { d, asked } = await net(setup), got = await d.find('a@hale.example'); assert.ok(!asked.includes(at)); assert.equal(got.source, 'none'); }
  for (const to of ['http://hale.example/x', 'https://127.0.0.1/x', 'https://router.local/x', 'https://inner.example/x', 'https://hale.example:8443/x', 'https://u:p@hale.example/x']) {
    const { d, asked } = await net({ pages: { [at]: { to } }, records: { 'A inner.example': ['10.0.0.1'], 'A hale.example': ['9.9.9.9'] } });
    await d.find('a@hale.example');
    assert.ok(asked.includes(at) && !asked.includes(to), to);
  }
  const { asked, looked, d } = await net(), got = await d.find('a@printer.local');
  assert.deepEqual([asked.length, looked.length, got.source], [0, 0, 'none']);
});
test('a picked service with several regions finds the right one from the mail servers', async () => {
  const { d } = await net({ records: { 'MX hale.example': [{ exchange: 'mx.zoho.eu', priority: 10 }] } }), got = await d.find('a@hale.example', { provider: 'zoho' });
  assert.deepEqual([got.imap.host, got.smtp.host, got.guessed, d.recent('hale.example').imap.host], ['imappro.zoho.eu', 'smtppro.zoho.eu', false, 'imappro.zoho.eu']);
});
test('service records are used when there is no file, with the calendar they name', async () => {
  const srv = (name, port) => [{ name, port, priority: 0, weight: 0 }];
  const { d } = await net({ records: { 'SRV _imaps._tcp.hale.example': srv('mx.hale.example', 993), 'SRV _submission._tcp.hale.example': srv('mx.hale.example', 587), 'SRV _caldavs._tcp.hale.example': srv('dav.hale.example', 443), 'SRV _imap._tcp.hale.example': srv('.', 0) } }), got = await d.find('a@hale.example');
  assert.deepEqual([got.source, got.imap, got.smtp, got.dav.calendar], ['srv', { host: 'mx.hale.example', port: 993, security: 'SSL/TLS' }, { host: 'mx.hale.example', port: 587, security: 'STARTTLS' }, 'https://dav.hale.example/']);
});
test('discovery ends after a few seconds, can be cancelled, and a newer address replaces an older one', async () => {
  const { d } = await net({ silent: true }), since = Date.now(), first = assert.rejects(d.find('a@one.example'), code('cancelled'));
  await sleep(10);
  const second = assert.rejects(d.find('a@two.example'), code('cancelled'));
  await first; await sleep(10); d.cancel(); await second;
  assert.ok(Date.now() - since < 1000);
  const got = await d.find('a@hale.example');
  assert.deepEqual([got.source, got.guessed, got.imap.host], ['none', true, 'imap.hale.example']);
  assert.ok(Date.now() - since < 9000, `${Date.now() - since} ms`);
});
test('the discover method answers in plain data', async () => {
  const x = await setup(), y = await x.m.discover({ email: 'Robin <robin@yahoo.com>' });
  assert.deepEqual([y.email, y.provider, y.auth, y.appPassword, y.guessed], ['robin@yahoo.com', 'yahoo', 'password', true, false]);
  assert.deepEqual(JSON.parse(JSON.stringify(y)), y);
  await assert.rejects(x.m.discover({ email: 'robin' }), code('invalid'));
  assert.match((await x.m.discover({ email: 'a@tuta.com' })).cannot, /Tuta/);
  const phone = await setup({ platform: 'android' });
  assert.equal((await phone.m.discover({ email: 'a@proton.me' })).auth, 'none');
  assert.equal((await x.m.discover({ email: 'a@proton.me' })).auth, 'password');
});

test('a password store that is busy for a moment asks nobody to sign in again', async () => {
  const x = await setup(), id = await saved(x), { get } = x.host.secrets, busy = async () => { throw new MailError('busy', 'The phone could not open its password store. Please try again.'); };
  x.host.secrets.get = busy;
  await assert.rejects(x.accounts.token(id), (e) => e.code === 'busy' && e.retry && !e.reason);
  await x.store.apply([{ kind: 'add', c: 'accounts', item: { id: 'acc-2', provider: 'yahoo', email: 'sam@yahoo.example', label: 'Yahoo', sync: {}, private: { user: 'sam@yahoo.example', auth: 'password' } } }], { from: 'engine' });
  x.vault.set('acc-2/password', 'open'); await assert.rejects(x.accounts.login('acc-2'), (e) => e.code === 'busy' && e.retry);
  x.host.secrets.get = get;
  assert.equal(await x.accounts.token(id), 'at-old'); assert.equal((await x.accounts.login('acc-2')).pass, 'open');
  // A store that cannot be read at all is another matter.
  x.host.secrets.get = async () => { throw new Error('damaged'); };
  await assert.rejects(x.accounts.login('acc-2'), code('signin', 'unreadable'));
});

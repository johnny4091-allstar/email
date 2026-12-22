// A complete mail provider on this machine, for tests: IMAP (Dovecot), SMTP, CalDAV and CardDAV (Radicale) and an
// OAuth sign-in service. Mail sent through SMTP really arrives in the recipient's IMAP mailbox.
//
//   node tools/testserver/server.mjs [--dir /var/lib/aerogram-test] [--base 10000]
//
// Ports (base 10000): IMAPS 10993, IMAP+STARTTLS 10143, SMTPS 10465, SMTP+STARTTLS 10587, DAV 15232, OAuth and control 18080.
// Accounts: alice@aurora.test, bob@aurora.test, carol@other.test. Password "app-password-1" for all of them.
// The certificate comes from a CA made on first start: <dir>/ca.pem (NODE_EXTRA_CA_CERTS=<dir>/ca.pem).
// The folder must be readable by the dovecot user, so not below a private home or temp folder.
// Needs: dovecot, openssl, python3 with radicale. Test use only: it listens on 127.0.0.1 and holds no real mail.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { SMTPServer } from 'smtp-server';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const DIR = arg('dir', '/var/lib/aerogram-test'), BASE = Number(arg('base', 10000));
const PORT = { imaps: BASE + 993, imap: BASE + 143, smtps: BASE + 465, smtp: BASE + 587, dav: BASE + 5232, web: BASE + 8080 };
const USERS = ['alice@aurora.test', 'bob@aurora.test', 'carol@other.test'], PASSWORD = 'app-password-1';

if (process.argv.includes('--fresh')) rmSync(DIR, { recursive: true, force: true });
for (const d of ['', '/run', '/mail', '/dav', '/log']) mkdirSync(DIR + d, { recursive: true });
execFileSync('chmod', ['777', `${DIR}/mail`, `${DIR}/log`]);

// --- certificate ----------------------------------------------------------------------------------
const ssl = (...a) => execFileSync('openssl', a, { stdio: 'pipe' });
if (!existsSync(`${DIR}/cert.pem`)) {
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=Aerogram test CA', '-keyout', `${DIR}/ca.key`, '-out', `${DIR}/ca.pem`);
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', `${DIR}/key.pem`, '-out', `${DIR}/cert.csr`);
  writeFileSync(`${DIR}/ext.cnf`, 'subjectAltName=DNS:localhost,DNS:mail.aurora.test,DNS:10.0.2.2,IP:127.0.0.1,IP:10.0.2.2\n');
  ssl('x509', '-req', '-in', `${DIR}/cert.csr`, '-CA', `${DIR}/ca.pem`, '-CAkey', `${DIR}/ca.key`, '-CAcreateserial', '-days', '3650', '-extfile', `${DIR}/ext.cnf`, '-out', `${DIR}/cert.pem`);
}

// --- tokens shared by IMAP, SMTP and DAV ------------------------------------------------------------
const tokens = new Map(); // access token -> { user, expires }
const refresh = new Map(); // refresh token -> user
const codes = new Map(); // code -> { user, challenge, redirect }
const tokenUser = (t) => { const x = tokens.get(t); return x && x.expires > Date.now() ? x.user : null; };
let life = 3600; // seconds; /control?life=5 makes tokens expire quickly
const log = []; // what happened, for assertions: GET /log
const failures = { smtp: null }; // POST /control {"smtp":"451 Try later"} makes the next message fail

// --- Dovecot --------------------------------------------------------------------------------------
writeFileSync(`${DIR}/users`, USERS.map((u) => `${u}:{PLAIN}${PASSWORD}::::::`).join('\n') + '\n');
writeFileSync(`${DIR}/oauth.conf.ext`, `tokeninfo_url = http://127.0.0.1:${PORT.web}/tokeninfo?access_token=\nintrospection_mode = auth\nusername_attribute = email\ntokeninfo_url_ssl = no\n`.replace(/tokeninfo_url_ssl.*\n/, ''));
writeFileSync(`${DIR}/dovecot.conf`, `
base_dir = ${DIR}/run
log_path = ${DIR}/log/dovecot.log
protocols = imap lmtp
listen = 127.0.0.1
ssl = yes
ssl_cert = <${DIR}/cert.pem
ssl_key = <${DIR}/key.pem
disable_plaintext_auth = yes
auth_mechanisms = plain login xoauth2 oauthbearer
auth_cache_size = 0
auth_failure_delay = 0
mail_location = maildir:${DIR}/mail/%u:INBOX=${DIR}/mail/%u/INBOX
mail_plugins = $mail_plugins quota
first_valid_uid = 1
mail_max_userip_connections = 50
passdb {
  driver = oauth2
  mechanisms = xoauth2 oauthbearer
  args = ${DIR}/oauth.conf.ext
}
passdb {
  driver = passwd-file
  mechanisms = plain login
  args = ${DIR}/users
}
userdb {
  driver = static
  args = uid=mail gid=mail home=${DIR}/mail/%u allow_all_users=yes
}
namespace inbox {
  inbox = yes
  separator = /
  mailbox Drafts {
    special_use = \\Drafts
    auto = subscribe
  }
  mailbox Sent {
    special_use = \\Sent
    auto = subscribe
  }
  mailbox Archive {
    special_use = \\Archive
    auto = subscribe
  }
  mailbox Junk {
    special_use = \\Junk
    auto = subscribe
  }
  mailbox Trash {
    special_use = \\Trash
    auto = subscribe
  }
}
protocol imap {
  mail_plugins = $mail_plugins imap_quota
  imap_idle_notify_interval = 30 secs
}
plugin {
  quota = maildir:User quota
  quota_rule = *:storage=1G
}
service imap-login {
  inet_listener imap {
    port = ${PORT.imap}
  }
  inet_listener imaps {
    port = ${PORT.imaps}
    ssl = yes
  }
}
service lmtp {
  unix_listener lmtp {
    mode = 0666
  }
}
service anvil {
  client_limit = 400
}
`);

// --- SMTP -----------------------------------------------------------------------------------------
const isLocal = (a) => USERS.includes(String(a).toLowerCase());
function deliver(to, from, raw) {
  return new Promise((done, fail) => {
    const p = spawn('/usr/lib/dovecot/dovecot-lda', ['-c', `${DIR}/dovecot.conf`, '-d', to, '-f', from || 'nobody@aurora.test'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => (c ? fail(new Error(`lda ${c}: ${err}`)) : done()));
    p.stdin.end(raw);
  });
}
const smtpOptions = (secure) => ({
  secure, key: readFileSync(`${DIR}/key.pem`), cert: readFileSync(`${DIR}/cert.pem`), authMethods: ['PLAIN', 'LOGIN', 'XOAUTH2'], size: 25 * 1024 * 1024, banner: 'Aurora test provider', logger: false,
  onAuth(auth, session, cb) {
    const user = String(auth.username).toLowerCase();
    if (auth.method === 'XOAUTH2') return tokenUser(auth.accessToken) === user ? cb(null, { user }) : cb(null, { data: { status: '401', schemes: 'bearer', scope: 'mail' } });
    if (isLocal(user) && auth.password === PASSWORD) return cb(null, { user });
    const e = new Error('Username and password not accepted'); e.responseCode = 535; cb(e);
  },
  onMailFrom(address, session, cb) {
    if (address.address.toLowerCase() !== session.user) { const e = new Error(`Sender address rejected: not owned by ${session.user}`); e.responseCode = 553; return cb(e); }
    cb();
  },
  onRcptTo(address, session, cb) {
    if (/\.test$/i.test(address.address) && !isLocal(address.address)) { const e = new Error(`No such user: ${address.address}`); e.responseCode = 550; return cb(e); }
    cb();
  },
  onData(stream, session, cb) {
    const parts = [];
    stream.on('data', (d) => parts.push(d));
    stream.on('end', async () => {
      if (failures.smtp) { const e = new Error(failures.smtp.replace(/^\d+ /, '')); e.responseCode = parseInt(failures.smtp, 10) || 451; failures.smtp = null; return cb(e); }
      const raw = Buffer.concat(parts), from = session.envelope.mailFrom.address, rcpt = session.envelope.rcptTo.map((r) => r.address.toLowerCase());
      if (stream.sizeExceeded) { const e = new Error('Message too large'); e.responseCode = 552; return cb(e); }
      try { for (const r of rcpt) if (isLocal(r)) await deliver(r, from, raw); } catch (e) { return cb(e); }
      log.push({ at: Date.now(), kind: 'smtp', from, rcpt, size: raw.length, raw: raw.toString('latin1') });
      cb(null, 'Queued');
    });
  },
});
const smtps = new SMTPServer(smtpOptions(true)), smtp = new SMTPServer(smtpOptions(false));
for (const s of [smtps, smtp]) s.on('error', (e) => { if (!/ECONNRESET|EPIPE|alert/.test(e.message)) console.error('smtp', e.message); });

// --- OAuth, autoconfig, tokens for Dovecot, control ---------------------------------------------------
const b64url = (b) => Buffer.from(b).toString('base64url');
const read = (req) => new Promise((done) => { let s = ''; req.on('data', (d) => { s += d; }); req.on('end', () => done(s)); });
function issue(user) {
  const access = `at-${randomUUID()}`, again = `rt-${randomUUID()}`;
  tokens.set(access, { user, expires: Date.now() + life * 1000 }); refresh.set(again, user);
  const claims = b64url(JSON.stringify({ alg: 'none' })) + '.' + b64url(JSON.stringify({ email: user, preferred_username: user, name: user.split('@')[0], sub: user })) + '.x';
  return { access_token: access, refresh_token: again, expires_in: life, token_type: 'Bearer', id_token: claims, scope: 'mail' };
}
const web = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT.web}`), q = url.searchParams;
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/tokeninfo') { const user = tokenUser(q.get('access_token')); return user ? json(200, { email: user, active: true }) : json(401, { error: 'invalid_token' }); }
  if (url.pathname === '/authorize') { // signs in at once as login_hint, or ?deny=1
    const back = new URL(q.get('redirect_uri'));
    back.searchParams.set('state', q.get('state') || '');
    const user = (q.get('login_hint') || USERS[0]).toLowerCase();
    if (q.get('deny') || !isLocal(user)) back.searchParams.set('error', 'access_denied');
    else { const code = randomUUID(); codes.set(code, { user, challenge: q.get('code_challenge'), redirect: q.get('redirect_uri') }); back.searchParams.set('code', code); }
    log.push({ at: Date.now(), kind: 'authorize', query: Object.fromEntries(q) });
    res.writeHead(302, { location: back.href }); return res.end();
  }
  if (url.pathname === '/token') {
    const form = new URLSearchParams(await read(req));
    log.push({ at: Date.now(), kind: 'token', form: Object.fromEntries(form) });
    if (form.get('grant_type') === 'refresh_token') { const user = refresh.get(form.get('refresh_token')); return user ? json(200, { ...issue(user) }) : json(400, { error: 'invalid_grant', error_description: 'Token has been revoked' }); }
    const c = codes.get(form.get('code')); codes.delete(form.get('code'));
    if (!c || c.redirect !== form.get('redirect_uri') || (c.challenge && createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') !== c.challenge)) return json(400, { error: 'invalid_grant', error_description: 'Bad code' });
    return json(200, issue(c.user));
  }
  if (url.pathname === '/control') { // life=seconds, revoke=1, smtp="451 Try later"
    const body = req.method === 'POST' ? JSON.parse((await read(req)) || '{}') : Object.fromEntries(q);
    if (body.life) life = Number(body.life);
    if (body.expire) tokens.clear();
    if (body.revoke) { tokens.clear(); refresh.clear(); }
    if ('smtp' in body) failures.smtp = body.smtp;
    if (body.clear) log.length = 0;
    return json(200, { ok: true });
  }
  if (url.pathname === '/deliver') { // POST a raw message: /deliver?to=alice@aurora.test&from=x@y.example
    try { await deliver(q.get('to'), q.get('from'), Buffer.from(await read(req), 'utf8')); return json(200, { ok: true }); } catch (e) { return json(500, { error: e.message }); }
  }
  if (url.pathname === '/log') return json(200, log);
  if (url.pathname.endsWith('/config-v1.1.xml')) {
    const s = (type, host, port, sock) => `<${type === 'smtp' ? 'outgoing' : 'incoming'}Server type="${type}"><hostname>${host}</hostname><port>${port}</port><socketType>${sock}</socketType><username>%EMAILADDRESS%</username><authentication>password-cleartext</authentication></${type === 'smtp' ? 'outgoing' : 'incoming'}Server>`;
    res.writeHead(200, { 'content-type': 'text/xml' });
    return res.end(`<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="aurora.test"><domain>aurora.test</domain><displayName>Aurora test provider</displayName>${s('imap', 'localhost', PORT.imaps, 'SSL')}${s('smtp', 'localhost', PORT.smtps, 'SSL')}</emailProvider></clientConfig>`);
  }
  json(404, { error: 'not found' });
});

// --- Radicale -------------------------------------------------------------------------------------
writeFileSync(`${DIR}/dav-users`, USERS.map((u) => `${u}:${PASSWORD}`).join('\n') + '\n');
writeFileSync(`${DIR}/radicale.conf`, `[server]\nhosts = 127.0.0.1:${PORT.dav}\nssl = True\ncertificate = ${DIR}/cert.pem\nkey = ${DIR}/key.pem\n[auth]\ntype = htpasswd\nhtpasswd_filename = ${DIR}/dav-users\nhtpasswd_encryption = plain\n[storage]\nfilesystem_folder = ${DIR}/dav\n[logging]\nlevel = warning\n`);

// --- start and stop -------------------------------------------------------------------------------
const kids = [];
let closing = false;
function run(cmd, args) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr.on('data', (d) => process.stderr.write(`${cmd.split('/').pop()}: ${d}`));
  p.on('close', (c) => { if (!closing) { console.error(`${cmd} stopped (${c}). See ${DIR}/log/dovecot.log`); stop(1); } });
  kids.push(p);
}
function stop(code = 0) { if (closing) return; closing = true; kids.forEach((k) => k.kill()); smtps.close(); smtp.close(); web.close(); setTimeout(() => process.exit(code), 300); }
process.on('SIGINT', () => stop()); process.on('SIGTERM', () => stop());

await new Promise((r) => web.listen(PORT.web, '127.0.0.1', r));
smtps.listen(PORT.smtps, '127.0.0.1'); smtp.listen(PORT.smtp, '127.0.0.1');
run('dovecot', ['-F', '-c', `${DIR}/dovecot.conf`]);
run('python3', ['-m', 'radicale', '--config', `${DIR}/radicale.conf`]);
async function makeDav() { // one calendar and one address book per account
  for (const u of USERS) for (const [path, body] of [
    ['calendar', '<?xml version="1.0"?><mkcol xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><set><prop><resourcetype><collection/><C:calendar/></resourcetype><displayname>Calendar</displayname></prop></set></mkcol>'],
    ['contacts', '<?xml version="1.0"?><mkcol xmlns="DAV:" xmlns:R="urn:ietf:params:xml:ns:carddav"><set><prop><resourcetype><collection/><R:addressbook/></resourcetype><displayname>Contacts</displayname></prop></set></mkcol>'],
  ]) execFileSync('curl', ['-sS', '--noproxy', '*', '--cacert', `${DIR}/ca.pem`, '--retry', '20', '--retry-connrefused', '--retry-delay', '1', '-o', '/dev/null', '-u', `${u}:${PASSWORD}`, '-X', 'MKCOL', '-H', 'content-type: application/xml', '--data', body, `https://localhost:${PORT.dav}/${encodeURIComponent(u)}/${path}/`]);
}
await new Promise((r) => setTimeout(r, 1500));
await makeDav();
console.log(JSON.stringify({ ready: true, dir: DIR, ca: `${DIR}/ca.pem`, ports: PORT, users: USERS, password: PASSWORD }));

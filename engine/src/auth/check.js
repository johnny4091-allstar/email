// Really logging in to find out whether the settings work, and saying in plain words why they do not.
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';

const WAIT = { connect: 15000, greeting: 12000, quiet: 25000 };
export const isLoopback = (name) => /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i.test(String(name).trim());

/**
 * TLS settings for a server of an account. Certificates are always checked. Proton Mail Bridge on this computer makes
 * its own certificate: that one, and only that one, is accepted for an address on this computer (`server.ca`).
 */
export const tlsFor = (server) => ({ minVersion: 'TLSv1.2', ...(server.ca && isLoopback(server.host) && { ca: [server.ca], checkServerIdentity: () => undefined }) });

const imapClient = (server, auth, more = {}) => {
  const client = new ImapFlow({
    host: server.address || server.host, port: Number(server.port), ...(server.address && { servername: server.host }), secure: server.security === 'SSL/TLS', ...(server.security !== 'SSL/TLS' && { doSTARTTLS: true }),
    ...(auth && { auth }), logger: false, verifyOnly: true, connectionTimeout: WAIT.connect, greetingTimeout: WAIT.greeting, socketTimeout: WAIT.quiet, tls: { ...tlsFor(server), ...more },
  });
  client.on('error', () => {});
  return client;
};
/** requireTLS: without a protected connection nothing is sent. `name` keeps the name of this computer out of the greeting. */
const smtpClient = (server, auth) => nodemailer.createTransport({
  host: server.address || server.host, port: Number(server.port), secure: server.security === 'SSL/TLS', requireTLS: server.security !== 'SSL/TLS', name: '[127.0.0.1]', ...(auth && { auth, forceAuth: true }),
  connectionTimeout: WAIT.connect, greetingTimeout: WAIT.greeting, socketTimeout: WAIT.quiet, dnsTimeout: 10000, tls: { ...tlsFor(server), ...(server.address && { servername: server.host }) },
});
const safe = (server) => ['SSL/TLS', 'STARTTLS'].includes(server?.security);

async function login(kind, server, user, secret) {
  if (!safe(server)) throw Object.assign(new Error('unprotected'), { code: 'NO_TLS' });
  if (kind === 'imap') {
    const client = imapClient(server, { user, ...(secret.accessToken ? { accessToken: secret.accessToken } : { pass: secret.pass }) });
    try { await client.connect(); } finally { client.close(); }
  } else {
    const transport = smtpClient(server, secret.accessToken ? { type: 'OAuth2', user, accessToken: secret.accessToken } : { user, pass: secret.pass });
    try { await transport.verify(); } finally { transport.close(); }
  }
}
/** Is there a mail server with a valid certificate? Nothing is sent but a greeting. */
export async function answers(kind, server) {
  try {
    if (kind === 'smtp') { const t = smtpClient(server); try { return await t.verify(); } finally { t.close(); } }
    const client = imapClient(server);
    try { await client.connect(); return true; } finally { client.close(); }
  } catch (e) { return e?.message === 'Please configure the login'; }
}
/** The certificate a program on this computer shows, as PEM, with its fingerprint. Read before any password is sent. */
async function localCertificate(server) {
  let cert = null;
  const client = imapClient(server, null, { rejectUnauthorized: false });
  try { await client.connect(); } catch { cert = client.socket?.getPeerCertificate?.() || null; } finally { client.close(); }
  if (!cert?.raw) return null;
  return { ca: `-----BEGIN CERTIFICATE-----\n${btoa(String.fromCharCode(...cert.raw)).replace(/(.{64})/g, '$1\n').trim()}\n-----END CERTIFICATE-----\n`, fingerprint: cert.fingerprint256 };
}

// --- reading an error ---------------------------------------------------------------------------------------
const chain = (e) => { const out = []; for (let x = e, i = 0; x && i < 5; x = x.cause, i++) out.push(x); return out; };
/** What kind of failure is this? The text of the server is only read here, never shown. */
export function reasonOf(e, server = {}) {
  const codes = chain(e).flatMap((x) => [x.code, x.originalCode, x.serverResponseCode]).filter(Boolean).join(' '), text = chain(e).map((x) => `${x.message || ''} ${x.response || ''}`).join(' ');
  const refused = !!e?.authenticationFailed || /\bEAUTH\b/.test(codes), smtp = Number(e?.responseCode) || 0;
  if (e?.message === 'unprotected') return 'unprotected';
  if (/CERT_HAS_EXPIRED|certificate has expired/i.test(`${codes} ${text}`)) return 'expired';
  if (/ALTNAME|does not match certificate|hostname.*(verif|match)/i.test(`${codes} ${text}`)) return 'other-name';
  if (/SELF_SIGNED|UNABLE_TO_(VERIFY|GET)|CERT_|self.signed|unable to (verify|get)|trust anchor|certif(icate|ied)/i.test(`${codes} ${text}`)) return 'certificate';
  if (!refused && /does not support (required )?STARTTLS|upgrading connection with STARTTLS|STARTTLS is not possible|STARTTLS_INJECTION/i.test(`${codes} ${text}`)) return 'unprotected';
  if (/WRONG_VERSION_NUMBER|PACKET_LENGTH|wrong version number|packet length|EPROTO\b|unknown protocol|http request|ssl3_|tlsv1 alert|UNSUPPORTED_PROTOCOL/i.test(`${codes} ${text}`)) return 'protocol';
  if (refused || /^(530|534|535|538)$/.test(String(smtp)) || /authenticated but not connected/i.test(text)) {
    if (/UNAVAILABLE|INUSE|SERVERBUG/.test(codes) || smtp === 454 || smtp === 421 || /too many|temporar|try again later|rate.?limit|throttl/i.test(text)) return 'busy';
    if (/authenticated but not connected|(imap|pop3?|third.party)[^.]{0,60}(disabled|not (enabled|activated|allowed|permitted)|switched off|turned off|deaktiviert|nicht (aktiviert|freigeschaltet)|disattivat)|(enable|activate|allow)[^.]{0,30}\b(imap|third.party)\b|SmtpClientAuth[^.]*disabled/i.test(text)) return 'switched-off';
    if (/app(lication)?[- ]?(specific)?[- ]?password|5\.7\.9\b|secure mail key|passwort f(ü|ue)r/i.test(text)) return 'app-password';
    if (/web ?browser|WEBALERT|locked|suspended|blocked|captcha/i.test(text)) return 'locked';
    if ((smtp >= 500 && smtp <= 504) || /Login is disabled|LOGINDISABLED|No matching authentication|Unsupported authentication|Unknown authentication|Missing credentials/i.test(text)) return 'method';
    return 'password';
  }
  if (/ENOTFOUND|EDNS|ENODATA|getaddrinfo|UnknownHost/i.test(`${codes} ${text}`)) return /EAI_AGAIN/.test(`${codes} ${text}`) ? 'offline' : 'no-server';
  if (/EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN/.test(codes)) return 'offline';
  if (/ECONNREFUSED/.test(`${codes} ${text}`)) return 'closed';
  if (/TIMEOUT|TIMEDOUT|time[d]? ?out|required time/i.test(`${codes} ${text}`)) return 'silent';
  if (/THROTTLE/.test(codes)) return 'busy';
  return server.host ? 'dropped' : 'server';
}

const CODES = { unprotected: 'refused', expired: 'tls', 'other-name': 'tls', certificate: 'tls', protocol: 'refused', busy: 'busy', offline: 'offline', 'no-server': 'notfound', closed: 'refused', silent: 'timeout', dropped: 'server', server: 'server' };
/**
 * The reason in words fit to show: { code, reason, message, help }.
 * about: { kind: 'imap' | 'smtp', server, name, provider, help, oauth, incoming } (incoming: IMAP has just accepted the same login)
 */
export function explain(e, { kind = 'imap', server = {}, provider = {}, help = {}, oauth = false, incoming = false, online = true } = {}) {
  const host = server.host || 'the mail server', name = provider.id && !['imap', 'exchange'].includes(provider.id) ? provider.name : host, port = server.port;
  let reason = online ? reasonOf(e, server) : 'offline';
  const page = (label, x) => (x?.url ? { label, url: x.url, steps: x.steps || [] } : null), app = help.password, appName = app?.name || 'app password', article = /^[aeiou]/i.test(appName) ? 'an' : 'a';
  const appPage = page(`Get ${article} ${appName}`, app), onPage = page('How to switch on IMAP', help.enable), usual = kind === 'imap' ? '993' : '465';
  if (reason === 'password' && !oauth && !incoming && app?.when === 'always') reason = 'app-password';
  const out = (message, about = null) => ({ code: CODES[reason] || (oauth && reason === 'password' ? 'signin' : 'auth'), reason, message, help: about });
  switch (reason) {
    case 'offline': return out('There is no connection to the internet at the moment. Please try again when this device is online.');
    case 'no-server': return out(`There is no server called ${host}. Check the spelling.`);
    case 'closed': return out(provider.bridge ? `Proton Mail Bridge does not answer on this computer at port ${port}. Start Bridge, and compare the port with the one it shows.` : `${host} does not accept connections on port ${port}. Check the server name and the port.`, provider.bridge ? page('Get Proton Mail Bridge', app) : null);
    case 'silent': return out(`${host} did not answer on port ${port}. Check the server name and the port, or try again in a moment.`);
    case 'dropped': case 'server': return out(`${host} answered, but not the way a mail server does. Check the server name, the port and the security.`);
    case 'protocol': return out(`${host} does not use ${server.security} on port ${port}. ${server.security === 'SSL/TLS' ? `SSL/TLS usually goes with port ${usual}.` : `Try SSL/TLS with port ${usual}.`} Your password was not sent.`);
    case 'unprotected': return out(`${host} offers no protected connection on port ${port}, so your password was not sent. Try SSL/TLS with port ${usual}.`);
    case 'expired': return out(`The security certificate of ${host} has expired, so your password was not sent. The people who run this server have to renew it.`);
    case 'other-name': return out(`The security certificate of ${host} belongs to a server with another name, so your password was not sent. Check the server name with your mail provider.`);
    case 'certificate': return out(`The security certificate of ${host} cannot be trusted, so your password was not sent. Check the server name with your mail provider.`);
    case 'busy': return out(`${name} does not let you in right now, because of too many attempts or a problem there. Wait some minutes and try again.`);
    case 'app-password': return out(`${name} did not accept this password. It needs ${article} ${appName} instead of the usual one.`, appPage);
    case 'switched-off': return out(kind === 'smtp' ? `${name} does not let this mailbox send through mail apps. It has to be switched on there first.` : `${name} has not switched on access for mail apps (IMAP) for this mailbox.${onPage ? ' Switch it on there and try again.' : ' Switch it on in the settings of the mailbox, or ask the people who run it.'}`, onPage);
    case 'locked': return out(`${name} has blocked this sign-in for safety. Sign in there with your browser first, then try again.`);
    case 'method': return out(`${host} offers no way of signing in that this app can use.`);
    default:
      if (oauth) return out(`${name} did not accept the sign-in. Please sign in again.`);
      if (incoming) return out(`Incoming mail works, but ${host} did not accept the same user name and password for sending.`, app ? appPage : null);
      return out(`${name} did not accept the user name or password.${app?.when === 'two-step' ? ` With two-step sign-in you need ${article} ${appName}.` : ''}${help.enable ? ' Also check that access for mail apps (IMAP) is switched on there.' : ''}`, app ? appPage : onPage);
  }
}

// --- the test ------------------------------------------------------------------------------------------------
/** User names to try, best first. A name the person typed is used as it is. */
export function namesFor(kind, { email, user, settings, provider }) {
  const typed = user && user !== email ? user : '';
  if (typed && (!typed.includes('@') || /[\\/]/.test(typed)) && ['imap', 'exchange'].includes(provider.id)) return [typed];
  const base = typed || email;
  return [...new Set((settings.user[kind] || ['address']).map((form) => (form === 'local' ? base.split('@')[0] : base.includes('@') ? base : email)))];
}
const again = ['closed', 'silent', 'protocol', 'unprotected', 'dropped']; // worth trying the second address

/**
 * Log in to both servers. ways: { imap: [server], smtp: [server, …] }, names: { imap: [user], smtp: [user, …] },
 * secret: { pass } | { accessToken }, about: see explain().
 * -> { ok: true, imap, smtp } with the servers and user names that worked, or { ok: false, where, server, code, reason, message, help }
 */
export async function checkMail({ ways, names, secret, about = {} }) {
  const found = {};
  for (const kind of ['imap', 'smtp']) {
    let first = null, name = null;
    next: for (let server of ways[kind]) {
      if (safe(server) && isLoopback(server.host) && about.provider?.bridge) server = { ...server, ...(await localCertificate(kind === 'imap' ? server : ways.imap[0])) };
      for (const user of names[kind]) {
        try { await login(kind, server, user, secret); found[kind] = { ...server, user }; name = user; break next; } catch (e) {
          const why = { where: kind, server: server.host, ...explain(e, { ...about, kind, server, oauth: !!secret.accessToken, incoming: !!found.imap }) };
          // The most telling answer wins: a refused password says more than a closed second port.
          if (!first || (again.includes(first.reason) && !again.includes(why.reason))) first = why;
          if (!['password', 'app-password'].includes(why.reason)) { if (again.includes(why.reason)) continue next; break next; }
        }
      }
      break; // the password was refused with every name: other ports would say the same
    }
    if (name === null) return { ok: false, ...first };
  }
  return { ok: true, ...found };
}
/** Can the token open a mailbox at Microsoft? */
export async function checkGraph({ base, ask }) {
  const { status, data } = await ask(`${base}/me/mailFolders/inbox?$select=id`), code = String(data?.error?.code || '');
  if (status === 200) return { ok: true };
  const no = (codeName, reason, message) => ({ ok: false, where: 'graph', server: 'Microsoft', code: codeName, reason, message, help: null });
  if (/MailboxNotEnabledForRESTAPI|MailboxNotSupportedForRESTAPI|MailboxNotFound|NonExistentMailbox|NotHostedInExchangeOnline|ErrorItemNotFound/i.test(code) || status === 404) return no('unsupported', 'no-mailbox', 'This Microsoft account has no mailbox that apps can open. If your organisation runs its own mail server, add the account as Exchange Server.');
  if (status === 401) return no('signin', 'password', 'Microsoft did not accept the sign-in. Please sign in again.');
  if (status === 403) return no('refused', 'organisation', 'Microsoft did not let the app open this mailbox. Your organisation may have to approve the app first.');
  return no(status === 429 || status >= 500 ? 'busy' : 'server', 'busy', 'Microsoft cannot open this mailbox at the moment. Please try again in a few minutes.');
}

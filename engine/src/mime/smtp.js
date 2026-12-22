// One message over SMTP, and what the answers of the server mean.
// The point of this file is to know exactly when a message can have left: before the last line of the text has been
// handed over it certainly has not, after that only the answer of the server tells.
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { tlsFor } from '../auth/check.js';
import { MailError, lower } from '../util.js';

export const WAIT = { connect: 20000, greeting: 30000, dns: 10000, quiet: 90000, answer: 10 * 60000 };
const PIECE = 65536;
const problem = (code, text, more) => Object.assign(new Error(text), { code }, more);

/** A connection whose steps can be awaited. Any error, also one between two steps, ends the step that is running. */
function open(server) {
  if (!['SSL/TLS', 'STARTTLS'].includes(server?.security)) throw problem('ETLS', 'unprotected'); // nothing is ever sent unprotected
  const conn = new SMTPConnection({
    host: server.address || server.host, port: Number(server.port), secure: server.security === 'SSL/TLS', requireTLS: server.security !== 'SSL/TLS', name: '[127.0.0.1]', logger: false,
    connectionTimeout: WAIT.connect, greetingTimeout: WAIT.greeting, socketTimeout: WAIT.quiet, dnsTimeout: WAIT.dns, tls: { ...tlsFor(server), ...(server.address && { servername: server.host }) },
  });
  let fail;
  const broken = new Promise((_, no) => { fail = no; });
  broken.catch(() => {});
  conn.on('error', fail);
  conn.once('end', () => fail(problem('ECONNECTION', 'The connection was closed')));
  return { conn, step: (fn) => Promise.race([new Promise((ok, no) => { fn((e, r) => (e ? no(e) : ok(r))); }), broken]) };
}
/** nodemailer asks for the token through this. A refused one is renewed by the caller, with a new connection. */
const tokenOf = ({ user, accessToken }) => ({
  getToken: (again, done) => (again ? done(problem('EAUTH', 'The token was refused')) : done(null, accessToken)),
  buildXOAuth2Token: (token) => btoa(`user=${user}\x01auth=Bearer ${token || accessToken}\x01\x01`),
});

/**
 * -> { accepted: [address], refused: [{ address, error }], messageId }
 * claim() is asked once the server waits for the text. False means that the message may not go any more; then nothing goes out.
 * What it throws carries `maybe`: true when nobody can say whether the message was sent, and `withdrawn` after a false claim.
 */
export async function deliver({ server, login, envelope, raw, claim }) {
  const state = { over: false, handed: false, claiming: null };
  const { conn, step } = open(server);
  try {
    await step((done) => conn.connect(done));
    await step((done) => conn.login(login.accessToken ? { user: login.user, method: 'XOAUTH2', oauth2: tokenOf(login) } : { user: login.user, pass: login.pass }, done));
    let stop;
    const stopped = new Promise((_, no) => { stop = no; });
    stopped.catch(() => {});
    const feed = async (out) => {
      if (!(await (state.claiming = claim()))) throw problem('EWITHDRAWN', 'withdrawn', { withdrawn: true });
      for (let at = 0; at < raw.length && !state.over; at += PIECE) if (!out.write(raw.subarray(at, at + PIECE))) await new Promise((r) => { out.once('drain', r); });
      if (state.over) return;
      conn._socket?.setTimeout?.(WAIT.answer); // servers look through a message before they answer
      state.handed = true;
      out.end();
    };
    const source = { on() { return source; }, removeListener() { return source; }, destroy() { state.over = true; }, pipe(out) { feed(out).catch(stop); return out; } };
    const sent = { from: envelope.from, to: envelope.to, size: raw.length, use8BitMime: raw.some((b) => b > 127) };
    const r = await Promise.race([step((done) => conn.send(sent, source, done)), stopped]);
    const accepted = (r.accepted || []).map(String);
    conn.quit();
    return { accepted, refused: (r.rejectedErrors || []).map((e) => ({ address: String(e.recipient), error: e })) };
  } catch (e) {
    state.over = true;
    conn.close();
    if (state.claiming) await state.claiming.catch(() => {}); // the caller takes the claim back, so it has to be written by now
    // With a real answer from the server there is no doubt. A closed line after the last byte leaves one.
    throw Object.assign(e, { maybe: state.handed && !(e.responseCode >= 400), limit: conn._maxAllowedSize || 0 });
  }
}

// --- what an answer means ---------------------------------------------------------------------------------------
const megabytes = (n) => (n >= 1e6 ? `${Math.round(n / 1e5) / 10}`.replace(/\.0$/, '') : '1') + ' MB';
/** The reason why one address was refused: { temporary, why } with `why` as the rest of a sentence about the address. */
export function aboutAddress(e) {
  const code = e.responseCode || 0, text = String(e.response || ''), status = /\b([45])\.(\d{1,3})\.(\d{1,3})\b/.exec(text)?.slice(1).join('.') || '';
  const full = /\.2\.2$/.test(status) || code === 552 || /mailbox (is )?full|over ?quota/i.test(text);
  if (code < 500 || !code) return { temporary: true, why: full ? 'the mailbox is full' : 'the mail server cannot take mail for this address at the moment' };
  if (full) return { temporary: false, why: 'the mailbox is full' };
  if (/^5\.1\.(0|1|2|6|10)$/.test(status) || /unknown|no such|not exist|does ?n.t exist|not found|unavailable|no mailbox|invalid (recipient|user|mailbox)|not our customer/i.test(text)) return { temporary: false, why: 'this address does not exist' };
  if (/^5\.1\.3$/.test(status) || [501, 553].includes(code)) return { temporary: false, why: 'this address is not written correctly' };
  if (/^5\.7\./.test(status) || /relay|denied|policy|blocked|not allowed|prohibited/i.test(text)) return { temporary: false, why: 'the mail server does not accept mail from you for this address' };
  return { temporary: false, why: 'the mail server does not accept this address' };
}
const LIMIT = /\b[45]\.4\.5\b|\b[45]\.7\.(0|28|232|233|705|708)\b.*(limit|rate|quota)|(daily|hourly|sending|message|recipient|user)[^.]{0,40}(limit|quota|rate)[^.]{0,30}(exceed|reach)|(exceed|reach)[^.]{0,40}(limit|quota|rate)|too many (messages|recipients|mails)|rate.?limit/i;
/**
 * Why a message was not sent.
 * -> { kind, text, refused } kind: 'account' (nothing can be sent at the moment) | 'later' (this message again later) |
 *    'limit' (the provider wants a long pause) | 'never' (the person has to change something)
 */
export function aboutFailure(e, { from, size = 0, server = {} } = {}) {
  const code = e.responseCode || 0, text = String(e.response || e.message || ''), host = server.host || 'the mail server', where = String(e.command || '');
  const refused = (e.rejectedErrors || []).map((x) => ({ address: String(x.recipient), ...aboutAddress(x) }));
  if (e.code === 'EAUTH' || [530, 534, 535, 538].includes(code)) return { kind: 'account', refused };
  const large = /^Message size larger than allowed (\d+)/.exec(e.message || ''), sizeCode = code === 552 || /\b[45]\.(3\.4|2\.3)\b/.test(text) || (code >= 500 && /too (large|big)|size (limit|exceed)|exceeds[^.]{0,30}size|message size/i.test(text));
  if (large || (sizeCode && !refused.length && !LIMIT.test(text.replace(/size limit/gi, '')))) {
    const most = Number(large?.[1]) || e.limit || 0;
    return { kind: 'never', code: 'toobig', refused, text: `The message is too large to send: it has ${megabytes(size)}${most ? `, and ${host} takes no more than ${megabytes(most)}` : ''}. Remove some files, or share them another way.` };
  }
  if (code >= 400 && LIMIT.test(text)) return { kind: 'limit', code: 'quota', refused, text: 'Your mail provider lets you send only a certain number of messages, and that limit is reached.' };
  if (refused.length) {
    const lasting = refused.filter((r) => !r.temporary);
    if (lasting.length < refused.length) return { kind: 'later', code: 'busy', refused, text: `The mail server could not take the message for ${names(refused.filter((r) => r.temporary))} at the moment.` };
    return { kind: 'never', code: 'refused', refused, text: `${sentences(lasting)} Correct ${lasting.length > 1 ? 'the addresses' : 'the address'} and send the message again.` };
  }
  if (e.code === 'EENVELOPE' && /all recipients|no recipients/i.test(e.message || '')) return { kind: 'never', code: 'refused', refused, text: 'The mail server accepted none of the addresses. Check them and send the message again.' };
  if (code >= 400 && code < 500) return { kind: 'later', code: 'busy', refused, text: 'The mail server could not take the message at the moment.' };
  if (code >= 500) {
    if (/^MAIL/i.test(where) || /send as|sender|from address|not owned|envelope.from/i.test(text)) return { kind: 'never', code: 'refused', refused, text: `The mail server does not let you send from ${from}. Choose another sender address, or allow this one with your mail provider.` };
    return { kind: 'never', code: 'refused', refused, text: 'The mail server refused this message. That is usually because of a link or a file in it that is taken for spam or a virus. Change the message and send it again.' };
  }
  if (e.code === 'EENVELOPE') return { kind: 'never', code: 'invalid', refused, text: 'One of the addresses cannot be used. Check them and send the message again.' }; // refused by our own side, before anything was said
  return { kind: 'account', refused };
}
const names = (list) => { const a = [...new Set(list.map((r) => r.address))]; return a.length > 4 ? `${a.slice(0, 3).join(', ')} and ${a.length - 3} others` : a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a.at(-1)}` : a[0]; };
/** "It could not be sent to a@b and c@d: this address does not exist." One sentence for each reason. */
export function sentences(refused) {
  const by = new Map();
  for (const r of refused) by.set(r.why, [...(by.get(r.why) || []), r]);
  return [...by].map(([why, list]) => `It could not be delivered to ${names(list)}: ${list.length > 1 ? why.replace(/^this address does/, 'these addresses do').replace(/^this address is/, 'these addresses are').replace(/for this address/, 'for these addresses').replace(/accept this address/, 'accept these addresses') : why}.`).join(' ');
}

/** The answer of a part that sends by itself (Microsoft Graph), in the same form as deliver(). Whatever is not clear is a "maybe". */
export async function deliverWith(send, account, message, claim) {
  if (!(await claim())) throw problem('EWITHDRAWN', 'withdrawn', { withdrawn: true });
  let r;
  try { r = await send(account, message); } catch (e) {
    if (e instanceof MailError && !e.maybe) throw e;
    throw Object.assign(e, { maybe: true });
  }
  const state = lower(typeof r === 'string' ? r : r?.state || (r?.sent === false ? 'failed' : r?.sent === null ? 'unknown' : 'sent'));
  if (['sent', 'ok', 'accepted'].includes(state)) return { accepted: message.envelope.to, refused: [], messageId: r?.messageId };
  if (['unknown', 'unsure', 'maybe'].includes(state)) throw problem('EUNSURE', 'unknown', { maybe: true });
  throw r?.error instanceof Error ? r.error : new MailError('server', 'The message could not be sent. It will be tried again.');
}

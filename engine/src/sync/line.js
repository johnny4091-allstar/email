// One connection to a mail server and the queue of jobs that share it. Also the only place that signs in.
import { ImapFlow } from 'imapflow';
import { MailError } from '../util.js';

const HERE = '127.0.0.1'; // Proton Mail Bridge and tests: the only place where an unknown certificate or no TLS is accepted
/** Times in ms, in one place so that tests need not wait. */
export const tuning = {
  silence: 60000, // a job that hears nothing for this long has lost its connection
  grace: 20000, // a folder is deleted on the server only this long after the person did it, so that Undo costs nothing
  young: 5000, // a folder known for a shorter time than this cannot have been deleted on purpose: the interface has not shown it yet
  later: 60000, // before a wish that could not be carried out now is tried again
  rest: 2000, // a line that nobody keeps open hangs up this long after its last job
  patience: 120000, // a message that the server took without saying where it is may stay unseen this long
  pauses: [2, 5, 15, 30, 60, 120, 300, 600].map((s) => s * 1000), // between attempts to connect
};

const GONE = ['NoConnection', 'EConnectionClosed', 'StateLogout', 'ClosedAfterConnectText', 'ClosedAfterConnectTLS', 'ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL'];
const SLOW = ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT', 'ETIMEDOUT', 'LockTimeout'];
/** The server is fine and so is the password, it only does not want us right now. */
const BUSY = /too many|simultaneous|maximum number|connection limit|rate limit|throttl|temporar|try again|unavailable|in use|overload/i;

/** Growing pauses with jitter, so that many accounts do not all come back in the same second. */
export const pauseAfter = (failures) => tuning.pauses[Math.min(failures, tuning.pauses.length) - 1] * (0.75 + Math.random() * 0.5);

const said = (e) => `${e?.serverResponseCode || ''} ${typeof e?.response === 'string' ? e.response : ''} ${e?.responseText || ''} ${e?.reason || ''}`;
const refusedForNow = (e) => ['UNAVAILABLE', 'LIMIT', 'INUSE', 'ALERT-LIMIT'].includes(e?.serverResponseCode) || BUSY.test(said(e));

/** Turn what the library reports into something a person can act on. Never repeats the server's own words. */
export function explain(e, host = 'The mail server') {
  if (e instanceof MailError) return e;
  const code = String(e?.code || '');
  if (code === 'ETHROTTLE' || (e?.authenticationFailed && refusedForNow(e))) return new MailError('busy', `${host} accepts no more connections at the moment. The app tries again in a few minutes.`, { cause: e });
  if (e?.authenticationFailed) return new MailError('signin', `${host} did not accept the sign-in. Please sign in again.`, { cause: e });
  if (e?.tlsFailed) return new MailError('tls', `${host} does not offer a secure connection, so nothing was sent to it. Check the server settings.`, { cause: e, retry: false });
  if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_|ERR_TLS|ERR_SSL|EPROTO|STARTTLS/i.test(code)) return new MailError('tls', `The security certificate of ${host} is not valid, so nothing was sent to it. Check the server settings.`, { cause: e, retry: false });
  if (SLOW.includes(code)) return new MailError('timeout', `${host} did not answer in time. The app tries again by itself.`, { cause: e });
  if (GONE.includes(code)) return new MailError('offline', `Could not reach ${host}. The app tries again when there is a connection.`, { cause: e });
  return new MailError('server', `${host} answered in a way the app did not expect. It will be tried again.`, { cause: e });
}

/** Open and sign in. `idle` makes a connection that listens on its own when nothing else is asked of it. */
export async function connect(ctx, id, { idle = false, opening } = {}) {
  for (let again = false; ; again = true) {
    const account = await ctx.store.account(id);
    if (!account) throw new MailError('cancelled', 'This account was removed.');
    const { host, port, security } = account.private?.imap || {};
    if (!host) throw new MailError('invalid', 'The address of the incoming mail server is missing. Check the server settings.');
    const here = host === HERE, starttls = security === 'STARTTLS', direct = security === 'SSL/TLS';
    if (!here && !starttls && !direct) throw new MailError('tls', `Mail from ${host} is only fetched over a secure connection. Check the server settings.`, { retry: false });
    const auth = await ctx.parts.accounts.login(id), notes = { error: null, prefix: '', delimiter: '/' };
    const remember = (entry) => { if (entry?.err) notes.error = entry.err; }, nothing = () => {};
    const client = new ImapFlow({
      host, port: Number(port) || (direct ? 993 : 143), secure: direct, doSTARTTLS: starttls && !here ? true : undefined, tls: { rejectUnauthorized: !here }, auth,
      clientInfo: { name: 'Aerogram', version: String(ctx.host.version || '1'), vendor: 'Aerogram', 'support-url': false },
      logger: { warn: remember, error: remember, fatal: nothing }, // kept for `why()`, never written down: it can hold addresses
      qresync: true, uidOnly: 'auto', disableCompression: ctx.host.platform === 'android', disableAutoIdle: !idle, autoIdleDelay: 50, maxIdleTime: 8 * 60000,
      connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: idle ? 9 * 60000 : 5 * 60000, context: notes,
      maxLiteralSize: 256 * 1048576, maxResponseSize: 300 * 1048576, maxLineLength: 64 * 1048576,
    });
    client.on('error', nothing); // the promise of the running command, or 'close', tells us
    opening?.(client);
    try {
      await client.connect();
    } catch (e) {
      client.close();
      if (e?.authenticationFailed && !refusedForNow(e) && !again && (await ctx.parts.accounts.rejected(id, 'mail', auth))) continue; // e.g. a token that had just expired
      const plain = explain(e, host);
      // These settings have worked before. A line that breaks off says nothing about them, and nothing about the password.
      if (['busy', 'offline', 'timeout'].includes(plain.code)) throw plain;
      const better = await ctx.parts.accounts.explain?.(id, e, 'imap').catch?.(() => null); // knows this provider's own reasons
      throw better instanceof MailError ? better : plain;
    }
    // Paths are used exactly as the server lists them. Left alone, the library would put the personal prefix before shared folders too.
    if (client.namespace) { notes.prefix = client.namespace.prefix || ''; notes.delimiter = client.namespace.delimiter || '/'; client.namespace = { ...client.namespace, prefix: '' }; }
    notes.host = host;
    return client;
  }
}

async function goodbye(client) {
  let timer;
  if (client.usable) await Promise.race([client.logout().catch(() => {}), new Promise((r) => { timer = setTimeout(r, 1500); })]);
  clearTimeout(timer);
  client.close();
}
/** Jobs run one at a time, the most urgent first (level 0 background, 1 normal, 2 somebody is waiting). */
export class Line {
  /** keep: stay connected between jobs. Without it (a short run in the background) the line hangs up by itself soon after the last one. */
  constructor(ctx, id) { this.keep = false; this.ctx = ctx; this.id = id; this.queue = []; this.client = null; this.busy = false; this.closed = false; this.failures = 0; this.until = 0; this.last = null; }

  /**
   * job(client) => result. Nothing else happens on this account's connection meanwhile, so a job may read the database,
   * talk to the server and write down the result without anybody in between. A job must not call run() again.
   * again: true for jobs that only read, or that check first what is already done: they are repeated once on a new connection.
   */
  run(job, { level = 1, again = false, silence = tuning.silence } = {}) {
    if (this.closed) return Promise.reject(new MailError('cancelled', 'The app is closing.'));
    return new Promise((resolve, reject) => {
      const i = this.queue.findIndex((x) => x.level < level), item = { job, level, again, silence, resolve, reject };
      if (i < 0) this.queue.push(item); else this.queue.splice(i, 0, item);
      this.pump();
    });
  }
  async pump() {
    if (this.busy) return;
    this.busy = true;
    clearTimeout(this.leaving);
    while (this.queue.length) {
      const item = this.queue.shift();
      try { item.resolve(await this.perform(item)); } catch (e) { item.reject(e); }
    }
    this.busy = false;
    this.quiet?.();
    if (!this.keep && this.client && !this.closed) this.leaving = setTimeout(() => this.rest(), tuning.rest);
  }
  async perform(item) {
    for (let turn = 0; ; turn++) {
      const client = await this.ready(item.level), host = client.context?.host;
      let heard = -1, since = Date.now();
      const watch = setInterval(() => {
        const { sent, received } = client.stats();
        if (sent + received !== heard) { heard = sent + received; since = Date.now(); } else if (Date.now() - since > item.silence) { client.silent = true; client.close(); }
      }, Math.min(5000, item.silence / 4));
      try {
        return await item.job(client);
      } catch (e) {
        if (this.closed) throw new MailError('cancelled', 'The app is closing.');
        if (client.usable) {
          if (e instanceof MailError || e instanceof Refused) throw e;
          // Neither the server nor the line: a mistake of our own. The person gets a plain sentence, the log gets the place.
          if ((!e?.code && !e?.responseStatus) || /SQL/i.test(e.code)) this.ctx.log('error', `sync: ${String(e?.stack || e).replace(/"[^"\n]*"/g, '"…"')}`); // what is in quotes could come from a message
          throw explain(e, host);
        }
        this.drop(client);
        if (item.again && turn === 0) continue;
        throw e instanceof MailError ? e : explain(client.silent ? { code: 'ETIMEOUT' } : e?.code ? e : { code: 'NoConnection' }, host);
      } finally { clearInterval(watch); }
    }
  }
  async ready(level) {
    if (this.closed) throw new MailError('cancelled', 'The app is closing.');
    if (this.client?.usable) return this.client;
    this.drop(this.client);
    // Background work waits for its turn after a failure. Somebody who presses a button gets a real attempt.
    if (level < 2 && this.last && Date.now() < this.until) throw this.last;
    try {
      const client = await connect(this.ctx, this.id, { opening: (c) => { this.opening = c; if (this.closed) c.close(); } });
      this.opening = null;
      if (this.closed) { client.close(); throw new MailError('cancelled', 'The app is closing.'); }
      this.client = client; this.failures = 0; this.until = 0; this.last = null;
      return client;
    } catch (e) {
      if (e.code !== 'cancelled') { this.failures++; this.last = e; this.until = Date.now() + (e.code === 'busy' ? Math.max(180000, pauseAfter(this.failures)) : pauseAfter(this.failures)); }
      throw e;
    }
  }
  /** Forget earlier failures: the network is back, or the person asked. */
  forgive() { this.until = 0; this.failures = 0; }
  drop(client) { if (!client) return; client.close(); if (this.client === client) this.client = null; }
  /** After the computer slept, a connection can look alive and be dead. */
  async check() {
    const client = this.client;
    if (!client?.usable || this.busy) return;
    const late = setTimeout(() => client.close(), 8000);
    try { await client.noop(); } catch { client.close(); } finally { clearTimeout(late); }
  }
  /** Hang up for now. The next job connects again. */
  async rest() {
    const client = this.client;
    if (!client || this.busy || this.queue.length) return;
    this.client = null;
    await goodbye(client);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.leaving);
    for (const x of this.queue.splice(0)) x.reject(new MailError('cancelled', 'The app is closing.'));
    const client = this.client;
    this.client = null;
    if (client && !this.busy) await goodbye(client); else client?.close();
    this.opening?.close();
    if (this.busy) await Promise.race([new Promise((r) => { this.quiet = r; }), new Promise((r) => { setTimeout(r, 3000); })]);
  }
}

/** The server understood and said no. `code` is its response code (OVERQUOTA, TRYCREATE, …) when it gave one. */
export class Refused extends Error {
  constructor(code = '', { passing = false } = {}) { super(`The server refused${code ? ` (${code})` : ''}`); this.name = 'Refused'; this.code = code; this.passing = passing; }
}
/** The library answers false both when the server refuses and when the connection breaks. This tells them apart. */
export async function sure(client, work) {
  client.context.error = null;
  let result;
  try { result = await work(); } catch (e) {
    const missing = e?.code === 'NotFound' || e?.mailboxMissing;
    if (!client.usable || !(e?.responseStatus === 'NO' || e?.responseStatus === 'BAD' || missing) || e.code === 'ETHROTTLE') throw e;
    result = false;
    client.context.error = e;
  }
  if (result !== false && result !== undefined) return result;
  if (!client.usable) throw Object.assign(new Error('Connection lost'), { code: 'NoConnection' });
  const e = client.context.error, code = String(e?.code === 'NotFound' || e?.mailboxMissing ? 'NONEXISTENT' : e?.serverResponseCode || '').toUpperCase();
  throw new Refused(code, { passing: ['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG', 'THROTTLED'].includes(code) || BUSY.test(said(e)) });
}

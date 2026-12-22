// One mailbox's line to Microsoft Graph. Everything that talks to Graph for an account shares it, so the limits hold
// for mail, calendar and contacts together: at most four requests at once, and a pause when Microsoft asks for one.
import { MailError, sleep } from '../util.js';
import { fromUtf8 } from '../mime/bytes.js';

const BASE = 'https://graph.microsoft.com/v1.0', PER_MAILBOX = 4, BATCH = 20;
/** Waiting times in milliseconds. Tests shorten them. */
export const tuning = { backoff: [1000, 4000, 12000], longest: 45000, answer: 45000, transfer: 300000 };
export const IMMUTABLE = 'IdType="ImmutableId"';
/**
 * Does this error say nothing about the request itself? A wish of the person is taken back only after a real refusal,
 * not because the app is closing, a hotel's network shows its own certificate, or somebody has to sign in again.
 */
export const temporary = (e) => !(e instanceof MailError) || e.retry || ['signin', 'auth', 'tls', 'cancelled', 'offline', 'timeout', 'busy'].includes(e.code);

const lines = new WeakMap(); // ctx -> Map(account id -> client)
/** The shared line of an account. */
export function graphFor(ctx, accountId) {
  if (!lines.has(ctx)) lines.set(ctx, new Map());
  const mine = lines.get(ctx);
  if (!mine.has(accountId)) mine.set(accountId, createClient(ctx, accountId));
  return mine.get(accountId);
}
export const forgetGraph = (ctx, accountId) => { lines.get(ctx)?.delete(accountId); };

/** Codes from an error answer, the most exact one last. They are Microsoft's own words, so only harmless characters pass. */
function codesOf(data) {
  const out = [];
  for (let e = data?.error, depth = 0; e && typeof e === 'object' && depth < 6; e = e.innerError || e.innererror, depth++) if (typeof e.code === 'string') out.push(e.code.replace(/[^\w.-]/g, '').slice(0, 80));
  return out.filter(Boolean);
}
const PROBLEMS = [
  [/^ErrorQuotaExceeded|QuotaExceeded$/i, 'quota', 'The mailbox is full. Delete some mail or files at Microsoft and try again.'],
  [/^(ErrorMessageSizeExceeded|ErrorAttachmentSizeLimitExceeded|RequestBodyTooLarge|MaximumRequestLengthExceeded|RequestEntityTooLarge)$/i, 'toobig', 'This message is too large for this mailbox.'],
  [/^(ErrorExceededMessageLimit|ErrorSubmissionQuotaExceeded|ErrorMessageSubmissionBlocked|MessageSubmissionBlocked|ErrorAccountSuspend\w*|ErrorMessagePerDayLimit\w*|ErrorRecipientLimit\w*)$/i, 'quota', 'Microsoft does not accept more mail from this account for now, because a sending limit was reached. Wait some hours, or send to fewer people at once.'],
  [/^(ErrorInvalidRecipients|ErrorInvalidRecipientSubfolder|ErrorNoRecipients\w*|InvalidRecipients)$/i, 'invalid', 'Microsoft did not accept one of the addresses. Check them and send again.'],
  [/^(ErrorSendAsDenied|ErrorSendOnBehalfOfDenied)$/i, 'refused', 'Microsoft does not let this account send from this address.'],
  [/^(MailboxNotEnabledForRESTAPI|MailboxNotSupportedForRESTAPI|RESTAPINotEnabledForComponentSharedMailbox|ErrorNonExistentMailbox)$/i, 'unsupported', 'This account has no mailbox at Microsoft that the app can reach. If your organisation runs its own mail server, add the account as "Exchange Server".'],
  [/^(ErrorItemNotFound|ErrorFolderNotFound|ErrorInvalidIdMalformed|ErrorInvalidId\w*)$/i, 'notfound', 'This is no longer in the mailbox at Microsoft.'],
  [/^(ErrorFolderExists)$/i, 'invalid', 'A folder with this name already exists.'],
];
function problem(status, data) {
  const codes = codesOf(data), detail = { status, code: codes.at(-1) || '', codes };
  const make = (code, text, extra) => new MailError(code, text, { detail, ...extra });
  for (const [test, code, text] of PROBLEMS) if (codes.some((c) => test.test(c))) return make(code, text, { retry: false });
  if (status === 401) return make('signin', 'Microsoft asks you to sign in again for this account.');
  if (status === 403) return make('refused', 'Microsoft did not allow this. Your organisation may have to approve the app, or you can sign in again and allow access.');
  if (status === 404) return make('notfound', 'This is no longer in the mailbox at Microsoft.');
  if (status === 413) return make('toobig', 'This message is too large for this mailbox.');
  if (status === 429 || status === 509) return make('busy', 'Microsoft asks this mailbox to wait a little. It will be tried again by itself.');
  if (status === 507) return make('quota', 'The mailbox is full. Delete some mail or files at Microsoft and try again.');
  if (status >= 500) return make('server', 'Microsoft has a problem at the moment. It will be tried again.');
  return make('invalid', 'Microsoft did not accept this request.', { retry: false });
}
/** Did a failed connection fail before anything was sent? Then nothing can have happened at the other side. */
function neverLeft(e) {
  for (let x = e, i = 0; x && i < 5; x = x.cause, i++) if (/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT_TIMEOUT)$/.test(x.code || '')) return true;
  return e?.code === 'tls' || e?.code === 'refused';
}
const header = (r, name) => { for (const [k, v] of Object.entries(r.headers || {})) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v; return undefined; };
const waitOf = (r) => { const s = Number(header(r, 'retry-after')); return Number.isFinite(s) && s >= 0 ? s * 1000 : null; };

export function createClient(ctx, id) {
  const { host } = ctx;
  const base = String(host.services?.microsoft?.endpoints?.graph || BASE).replace(/\/+$/, ''), origin = new URL(base).origin;
  let free = PER_MAILBOX, pausedUntil = 0, badToken = null, renewing = null, closed = false, end;
  const queue = [], ended = new Promise((_, no) => { end = no; });
  ended.catch(() => {});
  /** The app closes or the account was removed: nobody waits for an answer any more. */
  const orEnd = (job) => Promise.race([job, ended]);
  const open = () => { if (closed) throw new MailError('cancelled', 'The app is closing.'); };

  // --- four at a time -------------------------------------------------------------------------------
  const next = () => { while (queue.length && queue[0].weight <= free) { const q = queue.shift(); free -= q.weight; q.go(); } };
  /** Wait for room. What a person waits for goes before the background sync. */
  const enter = (weight, urgent) => new Promise((go) => {
    const q = { weight, urgent, go }, at = urgent ? queue.findIndex((x) => !x.urgent) : -1;
    if (at < 0) queue.push(q); else queue.splice(at, 0, q);
    next();
  });
  const leave = (weight) => { free += weight; next(); };

  const pause = async () => {
    for (let left = pausedUntil - Date.now(); left > 0; left = pausedUntil - Date.now()) {
      if (left > tuning.longest) throw problem(429);
      await orEnd(sleep(left));
    }
  };
  const hold = (ms) => { pausedUntil = Math.max(pausedUntil, Date.now() + ms); };

  // --- signing in -------------------------------------------------------------------------------------
  const token = () => ctx.parts.accounts.token(id, 'graph');
  /** A token was refused. All requests that used it share one renewal. False when signing in again is the only way. */
  const renew = (used) => {
    if (badToken !== used) { badToken = used; renewing = Promise.resolve(ctx.parts.accounts.rejected?.(id, 'graph', used)).then((x) => x !== false); }
    return renewing;
  };

  /**
   * One request. `path` starts with a slash, or is a whole address Graph gave us (nextLink, deltaLink).
   *   once    it must not be repeated when it is unclear whether it arrived. The error then has `maybe: true`.
   *   bytes   give the answer as bytes instead of parsed JSON
   * Returns { status, headers, data }.
   */
  async function call(method, path, { json, body, type, headers = {}, timeout = tuning.answer, once = false, urgent = false, bytes = false, weight = 1 } = {}) {
    const url = path.startsWith('/') ? base + path : path;
    // The token goes to Graph only, whatever address an answer contained.
    if (new URL(url).origin !== origin) throw new MailError('refused', 'Microsoft answered with an address the app does not trust.', { retry: false });
    const send = { Accept: bytes ? '*/*' : 'application/json', ...headers, Prefer: [IMMUTABLE, headers.Prefer].filter(Boolean).join(', ') };
    if (json !== undefined) { send['Content-Type'] = 'application/json'; body = JSON.stringify(json); } else if (type) send['Content-Type'] = type;
    let renewed = false, tries = 0;
    for (;;) {
      open();
      await pause();
      const secret = await token();
      let r, failed, left = false;
      await enter(weight, urgent);
      try { open(); left = true; r = await orEnd(host.http(url, { method, headers: { ...send, Authorization: `Bearer ${secret}` }, body, timeout, redirect: 'manual' })); } catch (e) { failed = e; } finally { leave(weight); }
      if (failed) {
        if (closed) throw Object.assign(new MailError('cancelled', 'The app is closing.'), once && left && { maybe: true });
        const error = failed instanceof MailError ? failed : new MailError('offline', 'Could not reach Microsoft.', { cause: failed });
        if (once && !neverLeft(failed)) throw Object.assign(new MailError(error.code, error.message, { cause: failed }), { maybe: true });
        if (error.code === 'tls' || error.code === 'refused' || host.online?.() === false || tries >= 2) throw error;
        await orEnd(sleep(tuning.backoff[tries++]));
        continue;
      }
      if (r.status >= 200 && r.status < 300) return { status: r.status, headers: r.headers, data: bytes ? r.body : parse(r.body) };
      const error = problem(r.status, r.status >= 400 ? parse(r.body, true) : null);
      if (r.status === 401) {
        if (renewed || !(await renew(secret))) throw error;
        renewed = true;
        continue;
      }
      // "Too many requests" was not carried out. The pause counts for the whole mailbox.
      const asked = waitOf(r);
      if (r.status === 429 || r.status === 509 || (r.status === 503 && asked != null && !once)) {
        hold(asked ?? tuning.backoff[Math.min(tries, tuning.backoff.length - 1)]);
        if (tries++ >= 4) throw error;
        continue;
      }
      if (r.status >= 500 && r.status !== 507 && r.status !== 501) {
        if (once) throw Object.assign(error, { maybe: true });
        if (tries >= 2) throw error;
        await orEnd(sleep(tuning.backoff[tries++]));
        continue;
      }
      throw error;
    }
  }
  function parse(body, lenient = false) {
    if (!body?.length) return null;
    try { return JSON.parse(fromUtf8(body)); } catch (e) { if (lenient) return null; throw new MailError('server', 'Microsoft sent an answer the app could not read. It will be tried again.', { cause: e }); }
  }

  const client = {
    base, call,
    get: async (path, options) => (await call('GET', path, options)).data,
    post: async (path, json, options) => (await call('POST', path, { json, ...options })).data,
    patch: async (path, json, options) => (await call('PATCH', path, { json, ...options })).data,
    remove: async (path, options) => (await call('DELETE', path, options)).data,
    /**
     * Many small requests, twenty in one: [{ method, url, json, headers }] -> [{ status, data, error }] in the same order.
     * Each may fail by itself; `error` is then a MailError. Give only requests that may be repeated.
     */
    async batch(requests, { urgent = false } = {}) {
      const out = Array(requests.length).fill(null);
      let left = requests.map((_, i) => i), renewed = false;
      for (let round = 0; left.length; round++) {
        const again = [];
        let wait = 0, stale = null;
        for (let at = 0; at < left.length; at += BATCH) {
          const part = left.slice(at, at + BATCH), used = await token();
          const answer = await client.post('/$batch', { requests: part.map((i, n) => {
            const { method, url, json, headers } = requests[i];
            return { id: String(n), method, url, headers: { Prefer: IMMUTABLE, ...(json !== undefined && { 'Content-Type': 'application/json' }), ...headers }, ...(json !== undefined && { body: json }) };
          }) }, { urgent, weight: Math.min(PER_MAILBOX, part.length) });
          const got = new Map((answer?.responses || []).map((r) => [String(r.id), r]));
          part.forEach((i, n) => {
            const r = got.get(String(n)) || { status: 500 }, ok = r.status >= 200 && r.status < 300;
            out[i] = { status: r.status, data: ok ? r.body ?? null : null, error: ok ? null : problem(r.status, r.body) };
            if (r.status === 429 || r.status === 503 || r.status === 509) { again.push(i); wait = Math.max(wait, waitOf(r) ?? tuning.backoff[Math.min(round, tuning.backoff.length - 1)]); }
            else if ([500, 502, 504].includes(r.status) && round < 2) { again.push(i); wait = Math.max(wait, tuning.backoff[round]); }
            else if (r.status === 401 && !renewed) { again.push(i); stale = used; }
          });
        }
        if (stale) { renewed = true; if (!(await renew(stale))) break; }
        if (!again.length || round >= 4) break;
        if (wait > tuning.longest) { hold(wait); break; }
        if (wait) { hold(wait); await orEnd(sleep(wait)); }
        left = again;
      }
      return out;
    },
    /** A file in pieces to an address Graph gave for it. That address carries its own permission, so no token goes with it. */
    async upload(url, bytes, { piece = 3276800 } = {}) { // a multiple of 320 KiB, below the 4 MB limit
      const u = new URL(url);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw new MailError('refused', 'Microsoft answered with an address the app does not trust.', { retry: false });
      let at = 0, tries = 0;
      while (at < bytes.length) {
        const end = Math.min(bytes.length, at + piece);
        let r, failed;
        open();
        await pause();
        await enter(1, true);
        try { r = await orEnd(host.http(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${at}-${end - 1}/${bytes.length}` }, body: bytes.subarray(at, end), timeout: tuning.transfer, redirect: 'manual' })); } catch (e) { failed = e; } finally { leave(1); }
        if (r && r.status >= 200 && r.status < 300) {
          tries = 0;
          if (end === bytes.length) return;
          const wanted = Number.parseInt(parse(r.body, true)?.nextExpectedRanges?.[0] ?? parse(r.body, true)?.NextExpectedRanges?.[0], 10);
          at = Number.isFinite(wanted) && wanted > at && wanted <= end ? wanted : end;
          continue;
        }
        const error = failed ? (failed instanceof MailError ? failed : new MailError('offline', 'Could not reach Microsoft.', { cause: failed })) : problem(r.status, parse(r.body, true));
        if (r && r.status < 500 && r.status !== 429) {
          // 416: the server already has this piece, because only its answer was lost.
          const state = r.status === 416 ? await whereIs(url) : null;
          if (state === null || tries++ >= 3) throw error;
          if (state >= bytes.length) return;
          at = state;
          continue;
        }
        if (tries >= tuning.backoff.length || host.online?.() === false) throw error;
        if (r?.status === 429) hold(waitOf(r) ?? tuning.backoff[tries]);
        await orEnd(sleep(tuning.backoff[tries++]));
        const state = failed ? await whereIs(url).catch(() => null) : null;
        if (state != null) { if (state >= bytes.length) return; at = state; }
      }
    },
    /** How long the mailbox still has to wait, in milliseconds. */
    paused: () => Math.max(0, pausedUntil - Date.now()),
    close() { closed = true; end(new MailError('cancelled', 'The app is closing.')); },
  };
  /** The next byte an unfinished upload expects, or null when the server does not say. */
  async function whereIs(url) {
    const r = await host.http(url, { method: 'GET', timeout: tuning.answer, redirect: 'manual' });
    if (r.status < 200 || r.status >= 300) return null;
    const data = parse(r.body, true), n = Number.parseInt((data?.nextExpectedRanges || data?.NextExpectedRanges)?.[0], 10);
    return Number.isFinite(n) ? n : null;
  }
  return client;
}

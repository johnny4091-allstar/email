// Sending what is due, and keeping drafts on the server.
//
// A message goes out at most once. The column `sending` says how far it got:
//   null      nothing has happened yet
//   sending:… the text is going out right now ("…" is this run of the app and the time). Written before the first byte.
//   unsure    the line broke at the wrong moment, or the app stopped: only Sent or the person can tell whether it went out
//   sent      the server accepted it; what is left is filing it in Sent
//   draft     a draft with changes the server does not have yet
// Only null can be sent. `sendStatus` in the message tells the person in words what is going on: { state, text, next, tries }.
import { MailError, lower, same, newId } from './util.js';
import { LOCAL } from './store.js';
import { utf8, latin1, toBytes, concat } from './mime/bytes.js';
import { bare, headersOf, isAddress, oneLine } from './mime/message.js';
import { toText } from './mime/html.js';
import { newMessageId, dateHeader } from './mime/build.js';
import { deliver, deliverWith, aboutAddress, aboutFailure, sentences } from './mime/smtp.js';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
/** Times. Tests shorten them. */
export const pace = {
  retry: [20 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 30 * MINUTE, HOUR], refused: [5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR], limit: HOUR, giveUp: 48 * HOUR,
  quiet: 5 * SECOND, most: MINUTE, tick: 30 * SECOND, late: 5 * MINUTE,
  look: 3 * MINUTE, again: 30 * SECOND, // how long a provider that files sent mail itself may take to show it
  lease: { android: 10 * MINUTE, other: MINUTE }, // how long another run of the app may still be sending
};
const WRITTEN = ['subject', 'to', 'cc', 'bcc', 'attachments', 'importance', 'readReceipt', 'account', 'replyTo'];
const UNSURE = 'The connection was lost just as this message was being sent, so it is not certain whether it went out. Ask one of the recipients, or send it again.';
const CHECKING = 'The connection was lost while this message was being sent. The app is looking whether it went out.';
const wait = (list, n) => list[Math.min(n, list.length - 1)];
const short = (m) => (oneLine(m.subject, 60) ? `“${oneLine(m.subject, 60)}”` : 'Your message');
const people = (m) => [...(m.to || []), ...(m.cc || []), ...(m.bcc || [])].filter((p) => p?.email);
const time = (t) => new Date(t).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export function createOutbox(ctx) {
  const { host, db, store, lock, parts } = ctx;
  const me = newId('r').slice(2, 14), offs = [], loops = new Map(), eager = new Set();
  const active = new Map(); // id -> { item, html, text, wish }: what is going out at this moment
  const gone = new Map();   // id -> { item, html, text, at, next }: what went out during this run of the app
  const guard = new Map();  // id -> a copy of what waits here, in case something else removes it
  const touched = new Map(), paused = new Map(), copies = new Map(), told = new Set(), own = new Set();
  let live = false, stopped = false, timer = null;

  const oops = (what, e) => { if (!stopped) ctx.log('error', `${what}: ${e instanceof MailError ? e.code : e?.stack || e}`); };
  /** Reading a row and writing it back must not mix with a change by the person. Never call this from onCommit: it holds this lock. */
  const write = (job) => lock('commit', job);
  const set = (id, patch, options = { from: 'server' }) => ctx.change([{ kind: 'set', c: 'messages', id, patch }], options);
  const mark = async (id, to, from) => (await db.run([`UPDATE messages SET sending = ? WHERE id = ? AND sending ${from === undefined ? 'IS NOT ?' : 'IS ?'}`, [to, id, from === undefined ? to : from]]))[0].changes > 0;
  /** A correction by this part that the others have to hear about. onCommit skips it here. */
  const correct = async (id, patch) => { own.add(id); try { await set(id, patch, { from: 'engine' }); } finally { own.delete(id); } };
  const body = async (id) => { const b = await store.body(id); return { html: b?.html ?? '', text: b?.text ?? null }; };
  const filesItself = (account) => !!account.private?.savesSent || account.private?.api === 'graph';

  /** Tell the person, also when the app is not in front of them. */
  async function say(text, { title, message, account } = {}) {
    ctx.emit('toast', { text, ...(message && { message }) });
    if (title && (await store.settings()).notifications !== false) await Promise.resolve(host.notify({ id: `send-${message || newId('n')}`, title, body: text, account, message })).catch((e) => oops('notify', e));
  }
  /** One run at a time per key. Asked again meanwhile: it runs once more. */
  function once(key, job) {
    const now = loops.get(key);
    if (now) { now.again = true; return now.promise; }
    const mine = { again: false };
    loops.set(key, mine);
    mine.promise = (async () => { try { do { mine.again = false; await job(); } while (mine.again && !stopped); } catch (e) { oops(key.split(':')[0], e); } finally { loops.delete(key); } })();
    return mine.promise;
  }

  // --- the clock --------------------------------------------------------------------------------------------
  /** Look again soon. The clock is asked every half minute as well, because timers do not count while a computer sleeps. */
  function poke(ms = 0) {
    if (!live || stopped) return;
    const at = Date.now() + Math.min(Math.max(0, ms), pace.tick);
    if (timer && timer.at <= at) return;
    clearTimeout(timer?.t);
    const t = setTimeout(() => { timer = null; round().catch((e) => oops('outbox', e)); }, at - Date.now());
    t.unref?.();
    timer = { t, at };
  }
  async function round() {
    try {
      await protect();
      // Not awaited: a slow account must not hold up the others.
      for (const a of await store.accounts()) { once(`send:${a.id}`, () => sendAll(a.id)); once(`draft:${a.id}`, () => saveAll(a.id)); once(`rest:${a.id}`, () => finishAll(a.id)); once(`tidy:${a.id}`, () => tidy(a)); }
    } finally {
      const { t } = (await db.get(`SELECT MIN(sendat) AS t FROM messages WHERE sendat > ? AND deleted = 0 AND folder IN ('outbox', 'scheduled')`, [Date.now()])) || {};
      poke(t ? t - Date.now() + 5 : pace.tick);
      await alarm();
    }
  }
  /** Have the app woken for what waits here, should it be closed or asleep by then. */
  async function alarm() {
    if (stopped || !host.wakeAt) return;
    const now = Date.now(), soon = (ms) => Math.ceil((now + ms) / (5 * MINUTE)) * 5 * MINUTE, times = []; // rounded, so that it is not written down again and again
    for (const r of await db.all("SELECT sendat, sending, json FROM messages WHERE deleted = 0 AND (folder IN ('outbox', 'scheduled') OR sending IS NOT NULL) AND COALESCE(sending, '') != 'draft'")) {
      const { sendStatus: s } = JSON.parse(r.json), at = r.sending === null ? Math.max(r.sendat || 0, s?.next || 0) : 0;
      if (s?.state !== 'unsure') times.push(at > now ? at : soon(s?.state === 'waiting' ? 30 * MINUTE : 5 * MINUTE)); // what is due is done right now; this is for the case that the app is stopped
    }
    for (const { v } of await db.all("SELECT v FROM meta WHERE k LIKE 'raw:%'")) { const { next } = JSON.parse(v); times.push(next > now ? next : soon(30 * MINUTE)); }
    await host.wakeAt('outbox', times.length ? Math.min(...times) : null);
  }
  /** The time has come. This also happens in a background run, where start() is never called; it waits for what this returns. */
  async function woken({ keys } = {}) {
    if (stopped || (keys && !keys.includes('outbox'))) return;
    try {
      for (const { id } of await store.accounts()) { await once(`send:${id}`, () => sendAll(id)); await once(`rest:${id}`, () => finishAll(id)); }
    } catch (e) { oops('outbox', e); }
    await alarm().catch((e) => oops('outbox', e));
  }
  /** What waits here must not disappear because its draft was deleted at the server. Only the person can take it away. */
  async function protect() {
    const rows = [];
    for (const a of await store.accounts()) rows.push(...(await db.all("SELECT id, json, sending FROM messages WHERE account = ? AND deleted = 0 AND folder IN ('outbox', 'scheduled')", [a.id])));
    rows.push(...(await db.all("SELECT id, json, sending FROM messages WHERE sending = 'draft' AND deleted = 0")));
    const here = new Set(rows.map((r) => r.id));
    for (const { id, json } of rows) if (guard.get(id)?.json !== json) await write(async () => { // in here the person cannot delete it at the same moment
      const row = await db.get("SELECT json, sending FROM messages WHERE id = ? AND deleted = 0 AND (folder IN ('outbox', 'scheduled') OR sending = 'draft')", [id]);
      if (row) guard.set(id, { ...row, ...(await body(id)), files: await db.all('SELECT * FROM files WHERE message = ?', [id]) });
    });
    for (const [id, g] of [...guard]) {
      if (here.has(id) || active.has(id)) continue; // what is going out right now is looked after by `accepted` and `notSent`
      await write(async () => {
        if (active.has(id) || !guard.delete(id) || (await store.row(id)) || !(await store.account(JSON.parse(g.json).account))) return; // it moved on, or the person deleted it
        ctx.log('warn', 'outbox: a waiting message had disappeared and was put back');
        await ctx.change([{ kind: 'add', c: 'messages', item: { ...JSON.parse(g.json), html: g.html, text: g.text } }], { from: 'server' });
        await db.run(['UPDATE messages SET sending = ? WHERE id = ?', [g.sending, id]], ...g.files.map((f) => ['INSERT OR IGNORE INTO files (id, message, name, type, size, cid, part, inline, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [f.id, f.message, f.name, f.type, f.size, f.cid, f.part, f.inline, f.file]]));
      });
    }
  }

  // --- sending ------------------------------------------------------------------------------------------------
  async function sendAll(accountId) {
    const account = await store.account(accountId), now = Date.now(), ask = eager.delete(accountId);
    if (!account || stopped) return;
    const rows = (await db.all("SELECT id, json FROM messages WHERE account = ? AND deleted = 0 AND sending IS NULL AND folder IN ('outbox', 'scheduled') AND COALESCE(sendat, 0) <= ? ORDER BY sendat, n", [accountId, now])).map((r) => JSON.parse(r.json));
    const due = rows.filter((m) => !(paused.get(m.id)?.next > now) && (ask || !(m.sendStatus?.next > now))), queue = (await jobs(accountId)).filter((j) => ask || !(j.next > now));
    if (!due.length && !queue.length) return;
    if (!host.online()) { for (const m of due) await postpone(m.id, { state: 'waiting', text: 'Waiting for a connection. It will be sent as soon as you are online.' }); return; }
    for (const m of due) {
      if (stopped) return;
      const out = await sendOne(m.id);
      if (out?.kind !== 'account') continue;
      for (const other of due.slice(due.indexOf(m) + 1)) await postpone(other.id, out.status); // it would be the same for all of them
      return;
    }
    for (const j of queue) { if (stopped) return; if ((await sendJob(j).catch((e) => ({ kind: e.code }))).kind === 'account') return; }
  }
  /** Note why a message is still here. Says nothing twice. */
  const postpone = (id, status) => write(async () => {
    const row = await store.row(id);
    if (row && !row.deleted && LOCAL.includes(row.json.folder) && !same(row.json.sendStatus, status)) await set(id, { sendStatus: status });
  });

  /** Send one message now. -> { state: 'sent' | 'waiting' | 'failed' | 'unsure' | 'changed', kind, status, error } */
  const sendOne = (id) => lock(`message:${id}`, async () => {
    let row = await store.row(id);
    const waiting = (r) => r && !r.deleted && r.sending === null && LOCAL.includes(r.json.folder), account = row && (await store.account(row.account));
    if (!waiting(row) || !account) return { state: 'changed' };
    // The server's draft gets the new Message-ID first. By that it is recognised and removed after sending.
    if (row.json.renew && row.srv) await saveDraft(id, { forced: true }).catch((e) => oops('draft', e));
    // The Message-ID is written down before anything else. With it the message is found in Sent, and a repetition is recognised.
    let msgid = bare((await store.row(id))?.json.msgid);
    await write(async () => {
      row = await store.row(id);
      if (!waiting(row)) return;
      if (row.json.renew || !msgid || msgid.startsWith('none-') || !/^[^\s<>@]+@[^\s<>@]+$/.test(msgid)) msgid = newMessageId(row.json.from?.email || account.email);
      if (row.json.msgid !== msgid || row.json.renew) await set(id, { msgid, renew: null });
    });
    const before = (await db.get('SELECT json FROM messages WHERE id = ?', [id]))?.json, { html, text } = await body(id);
    if (!before || !waiting(await store.row(id))) return { state: 'changed' };
    const item = JSON.parse(before), flight = { item, html, text, wish: null }, token = `sending:${me}:${Date.now()}`, date = Date.now();
    let mail = null;
    // The last moment: only if the message is still exactly what was put together, and nobody else is sending it.
    const claim = async () => {
      if (stopped) return false;
      active.set(id, flight);
      const [{ changes }] = await db.run(["UPDATE messages SET sending = ? WHERE id = ? AND deleted = 0 AND sending IS NULL AND folder IN ('outbox', 'scheduled') AND json = ? AND COALESCE((SELECT html FROM bodies WHERE message = messages.id), '') = ?", [token, id, before, html]]);
      return changes === 1;
    };
    try {
      mail = await parts.content.compose(id, { msgid, date });
      let result;
      try { result = await transmit(account, { messageId: msgid, raw: mail.raw, envelope: mail.envelope }, claim); } catch (e) { return await notSent(account, id, flight, token, e, mail); }
      // From here on it has gone out. Nothing that fails now may make it look unsent: `finishAll` completes it.
      await accepted(account, id, flight, mail, date, result).catch((e) => oops('outbox', e));
      return { state: 'sent' };
    } catch (e) {
      if (mail) throw e; // the database is in trouble; the mark says how far it got
      return notSent(account, id, flight, token, e, mail);
    } finally { active.delete(id); }
  });

  /** Over SMTP, or the way the account's own service wants it. A refused login is renewed once. */
  async function transmit(account, message, claim) {
    const own = parts.sync.sender?.(account);
    if (own) return deliverWith(own, account, message, claim);
    const server = account.private?.smtp;
    if (!server?.host) throw new MailError('invalid', `The server for sending mail from ${account.email} is not known. Open the account's settings and enter it.`);
    for (let turn = 0; ; turn++) {
      const login = await parts.accounts.login(account.id, 'smtp');
      try { return await deliver({ server, login, claim, ...message }); } catch (e) {
        if (e.code !== 'EAUTH' || e.maybe || turn || !(await parts.accounts.rejected(account.id, 'smtp', login))) throw e;
      }
    }
  }

  /** The server took it. First that is written down, then everything else. */
  async function accepted(account, id, flight, mail, date, result) {
    const { item } = flight;
    await db.run(["UPDATE messages SET sending = 'sent' WHERE id = ?", [id]], ...met(item, date));
    parts.content.met?.(people(item).map((p) => p.email));
    if (mail?.copy) copies.set(id, mail.copy);
    const bad = (result.refused || []).map((r) => ({ address: r.address, ...aboutAddress(r.error) })), lasting = bad.filter((r) => !r.temporary), later = bad.filter((r) => r.temporary);
    const status = lasting.length ? { state: 'partial', text: sentences(lasting), refused: lasting.map(({ address, why }) => ({ address, why })) } : null;
    await arrived(account, id, flight, { date, status, mail });
    if (later.length && mail) await queue(account, { envelope: { from: mail.envelope.from, to: later.map((r) => r.address) }, raw: mail.raw, message: id, wait: pace.refused[0] });
    if (lasting.length) await say(`${short(item)} was sent. ${status.text}`, { title: 'Not delivered to everybody', message: id, account: account.id });
    if (item.folder === 'scheduled' && item.sendAt && date - item.sendAt > pace.late) await say(`${short(item)} was planned for ${time(item.sendAt)}. It has been sent now, because the app was closed or offline at that time.`, { title: 'Sent later than planned', message: id, account: account.id });
    once(`rest:${account.id}`, () => finishAll(account.id));
  }
  const met = (item, date) => [...new Map(people(item).map((p) => [lower(p.email), p])).entries()].slice(0, 500).map(([email, p]) => ['INSERT INTO people (email, name, got, sent, last) VALUES (?, ?, 0, 1, ?) ON CONFLICT (email) DO UPDATE SET sent = sent + 1, last = MAX(COALESCE(last, 0), excluded.last), name = CASE WHEN COALESCE(people.name, \'\') = \'\' THEN excluded.name ELSE people.name END', [email, oneLine(p.name, 200), date]]);

  /** The message moves to Sent on this device. What went out is what is shown there, whatever happened to the row meanwhile. */
  const arrived = (account, id, flight, { date, status = null, mail = null }) => write(async () => {
    if (!(await store.account(account.id))) return; // the account was removed while it was being sent
    const { item, html, text, wish } = flight, row = await store.row(id), was = row && !row.deleted;
    const sent = { ...item, folder: 'sent', date, sendAt: null, unread: false, sendStatus: status, renew: null, ...(mail && { attachments: mail.attachments, inReplyTo: mail.links.inReplyTo ?? null, references: mail.links.references }) }, words = text ?? toText(html);
    await ctx.change([was && LOCAL.concat('drafts', 'sent').includes(row.json.folder) ? { kind: 'set', c: 'messages', id, patch: { ...sent, html, text: words } } : { kind: 'add', c: 'messages', item: { ...sent, html, text: words } }], { from: 'server' });
    if (!was) await db.run(["UPDATE messages SET sending = 'sent' WHERE id = ?", [id]]);
    if (mail) await parts.content.placed?.(id, [...mail.attachments, ...mail.inline]);
    gone.set(id, { item: sent, html, text: words, at: Date.now(), next: null });
    for (const [k, g] of gone) if (Date.now() - g.at > HOUR) gone.delete(k);
    guard.delete(id);
    if (wish?.item && differs(wish, flight)) { await fork(id, wish); ctx.emit('toast', { text: 'The message had already gone out. Your changes are in a new draft.' }); }
    if (item.replyTo && item.kind !== 'forward') {
      const first = await store.message(item.replyTo);
      if (first && !first.answered && !LOCAL.concat('drafts').includes(first.folder)) await set(item.replyTo, { answered: true }, { from: 'engine' });
    }
  });
  const differs = (a, b) => (a.html ?? '') !== (b.html ?? '') || WRITTEN.some((k) => k !== 'account' && !same(a.item[k] || null, b.item[k] || null));
  /** Something new was written into a message that is already on its way. It becomes a message of its own. */
  async function fork(id, { item, html, text }) {
    const next = newId('m'), copy = { ...item, id: next, sendStatus: null, renew: null, msgid: undefined, date: Date.now(), ...(LOCAL.includes(item.folder) ? {} : { folder: 'drafts', sendAt: null }) };
    await ctx.change([{ kind: 'add', c: 'messages', item: { ...copy, html, text } }], { from: 'engine' });
    await parts.content.files?.claim(next, item.attachments, id);
    return next;
  }

  /** It did not go out, or nobody knows. */
  async function notSent(account, id, flight, token, e, mail) {
    if (e.maybe) {
      await mark(id, 'unsure', token);
      const row = await store.row(id);
      if (!row || row.deleted) { await say(`${short(flight.item)} may have been sent before you deleted it.`); return { state: 'unsure' }; }
      const status = { state: 'checking', text: CHECKING, since: Date.now() }, { wish, item, html, text } = flight;
      if (wish?.item && differs(wish, flight)) await write(async () => { await set(id, { ...item, html, text }); await fork(id, wish); });
      await postpone(id, status);
      once(`rest:${account.id}`, () => finishAll(account.id));
      return { state: 'unsure', status };
    }
    await mark(id, null, token);
    if (flight.wish) await write(() => grant(id, flight.wish)); // it was stopped in time after all
    if (e.withdrawn) { // look again with what it is now, but not in a circle
      const tries = (paused.get(id)?.tries || 0) + 1;
      paused.set(id, { tries, next: Date.now() + wait([100, 1000, 5000, MINUTE], tries - 1) });
      poke(110);
      return { state: 'changed' };
    }
    paused.delete(id);
    const why = await reason(account, e, flight.item, mail?.raw.length);
    if (flight.wish) return { state: 'changed' };
    const tries = (flight.item.sendStatus?.tries || 0) + 1, first = flight.item.sendStatus?.first || Date.now(), over = why.kind !== 'account' && Date.now() - first > pace.giveUp;
    if (why.kind === 'never' || over) {
      const text = over ? `${why.text} It was tried for two days.` : why.text;
      await write(async () => {
        const row = await store.row(id);
        if (row && !row.deleted && LOCAL.includes(row.json.folder)) { await set(id, { folder: 'drafts', sendAt: null, sendStatus: { state: 'failed', text, ...(why.refused?.length && { refused: why.refused.map(({ address, why: w }) => ({ address, why: w })) }) } }); await mark(id, 'draft', null); touch(id); }
      });
      await say(`${short(flight.item)} was not sent and is back in Drafts. ${text}`, { title: 'Message not sent', message: id, account: account.id });
      return { state: 'failed', error: new MailError(why.code || 'refused', text, { retry: false }) };
    }
    const pause = why.kind === 'limit' ? pace.limit : ['signin', 'auth', 'tls', 'invalid', 'refused', 'notfound'].includes(why.code) ? wait(pace.refused, tries - 1) : wait(pace.retry, tries - 1);
    const status = { state: 'waiting', text: `${why.text} ${why.kind === 'account' && ['signin', 'auth', 'invalid'].includes(why.code) ? 'The message is sent as soon as that is done.' : 'It will be tried again by itself.'}`, next: Date.now() + pause, tries, first };
    await postpone(id, status);
    const key = `${id}/${why.kind}`;
    if (!['offline', 'timeout'].includes(why.code) && !told.has(key)) { told.add(key); await say(`${short(flight.item)} has not been sent yet. ${status.text}`); }
    if (['signin', 'auth'].includes(why.code)) ctx.fail(account.id, new MailError(why.code, why.text));
    return { state: 'waiting', kind: why.kind, status };
  }
  /** Any error as { kind, code, text, refused }, see aboutFailure. */
  async function reason(account, e, item, size) {
    if (!(e instanceof MailError)) {
      const why = aboutFailure(e, { from: item?.from?.email || account.email, size, server: account.private?.smtp });
      if (why.kind !== 'account') return why;
      if (!e.code && !e.responseCode) { oops('outbox', e); return { kind: 'later', code: 'server', text: 'Something went wrong while this message was being sent.' }; } // a mistake in the app, not at the server
      e = await parts.accounts.explain(account.id, e, 'smtp');
      return { kind: 'account', code: e.code, text: e.message };
    }
    if (e.code === 'quota') return { kind: 'limit', code: e.code, text: e.message };
    if (['signin', 'auth', 'offline', 'timeout', 'busy', 'server', 'tls', 'cancelled'].includes(e.code) || e.retry) return { kind: e.code === 'server' ? 'later' : 'account', code: e.code, text: e.message };
    return { kind: 'never', code: e.code, text: e.message };
  }

  // --- a change by the person while the message is on its way ---------------------------------------------------
  /** What the person did to a message while it was being sent can be done now. */
  async function grant(id, wish) {
    if (!wish.item) return; // deleted, and that is what happened
    await set(id, { ...wish.item, html: wish.html, text: wish.text, sendStatus: null });
    if (wish.item.folder === 'drafts') { await mark(id, 'draft', null); touch(id); }
  }
  /** The person undid or changed a message whose text is going out. Keep the wish, and show what is really happening. */
  async function bounce(id, flight, after, given) {
    if (after && after.folder === flight.item.folder && !given) return;
    const now = after && (await body(id)), wish = after ? { item: after, html: now.html, text: now.text } : { item: null };
    if (after && after.folder === flight.item.folder && !differs(wish, flight)) return;
    flight.wish = wish;
    if (!after) guard.delete(id);
    if (after) await correct(id, { folder: flight.item.folder, sendAt: flight.item.sendAt ?? null });
    if (after && !differs(wish, flight)) ctx.emit('toast', { text: 'This message is already on its way.' });
  }
  /** A window that was still open wrote into a message that has gone out. */
  async function late(id, sent, after) {
    const now = await body(id), wish = { item: after, html: now.html, text: now.text };
    await correct(id, { ...sent.item, html: sent.html, text: sent.text });
    if (!differs(wish, sent) && !sent.next) return ctx.emit('toast', { text: 'This message has already gone out.' });
    if (sent.next && ['drafts', ...LOCAL].includes((await store.message(sent.next))?.folder)) {
      const { id: _, msgid: __, sendStatus: ___, renew: ____, ...rest } = after;
      await set(sent.next, { ...rest, html: now.html, text: now.text }, { from: 'engine' });
      await parts.content.files?.claim(sent.next, after.attachments, id);
    } else { sent.next = await fork(id, wish); ctx.emit('toast', { text: 'The message had already gone out. Your changes are in a new draft.' }); }
  }

  // --- after sending, and after an accident -----------------------------------------------------------------------
  async function finishAll(accountId) {
    const rows = await db.all("SELECT id, folder, sending, json FROM messages WHERE sending IS NOT NULL AND sending != 'draft' AND account = ? AND deleted = 0", [accountId]), account = await store.account(accountId);
    if (!account) return;
    await db.run(["UPDATE messages SET sending = NULL WHERE deleted = 1 AND sending = 'sent' AND account = ?", [accountId]]);
    let looked = false;
    for (const r of rows) {
      if (stopped || active.has(r.id)) continue;
      try {
        if (r.sending === 'sent') { if (!(paused.get(r.id)?.next > Date.now())) await file(account, r.id); continue; }
        if (r.folder !== 'sent') {
          const { sendStatus } = JSON.parse(r.json);
          if (!['checking', 'unsure'].includes(sendStatus?.state)) await postpone(r.id, { state: 'checking', text: CHECKING, since: Number(r.sending.split(':')[2]) || Date.now() });
          if (sendStatus?.state !== 'unsure') looked ||= await look(account); // the person has been asked already; a later sync may still find it
        }
        await clear(account, r.id, looked);
      } catch (e) { oops('outbox', e); }
    }
  }
  /** Has the server's Sent folder been compared since the accident? The sync finds the message there by its Message-ID and moves the row. */
  async function look(account) {
    if (!host.online() || paused.get(`look:${account.id}`)?.next > Date.now()) return false;
    paused.set(`look:${account.id}`, { next: Date.now() + pace.again });
    try { await lock(`sync:${account.id}`, () => parts.sync.syncAccount(account, { reason: 'background' })); return true; } catch (e) { if (!(e instanceof MailError)) oops('outbox', e); return false; }
  }
  /** The sync takes replaced drafts off the server with its next pass. Other devices should not see two versions until then. */
  async function tidy(account) {
    const key = `tidy:${account.id}`;
    if (!host.online() || paused.get(key)?.next > Date.now() || !(await db.get('SELECT 1 FROM meta WHERE k LIKE ? LIMIT 1', [`discard:${account.id}:%`]))) return;
    paused.set(key, { next: Date.now() + pace.again });
    try { await lock(`sync:${account.id}`, () => parts.sync.syncAccount(account, { reason: 'background' })); paused.delete(key); } catch (e) { if (!(e instanceof MailError)) oops('outbox', e); }
  }
  /** Decide about a message nobody was sure of. */
  async function clear(account, id, looked) {
    const row = await store.row(id);
    if (!row || row.deleted || !row.sending || ['sent', 'draft'].includes(row.sending)) return;
    const m = row.json, other = m.folder !== 'sent' && m.msgid && (await db.get("SELECT id FROM messages WHERE account = ? AND msgid = ? AND id != ? AND folder = 'sent' AND deleted = 0", [account.id, m.msgid, id]));
    if (m.folder === 'sent' || other) return confirm(account, row, other?.id);
    const [, , started] = row.sending.split(':'), since = Number(started) || m.sendStatus?.since || 0, lease = host.platform === 'android' ? pace.lease.android : pace.lease.other;
    if (!looked || m.sendStatus?.state === 'unsure' || Date.now() - since < Math.max(started ? lease : 0, filesItself(account) ? pace.look : 0)) return;
    if (!(await mark(id, 'unsure', row.sending)) && row.sending !== 'unsure') return;
    await postpone(id, { state: 'unsure', text: UNSURE });
    await say(`${short(m)}: ${UNSURE}`, { title: 'Was this message sent?', message: id, account: account.id });
  }
  /** It did go out: it is in Sent, or the person says so. */
  async function confirm(account, row, other) {
    const { id, json } = row, content = await body(id);
    const [{ changes }] = await db.run(["UPDATE messages SET sending = 'sent' WHERE id = ? AND sending = ?", [id, row.sending]]);
    if (!changes) return;
    await db.run(['SELECT 1', []], ...met(json, json.date));
    if (other) await write(async () => { // the same message, found under another row: this one has everything, and takes over its place on the server
      const twin = await store.row(other), free = !!twin?.srv && !(await db.get('SELECT 1 FROM places WHERE message = ?', [id]));
      if (free) await db.run(['UPDATE places SET message = ? WHERE message = ?', [id, other]]);
      await ctx.change([{ kind: 'remove', c: 'messages', id: other }, ...(free ? [{ kind: 'set', c: 'messages', id, patch: {}, srv: twin.srv }] : [])], { from: 'server' });
    });
    await arrived(account, id, { item: json, ...content }, { date: json.folder === 'sent' ? json.date : json.sendStatus?.since || Date.now() });
    await file(account, id);
  }
  /** Put a copy into Sent on the server, for providers that do not do it themselves. */
  const file = (account, id) => lock(`file:${id}`, async () => {
    let row = await store.row(id);
    if (!row || row.deleted || row.sending !== 'sent') return;
    // The app stopped right after the server had said yes.
    if (LOCAL.includes(row.json.folder)) { await arrived(account, id, { item: row.json, ...(await body(id)) }, { date: Date.now() }); row = await store.row(id); }
    const done = async () => { copies.delete(id); paused.delete(id); await mark(id, null, 'sent'); };
    if (!row || row.deleted || filesItself(account) || row.srv?.folder === 'sent') return done();
    if (!host.online()) return;
    const { json } = row, tries = (paused.get(id)?.tries || 0) + 1;
    try {
      const copy = copies.get(id) || (await parts.content.compose(id, { msgid: json.msgid, date: json.date })).copy;
      await parts.sync.append(account, json.folder === 'drafts' ? 'sent' : json.folder, copy, { flags: ['\\Seen'], date: json.date, message: id });
      poke(SECOND);
      return done();
    } catch (e) {
      const mine = !(e instanceof MailError);
      if (mine) oops('filing a sent message', e);
      if (mine ? tries < 6 : e.retry || ['signin', 'auth', 'tls', 'cancelled'].includes(e.code)) { paused.set(id, { tries, next: Date.now() + wait(pace.retry, tries - 1) }); return; }
      await done();
      const text = `It was sent, but the server did not store it in Sent${mine ? '.' : `: ${e.message}`} It stays on this device.`;
      await write(async () => { if ((await store.message(id))?.folder === 'sent') await set(id, { sendStatus: { ...(json.sendStatus || {}), state: json.sendStatus?.state || 'unfiled', text: [json.sendStatus?.text, text].filter(Boolean).join(' ') } }); });
      await say(`${short(json)}: ${text}`);
    }
  });

  // --- complete messages from other parts --------------------------------------------------------------------------
  const keyOf = (id) => `raw:${id}`;
  const jobs = async (accountId) => (await db.all("SELECT v FROM meta WHERE k LIKE 'raw:%'")).map((r) => JSON.parse(r.v)).filter((j) => j.account === accountId).sort((a, b) => a.at - b.at);
  /** Write a message down so that it survives everything, then it is sent like the others. */
  async function queue(account, { envelope, raw, message = null, about = null, quiet = false, wait: pause = 0 }) {
    const id = newId('o'), file = newId('f');
    await parts.content.files.put(raw, { kind: 'raw', file });
    const job = { id, account: account.id, envelope, file, message, about, quiet, at: Date.now(), tries: 0, next: Date.now() + pause, state: null };
    await db.setMeta(keyOf(id), job);
    if (pause) poke(pause);
    return job;
  }
  async function drop(job) { await db.run(['DELETE FROM meta WHERE k = ?', [keyOf(job.id)]]); await parts.content.files.drop(job.file); }
  /** Tell the message this belongs to, or the person, how it ended. */
  async function report(job, text) {
    const m = job.message && (await store.message(job.message));
    if (m) await write(() => set(m.id, { sendStatus: { ...(m.sendStatus || {}), state: 'partial', text: [m.sendStatus?.text, text].filter(Boolean).join(' ') } }));
    if (!job.quiet) await say(m ? `${short(m)}: ${text}` : text, m ? { title: 'Not delivered to everybody', message: m.id, account: job.account } : {});
  }
  /** -> { state: 'sent' | 'queued' | 'unsure', kind }. Throws a MailError when it was refused for good. */
  const sendJob = (given) => lock(`job:${given.id}`, async () => {
    const saved = await db.get('SELECT v FROM meta WHERE k = ?', [keyOf(given.id)]), job = saved && JSON.parse(saved.v), account = job && (await store.account(job.account));
    if (!job) return { state: 'queued' };
    const what = job.about || 'A message', to = job.envelope.to.join(', '), lost = `It is not certain whether ${job.message ? 'it' : job.about || 'a message'} reached ${to}, because the connection was lost. It will not be sent again by itself.`;
    if (!account) { await drop(job); return { state: 'queued' }; }
    if (job.state) { // the app stopped while this was going out
      const [, run, started] = job.state.split(':');
      if (run === me || Date.now() - Number(started) < (host.platform === 'android' ? pace.lease.android : pace.lease.other)) return { state: 'unsure' };
      await report(job, lost); await drop(job); // in this order the question is not forgotten if the app stops here
      return { state: 'unsure' };
    }
    const raw = await parts.content.files.read(job.file);
    if (!raw) { await drop(job); ctx.log('error', 'outbox: a waiting message had lost its content'); throw new MailError('notfound', `${what} could not be sent, because it is no longer on this device.`, { retry: false }); }
    const taken = JSON.stringify({ ...job, state: `sending:${me}:${Date.now()}` });
    const claim = async () => !stopped && (await db.run(['UPDATE meta SET v = ? WHERE k = ? AND v = ?', [taken, keyOf(job.id), saved.v]]))[0].changes === 1;
    const back = (patch) => db.run(['UPDATE meta SET v = ? WHERE k = ?', [JSON.stringify({ ...job, state: null, ...patch }), keyOf(job.id)]]);
    try {
      const { refused } = await transmit(account, { messageId: bare(headersOf(raw).get('message-id')?.[0]), raw, envelope: job.envelope }, claim);
      const bad = refused.map((r) => ({ address: r.address, ...aboutAddress(r.error) })), later = bad.filter((r) => r.temporary), lasting = bad.filter((r) => !r.temporary);
      if (later.length) await back({ envelope: { ...job.envelope, to: later.map((r) => r.address) }, tries: job.tries + 1, next: Date.now() + wait(pace.refused, job.tries) }); else await drop(job);
      if (lasting.length) await report(job, sentences(lasting));
      return { state: 'sent', refused: lasting.map(({ address, why }) => ({ address, why })) };
    } catch (e) {
      if (e.withdrawn) return { state: 'queued' };
      if (e.maybe) { await report(job, lost); await drop(job); return { state: 'unsure' }; }
      const why = await reason(account, e, null, raw.length);
      if (why.kind === 'never' || Date.now() - job.at > pace.giveUp) {
        await drop(job);
        if (job.message) await report(job, why.text); else if (job.tries && !job.quiet) await say(`${what} could not be sent. ${why.text}`);
        throw new MailError(why.code || 'refused', why.text, { retry: false });
      }
      await back({ tries: job.tries + 1, next: Date.now() + (why.kind === 'limit' ? pace.limit : wait(why.kind === 'later' ? pace.refused : pace.retry, job.tries)) });
      poke(1000);
      return { state: 'queued', kind: why.kind, text: why.text };
    }
  });
  /** A message made elsewhere gets what every message needs, and loses what nobody may see. */
  function complete(raw, from) {
    const bytes = toBytes(raw), head = headersOf(bytes);
    if (!head.has('from')) throw new MailError('invalid', 'This message has no sender.');
    let end = 0;
    while (end < bytes.length && !(bytes[end] === 10 && (bytes[end + 1] === 10 || (bytes[end + 1] === 13 && bytes[end + 2] === 10)))) end++;
    const lines = latin1(bytes, 0, end + 1), clean = lines.replace(/^bcc:[^\n]*\n(?:[ \t][^\n]*\n)*/gim, '');
    const extra = `${head.has('message-id') ? '' : `Message-ID: <${newMessageId(from)}>\r\n`}${head.has('date') ? '' : `Date: ${dateHeader()}\r\n`}`;
    if (!extra && clean.length === lines.length) return bytes;
    return concat([utf8(extra), Uint8Array.from(clean, (c) => c.charCodeAt(0)), bytes.subarray(end + 1)]);
  }

  // --- drafts ----------------------------------------------------------------------------------------------------------
  function touch(id) { const t = touched.get(id), now = Date.now(); touched.set(id, { first: t?.first ?? now, last: now, n: (t?.n || 0) + 1 }); poke(pace.quiet); }
  /** Large files are not sent again after every sentence. */
  const quietFor = (m) => { const size = (m.attachments || []).reduce((n, a) => n + (a.size || 0), 0); return pace.quiet * (size > 5e6 ? 24 : size > 1e6 ? 6 : 1); };
  async function saveAll(accountId, { now = false } = {}) {
    if (!host.online()) return;
    for (const r of await db.all("SELECT id, json FROM messages WHERE sending = 'draft' AND account = ? AND deleted = 0 AND folder = 'drafts'", [accountId])) {
      const t = touched.get(r.id), quiet = quietFor(JSON.parse(r.json)), time_ = Date.now();
      if (stopped) return;
      if (!now && t && time_ - t.last < quiet && time_ - t.first < Math.max(pace.most, quiet * 2)) { poke(quiet - (time_ - t.last) + 50); continue; }
      if (paused.get(r.id)?.next > time_) continue;
      try { await lock(`message:${r.id}`, () => saveDraft(r.id)); paused.delete(r.id); } catch (e) {
        const tries = (paused.get(r.id)?.tries || 0) + 1, never = e instanceof MailError && !e.retry && !['signin', 'auth', 'tls', 'cancelled'].includes(e.code);
        paused.set(r.id, { tries, next: Date.now() + (never ? HOUR : wait(pace.retry, tries - 1)) }); // a change by the person starts it again
        if (!(e instanceof MailError)) oops('saving a draft', e);
        if (never && !told.has(`draft/${r.id}`)) { told.add(`draft/${r.id}`); ctx.emit('toast', { text: `Your draft is safe on this device, but it could not be stored on the mail server. ${e.message}` }); }
      }
    }
  }
  /** Replace the server's copy of a draft. The new one is stored before the old one goes: append sees to that. */
  async function saveDraft(id, { forced = false } = {}) {
    const row = await store.row(id), account = row && (await store.account(row.account)), n = touched.get(id)?.n;
    if (!row || row.deleted || !account || (!forced && (row.json.folder !== 'drafts' || row.sending !== 'draft'))) return;
    const m = row.json, text = await body(id), sum = await parts.content.signature(m, text.html);
    // Clear the mark only when nothing was written meanwhile. The check and the statement leave together, a later mark comes after.
    const clean = async () => { if (forced) return; if (touched.get(id)?.n === n) { touched.delete(id); await mark(id, null, 'draft'); } };
    const empty = !people(m).length && !m.subject?.trim() && !m.attachments?.length && !(text.text || '').trim() && !/<img/i.test(text.html) && !text.html.replace(/<[^>]*>|&nbsp;|\s/g, '');
    if (empty && !row.srv) return clean();
    if (!forced && row.srv?.folder === 'drafts' && (await parts.content.saved(id)) === sum) return clean(); // opened and left as it was
    const mail = await parts.content.compose(id, { draft: true, date: m.date });
    const still = await store.row(id);
    if (!still || still.deleted || (!forced && still.json.folder !== 'drafts')) return;
    await parts.sync.append(account, 'drafts', mail.copy, { flags: ['\\Draft', '\\Seen'], date: m.date, message: id });
    if (row.srv) poke(SECOND);
    if (m.renew) await write(() => set(id, { renew: null })); // it has its new Message-ID
    await parts.content.placed(id, [...mail.attachments, ...mail.inline]);
    await parts.content.saved(id, sum);
    await clean();
  }

  // --- what the rest of the engine sees -----------------------------------------------------------------------------------
  async function onMessage(op, before, after) {
    const id = (after || before).id;
    if (own.has(id)) return;
    const held = (m) => !!m && (LOCAL.includes(m.folder) || m.folder === 'drafts');
    const flight = active.get(id), given = op.patch?.html !== undefined || op.item?.html !== undefined;
    if (flight && (await db.get('SELECT 1 FROM messages WHERE id = ? AND sending IS NOT NULL', [id]) || !after)) return bounce(id, flight, after, given);
    if (gone.has(id) && before?.folder === 'sent' && held(after)) return late(id, gone.get(id), after);
    if (!after) { guard.delete(id); touched.delete(id); return; }
    if (!held(before) && !held(after)) return;
    // The interface sends the whole draft as it was when it was opened. What belongs to this part keeps its newer value.
    const stale = Object.fromEntries(['msgid', 'renew', 'sendStatus'].filter((k) => before && !same(before[k], after[k])).map((k) => [k, before[k] ?? null]));
    if (Object.keys(stale).length) { await set(id, stale); after = { ...after, ...stale }; }
    const { sending } = (await db.get('SELECT sending FROM messages WHERE id = ?', [id])) || {};
    if (LOCAL.includes(before?.folder) && after.folder === 'sent') { // only the server can say that something was sent
      await correct(id, { folder: before.folder, sendAt: before.sendAt ?? null, date: before.date });
      return poke();
    }
    if (sending && !['draft', 'sent'].includes(sending)) {
      if (after.folder !== 'drafts') return;
      await db.run(["UPDATE messages SET sending = 'draft' WHERE id = ?", [id]]);
      await set(id, { sendStatus: null, renew: true }); // it may have gone out, so the next one must not look like the same message
      return touch(id);
    }
    if (LOCAL.includes(after.folder)) {
      if (sending === 'draft') await mark(id, null, 'draft');
      if (after.sendStatus && (!LOCAL.includes(before?.folder) || before.sendAt !== after.sendAt)) await set(id, { sendStatus: null });
      return poke(Math.max(0, (after.sendAt || 0) - Date.now()));
    }
    if (after.folder === 'drafts' && (!before || given || LOCAL.includes(before.folder) || WRITTEN.some((k) => !same(before[k], after[k])))) {
      if (after.sendStatus && before) await set(id, { sendStatus: null });
      paused.delete(id);
      await db.run(["UPDATE messages SET sending = 'draft' WHERE id = ?", [id]]);
      touch(id);
    }
  }
  offs.push(host.on('wake', woken));
  const wakeAll = async () => { for (const a of await store.accounts()) eager.add(a.id); for (const [k, p] of paused) if (p.next) paused.set(k, { ...p, next: 0 }); poke(); };

  return {
    pace,
    /** Send a message now, wherever it waits. -> { state: 'sent' | 'waiting' | 'unsure', status }. Throws when it was refused. */
    async send(id) {
      await write(async () => {
        const row = await store.row(id);
        if (!row || row.deleted) throw new MailError('notfound', 'This message is no longer there.', { retry: false });
        if (row.sending && row.sending !== 'draft') return;
        if (row.json.folder === 'drafts' || (LOCAL.includes(row.json.folder) && row.json.sendAt > Date.now())) { await set(id, { folder: 'outbox', sendAt: Date.now(), sendStatus: null }); await mark(id, null, 'draft'); }
      });
      const out = await sendOne(id);
      if (out.state === 'failed') throw out.error;
      return { state: out.state, status: out.status || null };
    },
    /**
     * Send a complete message that another part made: an answer to an invitation, an automatic reply.
     * It is written down first, so it also goes out after a time without a connection. Never sent twice.
     * about: what it is, for messages to the person ("Your answer to the invitation"). quiet: say nothing.
     * -> { state: 'sent' | 'queued' | 'unsure' }. Throws a MailError when the server refuses it for good.
     */
    async sendRaw(account, { envelope, raw, about = null, quiet = false } = {}) {
      const to = [...new Set((envelope?.to || []).map((x) => String(x?.address ?? x?.email ?? x).trim()))].filter(Boolean), from = String(envelope?.from?.address ?? envelope?.from?.email ?? envelope?.from ?? account.email).trim();
      if (!to.length || !isAddress(from) || !to.every(isAddress) || !raw?.length) throw new MailError('invalid', 'This message cannot be sent, because an address is missing or not complete.');
      const job = await queue(account, { envelope: { from, to }, raw: complete(raw, from), about, quiet });
      if (!host.online()) return { state: 'queued' };
      const { state, text, refused } = await sendJob(job);
      return { state, ...(text && { text }), ...(refused?.length && { refused }) };
    },

    methods: {
      /** The answer to "Was this message sent?": 'sent' files it, 'again' sends it once more, 'edit' opens it as a draft. */
      async resolveSend({ id, answer }) {
        const row = await store.row(id), account = row && (await store.account(row.account));
        if (!row || row.deleted || !account) throw new MailError('notfound', 'This message is no longer there.', { retry: false });
        if (row.sending === null && LOCAL.includes(row.json.folder)) { if (answer === 'again') { await postpone(id, null); eager.add(account.id); poke(); return { state: 'waiting' }; } } // it was only waiting
        if (row.sending !== 'unsure' || active.has(id)) throw new MailError('invalid', 'This message is being looked after already. Wait a moment.');
        if (answer === 'sent') { await confirm(account, row); return { state: 'sent' }; }
        if (answer === 'edit') { await write(async () => { if (await mark(id, 'draft', 'unsure')) { await set(id, { folder: 'drafts', sendAt: null, sendStatus: null, renew: true }); touch(id); } }); return { state: 'draft' }; }
        if (answer !== 'again') throw new MailError('invalid', 'Choose whether the message was sent, or send it again.');
        // The same Message-ID as before: a mailbox that has it already can recognise the second one.
        await write(async () => { if (await mark(id, null, 'unsure')) await set(id, { folder: 'outbox', sendAt: Date.now(), sendStatus: null }); });
        if (!live) return { state: (await sendOne(id)).state };
        poke();
        return { state: 'waiting' };
      },
    },

    async onCommit(changes) {
      for (const { op, before, after } of changes) {
        if (op.c === 'messages') await onMessage(op, before, after);
        else if (op.c === 'accounts' && after) { eager.add(after.id); poke(); }
      }
      if (changes.some(({ op, before, after }) => op.c === 'messages' && [before, after].some((m) => LOCAL.includes(m?.folder)))) await alarm().catch((e) => oops('outbox', e));
    },
    async start() {
      live = true;
      // Drafts that never reached the server, whatever the reason was.
      await db.run("UPDATE messages SET sending = 'draft' WHERE dirty > 0 AND folder = 'drafts' AND srv IS NULL AND sending IS NULL AND deleted = 0");
      await protect();
      offs.push(host.on('online', wakeAll), host.on('resume', wakeAll));
      poke(50);
    },
    /** With every check for mail. Never fails: a problem with sending must not keep new mail away. */
    async syncAccount(account, { reason } = {}) {
      eager.add(account.id);
      if (live) return poke();
      try {
        await once(`send:${account.id}`, () => sendAll(account.id));
        await once(`draft:${account.id}`, () => saveAll(account.id, { now: true }));
        for (const r of await db.all("SELECT id FROM messages WHERE sending = 'sent' AND account = ? AND deleted = 0", [account.id])) await file(account, r.id);
        await alarm();
      } catch (e) { oops(`outbox (${reason})`, e); }
    },
    async removeAccount(account) {
      for (const j of await jobs(account.id)) await drop(j);
      for (const [id, g] of guard) if (JSON.parse(g.json).account === account.id) guard.delete(id);
    },
    async stop() {
      // The time to take a message back ends with the app: what the person has sent goes out now, not at the next start.
      const now = Date.now(), last = host.online() ? await db.all("SELECT id FROM messages WHERE deleted = 0 AND sending IS NULL AND folder = 'outbox' AND sendat > ? AND sendat <= ?", [now, now + 60000]).catch(() => []) : [];
      if (last.length) await Promise.race([Promise.allSettled(last.map((r) => ctx.parts.outbox.send(r.id))), new Promise((done) => { setTimeout(done, 12000); })]);
      stopped = true; live = false;
      clearTimeout(timer?.t); timer = null;
      offs.splice(0).forEach((off) => off?.());
      // What has begun may finish: cutting it off would only leave a question behind.
      let t;
      await Promise.race([Promise.allSettled([...loops.values()].map((l) => l.promise)), new Promise((done) => { t = setTimeout(done, active.size ? 15000 : 3000); })]);
      clearTimeout(t);
    },
  };
}

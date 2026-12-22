// Invitations: answers to them, changes and cancellations that come by mail, and what guests of own meetings are told.
//
// Whether somebody still has to hear something is written down as a "wish" before anything else happens, and it is
// struck out when the calendar server has told them by itself, or when the letter is in the hands of the outbox.
import { MailError, newId, lower, same } from '../util.js';
import { utf8, toBase64 } from '../mime/bytes.js';
import { oneLine, isAddress } from '../mime/message.js';
import { dateHeader, newMessageId } from '../mime/build.js';
import { prop, put, first, every, param } from './lines.js';
import { parseIcs, writeIcs, readSeries, eventsOf, uidOf, newIcs, newUid, storable, methodOf, sequenceOf, stampOf, speaker, applyRequest, applyCancel, applyReply, replyIcs, requestIcs, speakForMyself, addressOf, isMe, cancelledTitle } from './ical.js';
import { spread, changed, windowAround, subOf } from './model.js';
import { Stale, tuning as ledgerTimes } from './ledger.js';
import { DAY, deviceZone } from './zones.js';

/** Times in milliseconds; tests shorten them. `patience`: how long an answer waits for a calendar that cannot be reached.
 * `batch`: how many invitations are fetched in one pass. */
export const tuning = { patience: 30 * 60000, look: 60 * DAY, again: 60000, batch: 25 };
const LETTERS = 50; // recipients in one message
/** Services that send invitations in the name of the organiser. Only addresses that nobody can sign up for. */
const SENDERS = /^[^@]+@(google\.com|email\.apple\.com|microsoft\.com|zohocalendar\.com|calendly\.com|zoom\.us)$/i;

// --- the letter ---------------------------------------------------------------------------------------------------
const word = (s) => { // RFC 2047, in pieces that never cut a character
  const out = [];
  let part = '';
  for (const c of s) { if (utf8(part + c).length > 42) { out.push(part); part = ''; } part += c; }
  return [...out, part].map((x) => `=?UTF-8?B?${toBase64(utf8(x))}?=`).join('\r\n ');
};
const safeText = (s) => { const t = oneLine(s, 500); return /^[\x20-\x7e]*$/.test(t) && t.length < 60 && !t.includes('=?') ? t : word(t); };
const named = ({ name, email }) => { const t = oneLine(name, 120); return !t || lower(t) === lower(email) ? `<${email}>` : `${/^[\x20-\x7e]*$/.test(t) && t.length < 60 && !t.includes('=?') ? `"${t.replace(/(["\\])/g, '\\$1')}"` : word(t)}\r\n <${email}>`; };
const folded = (text) => toBase64(typeof text === 'string' ? utf8(text) : text).replace(/.{76}/g, '$&\r\n');
/** A message that people can read and calendars understand (RFC 6047). */
export function letter({ from, to, subject, text, ics, method, messageId, inReplyTo }) {
  const edge = `=_${messageId.replace(/[^\w]/g, '').slice(0, 40)}`;
  const part = (type, body) => `--${edge}\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${folded(body)}\r\n`;
  return utf8([
    `From: ${named(from)}`, `To: ${to.map(named).join(',\r\n ')}`, `Subject: ${safeText(subject)}`, `Date: ${dateHeader()}`, `Message-ID: <${messageId}>`, ...(inReplyTo && /^[^\s<>]{1,900}$/.test(inReplyTo) ? [`In-Reply-To: <${inReplyTo}>`, `References: <${inReplyTo}>`] : []),
    'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${edge}"`, '', part('text/plain; charset=utf-8', text) + part(`text/calendar; charset=utf-8; method=${method}`, ics) + `--${edge}--`, '',
  ].join('\r\n'));
}
function whenText(e) {
  const day = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }, time = { hour: '2-digit', minute: '2-digit' }, show = (t, o) => new Intl.DateTimeFormat('en-GB', o).format(t);
  if (e.allDay) { const last = e.end - DAY / 2; return show(e.start, day) === show(last, day) ? show(e.start, day) : `${show(e.start, day)} to ${show(last, day)}`; }
  const sameDay = show(e.start, day) === show(e.end, day), zone = deviceZone().replace(/_/g, ' ');
  return `${show(e.start, { ...day, ...time })} to ${show(e.end, sameDay ? time : { ...day, ...time })}${zone ? ` (${zone})` : ''}`;
}
const about = (e) => [`${e.title || 'Meeting'}`, `When: ${whenText(e)}${e.repeat ? `, ${{ daily: 'every day', weekdays: 'every weekday', weekly: 'every week', monthly: 'every month', yearly: 'every year' }[e.repeat]}` : e.repeatText ? `, ${e.repeatText.toLowerCase()}` : ''}`, ...(e.location ? [`Where: ${e.location}`] : []), ...(e.link ? [`Online: ${e.link}`] : [])].join('\n');

/** The parts of an invitation the interface shortened or could not say, taken from the invitation itself. What the person changed stays. */
export function complete(json, text, who) {
  try {
    const series = readSeries(parseIcs(text), who).find((s) => s.uid === json.uid), entries = series && spread(series, windowAround()), full = entries && (entries.get('') || [...entries.values()].find((e) => e.start === json.start) || [...entries.values()][0]);
    if (!full) return json;
    const me = json.response || full.response, out = { ...json, response: me, organizer: json.organizer || full.organizer }, notes = String(json.notes || '').trim();
    if (full.notes.startsWith(notes)) out.notes = full.notes;
    if (!json.repeat && !json.asked?.repeat) for (const k of ['repeat', 'skip', 'complexRepeat', 'repeatText']) if (full[k]) out[k] = full[k];
    if (full.link) out.link = full.link;
    if (full.guests.length >= (json.guests || []).length) out.guests = full.guests.map((g) => (who.own.has(lower(g.email)) && me ? { ...g, status: me } : g));
    return out;
  } catch { return json; }
}

export function createMeetings(ctx, ledger, books, hooks) {
  const { db, store, lock, emit } = ctx, active = new Set();
  const say = ledger.say, strike = (w) => db.run(['DELETE FROM planner_wishes WHERE doc = ? AND at = ?', [w.doc, w.at]]);
  const undo = () => ledgerTimes.undo;
  const nameOf = (e) => `“${oneLine(e?.title, 80) || 'an event'}”`;
  let clock = 0;
  const stamp = () => (clock = Math.max(clock + 1, Date.now())); // two wishes never carry the same time
  const wish = (doc, kind, json) => db.run(['INSERT OR REPLACE INTO planner_wishes (doc, kind, json, at) VALUES (?, ?, ?, ?)', [doc, kind, JSON.stringify(json), stamp()]]);

  // --- finding things -----------------------------------------------------------------------------------------
  const seriesOf = (cal, uid, who) => readSeries(cal, who).find((s) => s.uid === uid) || null;
  const mainUid = (cal) => { const c = eventsOf(cal)[0]; return c ? uidOf(c) : ''; };
  /** Every entry of an event: [{ rows, item }], one for each calendar it is in. */
  async function placesOf(uid) {
    if (!uid) return [];
    const out = [], seen = new Set();
    for (const item of await db.all("SELECT * FROM planner_items WHERE c = 'events' AND uid = ? AND state <> 3", [uid])) {
      const rows = (await ledger.docsOf('events', item.doc)).filter((d) => !d.deleted);
      if (rows.length && !seen.has(item.doc)) { seen.add(item.doc); out.push({ doc: item.doc, rows, item }); }
    }
    for (const r of await db.all("SELECT * FROM docs WHERE c = 'events' AND remote IS NULL AND deleted = 0")) {
      const json = JSON.parse(r.json);
      if (json.uid === uid && !seen.has(r.id)) { seen.add(r.id); out.push({ doc: r.id, rows: [{ ...r, text: r.json, json, remote: null }], item: null }); }
    }
    return out;
  }
  async function homeOf(row) { // { account, book, home } of the calendar an entry is in, all null on the device
    const cal = row && (await store.doc('calendars', row.remote?.home || row.json.calendar)), id = row?.remote?.account || cal?.account, account = id && (await store.account(id));
    if (!account) return { account: null, book: null, home: null };
    const book = await books.open(account, 'events');
    return { account, book, home: book?.homes.get(row.remote?.home || row.json.calendar) || null };
  }
  /** Change entries on the device; what belongs on a server goes there with the next pass. */
  async function patchRows(rows, patchFor) {
    const ops = [];
    await lock('commit', async () => {
      const sql = [];
      for (const r of rows) {
        const d = await ledger.docRow('events', r.id);
        if (!d || d.deleted) continue;
        const patch = Object.fromEntries(Object.entries(patchFor(d.json, d) || {}).filter(([k, v]) => !same(d.json[k], v)));
        if (!Object.keys(patch).length) continue;
        sql.push(["UPDATE docs SET json = ?, dirty = 1 WHERE c = 'events' AND id = ?", [JSON.stringify({ ...d.json, ...patch }), d.id]]);
        ops.push({ kind: 'set', c: 'events', id: d.id, patch });
      }
      if (sql.length) await db.run(...sql);
    });
    if (ops.length) { emit('patch', { ops }); hooks.changed?.(ops); hooks.soon?.(); }
    return ops.length;
  }
  const withMine = (guests, status, who) => { const l = guests || [], own = l.findIndex((g) => who.own.has(lower(g.email))), i = own >= 0 ? own : l.findIndex((g) => isMe(who, g.email)); return i < 0 ? [...l, { name: who.name, email: who.email, status }] : l.with(i, { ...l[i], status }); };

  // --- invitations that came by mail ----------------------------------------------------------------------------
  const newest = (cal, uid) => { const l = eventsOf(cal).filter((c) => uidOf(c) === uid); return { seq: Math.max(0, ...l.map(sequenceOf)), at: Math.max(0, ...l.map(stampOf)) }; };
  const later = (a, b) => a.seq > b.seq || (a.seq === b.seq && a.at > b.at);
  /** Did this message really come from the person it speaks for? */
  function honest(m, person) {
    if (!person || m.forged || m.phishing || ['junk', 'trash'].includes(m.folder)) return false;
    const from = lower(m.from?.email);
    return from === person || SENDERS.test(from);
  }
  /** The text of the invitation in a message, fetched when it is not on the device yet. */
  async function textIn(m, { load = false } = {}) {
    const read = async () => { try { return JSON.parse((await store.body(m.id))?.extra || '{}').ics || null; } catch { return null; } };
    const have = await read();
    if (have || !load) return have;
    await ctx.parts.content?.methods?.body?.({ id: m.id });
    return read();
  }
  const seenMail = async (id) => !!(await db.get('SELECT 1 AS x FROM planner_mail WHERE message = ?', [id]));
  const noted = (id, at = Date.now()) => db.run(['INSERT OR REPLACE INTO planner_mail (message, at) VALUES (?, ?)', [id, at]]);

  /**
   * An invitation, a change, a cancellation or an answer arrived. It is applied to the event it belongs to; an event that is
   * not in the calendar is not put there, because anybody can send an invitation. Safe to call more than once.
   */
  async function incoming(id, { load = false, asked = false } = {}) {
    await ledger.open();
    return lock('planner:mail', async () => {
      const m = await store.message(id), account = m && (await store.account(m.account));
      if (!account || (!asked && (await seenMail(id)))) return false;
      const text = await textIn(m, { load }), cal = text && parseIcs(text), method = cal && methodOf(cal), uid = cal && mainUid(cal);
      if (!uid) { if (text) await noted(id); return false; }
      const done = await apply(account, m, cal, method, uid, asked);
      await noted(id);
      return done;
    });
  }
  /** asked: the person answers this very message, so it is taken as it is when it names the same organiser as before. */
  async function apply(account, m, cal, method, uid, asked) {
    const who = await books.whoOf(account, (await books.open(account, 'events'))?.book.place.addresses), person = speaker(cal, method), places = await placesOf(uid);
    if (method === 'REPLY') {
      const at = newest(cal, uid).at, key = `r:${uid}:${who.own.has(person) ? 'me' : person}`, last = await db.get('SELECT at FROM planner_mail WHERE message = ?', [key]);
      if (last && last.at >= at) return false; // an older answer that arrived later
      if (who.own.has(person)) { // answered on another device
        if (m.folder !== 'sent' && lower(m.from?.email) !== lower(account.email)) return false;
        const status = seriesOf(cal, uid, who)?.master?.facts.response;
        if (status && status !== 'waiting') for (const p of places) await patchRows(p.rows, (e) => (e.organizer && !isMe(who, e.organizer.email) ? { response: status, guests: withMine(e.guests, status, who) } : null));
      } else {
        if (!honest(m, person)) return false;
        for (const p of places) await change(p, account, (stored, w) => { const top = eventsOf(stored)[0]; return top && isMe(w, addressOf(first(top, 'ORGANIZER'))) ? applyReply(stored, cal, uid) : null; }, (d, w) => answeredBy(d, cal, uid, person, w));
      }
      await noted(key, at || Date.now());
      return true;
    }
    if (!['REQUEST', 'CANCEL', 'PUBLISH', 'ADD', ''].includes(method) || isMe(who, person)) return false;
    const old = await db.get('SELECT raw FROM planner_invitations WHERE account = ? AND uid = ?', [account.id, uid]), before = old && parseIcs(old.raw), fresh = newest(cal, uid), have = before && newest(before, uid);
    if (!honest(m, person) && !(asked && method !== 'CANCEL' && (!before || speaker(before, 'REQUEST') === person))) return false;
    if (have && !later(fresh, have)) return false;
    if (method === 'CANCEL') {
      const next = before ? applyCancel(before, cal, uid, who, fresh.at || Date.now()) : null;
      if (next) await keep(account.id, uid, next);
      for (const p of places) await change(p, account, (stored, w) => { const n = applyCancel(stored, cal, uid, w); return sameCalendar(stored, n, uid, w) ? null : n; }, (d, w) => cancelled(d, cal, uid, w), (stored) => newest(stored, uid).seq > fresh.seq);
      return places.length > 0;
    }
    if (method === 'ADD') return false;
    const base = before ? applyRequest(before, cal, uid, who).cal : storable(cal, uid);
    await keep(account.id, uid, storable(base, uid));
    for (const p of places) await change(p, account, (stored, w) => {
      const top = eventsOf(stored)[0], mine = param(top && first(top, 'ORGANIZER'), 'SCHEDULE-AGENT');
      const { cal: n } = applyRequest(stored, storable(cal, uid), uid, w);
      return sameCalendar(stored, n, uid, w) ? null : /^CLIENT$/i.test(mine || '') ? speakForMyself(n, uid) : n;
    }, (d, w) => news(d, before, storable(cal, uid), uid, w), (stored) => newest(stored, uid).seq > fresh.seq);
    return places.length > 0;
  }
  const keep = (account, uid, cal) => db.run(['INSERT OR REPLACE INTO planner_invitations (account, uid, raw, at) VALUES (?, ?, ?, ?)', [account, uid, writeIcs(cal), Date.now()]]);
  const entriesOf = (cal, uid, who) => { const s = seriesOf(cal, uid, who); return s ? spread(s, windowAround()) : new Map(); };
  const sameCalendar = (a, b, uid, who) => { const x = entriesOf(a, uid, who), y = entriesOf(b, uid, who); return newest(a, uid).seq === newest(b, uid).seq && x.size === y.size && [...x].every(([k, e]) => y.has(k) && !changed('events', e, y.get(k)).length && !!e.cancelled === !!y.get(k).cancelled); };

  /** Apply something to one place an event is in: as a whole on a CalDAV server, field by field elsewhere. */
  async function change(place, from, whole, fields, outdated = () => false) {
    const { account, book, home } = await homeOf(place.rows[0]);
    if (account && !home) throw new MailError('busy', 'The calendar is not ready yet.'); // tried again with the next pass
    if (home && place.item && book.adapter.kind === 'dav') {
      await books.using(account.id, async () => {
        for (let round = 0; round < 4; round++) {
          const row = await ledger.item('events', home.id, place.item.key), at = { ...book, home };
          if (!row?.raw || row.state !== 1) throw new MailError('busy', 'The calendar is not ready yet.');
          const stored = parseIcs(row.raw), next = outdated(stored) || home.readOnly ? null : whole(stored, book.who);
          if (!next) return;
          try { await ledger.absorb(at, { items: [await book.adapter.replace(account, home, row, next)] }); return; } catch (e) {
            if (!(e instanceof Stale)) throw e;
            const now = e.now !== undefined ? e.now : await book.adapter.fetch(account, home, row.key);
            await ledger.absorb(at, now ? { items: [now] } : { gone: [row.key] });
            if (!now) return;
          }
        }
      });
      return;
    }
    // Google and Microsoft change the events of their own mailboxes by themselves.
    if (home && account.id === from.id && !(place.item?.raw && book.adapter.copied?.(place.item.raw))) { hooks.look?.(account.id); return; }
    const who = book?.who || (await books.whoOf(from));
    await patchRows(place.rows, (json, d) => fields({ ...d, sub: d.id.slice(place.doc.length) }, who));
  }
  /** What a newer invitation says differently from the last one; what the person changed for themselves stays. */
  function news(d, before, cal, uid, who) {
    const now = entriesOf(cal, uid, who), was = before ? entriesOf(before, uid, who) : new Map(), next = now.get(d.sub) || now.get('') || (d.sub ? null : [...now.values()][0]), old = was.get(d.sub) || was.get('') || d.json;
    if (!next || d.sub && !now.has(d.sub)) return null;
    const keys = changed('events', old, next).filter((k) => !['reminder', 'response', 'guests'].includes(k)), patch = Object.fromEntries(keys.map((k) => [k, next[k] ?? (k === 'skip' ? [] : null)]));
    if (['start', 'end', 'allDay'].some((k) => k in patch)) Object.assign(patch, { start: next.start, end: next.end, allDay: next.allDay });
    const moved = 'start' in patch || 'repeat' in patch, status = moved ? 'waiting' : d.json.response;
    return { ...patch, response: status, guests: next.guests.map((g) => (who.own.has(lower(g.email)) ? { ...g, status } : g)) };
  }
  function cancelled(d, cal, uid, who) {
    const days = eventsOf(cal).filter((c) => uidOf(c) === uid), all = days.some((c) => !first(c, 'RECURRENCE-ID'));
    if (all) return { cancelled: true, title: cancelledTitle(d.json.title || ''), reminder: null };
    const s = seriesOf(cal, uid, who), off = (s?.days || []).map((x) => subOf(x.rid, x.start.allDay));
    if (d.sub) return off.includes(d.sub) ? { cancelled: true, title: cancelledTitle(d.json.title || ''), reminder: null } : null;
    return d.json.repeat ? { skip: [...new Set([...(d.json.skip || []), ...off.map((x) => x.slice(1, 9).replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3'))])] } : null;
  }
  function answeredBy(d, cal, uid, person, who) {
    const status = seriesOf(cal, uid, who)?.master?.facts.guests.find((g) => lower(g.email) === person)?.status, i = (d.json.guests || []).findIndex((g) => lower(g.email) === person);
    return status && i >= 0 && d.json.guests[i].status !== status ? { guests: d.json.guests.with(i, { ...d.json.guests[i], status }) } : null;
  }

  const marks = new Map();
  /**
   * Look at the invitations, changes and answers in mail that arrived since the last time. Texts are fetched only when somebody
   * opens a message, so what is missing is fetched here, a few in each pass. True when there is more to look at.
   */
  async function mailbox(account) {
    await ledger.open();
    const key = `planner:mail:${account.id}`, last = marks.get(account.id) ?? (await db.meta(key)) ?? 0, top = Number((await db.get('SELECT MAX(n) AS n FROM messages'))?.n) || 0;
    if (top <= last) return false;
    const rows = await db.all(`SELECT n, id FROM messages WHERE n > ? AND account = ? AND deleted = 0 AND folder NOT IN ('junk', 'trash', 'drafts', 'outbox', 'scheduled') AND date > ? AND json LIKE '%"hasInvite":true%' ORDER BY n`, [last, account.id, Date.now() - tuning.look]);
    let mark = top, left = tuning.batch, away = false, done = 0;
    for (const r of rows) {
      if (await seenMail(r.id)) continue;
      if (away || left <= 0) { mark = Math.min(mark, r.n - 1); break; }
      left--;
      try { await incoming(r.id, { load: true }); done++; } catch (e) {
        if (!(e instanceof MailError)) ctx.log('error', `planner: an invitation could not be applied: ${e?.stack || e}`);
        else if (['offline', 'timeout', 'busy', 'server', 'signin', 'auth', 'tls', 'cancelled'].includes(e.code)) mark = Math.min(mark, r.n - 1); // it is looked at again
        away = ['offline', 'timeout', 'signin', 'auth', 'tls'].includes(e?.code);
      }
    }
    marks.set(account.id, mark);
    if (mark !== last) await db.setMeta(key, mark);
    return left <= 0 && done > 0; // when nothing worked it waits for the next pass
  }

  // --- answering ----------------------------------------------------------------------------------------------------
  const STATUS = ['yes', 'no', 'maybe'];
  async function invite({ message, event, response, comment = '' } = {}) {
    await ledger.open();
    if (!STATUS.includes(response)) throw new MailError('invalid', 'Choose whether you accept, decline or may come.');
    const m = message && (await store.message(message)), rowGiven = event && (await ledger.docRow('events', event?.id ?? event));
    if (!m && !rowGiven) throw new MailError('notfound', message ? 'This message is no longer there.' : 'That event is no longer in the calendar.', { retry: false });
    let account = m && (await store.account(m.account)), uid = rowGiven?.json.uid || m?.invite?.uid, text = null;
    if (m) {
      await incoming(m.id, { load: true, asked: true }).catch((e) => { if (!(e instanceof MailError)) throw e; }); // changes to the event go in first
      text = await textIn(m, { load: true }).catch((e) => { if (m.invite) return null; throw e; });
      const cal = text && parseIcs(text);
      if (cal) {
        const method = methodOf(cal);
        if (method === 'CANCEL') throw new MailError('invalid', 'This meeting was cancelled, so there is nothing to answer.', { retry: false });
        if (['REPLY', 'REFRESH', 'COUNTER', 'DECLINECOUNTER'].includes(method)) throw new MailError('invalid', 'This message is not an invitation.', { retry: false });
        uid = mainUid(cal) || uid;
      }
    }
    if (!uid) throw new MailError('invalid', 'This invitation has no event the app can read.', { retry: false });
    let places = await placesOf(uid);
    const best = (p) => (p.rows[0].remote?.account === m?.account ? 0 : p.rows[0].remote ? 1 : 2);
    places.sort((a, b) => best(a) - best(b));
    const holder = places.length ? (await homeOf(places[0].rows[0])).account : null;
    account ||= holder || (await accountFor(rowGiven.json));
    if (!account) throw new MailError('notfound', 'There is no account this answer could be sent from.', { retry: false });
    const who = await books.whoOf(account, (await books.open(account, 'events'))?.book.place.addresses);
    const saved = await ledger.invitation(uid, account.id), source = saved || (text && writeIcs(storable(parseIcs(text), uid)));
    if (source && !saved) await keep(account.id, uid, parseIcs(source));
    const organizer = source ? speaker(parseIcs(source), 'REQUEST') : lower((rowGiven?.json || m?.invite)?.organizer?.email);
    if (organizer && isMe(who, organizer)) throw new MailError('invalid', 'This is your own meeting, so there is nothing to answer.', { retry: false });
    if (!places.length) { const id = await addFrom(source, m, uid, account, who, response); places = (await placesOf(uid)).filter((p) => p.doc === id); }
    const place = places.find((p) => p.rows[0].remote?.account === account.id) || places[0], day = rowGiven && rowGiven.id !== place.doc ? rowGiven.id : null;
    if (!day) for (const r of place.rows) ledger.since.set(r.id, Date.now());
    await wish(day || place.doc, 'reply', { account: account.id, uid, status: response, comment: oneLine(comment, 2000), all: !day, ...(day && { sub: day.slice(place.doc.length) }), title: place.rows[0].json.title, ...(m?.msgid && { msgid: m.msgid }) });
    await patchRows(day ? [rowGiven] : place.rows, (e) => ({ response, guests: withMine(e.guests, response, who) }));
    hooks.soon?.();
    return { event: place.doc, state: await settle(day || place.doc) };
  }
  /** Try right away; what cannot be done now is done later. -> 'sent' | 'waiting' */
  async function settle(doc) {
    const next = await run();
    if (next < Infinity) hooks.at?.(next);
    return (await db.get('SELECT 1 AS x FROM planner_wishes WHERE doc = ?', [doc])) ? 'waiting' : 'sent';
  }
  async function accountFor(json) {
    const all = await store.accounts(), mails = [json.organizer, ...(json.guests || [])].map((p) => lower(p?.email));
    return all.find((a) => lower(json.organizer?.email) === lower(a.email)) || all.find((a) => mails.includes(lower(a.email))) || (all.length === 1 ? all[0] : null);
  }
  async function addFrom(source, m, uid, account, who, response) {
    const entries = source ? entriesOf(parseIcs(source), uid, who) : new Map(), first1 = entries.get('') || [...entries.values()][0], card = m?.invite;
    if (!first1 && !card) throw new MailError('invalid', 'This invitation has no event the app can read.', { retry: false });
    const { reminders: _, ...facts } = first1 || { title: card.title, start: card.start, end: card.end, allDay: !!card.allDay, location: card.location || '', online: !!card.online, notes: card.notes || '', repeat: card.repeat || null, guests: card.guests || [], organizer: card.organizer };
    const cals = (await store.docs('calendars')).filter((c) => c.account === account.id && !c.readOnly), cal = cals.find((c) => c.primary) || cals[0] || { id: await ledger.deviceCalendar() };
    const item = { id: newId('e'), ...facts, uid, calendar: cal.id, organizer: facts.organizer || m?.from || null, guests: withMine(facts.guests, response, who), response, reminder: facts.allDay ? null : 10 };
    const taken = await lock('commit', async () => { // the interface may have added it in the same moment
      if ((await placesOf(uid)).length) return true;
      hooks.noted?.([{ op: { kind: 'add', c: 'events', id: item.id, item } }]);
      await db.run(["INSERT INTO docs (c, id, pos, json, dirty) VALUES ('events', ?, (SELECT COALESCE(MAX(pos), 0) + 1 FROM docs WHERE c = 'events'), ?, 1)", [item.id, JSON.stringify(item)]]);
      return false;
    });
    if (taken) return (await placesOf(uid))[0].doc;
    emit('patch', { ops: [{ kind: 'add', c: 'events', item }] }); hooks.changed?.([{ kind: 'add', c: 'events', item }]);
    return item.id;
  }

  // --- own meetings -------------------------------------------------------------------------------------------------
  /** Tell the guests of an own event. kind: 'request' (new or changed) or 'cancel'. event: its id, or the event itself. */
  async function notifyGuests({ event, kind = 'request', comment = '', account: from } = {}) {
    await ledger.open();
    if (!['request', 'cancel'].includes(kind)) throw new MailError('invalid', 'The app does not know this kind of message.', { retry: false });
    const id = String(event?.id ?? event ?? ''), series = id.split('@')[0], sub = id.slice(series.length), row = (await ledger.docRow('events', id)) || (await ledger.docRow('events', series)), json = kind === 'cancel' ? { ...row?.json, ...(typeof event === 'object' ? event : null) } : row?.json || event;
    if (!json?.start) throw new MailError('notfound', 'That event is no longer in the calendar.', { retry: false });
    if (kind === 'request' && !row) throw new MailError('notfound', 'That event is no longer in the calendar.', { retry: false });
    const cal = await store.doc('calendars', json.calendar), account = (from && (await store.account(from))) || (cal?.account && (await store.account(cal.account))) || (await accountFor(json)) || (await store.accounts())[0];
    if (!account) throw new MailError('notfound', 'There is no account this could be sent from.', { retry: false });
    const who = await books.whoOf(account);
    if (json.organizer?.email && !isMe(who, json.organizer.email)) throw new MailError('invalid', 'Only the organiser can write to the guests of this meeting.', { retry: false });
    const oneDay = kind === 'cancel' && !!sub, last = kind === 'request' && json.uid && (await db.get('SELECT raw FROM planner_invitations WHERE account = ? AND uid = ?', [`out:${account.id}`, json.uid]))?.raw;
    const before = last && entriesOf(parseIcs(last), json.uid, who).get('');
    if (before && changed('events', before, json).some((k) => ['start', 'end', 'allDay', 'repeat'].includes(k))) { // another time: everybody is asked again
      await patchRows(await ledger.docsOf('events', series), (e) => ({ guests: (e.guests || []).map((g) => ({ ...g, status: 'waiting' })) }));
    }
    await wish(oneDay ? id : series, oneDay ? 'request' : kind, { account: account.id, uid: json.uid || null, comment: oneLine(comment, 2000), title: json.title, event: { ...json, id: series } });
    hooks.soon?.();
    return { state: await settle(oneDay ? id : series) };
  }

  // --- carrying the wishes out ------------------------------------------------------------------------------------------
  /** Called by the ledger after a change reached the calendar server, or when there was nothing left to change there. */
  async function told(doc, { row, at, told: byServer, removed = false, was = null, idle = false }) {
    try {
      const w = await ledger.wishOf(doc);
      if (!w || w.sending || w.ready) return;
      if ((w.kind === 'cancel') !== removed) { if (removed || Date.now() - w.at > undo()) await strike(w); return; }
      const raw = removed ? was : row?.raw;
      if (byServer || at.adapter.speaks?.(at.home, raw, w.kind)) { await strike(w); if (w.kind === 'reply') await noted(`r:${w.uid}:me`); return; }
      if (idle && at.adapter.tells && w.at < row.at) { await strike(w); return; } // it went out with the change, whose answer got lost
      if (idle && w.kind === 'reply' && at.adapter.answer && row?.raw) { await at.adapter.answer(at.account, at.home, row, w); await strike(w); return; }
      const cal = raw && at.adapter.toIcs(raw, at.who);
      if (!cal) { await strike(w); return; }
      const { doc: _, kind, at: time, ...json } = w;
      await db.run(['UPDATE planner_wishes SET json = ? WHERE doc = ? AND at = ?', [JSON.stringify({ ...json, ready: writeIcs(cal), ...(was && was !== raw && { was: writeIcs(at.adapter.toIcs(was, at.who)) }) }), w.doc, time]]);
      hooks.at?.(Date.now());
    } catch (e) { ctx.log('warn', `planner: guests still have to be told (${e?.code || e?.name})`); }
  }

  /** Carry out every wish that can be carried out. Returns when to look again. */
  const run = () => lock('planner:wishes', async () => {
    await ledger.open();
    let next = Infinity;
    for (const r of await db.all('SELECT * FROM planner_wishes ORDER BY at')) {
      let t;
      try { t = await one({ ...JSON.parse(r.json), doc: r.doc, kind: r.kind, at: r.at }); } catch (e) { if (!(e instanceof MailError)) ctx.log('error', `planner: ${e?.stack || e}`); t = Date.now() + tuning.again; }
      next = Math.min(next, t ?? Infinity);
    }
    return next;
  });
  async function one(w) {
    const account = await store.account(w.account);
    if (!account) return strike(w).then(() => Infinity);
    if (w.sending) { // the app stopped while the letter was handed over
      if (active.has(w.sending)) return Infinity;
      await strike(w);
      say(`It is not certain whether ${w.kind === 'reply' ? `your answer to ${nameOf(w)}` : `the message to the guests of ${nameOf(w)}`} was sent, because the app was closed at that moment. It will not be sent again by itself.`);
      return Infinity;
    }
    if (w.ready) return post(w, account, parseIcs(w.ready), w.was && parseIcs(w.was));
    const rows = await ledger.docsOf('events', w.doc.split('@')[0]), left = rows.filter((x) => !x.deleted), row = left.find((x) => x.id === w.doc) || left.find((x) => x.dirty) || left[0] || null, now = Date.now();
    if (w.kind === 'cancel') {
      if (row) { if (now - w.at < undo() * 2) return w.at + undo() * 2; await strike(w); return Infinity; } // it is still there: Undo
      if (rows.length) return now + tuning.again; // the calendar is told first
      if (now - w.at < undo()) return w.at + undo();
      const item = await db.get("SELECT * FROM planner_items WHERE c = 'events' AND doc = ? AND raw IS NOT NULL ORDER BY at DESC LIMIT 1", [w.doc]), home = item && (await books.homeAt(account, item.home));
      const last = await db.get('SELECT raw FROM planner_invitations WHERE account = ? AND uid = ?', [`out:${account.id}`, w.uid || w.event?.uid || '']);
      const cal = home ? home.adapter.toIcs(item.raw, home.who) : last ? parseIcs(last.raw) : w.event?.uid ? newIcs(w.event, await books.whoOf(account)) : null;
      return cal ? post(w, account, cal, null) : strike(w).then(() => Infinity); // without a uid nobody was ever invited
    }
    if (!row) { await strike(w); return Infinity; }
    const { account: owner, book, home } = await homeOf(row), dav = book?.adapter.kind === 'dav';
    if (w.kind === 'reply') {
      const item = home && row.remote && (await ledger.item('events', home.id, row.remote.key)), slow = now - w.at > tuning.patience && !(dav && home.schedules);
      if (!owner || (dav && !home?.schedules) || slow) {
        const text = (dav && item?.state === 1 && item.raw) || (await ledger.invitation(w.uid, account.id)), cal = text && parseIcs(text);
        return post(w, account, cal && eventsOf(cal).some((c) => uidOf(c) === w.uid) ? cal : newIcs({ ...row.json, uid: w.uid }, await books.whoOf(account)), null);
      }
    } else if (!owner) {
      const who = await books.whoOf(account), key = `out:${account.id}`;
      if (!row.json.uid || !row.json.organizer) { const uid = row.json.uid || newUid(); await patchRows([row], () => ({ uid, organizer: row.json.organizer || { name: who.name, email: who.email } })); row.json.uid = uid; }
      const last = await db.get('SELECT raw FROM planner_invitations WHERE account = ? AND uid = ?', [key, row.json.uid]), before = last && parseIcs(last.raw), cal = newIcs(row.json, who);
      if (before) for (const c of eventsOf(cal)) put(c, 'SEQUENCE', prop('SEQUENCE', newest(before, row.json.uid).seq + 1));
      return post({ ...w, uid: row.json.uid }, account, cal, before);
    }
    if (!home) return now + tuning.again;
    if (!row.dirty) await db.run(["UPDATE docs SET dirty = 1 WHERE c = 'events' AND id = ? AND deleted = 0", [row.id]]); // sent before the wish was known: the calendar is asked once more
    hooks.soon?.();
    return now + tuning.again;
  }

  /** Hand the letters of a wish to the outbox, which sends them once and keeps them until they are out. */
  async function post(w, account, cal, before) {
    const who = await books.whoOf(account), uid = w.uid || mainUid(cal), from = { name: who.name, email: account.email }, list = [], series = seriesOf(cal, uid, who), shown = series && [...spread(series, windowAround()).values()].at(0), e = { ...(shown || w.event), ...(w.title && { title: w.title }) };
    const people = (c) => { const out = new Map(); for (const x of c ? eventsOf(c).filter((y) => uidOf(y) === uid) : []) for (const p of every(x, 'ATTENDEE')) { const email = lower(addressOf(p)); if (isAddress(email) && !isMe(who, email)) out.set(email, { name: param(p, 'CN') || '', email }); } return out; };
    const note = w.comment ? `\n\n${w.comment}` : '', what = e.start ? about(e) : e.title || 'Meeting';
    if (w.kind === 'reply') {
      const c = eventsOf(cal).find((x) => uidOf(x) === uid), to = lower(addressOf(c && first(c, 'ORGANIZER'))), verb = { yes: 'accepted', no: 'declined', maybe: 'tentatively accepted' }[w.status];
      if (isAddress(to) && !isMe(who, to)) list.push({ to: [{ name: param(first(c, 'ORGANIZER'), 'CN') || '', email: to }], subject: `${{ yes: 'Accepted', no: 'Declined', maybe: 'Tentative' }[w.status]}: ${e.title || 'Meeting'}`, text: `${who.name || who.email} has ${verb} this invitation.${note}\n\n${what}\n`, cal: replyIcs(cal, uid, w.status, w.comment, who, { sub: w.sub }), method: 'REPLY', about: `Your answer to ${nameOf(e)}` });
      else if (!isAddress(to)) say(`The invitation to ${nameOf(e)} does not say who sent it, so nobody could be told your answer.`);
    } else {
      const now = people(cal), last = (await db.get('SELECT raw FROM planner_invitations WHERE account = ? AND uid = ?', [`out:${account.id}`, uid]))?.raw, earlier = new Map([...people(before), ...people(last && parseIcs(last))]);
      const batch = (l, method, subject, text) => { for (let i = 0; i < l.length; i += LETTERS) list.push({ to: l.slice(i, i + LETTERS), subject, text, cal: requestIcs(cal, uid, method, who), method, about: `The ${method === 'CANCEL' ? 'cancellation' : 'invitation'} for ${nameOf(e)}` }); };
      const off = (l) => batch(l, 'CANCEL', `Cancelled: ${e.title || 'Meeting'}`, `This meeting was cancelled, or you are no longer invited.${note}\n\n${what}\n`);
      if (w.kind === 'cancel') off([...now.values()]);
      else {
        const known = last || before, all = [...now.values()];
        batch(all, 'REQUEST', `${known && all.some((p) => earlier.has(p.email)) ? 'Updated invitation' : 'Invitation'}: ${e.title || 'Meeting'}`, `${who.name || who.email} invites you to this meeting.${note}\n\n${what}\n${e.notes ? `\n${String(e.notes).slice(0, 5000)}\n` : ''}`);
        off([...earlier.values()].filter((p) => !now.has(p.email)));
      }
    }
    if (!list.length) { await strike(w); return Infinity; }
    const { doc, kind, at, ...json } = w, id = newMessageId(account.email);
    active.add(id);
    try {
      const [r] = await db.run(['UPDATE planner_wishes SET json = ? WHERE doc = ? AND kind = ? AND at = ?', [JSON.stringify({ ...json, sending: id }), doc, kind, at]]);
      if (r.changes !== 1) return Date.now(); // a newer wish took its place
      for (const [i, l] of list.entries()) {
        const raw = letter({ from, to: l.to, subject: l.subject, text: l.text, ics: writeIcs(l.cal), method: l.method, messageId: i ? newMessageId(account.email) : id, inReplyTo: w.msgid });
        try { await ctx.parts.outbox.sendRaw(account, { raw, envelope: { from: account.email, to: l.to.map((p) => p.email) }, about: l.about }); } catch (e2) {
          if (!(e2 instanceof MailError)) ctx.log('error', `planner: ${e2?.stack || e2}`);
          say(`${l.about} could not be sent. ${e2 instanceof MailError ? e2.message : 'Please try again.'}`);
        }
      }
      if (w.kind === 'reply') await noted(`r:${uid}:me`); else if (w.kind === 'request') await keep(`out:${account.id}`, uid, storable(cal, uid)); else await db.run(['DELETE FROM planner_invitations WHERE account = ? AND uid = ?', [`out:${account.id}`, uid]]);
      await strike(w);
    } finally { active.delete(id); }
    return Infinity;
  }
  return { methods: { invite, notifyGuests }, incoming, mailbox, told, run };
}

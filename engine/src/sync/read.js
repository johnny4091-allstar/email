// What people ask for by hand: the text and files of a message, older mail, a search on the server.
import { fromBase64, fromQuotedPrintable, latin1 } from '../mime/bytes.js';
import { LOCAL, FIRST } from '../store.js';
import { MailError } from '../util.js';
import { Refused, sure } from './line.js';
import { findPart } from './shape.js';
import { fetch, open, search, source } from './wire.js';
import { gmailOf } from './pull.js';
import { refusal } from './push.js';

const DAY = 864e5, PIECE = 2 * 1048576, MOST = 200 * 1048576;
const gone = () => new MailError('notfound', 'This message is not on the mail server any more.', { retry: false });

// --- search -------------------------------------------------------------------------------------------------
const day = (v, now) => {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  if (v === 'today') return d;
  if (v === 'yesterday') { d.setDate(d.getDate() - 1); return d; }
  const m = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/.exec(v);
  return m ? new Date(+m[1], +m[2] - 1, +(m[3] || 1)) : null;
};
const span = (v) => { const m = /^(\d+)([dwmy])$/.exec(v); return m ? m[1] * { d: 1, w: 7, m: 30, y: 365 }[m[2]] * DAY : null; };
// The server compares whole days in its own time zone, so one day more is asked for. The search part looks at the hits again.
const wider = (d, days) => d && new Date(+d + days * DAY);
/** One condition as an IMAP search, or null when the server cannot be asked. */
function condition({ key, value, neg }, { gmail, now }) {
  const v = String(value || '').replace(/[\r\n\u0000]+/g, ' ').trim();
  if (!v) return null;
  const date = (d, k, days) => (d && !neg ? { [k]: wider(d, days) } : null);
  const plain = {
    from: () => ({ from: v }), cc: () => ({ cc: v }), subject: () => ({ subject: v }), to: () => ({ or: [{ to: v }, { cc: v }, { bcc: v }] }),
    is: () => new Map([['unread', { seen: false }], ['read', { seen: true }], ['flagged', { flagged: true }], ['starred', { flagged: true }]]).get(v),
    has: () => (gmail && v.startsWith('attach') ? { gmraw: 'has:attachment' } : null),
    filename: () => (gmail ? { gmraw: `filename:"${v.replace(/"/g, ' ')}"` } : null),
    before: () => date(day(v, now), 'before', 1), older_than: () => date(span(v) && new Date(now - span(v)), 'before', 1),
    after: () => date(day(v, now), 'since', -1), since: () => date(day(v, now), 'since', -1), newer_than: () => date(span(v) && new Date(now - span(v)), 'since', -1),
    on: () => { const d = day(v, now); return d && !neg ? { since: wider(d, -1), before: wider(d, 2) } : null; },
  };
  const made = key ? (Object.hasOwn(plain, key) ? plain[key]() : null) : gmail ? { gmraw: `"${v.replace(/"/g, ' ')}"` } : { text: v };
  return made && (neg ? { not: made } : made);
}
/** The parsed query as one IMAP search. Conditions the server does not know are left out: it then finds too much, never too little. */
export function toSearch(groups, { gmail = false, now = Date.now() } = {}) {
  const all = [];
  for (const group of groups || []) {
    const list = group.map((t) => condition(t, { gmail, now }));
    if (list.length && list.every(Boolean)) all.push(list.length > 1 ? { or: list } : list[0]);
  }
  if (!all.length) return null;
  // One search object holds each key once. What does not fit is said as "none of these is false".
  const out = {}, rest = [];
  for (const x of all) if (Object.keys(x).some((k) => k === 'not' || k in out)) rest.push(x); else Object.assign(out, x);
  const turned = (x) => ('not' in x && Object.keys(x).length === 1 ? x.not : { not: x });
  if (rest.length) out.not = rest.length === 1 ? turned(rest[0]) : { or: rest.map(turned) };
  return out;
}

export function createReader(ctx, { book, pull, push, lineOf, refresh }) {
  const { db, store } = ctx, cursors = new Map();
  const refused = (e) => (e instanceof Refused ? refusal(e, 'the request') : e);

  /** Do something with a message where it is now. When it is not there, look where it went and try once more. */
  async function at(message, act) {
    for (let turn = 0; ; turn++) {
      const r = await store.row(message);
      if (!r) throw gone();
      const places = (await push.placesOf([message])).get(message), place = places.find((p) => p.account === r.account) || places[0];
      if (place) {
        try {
          const result = await lineOf(place.account).run(async (client) => {
            const row = await book.byId(place.account, place.folder);
            if (!row || !(await push.enter(client, row, null))) return null;
            const found = await act(client, place.uid);
            if (!found && !(await pull.absent(client, row, place.uid))) throw new MailError('server', 'The mail server did not hand out this message. Please try again.');
            return found;
          }, { level: 2, again: true });
          if (result) return result;
        } catch (e) { throw refused(e); }
      }
      if (turn || (!place && !r.srv)) throw gone();
      await refresh(place?.account || r.account);
    }
  }

  return {
    /** The whole message, as the server has it. */
    raw: async (message) => (await at(message, (client, uid) => source(client, uid))).raw,

    /** One part of a message, decoded: { bytes, type, charset }. progress(done, total) counts what comes over the line. */
    async part(message, number, { progress } = {}) {
      return at(message, async (client, uid) => {
        const [m] = await fetch(client, [uid], { bodyStructure: true });
        if (!m) return null;
        const node = m.bodyStructure && findPart(m.bodyStructure, number);
        if (!node || !/^\d+(\.\d+)*$/.test(String(number))) throw new MailError('notfound', 'This part of the message does not exist.', { retry: false });
        const total = node.size || 0, pieces = [];
        if (total > MOST) throw new MailError('toobig', 'This file is too large to open here.', { retry: false });
        let done = 0;
        for (;;) {
          const got = await sure(client, async () => (await client.fetchOne(String(uid), { uid: true, bodyParts: [{ key: String(number), start: done, maxLength: PIECE }] }, { uid: true })) || { none: true });
          if (got.none) return null;
          const bytes = got.bodyParts?.get(String(number)) ?? [...(got.bodyParts?.values() || [])][0];
          if (bytes?.length) { pieces.push(bytes); done += bytes.length; progress?.(done, total); }
          if (!bytes || bytes.length < PIECE) break;
          if (done > MOST) throw new MailError('toobig', 'This file is too large to open here.', { retry: false });
        }
        return { bytes: decode(pieces, done, node.encoding), type: String(node.type || 'application/octet-stream').toLowerCase(), charset: node.parameters?.charset || '' };
      });
    },

    /** Older mail of a folder: first what the device has and the interface does not, then from the server. `before`: the date of the oldest message shown. */
    async older({ account, folder, before, limit = 100 }) {
      const a = await store.account(account), key = `${account}/${folder}`;
      if (!a || !folder) return { more: false };
      const from = Number(before) || cursors.get(key) || (await db.get('SELECT date FROM messages WHERE account = ? AND folder = ? AND deleted = 0 ORDER BY date DESC LIMIT 1 OFFSET ?', [account, folder, FIRST - 1]))?.date || Infinity;
      const base = 'SELECT id, json, date FROM messages WHERE account = ? AND folder = ? AND deleted = 0';
      const rows = from === Infinity ? [] : await db.all(`${base} AND date < ? ORDER BY date DESC LIMIT ?`, [account, folder, from, limit]);
      if (rows.length === limit) { // everything of the same second comes along, so that the next question can start before it
        const last = rows.at(-1).date, seen = new Set(rows.map((r) => r.id));
        rows.push(...(await db.all(`${base} AND date = ?`, [account, folder, last])).filter((r) => !seen.has(r.id)));
      }
      const reach = (date) => { if (date) cursors.set(key, Math.min(date, from)); };
      reach(rows.at(-1)?.date);
      if (rows.length) ctx.emit('patch', { ops: rows.map((r) => ({ kind: 'add', c: 'messages', item: JSON.parse(r.json) })) });
      if (rows.length >= limit) return { more: true };
      const row = LOCAL.includes(folder) ? null : await book.byUi(account, folder);
      if (!row || row.extra.noselect) return { more: false };
      try {
        const more = await lineOf(account).run(async (client) => pull.further(client, account, row, { limit, gm: gmailOf(await book.rows(account)) }), { level: 2, again: true });
        reach((await db.get('SELECT MIN(date) AS date FROM messages WHERE account = ? AND folder = ? AND deleted = 0', [account, folder]))?.date);
        return { more };
      } catch (e) {
        if (rows.length) return { more: true }; // something new is shown; the rest can be asked for again
        throw refused(e);
      }
    },

    /** Search on the server. Hits the device does not have yet are stored. Returns ids, newest first. */
    async find(account, { query, folder, limit = 100, signal } = {}) {
      const { id } = account, rows = await book.rows(id), gm = gmailOf(rows), groups = [...(query || [])];
      if (folder === 'snoozed' || LOCAL.includes(folder)) return { ids: [], more: false };
      if (folder === 'flagged') groups.push([{ key: 'is', value: 'flagged' }]);
      const wanted = toSearch(groups, { gmail: !!gm }), one = folder && folder !== 'flagged' ? rows.find((r) => r.ui === folder) : null;
      if (!wanted || (folder && folder !== 'flagged' && !one)) return { ids: [], more: false };
      const order = ['inbox', 'archive', 'sent', 'drafts', null], readable = (r) => !r.extra.noselect && !r.extra.virtual;
      const list = one ? [readable(one) ? one : gm?.all].filter(Boolean) : rows.filter((r) => readable(r) && !['junk', 'trash'].includes(r.role)).sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
      const hits = [];
      let more = false;
      for (const row of list) {
        if (signal?.aborted) throw new MailError('cancelled', 'The search was stopped.');
        if (hits.length >= limit) { more = true; break; }
        try {
          const got = await lineOf(id).run(async (client) => {
            if (!row.uidnext) await pull.look(client, id, row, { gm });
            await open(client, row.path, { fresh: true });
            // Mail that arrived a moment ago is left to the normal way in, where the rules look at it.
            const uids = (await search(client, { ...wanted, deleted: false })).filter((u) => u < row.uidnext), take = uids.slice(-(limit - hits.length));
            await pull.take(client, id, row, take, { gm });
            return { rows: await pull.known(row, take), more: uids.length > take.length };
          }, { level: 2, again: true, silence: 180000 }); // some servers read every message for this
          hits.push(...got.rows.filter((r) => !r.deleted));
          more ||= got.more;
        } catch (e) { if (!(e instanceof Refused)) throw e; } // this folder cannot be searched, others can
      }
      return { ids: hits.sort((a, b) => b.json.date - a.json.date).map((r) => r.id), more };
    },
    forget(id) { for (const k of [...cursors.keys()]) if (k.startsWith(`${id}/`)) cursors.delete(k); },
  };
}

/** Undo the transfer encoding piece by piece, so that a large file does not become one huge text first. */
function decode(pieces, size, encoding) {
  const kind = String(encoding || '').trim().toLowerCase();
  if (kind === 'base64') {
    const out = [];
    let rest = '', length = 0;
    for (const p of pieces) {
      const text = rest + latin1(new Uint8Array(p.buffer, p.byteOffset, p.byteLength)).replace(/[^A-Za-z0-9+/]/g, ''), whole = text.length - (text.length % 4);
      const bytes = fromBase64(text.slice(0, whole));
      out.push(bytes); length += bytes.length; rest = text.slice(whole);
    }
    if (rest.length > 1) { const bytes = fromBase64(rest); out.push(bytes); length += bytes.length; }
    return join(out, length);
  }
  const all = join(pieces, size);
  return kind === 'quoted-printable' ? fromQuotedPrintable(all) : all;
}
function join(parts, size) {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

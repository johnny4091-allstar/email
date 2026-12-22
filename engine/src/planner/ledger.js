// The device's copy of calendars and address books, and the way changes travel in both directions.
//
// `planner_items` holds each object as the server last had it (`raw`, in the server's own format). What the person sees
// and wants is in `docs`. The difference between the two is the work to do, so nothing else has to be remembered:
// an Undo before the next pass leaves no work, and after a crash the same comparison gives the same work again.
//
// An object and its entries in `docs` always change in one transaction. That is why this file writes `docs` itself
// instead of going through store.apply(); it tells the interface in the same form ('patch').
import { MailError, newId, same } from '../util.js';
import { marks, chunks } from '../db.js';
import { FIELDS, merge, changed, matters, spread, inside, windowAround, tidy } from './model.js';
import { newUid } from './ical.js';

/*
 * An adapter speaks to one kind of server, for events or for contacts:
 *   discover(account) -> place                where to look: { user, addresses, … }
 *   homes(account, place) -> [home]           calendars or address books: { key, name, color, readOnly, primary, hidden, … }
 *   changes(account, home, state, { known, knownGroups, load, take, window }) -> state      calls take({ items, gone })
 *   fetch(account, home, key, { mark }) -> item or null            item: { key, etag, raw, was }
 *   read(raw, { who | groups })               events: [series] (model.js); contacts: { uid, json }
 *   newKey(home, json, id, raw), create(…, key, json, …), update(…, item, edits, …), remove(…, item, …), move, placeIn
 * and says about itself: tells (the server writes to guests by itself), local (fields that stay on the device),
 * keeps (an object has the same key in every home),
 * stays(json, days) -> why an event cannot leave its calendar, or null; `days`: it repeats and has changed days.
 */

/** The object is not the version the change was made for. `now` is the newer one, null when it is gone, undefined when not known. */
export class Stale extends Error { constructor(now) { super('changed on the server'); this.now = now; } }
/** There already is an object in that place. */
export class Exists extends Error { constructor(key) { super('already on the server'); this.key = key; } }

const TABLES = [
  // state: 1 as on the server, 2 being created (the server may or may not have it), 3 deleted there a short while ago
  // sent: the entries of a change that is on its way, so our own change is recognised when its answer got lost
  'CREATE TABLE IF NOT EXISTS planner_items (c TEXT NOT NULL, home TEXT NOT NULL, key TEXT NOT NULL, doc TEXT NOT NULL, uid TEXT, etag TEXT, raw TEXT, sent TEXT, state INTEGER NOT NULL DEFAULT 1, at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (c, home, key))',
  'CREATE INDEX IF NOT EXISTS planner_items_doc ON planner_items (doc)',
  'CREATE INDEX IF NOT EXISTS planner_items_uid ON planner_items (uid)',
  'CREATE INDEX IF NOT EXISTS planner_items_open ON planner_items (c, key) WHERE state > 1',
  'CREATE INDEX IF NOT EXISTS planner_docs_pos ON docs (c, pos)', // the last place is asked for with every batch
  // What the guests or the organiser still have to be told: kind 'request' | 'cancel' | 'reply'
  'CREATE TABLE IF NOT EXISTS planner_wishes (doc TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS planner_reminded (id TEXT PRIMARY KEY, at INTEGER NOT NULL)',
  // Invitations as they came by mail, the newest per event.
  'CREATE TABLE IF NOT EXISTS planner_invitations (account TEXT NOT NULL, uid TEXT NOT NULL, raw TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (account, uid))',
  'CREATE TABLE IF NOT EXISTS planner_mail (message TEXT PRIMARY KEY, at INTEGER NOT NULL)',
];
/** Times in milliseconds; tests shorten them. */
export const tuning = { undo: 30000, word: 25000, retry: [15000, 60000, 300000, 1800000], rejected: 6 * 3600000 };

const LOOK = -1;
const PASSING = ['offline', 'timeout', 'busy', 'server', 'signin', 'auth', 'tls', 'cancelled'];
/** Entries that only some events have: when the server's version has none, the old one must not stay. */
const EXTRA = { events: ['link', 'reminders', 'seenAt', 'skip', 'complexRepeat', 'repeatText', 'changedDay', 'cancelled', 'series'], contacts: ['photo'] };
const WORD = { events: ['event', 'calendar'], contacts: ['contact', 'address book'] };

/**
 * hooks: changed(ops) after entries changed; told(doc, { row, at, told, created, removed }) after a change reached the server;
 * soon() when there is more to push.
 */
export function createLedger(ctx, hooks = {}) {
  const { db, lock, emit, store } = ctx, since = new Map(), tries = new Map(), pulled = new Map();
  let ready;
  const open = () => (ready ??= db.run(...TABLES).then(() => db.run(['DELETE FROM planner_items WHERE state = 3 AND at < ?', [Date.now() - 2 * 864e5]], ['DELETE FROM planner_mail WHERE at < ?', [Date.now() - 400 * 864e5]], ['DELETE FROM planner_invitations WHERE at < ?', [Date.now() - 400 * 864e5]])).catch((e) => { ready = null; throw e; }));
  const say = (text) => emit('toast', { text });
  const nameOf = (c, json) => `“${String((c === 'events' ? json?.title : json?.name) || (c === 'events' ? 'An event' : 'A contact')).slice(0, 80)}”`;

  // --- reading the tables -----------------------------------------------------------------------------
  const rowOf = (r) => r && { ...r, text: r.json, json: JSON.parse(r.json), remote: r.remote ? JSON.parse(r.remote) : null };
  const docRow = async (c, id) => rowOf(await db.get('SELECT * FROM docs WHERE c = ? AND id = ?', [c, id]));
  /** The entry of an object and those of its single days. '@' + digits sorts between '@' and 'A'. */
  const docsOf = async (c, doc) => (await db.all('SELECT * FROM docs WHERE c = ? AND (id = ? OR (id > ? AND id < ?))', [c, doc, `${doc}@`, `${doc}A`])).map(rowOf);
  const item = (c, home, key) => db.get('SELECT * FROM planner_items WHERE c = ? AND home = ? AND key = ?', [c, home, key]);
  const groupsKnown = async (home) => new Map((await db.all("SELECT key, raw FROM planner_items WHERE c = 'groups' AND home = ? AND state = 1", [home])).map((r) => [r.key, r.raw]));
  const known = async (c, home) => new Map((await db.all('SELECT key, etag FROM planner_items WHERE c = ? AND home = ? AND state = 1', [c, home])).map((r) => [r.key, r.etag]));
  /** Places an entry may have been moved to, when the answer to the move got lost. */
  const movers = async () => new Set((await db.all(`SELECT remote FROM docs WHERE dirty = 1 AND c = 'events' AND remote LIKE '%"moving"%'`)).map((r) => JSON.parse(r.remote).moving).filter(Boolean).map((m) => `${m.home} ${m.key}`));
  const dirtyRows = async (c) => (await db.all('SELECT * FROM docs WHERE dirty = 1 AND c = ?', [c])).map(rowOf);

  // --- groups of an address book ------------------------------------------------------------------------
  async function groupsOf(at) {
    if (at.c !== 'contacts') return null;
    const rows = (await db.all("SELECT key, etag, raw FROM planner_items WHERE c = 'groups' AND home = ? AND state = 1", [at.home.id])).map((r) => ({ ...r, ...at.adapter.readGroup(r.raw) })), by = new Map(), names = new Map(rows.map((r) => [r.key, r.name]));
    for (const r of rows) for (const m of r.members || []) by.set(m, [...(by.get(m) || []), r.name]);
    return { any: rows.length > 0 || !!at.home.cards, of: (uid) => by.get(uid) || [], row: (name) => rows.find((r) => r.name === name), nameOf: (key) => names.get(key), list: rows };
  }

  /** What an object says, in the interface's terms: { uid, entries: Map(sub -> json) } */
  function read(at, raw, env, window = windowAround()) {
    try {
      if (at.c === 'events') { const [s] = at.adapter.read(raw, { who: at.who }); return s ? { uid: s.uid, entries: spread(s, window) } : { uid: null, entries: new Map() }; }
      const r = at.adapter.read(raw, { groups: env });
      return r ? { uid: r.uid, entries: new Map([['', r.json]]) } : { uid: null, entries: new Map() };
    } catch (e) { ctx.log('warn', `planner: an object could not be read: ${e?.name}`); return { uid: null, entries: new Map(), broken: true }; }
  }

  // --- from the server ---------------------------------------------------------------------------------
  /**
   * Store what the server has. at: { c, account, home, adapter, who }. Everything happens in one transaction and not
   * while the interface saves something, so no change made here in the meantime is lost.
   *   sent     Map(doc id -> the text that was sent): these rows are done, unless they changed again since
   *   born     the doc this object was made from, when it had no place on the server before
   *   trust    'mine': the server's copy is an earlier version of our own; 'answer': only our answer counts
   *   removed  the objects are gone because we deleted them
   */
  async function absorb(at, { items = [], gone = [] }, { sent = null, born = null, trust = null, removed = false, trim = false } = {}) {
    await open();
    if (at.c === 'contacts' && at.adapter.sort) { // group cards live among the contacts
      const cards = items.filter((x) => at.adapter.sort(x.raw) === 'groups'), was = gone.length ? await db.all(`SELECT key FROM planner_items WHERE c = 'groups' AND home = ? AND key IN (${marks(gone.length)})`, [at.home.id, ...gone]) : [];
      if (cards.length || was.length) await absorbGroups(at, cards, was.map((r) => r.key));
      items = items.filter((x) => !cards.includes(x)); gone = gone.filter((k) => !was.some((r) => r.key === k));
    }
    if (!items.length && !gone.length) return;
    const env = await groupsOf(at);
    await lock('commit', () => mix(at, items, gone, { sent, born, trust, removed, trim, env, envWas: env }));
  }
  /** Creations whose answer got lost, on a server that gives its own names: find them before the list brings them as strangers. */
  async function reclaim(at) {
    if (!at.adapter.names) return;
    for (const r of await db.all('SELECT key, doc FROM planner_items WHERE c = ? AND home = ? AND state = 2 AND at > 0', [at.c, at.home.id])) {
      const now = await at.adapter.fetch(at.account, at.home, r.key, { mark: r.doc });
      if (now) await absorb(at, { items: [now] }, { born: r.doc });
    }
  }
  async function absorbGroups(at, cards, gone) {
    const before = await groupsOf(at);
    await db.run(...cards.map((x) => ['INSERT OR REPLACE INTO planner_items (c, home, key, doc, etag, raw, state, at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)', ['groups', at.home.id, x.key, '', x.etag, x.raw, Date.now()]]), ...gone.map((k) => ["DELETE FROM planner_items WHERE c = 'groups' AND home = ? AND key = ?", [at.home.id, k]]));
    await again(at, before);
  }
  /** Read every object of a home once more: groups were renamed, the window moved on, or the person travelled. */
  async function again(at, envWas = null, trim = false) {
    const env = await groupsOf(at);
    let last = '';
    for (;;) {
      const rows = await db.all('SELECT key, etag, raw FROM planner_items WHERE c = ? AND home = ? AND state = 1 AND key > ? ORDER BY key LIMIT 100', [at.c, at.home.id, last]);
      if (!rows.length) return;
      last = rows.at(-1).key;
      await lock('commit', () => mix(at, rows, [], { env, envWas: envWas || env, trim }));
    }
  }

  async function mix(at, items, gone, { sent, born, trust, removed, trim, env, envWas }) {
    const { c, account, home } = at, sql = [], ops = [], says = [], window = windowAround(), keys = [...items.map((x) => x.key), ...gone], rows = new Map();
    for (const part of chunks(keys)) for (const r of await db.all(`SELECT * FROM planner_items WHERE c = ? AND home = ? AND key IN (${marks(part.length)})`, [c, home.id, ...part])) rows.set(r.key, r);
    let pos = Number((await db.get('SELECT MAX(pos) AS n FROM docs WHERE c = ?', [c]))?.n) || 0, waiting = null, moving = null;
    const own = c === 'events' ? { calendar: home.id } : { account: account.id };
    const put = (id, json, remote, dirty) => sql.push(['INSERT INTO docs (c, id, pos, json, remote, dirty, deleted) VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT (c, id) DO UPDATE SET json = excluded.json, remote = excluded.remote, dirty = excluded.dirty, deleted = 0', [c, id, ++pos, JSON.stringify(json), remote && JSON.stringify(remote), dirty ? 1 : 0]]);
    const forget = (id) => sql.push(['DELETE FROM docs WHERE c = ? AND id = ?', [c, id]]);
    const tell = (before, after) => { // the interface gets only what differs
      const patch = {};
      for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (!same(before[k], after[k])) patch[k] = after[k] ?? null;
      if (Object.keys(patch).length) ops.push({ kind: 'set', c, id: after.id, patch });
    };
    const clean = (json) => { const x = { ...json }; for (const k of EXTRA[c]) if (x[k] == null) delete x[k]; return x; };
    const add = (id, json, remote, dirty) => { const x = clean({ ...json, ...(!json.calendar && !json.account && own), id }); put(id, x, remote, dirty); ops.push({ kind: 'add', c, item: x }); };
    /** The person's version of something that has no place on the server any more becomes an entry of its own. */
    const rescue = (json, note) => {
      const { uid: _, series: __, id: ___, skip: ____, ...rest } = json, free = Object.fromEntries(EXTRA[c].map((k) => [k, null]));
      add(newId(c === 'events' ? 'e' : 'p'), { ...rest, ...free, ...(c === 'events' && { response: null, organizer: null, guests: [] }) }, null, true);
      if (note) says.push(note);
    };

    /** The same field was changed here and there: the server's version stays in place and ours goes beside it. */
    const both = (own, json, clash) => {
      const mine = { ...json, ...Object.fromEntries(clash.map((k) => [k, own[k]])) }, title = c === 'events' ? 'title' : 'name';
      rescue({ ...mine, [title]: `${String(mine[title] || '').replace(/( \(your change\))+$/, '')} (your change)` }, `${nameOf(c, json)} was changed here and on another device. Both versions were kept.`);
    };

    const one = async (x) => {
      const { uid, entries, broken } = read(at, x.raw, env, window);
      if (broken) return; // left as it is; it is read again when it changes
      let row = rows.get(x.key) || null;
      if (!row && born) row = await db.get('SELECT * FROM planner_items WHERE +c = ? AND +home = ? AND doc = ? AND state = 2', [c, home.id, born]);
      for (const k of x.was || []) row ||= (await item(c, home.id, k)) || null; // the server gave it another name
      let how = trust;
      if (!row) { // made here, and the answer to it got lost? Or answered here before it was fetched?
        const mark = at.adapter.markOf?.(x.raw);
        if (mark) row = await db.get('SELECT * FROM planner_items WHERE +c = ? AND +home = ? AND doc = ? AND state = 2', [c, home.id, mark]);
        if (row) how = 'mine';
        // Where an event keeps its name in every calendar, another device may have moved ours before we knew that it was there,
        // or while it was changed here. Its old calendar may have said already that it is gone (state 3).
        for (const r of !row && at.adapter.keeps ? await db.all('SELECT * FROM planner_items WHERE c = ? AND key = ? AND home <> ? AND state > 1', [c, x.key, home.id]) : []) {
          const d = at.homes?.has(r.home) && (r.state === 2 || (await docRow(c, r.doc)));
          if (d && (d === true || (!d.deleted && !d.remote))) { row = { ...r, state: r.raw ? 1 : 2 }; how = r.raw ? trust : 'mine'; }
        }
        if (!row && c === 'events' && (moving ??= await movers()).has(`${home.id} ${x.key}`)) return;
        if (!row && uid && c === 'events') {
          waiting ??= (await dirtyRows(c)).filter((d) => !d.deleted && d.json.uid && !d.id.includes('@'));
          const d = waiting.find((w) => w.json.uid === uid && at.homes?.has(w.remote ? w.remote.home : w.json.calendar));
          const made = d?.remote && (await item(c, d.remote.home, d.remote.key)); // another device may have moved it already
          const grave = d && !d.remote && (await db.get('SELECT * FROM planner_items WHERE c = ? AND doc = ? AND state = 3 ORDER BY at DESC LIMIT 1', [c, d.id]));
          if (grave) row = { ...grave, state: 1 }; // it went away while it was changed here, and turns up in another calendar
          else if (d && (!d.remote || made?.state === 2)) { row = made || { doc: d.id, key: null, raw: null, state: 2 }; how = d.json.response ? 'answer' : 'mine'; }
        }
      }
      if (row?.state === 2 && !how && !sent) how = 'mine'; // our own creation, whose answer never came
      if (row?.state === 3) { const d = await docRow(c, row.doc); row = d && !d.deleted && !d.remote ? { ...row, state: 1 } : null; } // back where it was: ours if it was kept here for a change, else a new one
      if (!row && !inside(entries, window) && c === 'events') return;
      const doc = row?.doc || newId(c === 'events' ? 'e' : 'p'), have = row ? await docsOf(c, doc) : [], base = row?.raw && row.state === 1 ? (row.raw === x.raw && env === envWas ? entries : read(at, row.raw, envWas, window).entries) : null;
      const ours = row?.sent ? JSON.parse(row.sent) : {}, eq = FIELDS[c];
      /** The version both sides started from. What the server has from our own earlier attempt is not a change by somebody else. */
      const start = (d, sub, theirs) => { const b = base?.get(sub) || null, s = ours[d.id] && tidy(c, ours[d.id]); return s && theirs ? { ...b, ...Object.fromEntries(Object.keys(eq).filter((k) => eq[k](s[k], theirs[k])).map((k) => [k, theirs[k]])) } : b; };
      if (have.some((d) => d.remote?.moving)) return; // the next push finds out where it is
      if (row && (row.key !== x.key || (row.home ?? home.id) !== home.id)) sql.push(['DELETE FROM planner_items WHERE c = ? AND home = ? AND key = ?', [c, row.home ?? home.id, row.key ?? '']]);
      if (trim && row && have.every((d) => !d.dirty && !d.deleted) && !inside(entries, window)) {
        have.forEach((d) => { forget(d.id); ops.push({ kind: 'remove', c, id: d.id }); });
        sql.push(['DELETE FROM planner_items WHERE c = ? AND home = ? AND key = ?', [c, home.id, x.key]]);
        return;
      }
      sql.push(['INSERT OR REPLACE INTO planner_items (c, home, key, doc, uid, etag, raw, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)', [c, home.id, x.key, doc, uid, x.etag ?? null, x.raw, Date.now()]]);
      const place = (sub, old) => ({ account: account.id, home: home.id, key: x.key, sub, ...(old?.kept?.length && { kept: old.kept }) }), seen = new Set();
      for (const d of have) {
        const sub = d.id.slice(doc.length), theirs = entries.get(sub), was = sent?.get(d.id);
        seen.add(sub);
        const full = theirs && { ...theirs, ...(sub && { series: doc }), ...own }, kept = d.remote?.kept || [];
        const settle = (json, dirty, remote = place(sub, d.remote)) => {
          const next = clean({ ...json, id: d.id });
          if (dirty === !!d.dirty && !d.deleted && same(next, d.json) && same(remote, d.remote)) return;
          put(d.id, next, remote, dirty); if (!d.deleted) tell(d.json, next); else ops.push({ kind: 'add', c, item: next });
        };
        const fresh = (stay = kept) => { const x2 = { ...d.json, ...Object.fromEntries(EXTRA[c].map((k) => [k, null])), ...full }; for (const k of stay) x2[k] = d.json[k]; return x2; };
        if (d.deleted && d.json.after && theirs) { // it moved to another calendar here: what others changed meanwhile goes to its new place
          const copy = await docRow(c, d.json.after), from = start(d, sub, theirs);
          if (copy && !copy.deleted && from && changed(c, from, theirs).length) {
            const { json, clash } = merge(c, from, copy.json, { ...theirs, calendar: copy.json.calendar }), next = clean({ ...copy.json, ...json, id: copy.id });
            if (clash.length) both(copy.json, json, clash);
            put(copy.id, next, copy.remote, true); tell(copy.json, next);
          }
        } else if (d.deleted) {
          if (!theirs) forget(d.id);
          else if (!was && base?.get(sub) && matters(c, start(d, sub, theirs), theirs)) { settle(fresh(), false); says.push(`${nameOf(c, theirs)} was changed on another device after you deleted it here, so it was kept.`); } else if (!same(d.remote, place(sub, d.remote))) sql.push(['UPDATE docs SET remote = ? WHERE c = ? AND id = ?', [JSON.stringify(place(sub, d.remote)), c, d.id]]);
        } else if (!d.dirty) { if (theirs) settle(fresh(), false); else { forget(d.id); ops.push({ kind: 'remove', c, id: d.id }); } } else if (!theirs) {
          forget(d.id); ops.push({ kind: 'remove', c, id: d.id });
          if (was !== d.text) rescue(d.json, `${nameOf(c, d.json)} changed on another device while you edited it. Your version was kept beside it.`);
        } else if (was !== undefined && was === d.text) settle(fresh(x.kept || []), false, { ...place(sub, d.remote), ...(x.kept?.length ? { kept: x.kept } : { kept: undefined }) });
        else if (how === 'answer') { const json = { ...fresh(), response: d.json.response ?? theirs.response }; settle(json, changed(c, theirs, json).length > 0); } else {
          const from = was ? JSON.parse(was) : how === 'mine' && !ours[d.id] ? theirs : { calendar: ours[d.id]?.calendar ?? row.home, ...start(d, sub, theirs) };
          const { json, clash } = merge(c, tidy(c, from), tidy(c, d.json), { ...Object.fromEntries(EXTRA[c].map((k) => [k, null])), ...full });
          if (d.json.calendar && d.json.calendar !== home.id && from.calendar !== d.json.calendar) json.calendar = d.json.calendar; // on its way to another calendar
          if (clash.length) both(d.json, json, clash);
          settle(json, changed(c, theirs, json).length > 0 || json.calendar !== (c === 'events' ? home.id : undefined));
        }
      }
      for (const [sub, json] of entries) if (!seen.has(sub)) add(doc + sub, { ...json, ...(sub && { series: doc }), ...own }, place(sub), false);
    };
    for (const x of items) await one(x);

    for (const key of gone) {
      const row = rows.get(key), docs = row && row.state !== 3 ? await docsOf(c, row.doc) : null;
      if (!docs || docs.some((d) => d.remote?.moving)) continue;
      let kept = false;
      for (const d of docs) {
        const sub = d.id.slice(row.doc.length);
        if (d.deleted || !d.dirty) { forget(d.id); if (!d.deleted) ops.push({ kind: 'remove', c, id: d.id }); continue; }
        if (sub) { forget(d.id); ops.push({ kind: 'remove', c, id: d.id }); if (!removed) rescue(d.json, null); continue; }
        kept = true; // it goes back to the server as a new object, made from the old one
        sql.push(['UPDATE docs SET remote = NULL WHERE c = ? AND id = ?', [c, d.id]]);
        if (!removed) says.push(`${nameOf(c, d.json)} was deleted on another device while you changed it here, so it was kept.`);
      }
      sql.push(removed || kept ? ['UPDATE planner_items SET state = 3, at = ? WHERE c = ? AND home = ? AND key = ?', [Date.now(), c, home.id, key]] : ['DELETE FROM planner_items WHERE c = ? AND home = ? AND key = ?', [c, home.id, key]]);
    }
    if (sql.length) await db.run(...sql);
    if (ops.length) { emit('patch', { ops }); hooks.changed?.(ops); }
    says.slice(0, 3).forEach(say);
  }

  // --- to the server -----------------------------------------------------------------------------------
  /** Mark rows as done when they are still what was looked at. */
  const settled = (rows) => db.run(...rows.map((d) => ['UPDATE docs SET dirty = 0 WHERE c = ? AND id = ? AND json = ? AND deleted = 0', [d.c, d.id, d.text]]));
  const wait = (id, text, ms) => { const t = tries.get(id), n = t?.text === text ? t.n + 1 : 1; tries.set(id, { text, n, until: Date.now() + (ms ?? tuning.retry[Math.min(n, tuning.retry.length) - 1]) }); return n; };

  /** Take a refused change back and show what the server has. A new entry is moved to the device instead of being lost. */
  async function revert(at, rows, text) {
    const env = await groupsOf(at), sql = [], ops = [];
    let says = text;
    await lock('commit', async () => {
      const device = at.c === 'events' && (await deviceCalendar());
      for (const r of rows) {
        const d = await docRow(at.c, r.id);
        if (!d || d.text !== r.text || !!d.deleted !== !!r.deleted) continue; // changed again, it is looked at again
        const row = d.remote && (await item(at.c, d.remote.home, d.remote.key)), base = row?.state === 1 && read(at, row.raw, env).entries.get(d.remote.sub || '');
        if (base) {
          const json = { ...d.json, ...Object.fromEntries(EXTRA[at.c].map((k) => [k, null])), ...base, ...(d.remote.sub && { series: row.doc }), ...(at.c === 'events' ? { calendar: d.remote.home } : { account: at.account.id }) };
          for (const k of EXTRA[at.c]) if (json[k] == null && !(k in d.json)) delete json[k];
          sql.push(['UPDATE docs SET json = ?, dirty = 0, deleted = 0 WHERE c = ? AND id = ?', [JSON.stringify(json), at.c, d.id]]);
          ops.push(d.deleted ? { kind: 'add', c: at.c, item: json } : { kind: 'set', c: at.c, id: d.id, patch: Object.fromEntries(Object.entries(json).filter(([k, v]) => !same(v, d.json[k]))) });
        } else if (!d.deleted) {
          const patch = at.c === 'events' ? (device ? { calendar: device } : null) : { account: null };
          if (!patch) continue;
          sql.push(['UPDATE docs SET json = ?, dirty = 0, remote = NULL WHERE c = ? AND id = ?', [JSON.stringify({ ...d.json, ...patch }), at.c, d.id]]);
          if (row) sql.push(['DELETE FROM planner_items WHERE c = ? AND home = ? AND key = ?', [at.c, row.home, row.key]]);
          ops.push({ kind: 'set', c: at.c, id: d.id, patch });
          says = `${text} It was kept on this device instead.`;
        }
      }
      if (sql.length) await db.run(...sql);
    });
    if (ops.length) { emit('patch', { ops }); hooks.changed?.(ops); say(says); }
  }
  const deviceCalendar = async () => (await store.docs('calendars')).find((x) => !x.account)?.id || null;

  /**
   * Carry the changes of one account to its server. book: { c, account, adapter, who, homes: Map(id -> home), all: Map(calendar id -> account id) }.
   * Returns { next, error, look }: when to come back, the first error that was not dealt with, and whether something can
   * only be decided after a look at all calendars.
   */
  async function push(book, { urgent = false } = {}) {
    await open();
    const { c, account, homes } = book, now = Date.now(), groups = new Map(), locals = [];
    let next = Infinity, error = null, stop = false, look = false;
    const later = (t) => { next = Math.min(next, t); };
    for (const d of await dirtyRows(c)) {
      const target = c === 'events' ? d.json.calendar : null, mine = d.remote ? d.remote.account === account.id : c === 'events' ? homes.has(target) : d.json.account === account.id;
      if (!mine) { if (!d.remote && (c === 'events' ? !book.all.get(target) : !d.json.account)) locals.push(d); continue; }
      const t = tries.get(d.id);
      if (t && t.text === d.text && t.until > now && !urgent) { later(t.until); continue; }
      const key = d.remote ? `${d.remote.home} ${d.remote.key}` : `new ${d.id}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(d);
    }
    if (locals.length) await settled(locals.filter((d) => !d.deleted)); // kept on this device only
    // New things first: an event that moves is created in its new place before it leaves the old one.
    for (const rows of [...groups.values()].sort((a, b) => !!a[0].deleted - !!b[0].deleted)) {
      if (stop) break;
      try { const t = await pushOne(book, rows); if (t === LOOK) look = true; else later(t ?? Infinity); } catch (e) {
        const known = e instanceof MailError ? e : new MailError('server', 'Something went wrong while saving. It will be tried again.', { cause: e });
        if (known !== e) ctx.log('error', `planner: ${e?.stack || e}`);
        const home = homes.get(rows[0].remote?.home || rows[0].json.calendar) || [...homes.values()][0];
        if (known.code === 'refused' && known.detail?.status) { await revert({ ...book, home }, rows, known.message); continue; }
        error ??= known;
        if (['offline', 'timeout', 'signin', 'auth', 'tls'].includes(known.code)) { stop = true; later(now + tuning.retry[1]); continue; }
        for (const d of rows) {
          const n = wait(d.id, d.text, PASSING.includes(known.code) ? undefined : tuning.rejected);
          later(tries.get(d.id).until);
          if (n === 1 && !PASSING.includes(known.code) && d === rows[0]) say(`${nameOf(c, d.json)} could not be saved to the ${WORD[c][1]} of ${account.email}. ${known.message} Your version stays on this device.`);
        }
      }
    }
    for (const id of tries.keys()) if (tries.get(id).until < now - 864e5) tries.delete(id);
    return { next, error, look };
  }

  const answerOnly = (json) => !!json.uid && !!json.response && !!json.organizer?.email;
  /** One object. Returns the time to look again when it has to wait. */
  async function pushOne(book, first) {
    const { c, account, homes, adapter } = book, ids = first.map((d) => d.id);
    for (let round = 0; round < 6; round++) {
      const rows = [];
      for (const id of ids) { const d = await docRow(c, id); if (d?.dirty) rows.push(d); }
      if (!rows.length) return;
      if (!rows[0].remote) {
        if (rows[0].deleted) { await db.run(['DELETE FROM docs WHERE c = ? AND id = ? AND deleted = 1 AND remote IS NULL', [c, rows[0].id]]); return; }
        const t = await prepare(book, rows[0]);
        if (t) return t === true ? undefined : t;
        continue;
      }
      const { home: homeId, key } = rows[0].remote, home = homes.get(homeId), at = { ...book, home };
      if (!home) { if (book.away?.has(homeId)) return Date.now() + tuning.retry[1]; await letGo(rows); return; } // missing once may be a slip of the server
      const lost = await docRow(c, (await item(c, homeId, key))?.doc || '');
      if (lost?.remote?.moving) { await settleMove(at, lost); continue; }
      const row = await item(c, homeId, key);
      const strays = row ? rows.filter((d) => d.id !== row.doc && !d.id.startsWith(`${row.doc}@`)) : []; // the object belongs to another entry by now
      if (strays.length) { await db.run(...strays.map((d) => (d.deleted ? ['DELETE FROM docs WHERE c = ? AND id = ?', [c, d.id]] : ['UPDATE docs SET remote = NULL WHERE c = ? AND id = ?', [c, d.id]]))); continue; }
      if (row?.state === 2) { const t = await create(at, rows.find((d) => d.id === row.doc) || rows[0], row); if (t) return t; continue; }
      if (!row || row.state === 3) { // lost track of it: ask the server
        const now = await adapter.fetch(book.account, home, key);
        if (now) await absorb(at, { items: [now] }); else await db.run(...rows.map((d) => (d.deleted ? ['DELETE FROM docs WHERE c = ? AND id = ?', [c, d.id]] : ['UPDATE docs SET remote = NULL WHERE c = ? AND id = ?', [c, d.id]])));
        continue;
      }
      const top = rows.find((d) => d.id === row.doc), wish = fitting(await wishOf(row.doc), top?.deleted);
      const undo = Math.max(...rows.filter((d) => d.deleted).map((d) => (since.get(d.id) || 0) + tuning.undo), 0);
      if (undo > Date.now()) { const rest = rows.filter((d) => !d.deleted); if (!rest.length) return undo; }
      if (home.readOnly) { await revert(at, rows, `The ${WORD[c][1]} “${home.name}” can only be read, so nothing was changed.`); return; }
      if (top?.deleted && undo > Date.now()) return undo;

      try {
        if (top?.deleted) {
          if (top.json.after) { // the old place of an event that moved: it goes when the new one is certain
            const t = await docRow(c, top.json.after), there = t && !t.deleted && t.remote?.account === account.id && homes.get(t.remote.home);
            if (t?.dirty && !t.deleted) return Date.now() + tuning.retry[0];
            if (there && !(await adapter.fetch(account, there, t.remote.key))) { // what was taken for the new place is gone: the old one stays
              const now = await adapter.fetch(account, home, key);
              await db.run(['DELETE FROM docs WHERE c = ? AND id = ?', [c, top.id]], ['DELETE FROM planner_items WHERE c = ? AND home = ? AND key = ?', [c, homeId, key]]);
              await absorb({ ...at, home: there }, { gone: [t.remote.key] });
              if (now) await absorb(at, { items: [now] });
              return;
            }
          }
          const hold = heldBack(adapter, top, wish);
          if (hold) return hold;
          await adapter.remove(book.account, home, row, { wish });
          await absorb(at, { gone: [key] }, { removed: true });
          await hooks.told?.(row.doc, { row, at, removed: true, was: row.raw, told: !!adapter.tells && !!wish });
          return;
        }
        // Every day of a repeat this app only shows day by day is deleted: the event itself goes, or later days would come back.
        if (c === 'events' && !top && rows.length > 1 && rows.every((d) => d.deleted) && !(await docsOf(c, row.doc)).some((d) => !d.deleted)) {
          const all = fitting(await wishOf(row.doc), true);
          await adapter.remove(book.account, home, row, { wish: all });
          await absorb(at, { gone: [key] }, { removed: true });
          await hooks.told?.(row.doc, { row, at, removed: true, was: row.raw, told: !!adapter.tells && !!all });
          return;
        }
        if (top && c === 'events' && top.json.calendar !== homeId) { const t = await move(at, top, row, rows); if (t) return t === true ? undefined : t; continue; }
        const env = await groupsOf(at), base = read(at, row.raw, env).entries, edits = [], idle = [], sent = new Map();
        for (const d of rows) {
          const sub = d.id.slice(row.doc.length), was = base.get(sub) || {};
          if (d.deleted) { if ((since.get(d.id) || 0) + tuning.undo > Date.now()) continue; edits.push({ sub, remove: true }); sent.set(d.id, d.text); continue; }
          const mine = tidy(c, d.json);
          let fields = changed(c, tidy(c, was), mine).filter((k) => !adapter.local?.includes(k));
          if (sub && fields.includes('repeat')) { fields = fields.filter((k) => k !== 'repeat'); say(`${nameOf(c, d.json)} is one day of a repeating event, so its repeat was not changed.`); }
          if (sub && d.json.calendar !== homeId) say(`${nameOf(c, d.json)} is one day of a repeating event, so it stays in its calendar.`);
          if (['start', 'end', 'allDay'].some((k) => fields.includes(k))) fields = [...new Set([...fields, 'start', 'end', 'allDay'])];
          const kept = d.remote.kept || [];
          fields = fields.filter((k) => !kept.includes(k) || wish);
          if (fields.length) { edits.push({ sub, set: Object.fromEntries(fields.map((k) => [k, mine[k] ?? null])), base: { ...was, ...(c === 'events' && !was.title && !was.start ? {} : null) }, json: mine }); sent.set(d.id, d.text); } else idle.push(d);
        }
        if (c === 'events' && wish?.kind === 'reply' && wish.all && edits.length) { // the answer is meant for the whole series, also where it is shown day by day
          for (const e of edits) if (e.set) for (const k of ['response', 'guests']) delete e.set[k];
          edits.splice(0, edits.length, ...edits.filter((e) => e.remove || Object.keys(e.set).length), { sub: '*', set: { response: wish.status }, base: {} });
        }
        if (idle.length) {
          const wrong = idle.filter((d) => d.json.calendar !== homeId || (d.json.repeat && d.id !== row.doc));
          if (c === 'events' && wrong.length) await db.run(...wrong.map((d) => { const json = { ...d.json, calendar: homeId, ...(d.id !== row.doc && { repeat: null }) }; ops1(d, json); return ['UPDATE docs SET json = ?, dirty = 0 WHERE c = ? AND id = ? AND json = ?', [JSON.stringify(json), c, d.id, d.text]]; }));
          await settled(idle);
          if (!edits.length && wish) await hooks.told?.(row.doc, { row, at, idle: true });
        }
        if (!edits.length) return undo > Date.now() ? undo : undefined;
        const talk = edits.some((e) => e.set && ('guests' in e.set || 'response' in e.set)) || (top?.json.guests?.length > 0);
        const hold = talk && heldBack(adapter, top || rows[0], wish);
        if (hold) return hold;
        if (row.raw == null) throw new Stale();
        await db.run(['UPDATE planner_items SET sent = ? WHERE c = ? AND home = ? AND key = ?', [JSON.stringify(Object.fromEntries(edits.filter((e) => e.json).map((e) => [row.doc + e.sub, e.json]))), c, homeId, key]]);
        const done = await adapter.update(book.account, home, row, edits, { who: book.who, groups: env, wish });
        if (!done) { await adapter.remove(book.account, home, row, { wish }); await absorb(at, { gone: [key] }, { removed: true }); return; }
        if (done.also?.length) await absorbGroups(at, done.also, []);
        if (done.key !== key) await db.run(['UPDATE planner_items SET key = ? WHERE c = ? AND home = ? AND key = ?', [done.key, c, homeId, key]]);
        await absorb(at, { items: [done] }, { sent });
        if (done.note) say(done.note);
        await hooks.told?.(row.doc, { row: await item(c, homeId, done.key), at, told: done.told, was: row.raw });
        return;
      } catch (e) {
        if (!(e instanceof Stale)) throw e;
        const now = e.now !== undefined ? e.now : await adapter.fetch(book.account, home, key);
        await absorb(at, now ? { items: [now] } : { gone: [key] });
      }
    }
    return Date.now() + tuning.retry[0];
  }
  const ops1 = (d, json) => emit('patch', { ops: [{ kind: 'set', c: d.c, id: d.id, patch: Object.fromEntries(Object.entries(json).filter(([k, v]) => !same(v, d.json[k]))) }] });
  /** Providers that write to guests by themselves get the change only when it is known whether they should. */
  function heldBack(adapter, d, wish) {
    if (!adapter.tells || wish || !(d.json.guests?.length || d.json.response)) return 0;
    const until = (since.get(d.id) || 0) + tuning.word;
    return until > Date.now() ? until : 0;
  }
  /** Guests hear that a meeting is off only when it really goes, and nothing else once it is gone. */
  const fitting = (wish, gone) => (wish && (wish.kind === 'cancel') === !!gone ? wish : undefined);
  /** What the guests or the organiser of an event, or of one of its days, still have to be told. */
  const wishOf = async (doc) => { const w = await db.get('SELECT * FROM planner_wishes WHERE doc = ? OR (doc > ? AND doc < ?) ORDER BY at DESC LIMIT 1', [doc, `${doc}@`, `${doc}A`]); return w && { ...JSON.parse(w.json), doc: w.doc, kind: w.kind, at: w.at }; };

  /** Old places that wait for an entry to be safe now wait for the one it was joined with. */
  const follow = async (from, to) => (await db.all("SELECT id, json FROM docs WHERE c = 'events' AND deleted = 1 AND dirty = 1 AND json LIKE ?", [`%${JSON.stringify(from)}%`])).filter((r) => JSON.parse(r.json).after === from).map((r) => ["UPDATE docs SET json = ? WHERE c = 'events' AND id = ?", [JSON.stringify({ ...JSON.parse(r.json), after: to }), r.id]]);
  /** Give a new entry its place on the server and write that down before anything is sent. True when there is nothing to send. */
  async function prepare(book, d) {
    const { c, homes, adapter, account } = book, id = d.id;
    const day = c === 'events' && /^(.+)(@\d{8}(?:T\d{6})?)$/.exec(id);
    if (day) { // a deleted day of a series that came back with Undo
      const row = await db.get("SELECT * FROM planner_items WHERE c = 'events' AND doc = ? AND state = 1", [day[1]]);
      if (row && homes.has(row.home)) { await db.run(['UPDATE docs SET remote = ? WHERE c = ? AND id = ? AND remote IS NULL', [JSON.stringify({ account: account.id, home: row.home, key: row.key, sub: day[2] }), c, id]]); return false; }
    }
    const home = c === 'events' ? homes.get(d.json.calendar) : [...homes.values()].find((h) => h.primary) || [...homes.values()][0];
    if (!home) return Date.now() + tuning.retry[2]; // the address book was not found yet
    // Gone from its place, or deleted here and brought back: it may live in another calendar by now.
    const grave = await db.get('SELECT * FROM planner_items WHERE c = ? AND doc = ? AND state = 3 ORDER BY at DESC LIMIT 1', [c, id]);
    if (grave && c === 'events' && grave.at >= (pulled.get(account.id) || 0)) return LOOK;
    const at = { ...book, home };
    if (home.readOnly) { await revert(at, [d], `The ${WORD[c][1]} “${home.name}” can only be read.`); return true; }
    const wish = await wishOf(id), hold = heldBack(adapter, d, wish);
    if (hold) return hold;
    if (c === 'events' && answerOnly(d.json) && !wish && (since.get(id) || 0) + tuning.word > Date.now() && !(await invitation(d.json.uid, account.id))) return since.get(id) + tuning.word; // the invitation itself is on its way
    return lock('commit', async () => {
      const now = await docRow(c, id);
      if (!now || now.deleted || now.remote || now.text !== d.text) return false;
      if (c === 'events') { // moved away and back again before the old place was cleared: it simply stays there
        const left = (await db.all("SELECT * FROM docs WHERE c = 'events' AND deleted = 1 AND dirty = 1 AND json LIKE ?", [`%${JSON.stringify(id)}%`])).map(rowOf).find((x) => x.json.after === id && x.remote?.home === home.id);
        const place = left && (await item(c, home.id, left.remote.key));
        if (place?.doc === left?.id && place) { await db.run(['UPDATE planner_items SET doc = ? WHERE c = ? AND home = ? AND key = ?', [id, c, home.id, place.key]], ['UPDATE docs SET remote = ? WHERE c = ? AND id = ?', [JSON.stringify(left.remote), c, id]], ['DELETE FROM docs WHERE c = ? AND id = ?', [c, left.id]]); return false; }
      }
      if (c === 'events' && now.json.uid) { // the server may have put the invitation into the calendar by itself
        const rows = await db.all("SELECT i.* FROM planner_items i JOIN docs d ON d.c = 'events' AND d.id = i.doc AND d.deleted = 0 WHERE i.c = 'events' AND i.uid = ? AND i.state = 1 AND i.doc <> ?", [now.json.uid, id]);
        const twin = rows.find((r) => homes.has(r.home)), other = twin && (await docRow(c, twin.doc));
        const from = other && !answerOnly(now.json) && grave?.uid === now.json.uid && read({ ...at, home: homes.get(grave.home) || home }, grave.raw).entries.get('');
        if (from) { // somebody moved it to another calendar while it was changed here
          const { json, clash } = merge(c, from, now.json, { ...other.json, calendar: other.json.calendar }), sql = [], ops = [];
          if (clash.length) {
            const { uid: _, series: __, skip: ___, asked: ____, ...rest } = now.json, copy = { ...rest, id: newId('e'), title: `${now.json.title} (your change)`, guests: [], organizer: null, response: null };
            for (const k of EXTRA.events) delete copy[k];
            sql.push(['INSERT INTO docs (c, id, pos, json, dirty) VALUES (?, ?, (SELECT COALESCE(MAX(pos), 0) + 1 FROM docs WHERE c = ?), ?, 1)', [c, copy.id, c, JSON.stringify({ ...copy, calendar: other.json.calendar })]]);
            ops.push({ kind: 'add', c, item: { ...copy, calendar: other.json.calendar } }); say(`${nameOf(c, other.json)} was changed here and on another device. Both versions were kept.`);
          }
          const next = { ...other.json, ...json, id: other.id, calendar: other.json.calendar };
          await db.run(...sql, ['UPDATE docs SET json = ?, dirty = 1 WHERE c = ? AND id = ?', [JSON.stringify(next), c, other.id]], ['DELETE FROM docs WHERE c = ? AND id = ?', [c, id]], ...(await follow(id, other.id)));
          emit('patch', { ops: [...ops, { kind: 'remove', c, id }, { kind: 'set', c, id: other.id, patch: next }] });
          return Date.now();
        }
        const differs = other && changed(c, other.json, now.json).some((k) => !['response', 'guests', 'reminder'].includes(k));
        if (other && differs && !answerOnly(now.json)) { // not the same event any more: it goes its own way
          await db.run(['UPDATE docs SET json = ? WHERE c = ? AND id = ?', [JSON.stringify({ ...now.json, uid: newUid() }), c, id]]);
          return Date.now();
        }
        if (other) {
          const json = { ...other.json, response: now.json.response ?? other.json.response, reminder: other.json.reminder };
          await db.run(['UPDATE docs SET json = ?, dirty = 1 WHERE c = ? AND id = ?', [JSON.stringify(json), c, other.id]], ['DELETE FROM docs WHERE c = ? AND id = ?', [c, id]], ['UPDATE OR REPLACE planner_wishes SET doc = ? WHERE doc = ?', [other.id, id]], ...(await follow(id, other.id)));
          emit('patch', { ops: [{ kind: 'remove', c, id }, { kind: 'set', c, id: other.id, patch: { response: json.response } }] });
          return Date.now(); // the other one is pushed in the next round
        }
      }
      // Made from what the server had before (Undo after deleting, a move to another calendar) or from the invitation.
      const old = await db.get('SELECT raw, home FROM planner_items WHERE c = ? AND raw IS NOT NULL AND (doc = ? OR uid = ?) AND (state = 3 OR doc IN (SELECT id FROM docs WHERE c = ? AND deleted = 1)) ORDER BY at DESC LIMIT 1', [c, id, now.json.uid || '-', c]);
      let raw = old && (homes.has(old.home) || adapter.reads?.(old.raw)) ? old.raw : null;
      let whole = now.json;
      if (raw === null && c === 'events' && now.json.uid) {
        const text = await invitation(now.json.uid, account.id);
        if (text) { whole = hooks.complete?.(now.json, text, book.who) || whole; if (adapter.kind === 'dav') raw = text; }
      }
      const json = { ...whole, uid: now.json.uid || newUid() }, key = await adapter.newKey(home, json, id, old?.home === home.id ? raw : null);
      await db.run(
        ['INSERT OR REPLACE INTO planner_items (c, home, key, doc, uid, etag, raw, state, at) VALUES (?, ?, ?, ?, ?, NULL, ?, 2, 0)', [c, home.id, key, id, json.uid, raw]],
        ['UPDATE docs SET json = ?, remote = ? WHERE c = ? AND id = ?', [JSON.stringify(json), JSON.stringify({ account: account.id, home: home.id, key, sub: '' }), c, id]]);
      if (c === 'events' && !same(json, now.json)) ops1({ c, id, json: now.json }, json);
      return false;
    });
  }
  /** The newest invitation that came by mail for an event, as text. */
  const invitation = async (uid, account) => (await db.get("SELECT raw FROM planner_invitations WHERE uid = ? AND account NOT LIKE 'out:%' ORDER BY account = ? DESC LIMIT 1", [uid, account]))?.raw || null;
  /** Create the object. The place was written down before, so a second attempt after a crash finds the first one. */
  async function create(at, d, row) {
    const { c, account, home, adapter, who } = at, env = await groupsOf(at);
    if (d.deleted) { // Undo came while it was being created: remove it if it got there
      const now = await adapter.fetch(account, home, row.key, { mark: d.id });
      if (now) await adapter.remove(account, home, now, {});
      await db.run(['DELETE FROM docs WHERE c = ? AND id = ? AND deleted = 1', [c, d.id]], ['DELETE FROM planner_items WHERE c = ? AND home = ? AND key = ?', [c, home.id, row.key]]);
      return;
    }
    if (row.at > 0 && c === 'events' && row.at >= (pulled.get(account.id) || 0)) return LOOK; // tried before, and by now it may be in another calendar
    const entries = row.raw ? read(at, row.raw, env).entries : new Map(), sameTime = (e) => !changed(c, tidy(c, e), tidy(c, d.json)).some((k) => ['start', 'end', 'allDay', 'repeat'].includes(k));
    const base = entries.get('') || (c === 'events' && [...entries.values()].find(sameTime)) || {}, fields = changed(c, tidy(c, base), tidy(c, d.json)), json = { ...tidy(c, d.json), base: { json: base, fields: fields.some((k) => ['start', 'end', 'allDay'].includes(k)) ? [...new Set([...fields, 'start', 'end', 'allDay'])] : fields } }, sent = new Map([[d.id, d.text]]);
    let made, trust = null;
    try {
      const again = row.at > 0; // it was tried before and nobody knows how that ended
      await db.run(['UPDATE planner_items SET at = ?, sent = COALESCE(sent, ?) WHERE c = ? AND home = ? AND key = ?', [Date.now(), JSON.stringify({ [d.id]: tidy(c, d.json) }), c, home.id, row.key]]);
      made = await adapter.create(account, home, row.key, json, { who, groups: env, template: row.raw, invitation: c === 'events' && json.uid ? await invitation(json.uid, account.id) : null, wish: await wishOf(d.id), mark: d.id, again, tried: row.at });
    } catch (e) {
      if (e?.wait) { await db.run(['UPDATE planner_items SET at = ? WHERE c = ? AND home = ? AND key = ?', [row.at, c, home.id, row.key]]); return Date.now() + e.wait; } // not tried this time
      if (!(e instanceof Exists)) throw e;
      made = await adapter.fetch(account, home, e.key || row.key, { mark: d.id });
      if (!made) throw new MailError('invalid', 'The server already has something in its place.');
      trust = answerOnly(d.json) ? 'answer' : 'mine'; sent.clear();
    }
    if (made.also?.length) await absorbGroups(at, made.also, []);
    await absorb(at, { items: [made] }, { sent, born: d.id, trust });
    if (trust) { // the object belongs to another entry here: let go of the place, and the two are joined next round
      const there = await item(c, home.id, made.key);
      if (there && there.doc !== d.id) await db.run(['DELETE FROM planner_items WHERE +c = ? AND +home = ? AND doc = ? AND state = 2', [c, home.id, d.id]], ['UPDATE docs SET remote = NULL WHERE c = ? AND id = ?', [c, d.id]]);
    }
    if (!trust) await hooks.told?.(d.id, { row: await item(c, home.id, made.key), at, told: made.told, created: true });
  }
  /** To another calendar: in one step where the server can, else a new copy first and then the old one goes. */
  async function move(at, top, row, rows) {
    const { c, account, homes, adapter } = at, target = homes.get(top.json.calendar), say1 = (t) => revert(at, [top], t).then(() => true);
    if (target?.readOnly) return say1(`The calendar “${target.name}” can only be read.`);
    if (!target && at.all.get(top.json.calendar) && !at.all.has(top.json.calendar)) return say1('That calendar is no longer there.');
    const stays = adapter.stays?.(top.json, !!target && (await docsOf(c, row.doc)).some((x) => x.id !== row.doc && !x.deleted));
    if (stays) return say1(stays);
    const place = target && adapter.placeIn?.(at.home, row, target);
    if (place) {
      // Written down first: when the answer gets lost, the next attempt looks where the event is instead of copying it.
      await db.run(['UPDATE docs SET remote = ? WHERE c = ? AND id = ?', [JSON.stringify({ ...top.remote, moving: { home: target.id, key: place } }), c, top.id]]);
      let moved;
      try { moved = await adapter.move(account, at.home, row, target, place); } catch (e) { if (e instanceof Stale || !(e instanceof MailError && PASSING.includes(e.code))) await stay(top); throw e; }
      if (moved) { await arrive(at, top, moved, target); return false; }
      await stay(top);
    }
    await lock('commit', async () => {
      const d = await docRow(c, top.id);
      if (!d || d.deleted || d.json.calendar !== top.json.calendar) return;
      const grave = newId('gone'), days = (await docsOf(c, row.doc)).filter((x) => x.id !== row.doc), sql = [], ops = [];
      sql.push(['INSERT INTO docs (c, id, json, remote, dirty, deleted) VALUES (?, ?, ?, ?, 1, 1)', [c, grave, JSON.stringify({ title: top.json.title, after: target || at.all.get(top.json.calendar) ? top.id : undefined }), JSON.stringify(d.remote)]]);
      sql.push(['UPDATE planner_items SET doc = ? WHERE c = ? AND home = ? AND key = ?', [grave, c, at.home.id, row.key]], ['UPDATE docs SET remote = NULL WHERE c = ? AND id = ?', [c, d.id]]);
      const keepsDays = target; // the same kind of server takes the whole object; elsewhere changed days become events of their own
      for (const x of days) {
        sql.push(['DELETE FROM docs WHERE c = ? AND id = ?', [c, x.id]]); ops.push({ kind: 'remove', c, id: x.id });
        if (keepsDays || x.deleted) continue;
        const id = newId('e'), json = { ...x.json, id, calendar: top.json.calendar };
        for (const k of ['uid', ...EXTRA.events]) delete json[k];
        sql.push(['INSERT INTO docs (c, id, pos, json, dirty) VALUES (?, ?, (SELECT COALESCE(MAX(pos), 0) + 1 FROM docs WHERE c = ?), ?, 1)', [c, id, c, JSON.stringify(json)]]); ops.push({ kind: 'add', c, item: json });
      }
      await db.run(...sql);
      if (ops.length) emit('patch', { ops });
    });
    hooks.soon?.();
    return true;
  }
  const stay = (d) => db.run(['UPDATE docs SET remote = ? WHERE c = ? AND id = ?', [JSON.stringify({ ...d.remote, moving: undefined }), d.c, d.id]]);
  /** An event is in its new calendar: follow it there. */
  async function arrive(at, d, moved, target) {
    const { c } = at, row = await item(c, d.remote.home, d.remote.key);
    await lock('commit', async () => {
      // An older entry may still stand for that place, when its going away was not seen yet. It is the same event, so it goes;
      // when it was changed here it is let go, and prepare() joins the two.
      const old = await item(c, target.id, moved.key), twins = old && old.doc !== row.doc ? await docsOf(c, old.doc) : [], ops = [];
      for (const t of twins) if (!t.dirty) ops.push({ kind: 'remove', c, id: t.id });
      if (twins.length) await db.run(...twins.map((t) => (t.dirty && !t.deleted ? ['UPDATE docs SET remote = NULL WHERE c = ? AND id = ?', [c, t.id]] : ['DELETE FROM docs WHERE c = ? AND id = ?', [c, t.id]])));
      const swap = (await docsOf(c, row.doc)).filter((x) => x.remote).map((x) => ['UPDATE docs SET remote = ? WHERE c = ? AND id = ?', [JSON.stringify({ ...x.remote, home: target.id, key: moved.key, moving: undefined }), c, x.id]]);
      await db.run(['DELETE FROM planner_items WHERE c = ? AND home = ? AND key IN (?, ?)', [c, row.home, row.key, row.key]], ['INSERT OR REPLACE INTO planner_items (c, home, key, doc, uid, etag, raw, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)', [c, target.id, moved.key, row.doc, row.uid, moved.etag, row.raw, Date.now()]], ...swap);
      if (ops.length) { emit('patch', { ops }); hooks.changed?.(ops); }
    });
    await absorb({ ...at, home: target }, { items: [moved] });
  }
  /** Nobody knows whether a move went through: look in both places. */
  async function settleMove(at, d) {
    const { home, key } = d.remote.moving, target = at.homes.get(home), there = target && (await at.adapter.fetch(at.account, target, key));
    if (there) await arrive(at, d, there, target); else await stay(d);
  }
  /** The calendar these belong to is gone. What the person changed stays on the device. */
  async function letGo(rows) {
    const device = await deviceCalendar(), ops = [];
    await db.run(...rows.map((d) => {
      if (d.deleted || d.c !== 'events' || !device) return d.deleted || d.c === 'events' ? ['DELETE FROM docs WHERE c = ? AND id = ?', [d.c, d.id]] : ['UPDATE docs SET remote = NULL, dirty = 0 WHERE c = ? AND id = ?', [d.c, d.id]];
      ops.push({ kind: 'set', c: d.c, id: d.id, patch: { calendar: device } });
      return ['UPDATE docs SET json = ?, remote = NULL, dirty = 0 WHERE c = ? AND id = ?', [JSON.stringify({ ...d.json, calendar: device }), d.c, d.id]];
    }));
    if (ops.length) emit('patch', { ops });
  }

  /** Is anything of these homes still on its way to the server? */
  const waiting = async (c, homes) => (await dirtyRows(c)).some((d) => homes.has(d.remote ? d.remote.home : d.json.calendar));
  /** Forget a home: its entries leave the device, the server keeps them. What never reached the server stays here, with `keep` also changes. */
  async function drop(c, home, { keep = false } = {}) {
    await open();
    await lock('commit', async () => {
      const rows = (await db.all('SELECT * FROM docs WHERE c = ? AND remote LIKE ?', [c, `%${JSON.stringify(home).slice(1, -1).replace(/[%_]/g, '_')}%`])).map(rowOf).filter((d) => d.remote.home === home), alone = [], ops = [], sql = [];
      for (const d of rows) { const row = await item(c, home, d.remote.key); if (!d.deleted && (row?.state === 2 || (keep && d.dirty))) alone.push(d); else { sql.push(['DELETE FROM docs WHERE c = ? AND id = ?', [c, d.id]]); if (!d.deleted) ops.push({ kind: 'remove', c, id: d.id }); } }
      if (c === 'events') alone.push(...(await dirtyRows(c)).filter((d) => !d.remote && !d.deleted && d.json.calendar === home));
      if (sql.length) for (const part of chunks(sql, 500)) await db.run(...part);
      await db.run(['DELETE FROM planner_items WHERE home = ?', [home]]);
      if (ops.length) { emit('patch', { ops }); hooks.changed?.(ops); }
      if (alone.length) await letGo(alone);
    });
  }
  return { /** All calendars of an account were looked at; the look began at this time. */ seen: (account, time) => pulled.set(account, time), open, absorb, reclaim, again, push, drop, waiting, invitation, known, groupsKnown, item, docRow, docsOf, read, groupsOf, wishOf, since, tries, deviceCalendar, say };
}


// From Microsoft to the device: what is new, what changed, what is gone, and older mail.
//
// Every folder has a link in `folders.json` that Graph gave us: where the first reading stopped, or from where to ask for
// changes. The link is saved only after everything before it is stored, so a crash repeats a page and never skips one.
// What changes a message holds the account's lock from the question to Graph until the answer is stored. A change that
// is sent to Graph meanwhile can therefore not be overwritten by an answer from before it.
import { MailError, newId } from '../util.js';
import { chunks, marks } from '../db.js';
import { LOCAL } from '../store.js';
import { follow } from '../sync/pull.js';
import { byMessageId } from '../sync/threads.js';
import { bare } from '../mime/message.js';
import { SELECT, EXPAND, LIGHT, editedElsewhere, entryOf, factsOf, filesOf, isWhole, messageUrl, query, receivedAt, threadOf, withHeaders } from './entry.js';
import { folderUrl } from './folders.js';
import { discardSql, discards, elsewhere, dropPlace, erasing, gidOf, known, placed, purge, putPlaces, uidOf, writer } from './places.js';

const DAY = 864e5;
const RECHECK = 3 * DAY;       // Graph can miss a message that was moved out and back, so now and then everything is compared
/** Messages per page. cap: a filtered delta round gives at most this many. */
export const sizes = { first: 50, page: 200, light: 500, older: 50, cap: 5000 };
/** Where an upload that is under way is noted, see upload.js. */
export const uploading = (id) => `graph:upload:${id}`;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
export const expired = (e) => e.detail?.status === 410 || (e.detail?.codes || []).some((c) => /^(syncStateNotFound|syncStateInvalid|resyncRequired|resyncChanges\w*|ErrorInvalidSyncStateData)$/i.test(c));
const unknownQuery = (e) => e.detail?.status === 400 || e.detail?.status === 501;
/** From the full question to a plain one, in case a mailbox does not take the extras. */
const WAYS = [{ expand: true, order: true }, { order: true }, {}];
const whole = (row, gid) => `${messageUrl(gid)}?${query({ $select: SELECT, ...(WAYS[row.extra.way || 0].expand && { $expand: EXPAND }) })}`;

export function createPull(ctx, { graph, folders }) {
  const { db, store, parts } = ctx, { still } = writer(ctx);
  const alone = (id, job) => ctx.lock(`graph:${id}`, job);

  const passing = new Set(); // drafts that exist for a moment while something is sent

  /** Files and headers that an answer does not contain, asked for in one go. A detail that fails is not worth failing for. */
  async function details(g, list, headers) {
    const jobs = [];
    for (const m of list) {
      if (m.hasAttachments) jobs.push([m, 'files', `${messageUrl(m.id)}/attachments?${query({ $select: 'id,name,contentType,size,isInline', $top: 100 })}`]);
      if (headers) jobs.push([m, 'heads', `${messageUrl(m.id)}?${query({ $select: 'internetMessageHeaders' })}`]);
    }
    const got = await g.batch(jobs.map(([, , url]) => ({ method: 'GET', url }))), out = new Map(list.map((m) => [m.id, {}]));
    jobs.forEach(([m, what], i) => { if (got[i].data) out.get(m.id)[what] = what === 'files' ? got[i].data.value : got[i].data.internetMessageHeaders; });
    return out;
  }

  /** A message the device knows: take over what changed there, keep what the person wants and has not been sent yet. */
  async function update(account, row, r, m, sql, ops) {
    if (r.place !== row.id) sql.push(...(await putPlaces(db, account.id, row.id, [[m.id, r.id]])));
    const facts = factsOf(m, account.id, row.ui, r.srv);
    if (r.deleted) { // Undo may still bring it back, and then a change made there meanwhile must be known
      if (r.account === account.id) sql.push(['UPDATE messages SET srv = ? WHERE id = ?', [JSON.stringify({ ...r.srv, ...facts }), r.id]]);
      return;
    }
    if (r.account !== account.id) { // on its way to another account
      if (await elsewhere(db, account.id, r.id)) return; // it has arrived there, and `srv` describes that copy
      ops.push({ kind: 'set', c: 'messages', id: r.id, patch: follow({ ...r.json, folder: null }, { ...r.srv, folder: undefined }, { unread: facts.unread, flagged: facts.flagged }), srv: facts });
      return;
    }
    const patch = follow(r.json, r.srv, facts);
    if (LOCAL.includes(r.json.folder)) delete patch.folder;
    if (editedElsewhere(m, r.srv)) { // text written here and not saved yet stays, and so does the note of what we saved: by that the other version is recognised and kept
      if (r.json.folder === 'drafts' && !r.sending) edited(r, m, patch, sql, account); else { delete facts.sum; delete facts.mod; }
    }
    if (Object.keys(patch).length || Object.entries(facts).some(([k, v]) => JSON.stringify(r.srv?.[k]) !== JSON.stringify(v))) ops.push({ kind: 'set', c: 'messages', id: r.id, patch, srv: facts });
  }
  /** A draft was changed in another program. Its text is fetched again when it is opened. */
  function edited(r, m, patch, sql, account) {
    const { subject, preview, to, cc, bcc, importance } = entryOf(m, account.id);
    Object.assign(patch, { subject, preview, to, cc, bcc, importance });
    sql.push(['DELETE FROM bodies WHERE message = ?', [r.id]]);
  }

  /**
   * Messages without a place that are really in the device already: what was sent from here and Graph has filed in Sent,
   * or an upload whose answer got lost. Returns Map(graph id -> row), and the ones to leave alone for now.
   */
  async function match(account, row, list) {
    list = list.filter(isWhole);
    const take = new Map(), skip = new Set(), used = new Set(), ids = list.map((m) => entryOf(m, account.id).msgid);
    const open = (r) => ({ ...r, json: JSON.parse(r.json), srv: r.srv ? JSON.parse(r.srv) : null });
    const rows = await byMessageId(db, account.id, ids, 'id, msgid, folder, date, json, srv, deleted, sending'), every = [...rows.values()].flat().map(open), spots = new Map(every.map((r) => [r.id, []]));
    if (every.length) for (const part of chunks([...spots.keys()], 300)) for (const p of await db.all(`SELECT p.message, p.uid, f.account FROM places p JOIN folders f ON f.id = p.folder WHERE p.message IN (${marks(part.length)})`, part)) spots.get(p.message).push(p);
    const uploads = every.length ? new Map((await db.all(`SELECT k, v FROM meta WHERE k LIKE '${uploading('%')}'`)).map((x) => [x.k, JSON.parse(x.v)])) : null;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      for (const r of every.filter((x) => bare(x.msgid) === ids[i] && !used.has(x.id))) {
        const u = uploads.get(uploading(r.id)), up = u?.account === account.id && row.role !== 'sent' ? u : null, local = LOCAL.includes(r.folder), leaving = local || (r.folder === 'sent' && (!r.srv || r.srv.draft) && Date.now() - r.date < DAY);
        // Leave it alone: an upload that is not complete or replaces an earlier draft (upload.js finishes it), or a draft
        // of something that is being sent, which Exchange keeps there for a moment.
        if ((up && (!up.whole || gidOf(r, account.id))) || (m.isDraft && leaving && row.role !== 'sent')) { skip.add(m.id); break; }
        if (row.role === 'sent' && r.srv?.draft && gidOf(r, account.id) && (r.folder === 'sent' || local)) { used.add(r.id); take.set(m.id, r); break; } // what was a draft there has gone out
        // No other copy, except the one in the account it comes from. A place without its id was written just before the app stopped.
        if (gidOf(r, account.id) || spots.get(r.id).some((p) => (p.account === account.id ? p.uid !== uidOf(m.id) : !up))) continue;
        if (!(row.role === 'sent' ? r.folder === 'sent' || local : r.folder === row.ui)) continue;
        used.add(r.id);
        take.set(m.id, r);
        break;
      }
    }
    if (row.role === 'sent') { // Exchange may have given the message another Message-ID
      const left = list.filter((m) => !take.has(m.id) && !m.isDraft);
      const none = "m.srv IS NULL AND m.deleted = 0 AND NOT EXISTS (SELECT 1 FROM places p WHERE p.message = m.id)";
      const found = left.length ? await db.all(`SELECT m.* FROM messages m WHERE m.account = ? AND m.folder = 'sent' AND m.date > ? AND ${none} LIMIT 200`, [account.id, Date.now() - 7 * DAY]) : [];
      const waiting = found.map(open).filter((r) => !used.has(r.id));
      for (const m of left) { const r = waiting.find((x) => !used.has(x.id) && alike(x.json, entryOf(m, account.id))); if (r) { used.add(r.id); take.set(m.id, r); } }
    }
    return { take, skip };
  }
  const everybody = (x) => [...(x.to || []), ...(x.cc || []), ...(x.bcc || [])].map((p) => String(p.email || '').toLowerCase()).filter(Boolean).sort().join(' ');
  const alike = (a, b) => (a.subject || '').trim() === (b.subject || '').trim() && Math.abs((a.date || 0) - b.date) < 10 * 60000 && everybody(a) === everybody(b);

  /**
   * Store messages found in a folder. With `since`, mail that has only just arrived in the inbox is not stored but
   * returned, so that rules can look at it first. The caller holds the account's lock.
   */
  async function absorb(account, row, list, { since = null } = {}) {
    const items = new Map(list.filter((m) => m?.id && !m['@removed']).map((m) => [m.id, m])); // the last one wins
    let { fresh, adopted } = await still((put) => settleKnown(account, row, items, put));
    if (fresh.some((m) => !isWhole(m))) { // only what changed of a message the device does not have: ask for all of it
      const thin = fresh.filter((m) => !isWhole(m)), got = await graph(account.id).batch(thin.map((m) => ({ method: 'GET', url: whole(row, m.id) })));
      const problem = got.find((r) => r.error && r.error.code !== 'notfound')?.error;
      if (problem) throw problem;
      const again = await still((put) => settleKnown(account, row, new Map(got.filter((r) => r.data && r.data.parentFolderId === row.path).map((r) => [r.data.id, r.data])), put));
      fresh = [...fresh.filter(isWhole), ...again.fresh]; adopted += again.adopted;
    }
    const isNew = (m) => since !== null && row.role === 'inbox' && !m.isDraft && receivedAt(m) >= since;
    const arrived = fresh.filter(isNew), old = fresh.filter((m) => !isNew(m));
    const stored = await insert(account, row, await entries(account, row, old));
    return { arrived: await entries(account, row, arrived, true), stored: stored.length + adopted, fresh };
  }
  /** The part of it that needs no network: messages the device has already. Returns the ones it does not have. */
  async function settleKnown(account, row, items, put) {
    const have = await known(db, account.id, [...items.keys()]), sql = [], ops = [], left = [];
    for (const m of items.values()) { const r = have.get(m.id); if (r) await update(account, row, r, m, sql, ops); else if (row.role === 'sent' || !passing.has(m.id)) left.push(m); }
    if (sql.length) await db.run(...sql);
    await put(ops);
    if (!left.length) return { fresh: [], adopted: 0 };
    const { take, skip } = await match(account, row, left), adopted = [];
    if (left.some((m) => m.isDraft)) for (const d of await discards(db, account.id)) skip.add(d.gid);
    for (const m of left) {
      const r = take.get(m.id);
      if (!r) continue;
      const facts = factsOf(m, account.id, row.ui, r.srv), old = gidOf(r, account.id);
      await db.run(...(await putPlaces(db, account.id, row.id, [[m.id, r.id]])), ...(old && old !== m.id ? [discardSql(account.id, old, r.srv)] : []));
      if (!m.isDraft) Object.assign(facts, { sum: undefined, mod: undefined });
      if (r.deleted) { await db.run(['UPDATE messages SET srv = ? WHERE id = ?', [JSON.stringify({ ...r.srv, ...facts }), r.id]]); continue; }
      const sent = row.role === 'sent' && r.json.folder !== 'sent'; // it is in Sent, so it did go out
      adopted.push({ kind: 'set', c: 'messages', id: r.id, patch: { ...(sent && { folder: 'sent', sendAt: null }), ...(m.conversationId && { thread: threadOf(account.id, m) }), ...(r.json.unread && facts.unread === false && { unread: false }) }, srv: facts });
    }
    await put(adopted);
    return { fresh: left.filter((m) => !take.has(m.id) && !skip.has(m.id)), adopted: adopted.length };
  }
  /** List entries with ids: [{ gid, entry, srv }]. */
  async function entries(account, row, list, headers = false) {
    if (!list.length) return [];
    const more = await details(graph(account.id), list, headers);
    return Promise.all(list.map(async (m) => {
      const facts = factsOf(m, account.id, row.ui), { files, heads } = more.get(m.id), entry = withHeaders(entryOf(m, account.id), heads);
      Object.assign(entry, { id: newId('m'), account: account.id, folder: row.ui, unread: !!facts.unread, flagged: !!facts.flagged, answered: !!facts.answered, attachments: filesOf(files, entry.msgid), ...(m.inferenceClassification && { focus: entry.bucket }) });
      if (/eventMessage/i.test(m['@odata.type'] || '') && /request|cancel/i.test(m.meetingMessageType || m['@odata.type'])) entry.hasInvite = true; // its text is fetched ahead of others
      return { gid: m.id, entry, srv: facts };
    }));
  }
  /** Places first: a place without its message is found and fetched again, a message without its place would be taken for a second one. */
  const insert = async (account, row, list) => (list.length ? still(async (put) => {
    const have = await known(db, account.id, list.map((x) => x.gid)), add = list.filter((x) => !have.has(x.gid));
    if (!add.length) return [];
    await db.run(...(await putPlaces(db, account.id, row.id, add.map((x) => [x.gid, x.entry.id]))));
    await put(add.map((x) => ({ kind: 'add', c: 'messages', item: x.entry, srv: x.srv })));
    return add;
  }) : []);
  /** New mail: the rules look at it, it is stored, and then the person hears about it. Not inside the lock, because answers may be sent. */
  async function deliver(account, row, list) {
    if (!list.length) return;
    let sorted = list.map((x) => x.entry);
    try { const by = new Map(((await parts.arrivals.sort(account, sorted)) || []).filter(Boolean).map((e) => [e.id, e])); sorted = sorted.map((e) => by.get(e.id) || e); } catch (e) { ctx.log('error', `graph: sorting new mail failed: ${e?.name}`); }
    const stored = await alone(account.id, () => insert(account, row, list.map((x, i) => ({ ...x, entry: { ...sorted[i], id: x.entry.id } }))));
    if (stored.length) try { await parts.arrivals.arrived(account, stored.map((x) => x.entry)); } catch (e) { ctx.log('error', `graph: announcing new mail failed: ${e?.name}`); }
  }

  /**
   * These messages are not where we saw them. Graph says for each whether it moved or is gone, so a message that was
   * only moved keeps everything the person attached to it. Returns ids in folders we do not know.
   */
  const settle = (account, gids, { last = false } = {}) => alone(account.id, async () => {
    const lost = [], g = graph(account.id);
    for (const part of chunks([...new Set(gids)], 100)) {
      const have = await known(db, account.id, part), ask = part.filter((x) => have.has(x));
      const got = await g.batch(ask.map((x) => ({ method: 'GET', url: `${messageUrl(x)}?${query({ $select: SELECT })}` }))), at = new Map();
      for (let i = 0; i < ask.length; i++) {
        const { data, error } = got[i], r = have.get(ask[i]);
        if (error && error.code !== 'notfound') throw error;
        const row = data && (await folders.byPath(account.id, data.parentFolderId));
        if (row) { if (!at.has(row)) at.set(row, []); at.get(row).push(data); } else if (data && !last && !(await kept(account.id, data.parentFolderId))) lost.push(ask[i]); else await forget(account, r);
      }
      for (const [row, list] of at) await absorb(account, row, list);
    }
    return lost;
  });
  /** Is this Exchange's own store for deleted items? Then the message is gone for the person. */
  const kept = async (id, path) => { try { return (await graph(id).get(`/me/mailFolders/recoverableitemsdeletions?$select=id`))?.id === path; } catch { return false; } };
  async function resolve(account, gids) {
    if (!gids.length) return;
    const lost = await settle(account, gids);
    if (lost.length) { await folders.refresh(account); await settle(account, lost, { last: true }); } // a folder made a moment ago, or a hidden one
  }
  /** The copy at the server is gone. */
  async function forget(account, r) {
    if (r.account !== account.id && (await elsewhere(db, account.id, r.id))) { await db.run(dropPlace(account.id, r.id)); return; } // it lives on in the other account
    if (await purge(db, r.id) || (await db.meta(erasing(r.id)))) return; // deleted by us and wanted back: push.js sees to it
    await still(async (put) => {
      const now = await store.row(r.id);
      // Something that waits to be sent, or text that is not saved yet, does not go because its draft was deleted elsewhere.
      if (now && (LOCAL.includes(now.json.folder) || now.sending)) { await db.run(dropPlace(account.id, r.id)); await put([{ kind: 'set', c: 'messages', id: r.id, patch: {}, srv: null }]); } else await put([{ kind: 'remove', c: 'messages', id: r.id }]);
    });
  }
  /** Folders that are gone: find out where their mail went, then forget them. */
  async function sweep(account) {
    for (const row of [...(await folders.rows(account.id))].filter((r) => r.extra.missing)) {
      for (;;) {
        const ids = (await placed(db, account.id, 'p.folder = ?', [row.id], 200)).map((r) => gidOf(r, account.id)).filter(Boolean);
        if (!ids.length) break;
        const before = ids.length;
        await settle(account, ids, { last: true });
        const left = (await placed(db, account.id, 'p.folder = ?', [row.id], 200)).map((r) => gidOf(r, account.id));
        if (left.length >= before && left.every((x) => ids.includes(x))) break; // no progress: nothing more to learn
      }
      await folders.book.drop(row);
    }
  }

  // --- changes of one folder ------------------------------------------------------------------------------------
  const wanted = (account) => { const n = Number(account.private.sync?.days); return Number.isFinite(n) && n >= 0 ? n : 90; };
  const start = (row, from, { expand, order }) => `${folderUrl(row)}/messages/delta?${query({ $select: SELECT, ...(expand && { $expand: EXPAND }), ...(from && { $filter: `receivedDateTime ge ${iso(from)}` }), ...(order && { $orderby: 'receivedDateTime desc' }) })}`;
  /**
   * Bring one folder up to date. The first time that reads all mail of the chosen range, newest first.
   * `until` stops it at a time: what is left is continued the next time. Returns true when nothing is left.
   */
  async function folder(account, row, { until = Infinity } = {}) {
    const g = graph(account.id), days = wanted(account);
    if (row.extra.days !== undefined && row.extra.days !== days) { // a longer range is read again, known mail costs nothing
      const longer = row.extra.days && (!days || days > row.extra.days);
      await folders.save(row, { json: { link: undefined, days: undefined, fill: undefined, ...(longer && { done: undefined }) } });
    }
    let restarts = 0;
    for (let turn = 0; turn < 100000; turn++) {
      if (row.dropped || row.extra.missing) return true;
      const x = row.extra, fresh = !x.link, way = x.way || 0;
      const from = fresh ? (days ? Date.now() - days * DAY : 0) : x.from, asked = Date.now();
      const url = fresh ? start(row, from, WAYS[way]) : x.link, since = x.done ? (x.seen || asked) - DAY : null; // a day of grace, for clocks that are wrong
      let page;
      try {
        page = await alone(account.id, async () => {
          const data = await g.get(url, { headers: { Prefer: `odata.maxpagesize=${fresh && !x.done ? sizes.first : sizes.page}` } }), list = data?.value || [];
          return { data, list, ...(await absorb(account, row, list, { since })) };
        });
      } catch (e) {
        if (expired(e) && restarts++ < 2) { await folders.save(row, { json: { link: undefined, check: true } }); continue; }
        if (fresh && unknownQuery(e) && way < WAYS.length - 1) { await folders.save(row, { json: { way: way + 1 } }); continue; }
        if (e.code === 'notfound') { if (!(await folders.refresh(account)).includes(row) || row.extra.missing) return true; }
        throw e;
      }
      await deliver(account, row, page.arrived);
      const gone = page.list.filter((m) => m['@removed']).map((m) => m.id).filter(Boolean);
      if (gone.length) await resolve(account, [...(await known(db, account.id, gone))].filter(([, r]) => r.place === row.id).map(([gid]) => gid));
      const next = page.data?.['@odata.nextLink'], delta = page.data?.['@odata.deltaLink'], dates = page.list.filter((m) => !m['@removed']).map(receivedAt).filter(Boolean);
      if (!next && !delta) throw new MailError('server', 'Microsoft sent an answer the app could not read. It will be tried again.');
      const oldest = Math.min(fresh ? Infinity : x.oldest ?? Infinity, ...dates), count = (fresh ? 0 : x.count || 0) + dates.length, patch = { link: next || delta, days, from, way };
      if (!x.done) Object.assign(patch, { oldest: Number.isFinite(oldest) ? oldest : undefined, count });
      if (delta) {
        Object.assign(patch, { done: true, seen: asked });
        if (!x.done) Object.assign(patch, { checked: asked, oldest: undefined, count: undefined, fill: from && count >= sizes.cap * 0.98 ? from : undefined });
      }
      await folders.save(row, { json: patch, ...(delta && !x.done && { lowest: patch.fill ? oldest : from || 0 }) });
      if (delta) break;
      if (next === url) throw new MailError('server', 'Microsoft sent an answer the app could not read. It will be tried again.');
      if (Date.now() > until) return false;
    }
    while (row.extra.fill) { // more mail than one round gives: the rest in the ordinary way
      if (Date.now() > until) return false;
      const { more } = await older(account, row, { top: sizes.page, floor: row.extra.fill });
      if (!more || row.lowest <= row.extra.fill) await folders.save(row, { json: { fill: undefined } });
    }
    if (row.extra.check || Date.now() - (row.extra.checked || 0) > RECHECK) { if (!(await compare(account, row, until))) return false; }
    await tally(row);
    return true;
  }
  /** Is everything here? Then the device can count by itself. */
  async function tally(row) {
    const { n } = await db.get('SELECT COUNT(*) AS n FROM places WHERE folder = ?', [row.id]), complete = row.lowest === 0 || (row.total !== null && n >= row.total) ? 1 : 0;
    if (complete !== row.complete) await folders.save(row, { complete });
  }

  /** Compare everything we have of a folder with what is there: ids and flags only. */
  async function compare(account, row, until = Infinity) {
    const g = graph(account.id), low = row.lowest || 0, seen = new Set(), started = Date.now(), strange = [];
    let url = `${folderUrl(row)}/messages?${query({ $select: LIGHT, ...(low && { $filter: `receivedDateTime ge ${iso(low)}` }), $orderby: 'receivedDateTime desc', $top: sizes.light })}`;
    for (let n = 0; url && n < 5000; n++) {
      if (Date.now() > until) return false;
      const data = await alone(account.id, async () => {
        const page = await g.get(url), list = page?.value || [], have = await known(db, account.id, list.map((m) => m.id));
        await absorb(account, row, list.filter((m) => have.has(m.id)));
        for (const m of list) { seen.add(uidOf(m.id)); if (!have.has(m.id) && receivedAt(m) < (row.extra.seen || started) - 60000) strange.push(m.id); } // newer mail comes with the next changes
        return page;
      });
      url = data?.['@odata.nextLink'];
    }
    for (const part of chunks(strange, 100)) await fetchInto(account, row, part);
    const lost = [];
    for (let after = -1; ;) {
      const rows = await db.all('SELECT p.uid, m.srv FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ? AND p.uid > ? AND m.date >= ? ORDER BY p.uid LIMIT 2000', [row.id, after, low]);
      if (!rows.length) break;
      after = rows.at(-1).uid;
      for (const r of rows) if (!seen.has(r.uid)) { const gid = gidOf({ srv: r.srv ? JSON.parse(r.srv) : null }, account.id); if (gid) lost.push(gid); }
    }
    for (const part of chunks(lost, 100)) await resolve(account, part);
    if (!row.dropped) await folders.save(row, { json: { check: undefined, checked: started } });
    return true;
  }
  /** Messages known only by id: ask for them and store them in the folder they are in. */
  async function fetchInto(account, row, gids) {
    await alone(account.id, async () => {
      const got = await graph(account.id).batch(gids.map((x) => ({ method: 'GET', url: whole(row, x) }))), at = new Map();
      for (const { data, error } of got) {
        if (error) { if (error.code === 'notfound') continue; throw error; }
        const where = data.parentFolderId ? await folders.byPath(account.id, data.parentFolderId) : row;
        if (where) { if (!at.has(where)) at.set(where, []); at.get(where).push(data); }
      }
      for (const [where, list] of at) await absorb(account, where, list);
    });
  }

  /** The next older messages of a folder. */
  async function older(account, row, { top = sizes.older, floor = 0, urgent = false } = {}) {
    const g = graph(account.id), from = row.lowest === null || row.lowest === undefined ? Date.now() + DAY : row.lowest;
    if (row.lowest === 0) return { more: false, stored: 0 };
    const ask = { $select: SELECT, $orderby: 'receivedDateTime desc', $top: top, $filter: `receivedDateTime le ${iso(from)}${floor ? ` and receivedDateTime ge ${iso(floor)}` : ''}` };
    let url = `${folderUrl(row)}/messages?${query({ ...ask, $expand: EXPAND })}`, stored = 0;
    for (let n = 0; url && n < 200; n++) {
      const page = await alone(account.id, async () => {
        let data;
        try { data = await g.get(url, { urgent }); } catch (e) { if (n || !unknownQuery(e)) throw e; data = await g.get(`${folderUrl(row)}/messages?${query(ask)}`, { urgent }); }
        const got = await absorb(account, row, data?.value || []);
        const dates = (data?.value || []).map(receivedAt).filter(Boolean), end = !data?.['@odata.nextLink'];
        await folders.save(row, { lowest: end ? floor : Math.min(from, ...dates), ...(end && !floor && { complete: 1 }) });
        return { ...got, next: data?.['@odata.nextLink'] };
      });
      stored += page.stored;
      url = page.next;
      if (stored) break;
    }
    return { more: !!url, stored };
  }

  /** The whole message as it was sent. */
  const source = async (id, gid) => (await graph(id).call('GET', `${messageUrl(gid)}/$value`, { bytes: true, urgent: true, timeout: 300000 })).data;

  /** Mail that was sent from here and whose copy in Sent has not been recognised yet. False when there is none. */
  async function claimSent(account) {
    const rows = await db.all("SELECT m.id, m.msgid FROM messages m WHERE m.account = ? AND m.folder = 'sent' AND m.srv IS NULL AND m.deleted = 0 AND m.msgid IS NOT NULL AND m.date > ? AND NOT EXISTS (SELECT 1 FROM places p WHERE p.message = m.id) ORDER BY m.date DESC LIMIT 40", [account.id, Date.now() - 3 * DAY]);
    if (!rows.length) return false;
    const row = await folders.byUi(account.id, 'sent');
    if (!row) return false;
    await alone(account.id, async () => {
      const got = await graph(account.id).batch(rows.map((r) => ({ method: 'GET', url: byMsgid(folderUrl(row), r.msgid, SELECT) })));
      await absorb(account, row, got.flatMap((x) => x.data?.value || []));
    });
    return true;
  }

  /** Places whose message was never written, because the app stopped in between. */
  const heal = (id) => db.run(['DELETE FROM places WHERE folder IN (SELECT id FROM folders WHERE account = ?) AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = places.message)', [id]]);

  return { alone, passing, absorb, folder, older, resolve, settle, sweep, source, claimSent, heal, forget, fetchInto, wanted };
}
/** Find a message by its Message-ID. */
export const byMsgid = (at, msgid, select) => `${at}/messages?${query({ $filter: `internetMessageId eq '<${String(msgid).replace(/^<|>$/g, '').replace(/'/g, "''")}>'`, $select: select, $top: 5 })}`;

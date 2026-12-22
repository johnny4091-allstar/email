// Putting a complete message into a mailbox: drafts, and mail that comes from another account.
//
// Graph takes a complete MIME message only as a new draft. For everything else the message is described field by field.
// The mark "this is not a draft" (PidTagMessageFlags) and the dates can only be given while the message is created, and
// from 31 December 2026 text, people and extended properties of mail that is not a draft cannot be changed any more. So
// all of it goes into the one request that creates the message, the files too as long as they fit.
//
// A lost answer must not lead to a second copy. Every upload is noted before it starts (`meta`) and the copy carries a
// random token, by which it is found again.
import PostalMime from 'postal-mime';
import { MailError, newId, sleep } from '../util.js';
import { digest, latin1, toBase64, toBytes, utf8 } from '../mime/bytes.js';
import { bare, headersOf, idsIn, oneLine, people, peopleIn } from '../mime/message.js';
import { cleanType, safeName } from '../mime/names.js';
import { tuning } from './client.js';
import { SELECT, editedElsewhere, factsOf, messageUrl, query, threadOf } from './entry.js';
import { folderUrl } from './folders.js';
import { discardSql, discarded, discards, gidOf, known, putPlaces, uidOf, writer } from './places.js';
import { byMsgid, uploading } from './pull.js';

const FLAGS = 'Integer 0x0E07', RECEIVED = 'SystemTime 0x0E06', SUBMITTED = 'SystemTime 0x0039', REPLY = 'String 0x1042', REFERENCES = 'String 0x1039', HEADERS = 'String 0x007D';
const TOKEN = 'String {5f3b7c1e-2a94-4d0b-9b7e-6c1d8e42a7f3} Name upload'; // our own mark
const MIME_MAX = 2900000;    // bytes that still fit a 4 MB request as base64
const REQUEST_MAX = 3700000; // Graph takes 4 MB
const SMALL_FILE = 2900000;  // larger ones need an upload session
const FILE_MAX = 150 * 1048576;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

/** What a message consists of, as Graph wants to hear it. */
export async function dissect(raw) {
  const mail = await new PostalMime({ forceRfc822Attachments: true }).parse(raw), heads = headersOf(raw), first = (k) => heads.get(k)?.[0], type = first('content-type') || '';
  const files = (mail.attachments || []).map((a, i) => ({
    name: safeName(a.filename, a.mimeType, `Attachment ${i + 1}`), type: cleanType(a.mimeType), bytes: toBytes(a.content), cid: bare(a.contentId), inline: a.disposition === 'inline' || (!!a.related && !!a.contentId),
  }));
  return {
    files, html: mail.html || '', text: mail.text || '', subject: oneLine(mail.subject, 2000), msgid: bare(first('message-id')),
    from: people(mail.from)[0], sender: people(mail.sender)[0], to: people(mail.to), cc: people(mail.cc), bcc: people(mail.bcc), replyTo: people(mail.replyTo),
    date: Date.parse(first('date') || '') || 0, importance: /^\s*(high|low)/i.exec(first('importance') || '')?.[1].toLowerCase() || ({ 1: 'high', 2: 'high', 4: 'low', 5: 'low' }[parseInt(first('x-priority'), 10)] ?? 'normal'),
    inReplyTo: idsIn(first('in-reply-to'))[0], references: idsIn(heads.get('references')?.join(' ')), receipt: !!first('disposition-notification-to'),
    headerText: headerText(raw), sealed: /^\s*(multipart\/(signed|encrypted)|application\/(x-)?pkcs7-mime)/i.test(type),
  };
}
function headerText(raw) {
  const s = latin1(raw, 0, Math.min(raw.length, 32000)), end = /\r?\n\r?\n/.exec(s);
  return (end ? s.slice(0, end.index) : '').replace(/\u0000/g, '');
}
const person = (p) => ({ emailAddress: { ...(p.name && { name: p.name }), address: p.email } });
const persons = (list) => list.filter((p) => p.email).map(person);
const fileOf = (f) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.name, contentType: f.type, isInline: f.inline, ...(f.cid && { contentId: f.cid }), contentBytes: toBase64(f.bytes) });

/** The fields every message has, also a draft that is about to be sent. */
export function describe(m, extra = []) {
  const props = [...(m.inReplyTo ? [[REPLY, `<${m.inReplyTo}>`]] : []), ...(m.references.length ? [[REFERENCES, m.references.map((x) => `<${x}>`).join(' ')]] : []), ...extra];
  return {
    subject: m.subject, body: m.html ? { contentType: 'html', content: m.html } : { contentType: 'text', content: m.text }, importance: m.importance,
    toRecipients: persons(m.to), ccRecipients: persons(m.cc), bccRecipients: persons(m.bcc), ...(m.replyTo.length && { replyTo: persons(m.replyTo) }), ...(m.from?.email && { from: person(m.from) }),
    ...(m.msgid && { internetMessageId: `<${m.msgid}>` }), ...(m.receipt && { isReadReceiptRequested: true }),
    ...(props.length && { singleValueExtendedProperties: props.map(([id, value]) => ({ id, value: String(value) })) }),
  };
}
/** Which files go along with the message, and which follow. `used` is the size of everything else in the request. */
export function divide(files, used = 0) {
  let room = (REQUEST_MAX - used) * 0.73; // base64 makes them a third larger
  const along = [], after = [];
  for (const f of files) if (f.bytes.length <= room) { room -= f.bytes.length; along.push(f); } else after.push(f);
  return { along, after };
}
/** Add files to a message that exists already. */
export async function attach(g, gid, files) {
  for (const f of files) {
    if (f.bytes.length > FILE_MAX) throw new MailError('toobig', `The file "${f.name}" is larger than 150 MB. Microsoft does not take files of that size in mail.`);
    if (f.bytes.length < SMALL_FILE) { await g.post(`${messageUrl(gid)}/attachments`, fileOf(f), { once: true, timeout: tuning.transfer }); continue; }
    const s = await g.post(`${messageUrl(gid)}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: 'file', name: f.name, size: f.bytes.length, contentType: f.type, isInline: f.inline, ...(f.cid && { contentId: f.cid }) } });
    if (!s?.uploadUrl) throw new MailError('server', 'Microsoft did not take the attachments. It will be tried again.');
    await g.upload(s.uploadUrl, f.bytes);
  }
  const have = (await g.get(`${messageUrl(gid)}/attachments?${query({ $select: 'id', $top: 500 })}`))?.value || [];
  return have.length;
}
export { fileOf, MIME_MAX };
/** A complete MIME message as a new draft. */
export const createDraft = (g, raw, options) => g.call('POST', '/me/messages', { body: utf8(toBase64(raw)), type: 'text/plain', once: true, timeout: tuning.transfer, ...options }).then((r) => r.data);

/** Flags in either form the parts use: ['\\Seen', …] or { unread, flagged, answered }. */
function readFlags(flags = []) {
  if (!Array.isArray(flags) && !(flags instanceof Set)) return { unread: !!flags.unread, flagged: !!flags.flagged, answered: !!flags.answered };
  const has = (f) => [...flags].some((x) => String(x).toLowerCase() === f);
  return { unread: !has('\\seen'), flagged: has('\\flagged'), answered: has('\\answered') };
}

export function createUpload(ctx, { graph, folders, pull }) {
  const { db, store } = ctx, { still } = writer(ctx), active = new Set();

  /** Upload a message into a folder of the interface and note its place for the message `message`. */
  async function append(account, ui, raw, { flags, date, message, moved = false } = {}) {
    const bytes = toBytes(raw), key = message && uploading(message), job = () => run(account, ui, bytes, readFlags(flags), date, message, key, moved);
    if (!message) return job();
    return ctx.lock(`graph:append:${message}`, async () => { active.add(key); try { return await job(); } finally { active.delete(key); } });
  }
  async function run(account, ui, raw, flags, date, message, key, moved) {
    const g = graph(account.id), row = await folders.target(account, ui), draft = row?.role === 'drafts';
    if (!row) throw new MailError('notfound', 'The folder for this message no longer exists.');
    const mail = !draft || raw.length > MIME_MAX ? await dissect(raw) : { msgid: bare(headersOf(raw).get('message-id')?.[0]), files: [] };
    if (!draft && mail.sealed) throw new MailError('unsupported', 'This message is signed or encrypted. Microsoft would only store a changed copy of it, so it stays where it is.');
    let note = key ? await db.meta(key) : null, made = null;
    if (note && note.account !== account.id) note = null;
    const name = await digest(raw);
    if (note) made = await rescue(g, row, note, mail.msgid, name);
    if (!made) {
      const mime = draft && raw.length <= MIME_MAX, { along, after } = divide(mail.files, mime ? 0 : JSON.stringify(describe(mail)).length + mail.headerText.length * 2);
      note = { account: account.id, folder: ui, token: newId('u'), name, whole: !after.length, at: Date.now(), ...(mime && { mime }) };
      const save = (patch) => { Object.assign(note, patch); return key ? db.setMeta(key, note) : null; };
      await save({});
      try { made = mime ? await createDraft(g, raw) : await create(g, row, mail, along, { draft, flags, date, token: note.token }); } catch (e) {
        if (!e.maybe) { if (key) await clear(key); throw e; }
        made = await search(g, row, note, mail.msgid); // did it arrive?
        if (!made) throw e; // the note stays, so the next attempt looks again first
      }
      if (!made?.id) throw new MailError('server', 'Microsoft sent an answer the app could not read. It will be tried again.');
      await save({ gid: made.id });
      try {
        if (!draft && made.isDraft) throw new MailError('unsupported', 'Microsoft would only store this message as a draft, so it stays where it is.');
        if (after.length && (await attach(g, made.id, after)) < mail.files.length) throw new MailError('server', 'Not all attachments reached Microsoft. It will be tried again.');
      } catch (e) {
        if ((await drop(g, made.id)) && key) await clear(key); // only our own, incomplete copy
        throw e;
      }
      await save({ whole: true });
    }
    if (note.mime) made = await keepBcc(g, made, raw);
    await pull.alone(account.id, () => still(async (put) => {
      const r = message ? await store.row(message) : null, old = gidOf(r, account.id);
      if (!r) { if (message && draft) await db.run(discardSql(account.id, made.id, factsOf(made, account.id, row.ui))); return; } // deleted here meanwhile
      // What the copy really has, not what was asked for: a rescued one was made with the flags of that time. A difference is sent afterwards.
      const facts = { unread: flags.unread, flagged: flags.flagged, ...factsOf(made, account.id, row.ui, r.srv), ...(draft && { unread: false }), answered: flags.answered };
      if (!draft) Object.assign(facts, { draft: undefined, sum: undefined, mod: undefined });
      await db.run(...(await putPlaces(db, account.id, row.id, [[made.id, message]])), ...(old && old !== made.id ? [discardSql(account.id, old, r.srv)] : []));
      if (r.deleted) { await db.run(['UPDATE messages SET srv = ? WHERE id = ?', [JSON.stringify({ ...r.srv, ...facts }), message]]); return; }
      const msgid = bare(made.internetMessageId) || mail.msgid, thread = moved && threadOf(account.id, made);
      await put([{ kind: 'set', c: 'messages', id: message, patch: { ...(thread && thread !== r.json.thread && { thread }), ...(msgid && bare(r.json.msgid) !== msgid && { msgid }), ...(r.json.local && { local: false }) }, srv: facts }]);
    }));
    if (key) await clear(key);
    await clearDiscards(account).catch((e) => ctx.log('warn', `graph: an old draft stays for now (${e.code || e.name})`));
    return { uid: uidOf(made.id) };
  }
  /** Whether Graph reads the Bcc people of a MIME message is not documented, so what is missing is told once more. */
  async function keepBcc(g, made, raw) {
    const bcc = peopleIn(headersOf(raw).get('bcc')?.join(', ')).filter((p) => p.email);
    if (!bcc.length || (made.bccRecipients || []).length >= bcc.length) return made;
    return { ...made, ...(await g.patch(messageUrl(made.id), { bccRecipients: persons(bcc) })) };
  }
  const clear = (key) => db.run(['DELETE FROM meta WHERE k = ?', [key]]);
  /** Take away a copy of our own that is of no use. False when that has to wait. */
  const drop = async (g, gid) => { try { await g.remove(messageUrl(gid)); return true; } catch (e) { return e.code === 'notfound'; } };

  /**
   * Take replaced and sent drafts off the server. Only ever a draft, and not when somebody edited it in another program
   * meanwhile: then it comes back as a message of its own, and both stay.
   */
  async function clearDiscards(account) {
    const g = graph(account.id);
    for (const d of await discards(db, account.id)) {
      if (d.after > Date.now()) continue; // it is being sent, see send.js
      let now = null;
      try { now = await g.get(`${messageUrl(d.gid)}?${query({ $select: SELECT })}`); } catch (e) { if (e.code !== 'notfound') throw e; }
      if (now?.isDraft && !editedElsewhere(now, d)) { await erase(account, [d.gid]); await db.run(discarded(d.gid)); continue; }
      await db.run(discarded(d.gid));
      const at = now && (await folders.byPath(account.id, now.parentFolderId));
      if (at) await pull.alone(account.id, () => pull.absorb(account, at, [now]));
    }
  }
  /**
   * Delete for good. Exchange keeps deleted mail recoverable for a while by itself. Should it only have gone to Deleted
   * Items, it is deleted from there too. Returns the ids that are gone for sure; throws when Graph cannot be reached.
   */
  async function erase(account, gids) {
    const g = graph(account.id), done = new Set(), trash = await folders.byUi(account.id, 'trash');
    const remove = async (list) => {
      const got = await g.batch(list.map((x) => ({ method: 'DELETE', url: messageUrl(x) })));
      list.forEach((x, i) => { if (!got[i].error || got[i].error.code === 'notfound') done.add(x); });
      return got.find((r) => r.error?.retry)?.error;
    };
    let problem = await remove(gids);
    const ask = [...done], left = await g.batch(ask.map((x) => ({ method: 'GET', url: `${messageUrl(x)}?$select=id,parentFolderId` }))), again = ask.filter((_, i) => left[i].data && trash && left[i].data.parentFolderId === trash.path);
    if (again.length) problem = (await remove(again)) || problem;
    if (problem && !done.size) throw problem;
    return done;
  }
  /** An upload was interrupted. Use the copy when it is complete, take it away when it is not. */
  async function rescue(g, row, note, msgid, name) {
    let made = null;
    if (note.gid) { try { made = await g.get(`${messageUrl(note.gid)}?${query({ $select: SELECT })}`); } catch (e) { if (e.code !== 'notfound') throw e; } } else made = await search(g, row, note, msgid);
    if (made && !(note.whole && note.name === name)) { if (!(await drop(g, made.id))) throw new MailError('server', 'Microsoft has a problem at the moment. It will be tried again.'); return null; }
    return made;
  }
  /** Look for a copy whose answer got lost: by our token, a MIME draft by its Message-ID and the time it was made. */
  async function search(g, row, note, msgid) {
    const url = note.mime ? msgid && `${byMsgid(folderUrl(row), msgid, `${SELECT},createdDateTime`)}` : `${folderUrl(row)}/messages?${query({ $filter: `singleValueExtendedProperties/Any(ep: ep/id eq '${TOKEN}' and ep/value eq '${note.token}')`, $select: SELECT, $top: 2 })}`;
    for (let i = 0; url && i < 3; i++) {
      if (i) await sleep(tuning.backoff[i - 1]);
      const list = (await g.get(url))?.value || [], have = await known(db, note.account, list.map((m) => m.id));
      const hit = list.find((m) => (!note.mime ? true : !have.has(m.id) && Date.parse(m.createdDateTime) > note.at - 120000));
      if (hit) return hit;
    }
    return null;
  }

  async function create(g, row, mail, along, { draft, flags, date, token }) {
    const at = date ? +new Date(date) : mail.date || Date.now(), sent = mail.date || at;
    const marks = [[TOKEN, token], ...(draft ? [] : [[FLAGS, flags.unread ? 0 : 1], [RECEIVED, iso(at)], [SUBMITTED, iso(sent)]])], headers = !draft && mail.headerText ? [[HEADERS, mail.headerText]] : [];
    const body = (extra) => ({ ...describe(mail, [...marks, ...extra]), isRead: draft || !flags.unread, flag: { flagStatus: flags.flagged ? 'flagged' : 'notFlagged' }, ...(!draft && (mail.sender || mail.from)?.email && { sender: person(mail.sender || mail.from) }), ...(along.length && { attachments: along.map(fileOf) }) });
    const post = (extra) => g.post(`${folderUrl(row)}/messages`, body(extra), { once: true, timeout: tuning.transfer });
    try { return await post(headers); } catch (e) { if (e.maybe || e.detail?.status !== 400 || !headers.length) throw e; return post([]); } // the original headers are welcome, but not needed
  }
  /** Uploads that were cut off and that nobody has asked for again. */
  async function tidy(account) {
    for (const { k, v } of await db.all(`SELECT k, v FROM meta WHERE k LIKE '${uploading('%')}'`)) {
      const note = JSON.parse(v), age = Date.now() - note.at;
      if (note.account !== account.id || active.has(k) || age < 10 * 60000) continue;
      if (note.gid && !note.whole) { if (await drop(graph(account.id), note.gid)) await clear(k); continue; }
      if (age < 864e5) continue;
      await clear(k);
      const row = await folders.byUi(account.id, note.folder);
      if (row) await folders.save(row, { json: { check: true } }); // its copy, if there is one, is found by comparing the folder
    }
  }
  return { append, erase, clearDiscards, tidy };
}

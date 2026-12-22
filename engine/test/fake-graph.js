// A mailbox that answers like Microsoft Graph v1.0, for tests. Written from the documentation, not from a real account.
//
// What it takes from the documentation:
//   - ids: only with Prefer: IdType="ImmutableId" does a message keep its id when it moves. Without it other ids are given,
//     which are no use later, so a request that forgets the header is found out.
//   - delta per folder: pages with nextLink, the last one with deltaLink; $filter only receivedDateTime ge/gt (then at most
//     5,000 messages), $orderby only receivedDateTime desc, no $search; items come again and in any order; what left the
//     folder is @removed; with `rules.thin` a changed message comes with the changed fields only; tokens end with 410 syncStateNotFound.
//   - at most 4 requests at once per mailbox, else 429 with Retry-After; $batch takes 20 and each one can fail alone; 401
//     for a token that is not known; requests over 4 MB get 413.
//   - MIME (base64, text/plain) goes to POST /me/messages, always as a draft, and to /me/sendMail. Not into a folder.
//   - a message that is not a draft from the start is made with PidTagMessageFlags 0x0E07; after creation neither that nor
//     subject, body, people and extended properties of such a message can be changed (the rule from 31 December 2026).
//   - sending answers 202 at once; the message stands in Drafts for a moment and then in Sent Items.
// What it only assumes, because the documentation does not say:
//   - POST to a folder with 0x0E07 gives a message that is not a draft and keeps 0x0E06/0x0039 as its dates
//     (`rules.draftsOnly` makes a draft of it all the same).
//   - files can be added to such a message afterwards (`rules.filesLater = false` refuses that).
//   - the Message-ID of the MIME text is kept by sendMail and by drafts (`rules.keepsMessageId = false` gives a new one).
//   - DELETE takes a message away at once (`rules.deleteTo`: 'trash' or 'recoverable' keeps it there first).
//   - Bcc lines of a MIME draft are read (`rules.readsBcc = false` ignores them).
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import PostalMime from 'postal-mime';
import { nodeHost } from '../host/node.js';
import { createEngine } from '../src/index.js';
import { tuning } from '../src/graph/client.js';
import { pace } from '../src/graph/index.js';

const WELL = { msgfolderroot: 'Top of Information Store', inbox: 'Inbox', drafts: 'Drafts', sentitems: 'Sent Items', deleteditems: 'Deleted Items', junkemail: 'Junk Email', archive: 'Archive', outbox: 'Outbox', recoverableitemsdeletions: 'Deletions' };
const FIELDS = new Set('id,subject,bodyPreview,body,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,sentDateTime,createdDateTime,lastModifiedDateTime,isRead,isDraft,flag,importance,inferenceClassification,conversationId,internetMessageId,hasAttachments,parentFolderId,internetMessageHeaders,meetingMessageType,isReadReceiptRequested,changeKey,categories'.split(','));
const FROZEN = ['subject', 'body', 'from', 'sender', 'toRecipients', 'ccRecipients', 'bccRecipients', 'replyTo', 'internetMessageId', 'singleValueExtendedProperties'];
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
class Problem extends Error { constructor(status, code, headers = {}, inner = null) { super(code); Object.assign(this, { status, code, headers, inner }); } }
const person = (p) => ({ emailAddress: { name: p?.name || p?.address || '', address: p?.address || '' } });

export class FakeGraph {
  constructor() {
    this.token = 'token-1'; this.epoch = 1; this.seq = 0; this.n = 0; this.busy = 0; this.mostBusy = 0;
    this.folders = new Map(); this.messages = new Map(); this.events = []; this.cursors = new Map(); this.sessions = new Map();
    this.requests = []; this.sent = []; this.faults = []; this.trouble = []; this.sendDelay = 30; this.limit = 4; this.cap = 5000; this.mostPage = 1000;
    this.rules = { filesLater: true, keepsMessageId: true, deleteTo: null, readsBcc: true, extras: true };
    for (const [well, name] of Object.entries(WELL)) this.folder(name, { well, parent: well === 'msgfolderroot' ? null : 'msgfolderroot', hidden: well === 'recoverableitemsdeletions' });
  }

  // --- the mailbox, changed from the outside -----------------------------------------------------------------
  at(ref) { const f = this.folders.get(ref) || [...this.folders.values()].find((x) => x.well === ref); if (!f) throw new Problem(404, 'ErrorItemNotFound'); return f; }
  folder(name, { well = null, parent = 'msgfolderroot', hidden = false, search = false } = {}) {
    const f = { id: `AQF-${(well || name).replace(/\W/g, '')}-${++this.n}==`, name, well, parent: parent && this.at(parent).id, hidden, search };
    this.folders.set(f.id, f);
    return f;
  }
  touch(m, folder = m.folder, removed = false, what = '') { this.events.push({ seq: ++this.seq, folder, id: m.id, removed, what }); m.modified = Date.now(); }
  /** Put a message in a folder, as if it had arrived or been there all along. */
  add(folder, x = {}) {
    const n = ++this.n, at = x.at ?? Date.now() - n, id = `AAkALg${String(n).padStart(8, '0')}-EWg0A==`, msgid = x.msgid ?? `m${n}@example.test`;
    const from = x.from || { name: 'Bob Example', address: 'bob@example.test' }, to = x.to || [{ name: 'Ann', address: 'ann@outlook.test' }];
    const m = {
      id, folder: this.at(folder).id, subject: x.subject ?? `Message ${n}`, text: x.text ?? `Text of message ${n}`, html: x.html || '', from, sender: x.sender || from, to, cc: x.cc || [], bcc: x.bcc || [], replyTo: x.replyTo || [], msgid,
      at, sentAt: x.sentAt ?? at, created: Date.now(), modified: Date.now(), read: !!x.read, flag: x.flag ? 'flagged' : 'notFlagged', draft: !!x.draft, importance: x.importance || 'normal', focus: x.focus || 'focused',
      conversation: x.conversation || `conv-${(x.subject ?? `Message ${n}`).replace(/^(re|fwd?): */i, '')}`, headers: x.headers || [], files: x.files || [], props: x.props || {}, raw: x.raw || null, verb: x.verb || 0, type: x.type, token: x.token,
    };
    this.messages.set(id, m);
    this.touch(m);
    return m;
  }
  move(m, folder) { const from = m.folder; m.folder = this.at(folder).id; if (from !== m.folder) { this.touch(m, from, true); this.touch(m); } }
  set(m, patch) { Object.assign(m, patch); this.touch(m, m.folder, false, 'fields'); }
  purge(m) { this.messages.delete(m.id); this.touch(m, m.folder, true); }
  /** A move that delta does not tell, a known fault of Graph with immutable ids. */
  moveSilently(m, folder) { m.folder = this.at(folder).id; }
  in(folder) { const { id } = this.at(folder); return [...this.messages.values()].filter((m) => m.folder === id).sort((a, b) => b.at - a.at); }
  expire() { this.epoch++; }

  // --- trouble -----------------------------------------------------------------------------------------------------
  /** act: { status, code, headers } | 'cut' (nothing happens) | 'cut after' (it happens, the answer gets lost) | { delay } */
  fault(test, act, times = 1) { this.faults.push({ test: typeof test === 'function' ? test : (r) => test.test(`${r.method} ${r.path}`), act, times }); }
  #fault(r) { const f = this.faults.find((x) => x.times > 0 && x.test(r)); if (f) f.times--; return f?.act; }

  async start() {
    this.server = http.createServer((req, res) => this.#serve(req, res).catch((e) => { this.trouble.push(e); res.destroy(); }));
    await new Promise((r) => { this.server.listen(0, '127.0.0.1', r); });
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
    this.base = `${this.origin}/v1.0`;
    return this;
  }
  stop() { this.server.closeAllConnections(); return new Promise((r) => { this.server.close(r); }); }

  async #serve(req, res) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), url = new URL(req.url, this.origin), auth = req.headers.authorization, upload = url.pathname.startsWith('/upload/');
    const r = { method: req.method, path: url.pathname.replace('/v1.0', ''), search: url.searchParams, headers: req.headers, body, immutable: /IdType="ImmutableId"/.test(req.headers.prefer || ''), page: Number(/maxpagesize=(\d+)/.exec(req.headers.prefer || '')?.[1]) || null };
    this.requests.push({ method: r.method, path: r.path, query: decodeURIComponent(url.search), auth, immutable: r.immutable, size: body.length });
    const answer = (status, data, headers = {}) => {
      const bytes = data === null || data === undefined ? '' : Buffer.isBuffer(data) || data instanceof Uint8Array ? data : JSON.stringify(data);
      res.writeHead(status, { 'content-type': bytes instanceof Uint8Array ? 'text/plain' : 'application/json', ...headers }); res.end(bytes);
    };
    const weight = r.path === '/$batch' ? 4 : 1;
    if (!upload && this.busy + weight > this.limit) { this.throttled = (this.throttled || 0) + 1; return answer(429, this.#error(new Problem(429, 'ApplicationThrottled')), { 'retry-after': '1' }); }
    if (!upload) { this.busy += weight; this.mostBusy = Math.max(this.mostBusy, this.busy); }
    try {
      const act = this.#fault(r);
      if (act === 'cut') return res.destroy();
      if (act?.delay) await sleep(act.delay);
      if (act?.status) return answer(act.status, this.#error(new Problem(act.status, act.code || 'Fault', {}, act.inner)), act.headers);
      if (upload) { if (auth) this.trouble.push(new Error('A token was sent to an upload address')); return this.#upload(r, url, answer, act, res); }
      if (auth !== `Bearer ${this.token}`) return answer(401, this.#error(new Problem(401, 'InvalidAuthenticationToken')));
      if (body.length > 4 * 1048576) return answer(413, this.#error(new Problem(413, 'RequestEntityTooLarge')));
      const out = await this.#answer(r);
      if (act === 'cut after') return res.destroy();
      return answer(out.status || 200, out.data, out.headers);
    } catch (e) { if (!(e instanceof Problem)) throw e; return answer(e.status, this.#error(e), e.headers); } finally { if (!upload) this.busy -= weight; }
  }
  #error(e) { return { error: { code: e.inner ? 'generalException' : e.code, message: `Secret server chatter about ${e.code}`, innerError: { ...(e.inner && { code: e.inner }), date: iso(Date.now()), 'request-id': 'r-1' } } }; }

  async #answer(r) {
    const { method, path } = r, seg = path.split('/').filter(Boolean).map(decodeURIComponent), json = () => { try { return r.json ?? JSON.parse(r.body.toString('utf8')); } catch { throw new Problem(400, 'RequestBodyRead'); } };
    if (path === '/$batch') return this.#batch(json(), r);
    if (seg[0] !== 'me') throw new Problem(400, 'BadRequest');
    if (seg[1] === 'sendMail' && method === 'POST') { const m = await this.#mime(r, 'drafts'); this.#send(m, m.raw); return { status: 202 }; }
    if (seg[1] === 'mailFolders') return this.#folders(r, seg.slice(2), json);
    if (seg[1] === 'messages') return this.#messages(r, seg.slice(2), json);
    throw new Problem(404, 'ResourceNotFound');
  }
  async #batch({ requests }, r) {
    if (!Array.isArray(requests) || !requests.length || requests.length > 20) throw new Problem(400, 'BadRequest');
    const responses = [];
    for (const q of requests) {
      const url = new URL(q.url.replace(/^\//, 'http://x/')), one = { method: q.method, path: url.pathname, search: url.searchParams, json: q.body, body: Buffer.alloc(0), headers: q.headers || {}, immutable: /ImmutableId/.test(q.headers?.Prefer || ''), page: null };
      if (q.body && !/json/.test(q.headers?.['Content-Type'] || '')) throw new Problem(400, 'BadRequest');
      this.requests.push({ method: one.method, path: one.path, query: decodeURIComponent(url.search), batch: true, immutable: one.immutable, auth: r.headers.authorization });
      const act = this.#fault({ ...one, batch: true });
      try {
        if (act?.status) throw new Problem(act.status, act.code || 'Fault', act.headers);
        const out = await this.#answer(one);
        responses.push({ id: q.id, status: out.status || 200, headers: {}, ...(out.data !== undefined && { body: out.data }) });
      } catch (e) { if (!(e instanceof Problem)) throw e; responses.push({ id: q.id, status: e.status, headers: e.headers, body: this.#error(e) }); }
    }
    return { data: { responses: responses.reverse() } }; // the order is not promised
  }

  // --- folders ----------------------------------------------------------------------------------------------------
  #showFolder(f) {
    const inside = [...this.messages.values()].filter((m) => m.folder === f.id);
    return { ...(f.search && { '@odata.type': '#microsoft.graph.mailSearchFolder' }), id: f.id, displayName: f.name, parentFolderId: f.parent, childFolderCount: [...this.folders.values()].filter((x) => x.parent === f.id && !x.hidden).length, totalItemCount: inside.length, unreadItemCount: inside.filter((m) => !m.read).length, isHidden: f.hidden };
  }
  #folders(r, seg, json) {
    const { method } = r, list = (parent) => this.#page(r, [...this.folders.values()].filter((f) => f.parent === parent && !f.hidden).sort((a, b) => a.name.localeCompare(b.name)).map((f) => this.#showFolder(f)), 10);
    const make = (parent) => { const { displayName } = json(); if (!displayName) throw new Problem(400, 'ErrorInvalidRequest'); if ([...this.folders.values()].some((f) => f.parent === parent && f.name.toLowerCase() === displayName.toLowerCase())) throw new Problem(409, 'ErrorFolderExists'); return { status: 201, data: this.#showFolder(this.folder(displayName, { parent })) }; };
    const root = this.at('msgfolderroot').id;
    if (!seg.length) return method === 'POST' ? make(root) : list(root);
    const f = this.at(seg[0]);
    if (seg[1] === 'childFolders') return method === 'POST' ? make(f.id) : list(f.id);
    if (seg[1] === 'messages' && seg[2] === 'delta') return this.#delta(r, f);
    if (seg[1] === 'messages') { if (method === 'POST') { if (!r.json && !/json/.test(r.headers['content-type'] || '')) throw new Problem(400, 'UnableToDeserializePostBody'); return { status: 201, data: this.#show(this.#create(json(), f), r) }; } return this.#list(r, (m) => m.folder === f.id); }
    if (seg[1] === 'move' && method === 'POST') {
      const to = this.at(json().destinationId);
      if ([...this.folders.values()].some((x) => x !== f && x.parent === to.id && x.name.toLowerCase() === f.name.toLowerCase())) throw new Problem(409, 'ErrorFolderExists');
      f.parent = to.id;
      return { status: 201, data: this.#showFolder(f) };
    }
    if (method === 'GET') return { data: this.#showFolder(f) };
    if (f.well) throw new Problem(400, 'ErrorDeleteDistinguishedFolder');
    if (method === 'PATCH') { f.name = json().displayName; return { data: this.#showFolder(f) }; }
    if (method === 'DELETE') {
      const drop = (x) => { for (const c of [...this.folders.values()].filter((y) => y.parent === x.id)) drop(c); for (const m of [...this.messages.values()].filter((y) => y.folder === x.id)) this.purge(m); this.folders.delete(x.id); };
      this.deletedFolders = [...(this.deletedFolders || []), { name: f.name, messages: [...this.messages.values()].filter((m) => m.folder === f.id).length }];
      drop(f);
      return { status: 204 };
    }
    throw new Problem(405, 'MethodNotAllowed');
  }

  // --- reading ---------------------------------------------------------------------------------------------------------
  #show(m, r) {
    const q = r.search, select = q.get('$select')?.split(','), expand = q.get('$expand');
    for (const k of select || []) if (!FIELDS.has(k)) throw new Problem(400, 'RequestBroker--ParseUri');
    if (expand && !this.rules.extras) throw new Problem(400, 'ErrorInvalidRequest');
    const all = {
      id: r.immutable ? m.id : `changeable-${m.id}`, subject: m.subject, bodyPreview: (m.text || m.html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 255), body: { contentType: m.html ? 'html' : 'text', content: m.html || m.text },
      from: person(m.from), sender: person(m.sender), toRecipients: m.to.map(person), ccRecipients: m.cc.map(person), bccRecipients: m.bcc.map(person), replyTo: m.replyTo.map(person), receivedDateTime: iso(m.at), sentDateTime: iso(m.sentAt), createdDateTime: iso(m.created), lastModifiedDateTime: iso(m.modified),
      isRead: m.read, isDraft: m.draft, flag: { flagStatus: m.flag }, importance: m.importance, inferenceClassification: m.focus, conversationId: m.conversation, internetMessageId: `<${m.msgid}>`, hasAttachments: m.files.some((f) => !f.isInline), parentFolderId: m.folder,
      ...(select?.includes('internetMessageHeaders') && { internetMessageHeaders: m.headers }), ...(m.type && { meetingMessageType: 'meetingRequest' }),
    };
    const out = select ? Object.fromEntries(['id', ...select].filter((k) => k in all).map((k) => [k, all[k]])) : all;
    if (expand) { const wants = [...expand.matchAll(/id eq '([^']+)'/g)].map((x) => x[1]), has = { 'Integer 0x0E08': 4000 + m.text.length, ...(m.verb && { 'Integer 0x1081': m.verb }) }; const list = wants.filter((x) => x in has).map((id) => ({ id, value: String(has[id]) })); if (list.length) out.singleValueExtendedProperties = list; }
    return { '@odata.etag': 'W/"x"', ...(m.type && { '@odata.type': m.type }), ...out };
  }
  #page(r, all, standard) {
    const top = Math.min(Number(r.search.get('$top')) || r.page || standard, this.mostPage), skip = Number(r.search.get('$skip')) || 0, next = new URLSearchParams(r.search);
    next.set('$skip', String(skip + top));
    return { data: { value: all.slice(skip, skip + top), ...(skip + top < all.length && { '@odata.nextLink': `${this.base}${r.path}?${next}` }) } };
  }
  #filter(text) {
    if (!text) return () => true;
    const tests = text.split(/ and (?!ep\/)/).map((part) => {
      let m = /^receivedDateTime (ge|gt|le|lt) (\S+)$/.exec(part);
      if (m) { const t = Date.parse(m[2]), op = m[1]; return (x) => { const v = Date.parse(iso(x.at)); return op === 'ge' ? v >= t : op === 'gt' ? v > t : op === 'le' ? v <= t : v < t; }; }
      m = /^internetMessageId eq '<(.*)>'$/.exec(part); if (m) { const id = m[1].replace(/''/g, "'"); return (x) => x.msgid === id; }
      m = /^singleValueExtendedProperties\/Any\(ep: ep\/id eq '([^']+)' and ep\/value eq '([^']+)'\)$/.exec(part); if (m) return (x) => x.props[m[1]] === m[2];
      m = /^isRead eq (true|false)$/.exec(part); if (m) return (x) => x.read === (m[1] === 'true');
      if (part === "flag/flagStatus eq 'flagged'") return (x) => x.flag === 'flagged';
      throw new Problem(400, 'ErrorInvalidUrlQueryFilter');
    });
    return (x) => tests.every((t) => t(x));
  }
  #list(r, inside) {
    const q = r.search, order = q.get('$orderby'), search = q.get('$search');
    if (order && order !== 'receivedDateTime desc') throw new Problem(400, 'ErrorInvalidUrlQuery');
    if (search && (order || q.get('$filter'))) throw new Problem(400, 'SearchWithOrderBy');
    const fits = search ? this.#search(search) : this.#filter(q.get('$filter'));
    return this.#page(r, [...this.messages.values()].filter((m) => inside(m) && this.folders.get(m.folder)?.well !== 'recoverableitemsdeletions' && fits(m)).sort((a, b) => b.at - a.at).map((m) => this.#show(m, r)), 10);
  }
  /** A small part of KQL: words, "phrases", property:value, dates, AND, OR, NOT and brackets. */
  #search(given) {
    if (!/^"[\s\S]*"$/.test(given)) throw new Problem(400, 'SearchSyntax');
    const text = given.slice(1, -1).replace(/\\"/g, '\u0001'), tokens = text.match(/\(|\)|[a-zA-Z]+(?::|>=|<=|<|>)(?:\u0001[^\u0001]*\u0001|[^\s()]+)|\u0001[^\u0001]*\u0001|[^\s()]+/g) || [];
    if (/"/.test(text)) throw new Problem(400, 'SearchSyntax');
    let i = 0;
    const has = (list, v) => list.some((p) => `${p.name} ${p.address}`.toLowerCase().includes(v)), term = () => {
      const t = tokens[i++];
      if (t === '(') { const f = or(); if (tokens[i++] !== ')') throw new Problem(400, 'SearchSyntax'); return f; }
      if (t === 'NOT') { const f = term(); return (m) => !f(m); }
      const [, key, op, value] = /^([a-zA-Z]+)(:|>=|<=|<|>)(.*)$/.exec(t) || [null, null, null, t], v = value.replace(/\u0001/g, '').toLowerCase();
      if (!key) return (m) => [m.subject, m.text, m.html, m.from.name, m.from.address, ...m.to.map((p) => p.address), ...m.files.map((f) => f.name)].join(' ').toLowerCase().includes(v);
      if (key === 'received') { const day = Date.parse(v); return (m) => (op === '>=' ? m.at >= day : op === '<=' ? m.at < day + 864e5 : op === '<' ? m.at < day : m.at > day); }
      const read = { from: (m) => has([m.from], v), recipients: (m) => has([...m.to, ...m.cc, ...m.bcc], v), cc: (m) => has(m.cc, v), subject: (m) => m.subject.toLowerCase().includes(v), attachment: (m) => m.files.some((f) => f.name.toLowerCase().includes(v)), hasAttachments: (m) => m.files.length > 0 }[key];
      if (!read) throw new Problem(400, 'SearchSyntax');
      return read;
    };
    const and = () => { let f = term(); while (i < tokens.length && tokens[i] !== ')' && tokens[i] !== 'OR') { if (tokens[i] === 'AND') i++; const a = f, b = term(); f = (m) => a(m) && b(m); } return f; };
    const or = () => { let f = and(); while (tokens[i] === 'OR') { i++; const a = f, b = and(); f = (m) => a(m) || b(m); } return f; };
    return or();
  }

  // --- what changed -------------------------------------------------------------------------------------------------------
  #delta(r, f) {
    const q = r.search, size = Math.min(r.page || 10, this.mostPage), key = q.get('$deltatoken') || q.get('$skiptoken');
    if (!r.headers.prefer?.includes('ImmutableId')) this.trouble.push(new Error('delta without immutable ids'));
    let c;
    if (key) {
      const [kind, id, epoch] = key.split('.');
      if (Number(epoch) !== this.epoch) throw new Problem(410, 'syncStateNotFound', {}, this.expiry || null);
      const before = this.cursors.get(id);
      if (!before) throw new Problem(400, 'ErrorInvalidUrlQuery');
      if (kind === 's') c = { ...before }; else {
        const seen = new Map(this.events.filter((e) => e.folder === f.id && e.seq > before.seq).map((e) => [e.id, e]));
        const list = [...seen.keys()];
        const since = this.events.filter((e) => e.folder === f.id && e.seq > before.seq), thin = new Set(this.rules.thin ? list.filter((id) => since.every((e) => e.id !== id || e.what === 'fields')) : []);
        c = { ...before, seq: this.seq, thin, ids: this.restless ? [...list, ...list].reverse() : list, at: 0, changes: true };
      }
    } else {
      if (q.get('$search') || (q.get('$orderby') && q.get('$orderby') !== 'receivedDateTime desc')) throw new Problem(400, 'ErrorInvalidUrlQuery');
      if (q.get('$filter') && !/^receivedDateTime (ge|gt) \S+$/.test(q.get('$filter'))) throw new Problem(400, 'ErrorInvalidUrlQueryFilter');
      const fits = this.#filter(q.get('$filter')), ids = this.in(f.id).filter(fits).map((m) => m.id);
      c = { ids: q.get('$filter') ? ids.slice(0, this.cap) : ids, at: 0, seq: this.seq, params: [...q].filter(([k]) => ['$select', '$expand'].includes(k)) };
    }
    const search = new URLSearchParams(c.params), value = c.ids.slice(c.at, c.at + size).flatMap((id) => {
      const m = this.messages.get(id);
      if (m && m.folder === f.id) { const all = this.#show(m, { ...r, search }); return [c.thin?.has(id) ? { id: all.id, isRead: all.isRead, flag: all.flag, isDraft: all.isDraft, lastModifiedDateTime: all.lastModifiedDateTime } : all]; }
      return c.changes ? [{ '@odata.type': '#microsoft.graph.message', id, '@removed': { reason: 'deleted' } }] : [];
    });
    c.at += size;
    const id = String(++this.n), more = c.at < c.ids.length;
    this.cursors.set(id, c);
    return { data: { value, [more ? '@odata.nextLink' : '@odata.deltaLink']: `${this.base}/me/mailFolders/${encodeURIComponent(f.id)}/messages/delta?${more ? '$skiptoken=s' : '$deltatoken=d'}.${id}.${this.epoch}` } };
  }

  // --- one message ---------------------------------------------------------------------------------------------------------
  async #messages(r, seg, json) {
    const { method } = r;
    if (!seg.length) {
      if (method === 'GET') return this.#list(r, () => true);
      return { status: 201, data: this.#show(r.json || /json/.test(r.headers['content-type'] || '') ? this.#create(json(), this.at('drafts')) : await this.#mime(r, 'drafts'), r) };
    }
    const m = this.messages.get(seg[0]), what = seg[1];
    if (!m) throw new Problem(404, 'ErrorItemNotFound');
    if (!what && method === 'GET') return { data: this.#show(m, r) };
    if (!what && method === 'PATCH') {
      const b = json();
      if (!m.draft && FROZEN.some((k) => k in b)) throw new Problem(400, 'ErrorInvalidPropertySet');
      if ('isRead' in b) m.read = b.isRead;
      if (b.flag) m.flag = b.flag.flagStatus;
      if (b.bccRecipients) m.bcc = b.bccRecipients.map((p) => p.emailAddress);
      if ('subject' in b) m.subject = b.subject;
      this.touch(m);
      return { data: this.#show(m, r) };
    }
    if (!what && method === 'DELETE') {
      const to = this.rules.deleteTo, here = this.folders.get(m.folder).well;
      if (to === 'recoverable') this.move(m, 'recoverableitemsdeletions'); else if (to === 'trash' && here !== 'deleteditems') this.move(m, 'deleteditems'); else this.purge(m);
      this.deleted = [...(this.deleted || []), m.id];
      return { status: 204 };
    }
    if (what === 'move') { this.move(m, json().destinationId); return { status: 201, data: this.#show(m, r) }; }
    if (what === '$value') return { data: Buffer.from(m.raw || (await this.mimeOf(m))) };
    if (what === 'send') { if (!m.draft) throw new Problem(400, 'ErrorInvalidRequest'); this.#send(m, null); return { status: 202 }; }
    if (what === 'attachments') {
      if (method === 'GET') return this.#page(r, m.files.map(({ contentBytes, ...f }) => ({ '@odata.type': '#microsoft.graph.fileAttachment', ...f, size: f.size ?? Buffer.from(contentBytes || '', 'base64').length })), 10);
      if (!m.draft && !this.rules.filesLater) throw new Problem(400, 'ErrorInvalidPropertySet');
      if (seg[2] === 'createUploadSession') { const id = `u${++this.n}`; this.sessions.set(id, { m, item: json().AttachmentItem, parts: [], at: 0 }); return { status: 201, data: { uploadUrl: `${this.origin}/upload/${id}?secret=1`, nextExpectedRanges: ['0-'] } }; }
      const file = { id: `att-${++this.n}`, isInline: false, ...json() };
      if (Buffer.from(file.contentBytes, 'base64').length >= 3 * 1048576) throw new Problem(413, 'ErrorAttachmentSizeLimitExceeded');
      m.files.push(file);
      this.touch(m);
      return { status: 201, data: { id: file.id, name: file.name } };
    }
    throw new Problem(404, 'ResourceNotFound');
  }
  #upload(r, url, answer, act, res) {
    const s = this.sessions.get(url.pathname.split('/')[2]);
    if (!s) return answer(404, this.#error(new Problem(404, 'ErrorItemNotFound')));
    if (r.method === 'GET') return answer(200, { nextExpectedRanges: s.done ? [] : [`${s.at}-`] });
    const [, from, to, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers['content-range']).map(Number);
    if (from !== s.at || total !== s.item.size || to - from + 1 !== r.body.length || r.body.length > 4 * 1048576) return answer(416, this.#error(new Problem(416, 'InvalidRange')));
    s.parts.push(r.body); s.at = to + 1;
    if (s.at === total) { s.done = true; s.m.files.push({ id: `att-${++this.n}`, name: s.item.name, contentType: s.item.contentType, isInline: !!s.item.isInline, contentId: s.item.contentId, contentBytes: Buffer.concat(s.parts).toString('base64') }); this.touch(s.m); }
    if (act === 'cut after') return res.destroy();
    return s.done ? answer(201, null, { location: 'x' }) : answer(200, { nextExpectedRanges: [`${s.at}-`] });
  }

  // --- making and sending ----------------------------------------------------------------------------------------------------
  #create(b, folder) {
    const props = Object.fromEntries((b.singleValueExtendedProperties || []).map((p) => [p.id, p.value])), flags = props['Integer 0x0E07'], time = (k) => Date.parse(props[k] || '') || Date.now(), list = (x) => (x || []).map((p) => p.emailAddress);
    if (this.rules.refuseHeaders && props['String 0x007D']) throw new Problem(400, 'ErrorInvalidRequest');
    return this.add(folder.id, {
      subject: b.subject, html: b.body?.contentType === 'html' ? b.body.content : '', text: b.body?.contentType === 'text' ? b.body.content : '', from: b.from?.emailAddress || { name: 'Ann', address: 'ann@outlook.test' }, sender: b.sender?.emailAddress, to: list(b.toRecipients), cc: list(b.ccRecipients), bcc: list(b.bccRecipients), replyTo: list(b.replyTo),
      msgid: b.internetMessageId?.replace(/[<>]/g, ''), at: time('SystemTime 0x0E06'), sentAt: time('SystemTime 0x0039'), read: b.isRead ?? !!(Number(flags) & 1), flag: b.flag?.flagStatus === 'flagged', draft: !!this.rules.draftsOnly || flags === undefined || !!(Number(flags) & 8), importance: b.importance, props, files: (b.attachments || []).map((f) => ({ id: `att-${++this.n}`, ...f })),
    });
  }
  async #mime(r, folder) {
    if (!/text\/plain/.test(r.headers['content-type'] || '')) throw new Problem(400, 'ErrorMimeContentInvalid');
    const raw = Buffer.from(r.body.toString('latin1'), 'base64'), p = await new PostalMime().parse(raw), head = (k) => p.headers.find((h) => h.key === k)?.value, refs = head('references') || head('in-reply-to') || '';
    const parent = [...this.messages.values()].find((m) => refs.includes(`<${m.msgid}>`));
    return this.add(folder, {
      raw, subject: p.subject || '', html: p.html || '', text: p.text || '', from: p.from, to: p.to || [], cc: p.cc || [], bcc: this.rules.readsBcc ? p.bcc || [] : [], msgid: this.rules.keepsMessageId ? p.messageId?.replace(/[<>]/g, '') : undefined, at: Date.now(), draft: true, read: true, conversation: parent?.conversation,
      files: (p.attachments || []).map((a) => ({ id: `att-${++this.n}`, name: a.filename, contentType: a.mimeType, isInline: a.disposition === 'inline', contentBytes: Buffer.from(a.content).toString('base64') })),
    });
  }
  #send(m, raw) {
    this.sent.push({ id: m.id, subject: m.subject, msgid: m.msgid, to: [...m.to, ...m.cc, ...m.bcc].map((p) => p.address), files: m.files.map((f) => f.name), raw: raw && raw.toString('latin1'), m });
    const go = () => { if (!this.messages.has(m.id) || this.lost) return; m.draft = false; m.at = Date.now(); this.move(m, 'sentitems'); };
    if (this.sendDelay) setTimeout(go, this.sendDelay); else go();
  }
  /** The MIME text of a message that was described field by field. */
  async mimeOf(m) {
    const who = (list) => list.map((p) => (p.name ? `"${p.name}" <${p.address}>` : p.address)).join(', '), b = 'b-1', wrap = (s) => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');
    const head = [`From: ${who([m.from])}`, `To: ${who(m.to)}`, ...(m.cc.length ? [`Cc: ${who(m.cc)}`] : []), `Subject: ${/^[\x20-\x7e]*$/.test(m.subject) ? m.subject : `=?utf-8?B?${Buffer.from(m.subject).toString('base64')}?=`}`, `Message-ID: <${m.msgid}>`, `Date: ${new Date(m.sentAt).toUTCString()}`, ...m.headers.map((h) => `${h.name}: ${h.value}`), 'MIME-Version: 1.0'];
    const body = `Content-Type: ${m.html ? 'text/html' : 'text/plain'}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(m.html || m.text)}\r\n`;
    if (!m.files.length) return `${head.join('\r\n')}\r\n${body}`;
    return `${head.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${body}${m.files.map((f) => `--${b}\r\nContent-Type: ${f.contentType || 'application/octet-stream'}; name="${f.name}"\r\nContent-Disposition: ${f.isInline ? 'inline' : 'attachment'}; filename="${f.name}"\r\n${f.contentId ? `Content-ID: <${f.contentId}>\r\n` : ''}Content-Transfer-Encoding: base64\r\n\r\n${(f.contentBytes || '').replace(/.{76}/g, '$&\r\n')}\r\n`).join('')}--${b}--\r\n`;
  }
}

// --- an app with such mailboxes -------------------------------------------------------------------------------

Object.assign(tuning, { backoff: [5, 10, 20], longest: 3000, answer: 1500, transfer: 5000 });
export const until = async (test, what = 'something', ms = 6000) => { for (const end = Date.now() + ms; ;) { const x = await test(); if (x) return x; if (Date.now() > end) throw new Error(`Waited too long for ${what}`); await sleep(10); } };

/** One engine. `boxes`: { accountId: FakeGraph }. Without `start` nothing happens by itself, so a test decides when. */
export async function app(boxes, { dir, start = false, days = 90, platform = 'test', arrivals = {} } = {}) {
  const home = dir || mkdtempSync(join(tmpdir(), 'aero-graph-')), events = [], logs = [], arrived = [], sorted = [], first = Object.values(boxes)[0], tokens = new Map(), renewed = [];
  // All mailboxes share one address at Microsoft, but here each has its own server, so the token tells them apart.
  const shell = { log: (level, text) => logs.push(`${level} ${text}`) }, host = nodeHost({ dir: home, platform, services: { microsoft: { endpoints: { graph: first.base } } }, shell }), http = host.http;
  host.http = (url, o) => { const id = Object.keys(boxes).find((k) => o?.headers?.Authorization?.endsWith(`~${k}`)); return http(id ? url.replace(first.origin, boxes[id].origin) : url, { ...o, headers: { ...o?.headers, ...(id && { Authorization: o.headers.Authorization.slice(0, -id.length - 1) }) } }); };
  for (const b of Object.values(boxes)) b.base = first.base; // for the links in its answers
  const engine = await createEngine(host), { ctx } = engine, { store, db } = ctx, id = Object.keys(boxes)[0];
  engine.on((name, data) => events.push([name, data]));
  Object.assign(ctx.parts.accounts, {
    token: async (a) => `${tokens.get(a) || 'token-1'}~${a}`,
    rejected: async (a, service, used) => { renewed.push([a, service, used]); if (!boxes[a].token) return false; tokens.set(a, boxes[a].token); return true; },
  });
  ctx.parts.planner.syncAccount = async () => {};
  Object.assign(ctx.parts.arrivals, { sort: async (a, items) => { sorted.push(...items); return items; }, arrived: async (a, items) => { arrived.push(...items); }, ...arrivals });
  for (const a of Object.keys(boxes)) if (!(await store.account(a))) await store.apply([{ kind: 'add', c: 'accounts', item: { id: a, email: `${a}@outlook.test`, name: a, folders: [], private: { api: 'graph', auth: 'oauth', sync: { days } } } }], { from: 'server' });
  const x = {
    engine, ctx, db, store, host, id, events, logs, arrived, sorted, renewed, sync: ctx.parts.sync, dir: home,
    call: async (method, params) => { const r = await engine.call(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; },
    commit: (...ops) => x.call('commit', { ops: ops.map((o) => ({ c: 'messages', kind: 'set', ...o })) }),
    pass: async (account = id, reason = 'asked') => ctx.lock(`sync:${account}`, async () => ctx.parts.sync.syncAccount(await store.account(account), { reason })),
    account: (a = id) => store.account(a),
    all: async (folder = null, account = id) => (await db.all('SELECT json FROM messages WHERE deleted = 0 AND account = ? AND (? IS NULL OR folder = ?) ORDER BY date DESC', [account, folder, folder])).map((r) => JSON.parse(r.json)),
    subjects: async (folder, account) => (await x.all(folder, account)).map((m) => m.subject),
    find: async (subject, account) => (await x.all(null, account)).find((m) => m.subject === subject),
    folder: async (name, account) => (await store.account(account || id)).folders.find((f) => f.name === name),
    toasts: () => events.filter(([n]) => n === 'toast').map(([, d]) => d.text),
    /** Undo for deletions is over. */
    later: () => db.run(['UPDATE messages SET wait = 1 WHERE wait > 0', []]),
    /** The database must make sense whatever happened: one place per message and account, none without its message, nothing left to do. */
    check: async () => ({
      twice: (await db.all('SELECT p.message FROM places p JOIN folders f ON f.id = p.folder GROUP BY p.message, f.account HAVING COUNT(*) > 1')).length, orphans: (await db.all('SELECT * FROM places WHERE message NOT IN (SELECT id FROM messages)')).length,
      dirty: (await db.all("SELECT id FROM messages WHERE dirty = 1 AND folder NOT IN ('outbox', 'scheduled')")).length, notes: (await db.all("SELECT k FROM meta WHERE k LIKE 'graph:%'")).length,
    }),
    stop: async ({ keep = false } = {}) => { await engine.stop(); host.db.close(); if (!keep) rmSync(home, { recursive: true, force: true }); },
    restart: async (options) => { await x.stop({ keep: true }); return app(boxes, { dir: home, days, ...options }); },
  };
  if (start) { x.started = engine.start(); await x.started; }
  return x;
}
export const FINE = { twice: 0, orphans: 0, dirty: 0, notes: 0 };
export const paces = pace;

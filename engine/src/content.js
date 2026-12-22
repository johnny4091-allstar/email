// Reading and writing messages: from the bytes a server gives to what the app shows, and from what the person wrote to
// the bytes that are sent. The helpers in mime/ do the work on the text itself; this file knows where things are kept.
import { MailError, lower, same, newId, sleep } from './util.js';
import { LOCAL } from './store.js';
import { toBytes, toBase64, fromBase64, digest } from './mime/bytes.js';
import { safeName, typeFor, cleanType, runs, extension, sniff, activeSvg } from './mime/names.js';
import { contentId, pictures } from './mime/clean.js';
import { toText } from './mime/html.js';
import { previewOf } from './mime/text.js';
import { short, phishing, bare } from './mime/message.js';
import { readMessage, readEntry, finish, textOf, cardOf } from './mime/read.js';
import { buildMessage, newMessageId } from './mime/build.js';
import { createFiles } from './mime/files.js';
import { fetchPicture } from './mime/net.js';

const DAY = 86400000, RECENT = 14 * DAY, SHOW_LIMIT = 60e6, BIG = 1e6;
const gone = () => new MailError('notfound', 'This message is no longer there.', { retry: false });
const lost = (name) => new MailError('notfound', name ? `The file “${name}” is no longer available.` : 'This file is no longer available.', { retry: false });
/** Files that act when they are opened: programs, pages with scripts, documents with macros. */
const acts = (name, type) => runs(name, type) || /^(x?html?|shtml?|xht|mht|mhtml|svgz?|xsl|docm|dotm|xlsm|xltm|xlam|xlsb|pptm|potm|ppsm|ppam|sldm|iqy|one|onepkg)$/.test(extension(name));
const parse = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };

/**
 * Which file of a message that was read whole is which of the files its list entry has. A server may write names in another
 * way or number the parts differently. What cannot be told for certain is left out: a wrong file is worse than none.
 * -> Map of file -> known file
 */
function pairFiles(m, files, more) {
  const listed = m.attachments || [], known = [...listed, ...(m.inline || [])], shown = files.filter((f) => !f.inline), out = new Map();
  if (more && !known.some((k) => k.id === more.id)) known.push(more);
  const taken = new Set(), left = () => known.filter((k) => !taken.has(k)), open = () => files.filter((f) => !out.has(f)), pair = (f, k) => { out.set(f, k); taken.add(k); };
  const at = new Map([...shown.entries(), ...listed.entries()].map(([i, x]) => [x, i])), groups = (list, key) => { const g = new Map(); for (const x of list) { const k = key(x); if (k) g.set(k, g.has(k) ? null : x); } return g; };
  // From the surest sign to the weakest. A sign that two files share says nothing.
  for (const key of [(x) => x.id, (x) => x.part && `${x.part}\n${x.name}`, (x) => lower(x.cid), (x) => at.has(x) && `${at.get(x)}\n${x.name}`, (x) => x.name]) {
    const there = groups(open(), key);
    for (const [k, x] of groups(left(), key)) if (x && there.get(k)) pair(there.get(k), x);
  }
  if (shown.length === listed.length) { // as many as expected, so the rest is told by the order
    const a = shown.filter((f) => !out.has(f)), b = listed.filter((k) => !taken.has(k));
    if (a.length === b.length) a.forEach((f, i) => pair(f, b[i]));
  }
  return out;
}

export function createContent(ctx) {
  const { host, db, store, lock } = ctx;
  const files = createFiles(ctx), timers = new Set(), skip = new Map();
  let stopped = false, running = null, mostRecent = -1;

  // --- people the person knows, for the warning about forged senders -----------------------------
  const who = { people: new Set(), domains: new Set(), names: null, loaded: null };
  const shared = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|aol|icloud|me|mac|gmx|web|proton|protonmail|pm|zoho|yandex|mail|fastmail|t-online|orange|free|libero|comcast|att|verizon)\.[a-z.]+$/;
  const known = {
    person: (email) => who.people.has(lower(email)),
    // A domain says something only when it belongs to one organisation, not to a service everybody uses.
    domain: (d) => !!d && !shared.test(d) && who.domains.has(d),
  };
  async function learn() {
    const emails = [...(await db.all('SELECT email FROM people WHERE sent > 0 LIMIT 20000')).map((r) => r.email)];
    const accounts = await store.accounts();
    for (const c of await store.docs('contacts')) for (const e of [c.email, ...(c.emails || [])]) emails.push(typeof e === 'string' ? e : e?.email || e?.value);
    emails.push(...accounts.map((a) => a.email));
    who.people = new Set(emails.filter(Boolean).map(lower));
    who.domains = new Set([...who.people].map((e) => e.split('@')[1]).filter(Boolean));
    const names = [...new Set(accounts.flatMap((a) => [a.name, String(a.name || '').split(/\s+/)[0], lower(a.email).split('@')[0]]).filter((n) => n && n.length > 2))].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    who.names = names.length ? new RegExp(`(^|[\\s(,])@(${names.join('|')})(?![\\p{L}\\p{N}])`, 'iu') : null;
  }
  const knowing = () => (who.loaded ??= learn().catch((e) => { who.loaded = null; ctx.log('error', `people: ${e?.stack || e}`); }));
  knowing();

  // --- reading ------------------------------------------------------------------------------------
  const content = {
    files, known,
    /** Everything in the bytes of a message. */
    async parse(raw) { await knowing(); return readMessage(raw, { known }); },
    /** A list entry from what IMAP tells without the text. Synchronous. */
    entry: (fetched) => readEntry(fetched, { known, mentions: (s) => !!who.names?.test(s) }),
    /** The person wrote to these addresses. */
    met(emails) { for (const e of emails) { who.people.add(lower(e)); who.domains.add(lower(e).split('@')[1]); } },
    /** What a draft says, as a short text: two equal ones need not be stored again. */
    signature: (m, html) => digest(JSON.stringify([m.subject || '', ...['to', 'cc', 'bcc'].map((k) => (m[k] || []).map((p) => [p.name || '', p.email || ''])), (m.attachments || []).map((a) => [a.id, a.name]), m.importance || 'normal', !!m.readReceipt, html || '']), 32),
    /** The signature of the draft the server has. With `sum`: note it. */
    async saved(id, sum) {
      const extra = parse((await store.body(id))?.extra);
      if (sum) await db.run(['UPDATE bodies SET extra = ? WHERE message = ?', [JSON.stringify({ ...extra, sum }), id]]);
      return extra.sum || null;
    },
  };

  const view = (m, b) => {
    const extra = parse(b.extra), html = b.html ?? '';
    return { html, text: b.text ?? toText(html), designed: !!b.designed, attachments: m.attachments || [], invite: m.invite || null, headers: extra.headers || {}, inline: extra.inline || [], hasRemote: !!m.hasRemote, ...(extra.note && { note: extra.note }) };
  };
  const hasBody = (b) => b && (b.html !== null || b.text !== null);

  /** The text of a message: from this device, else from the server. */
  async function body(id, { quiet = false } = {}) {
    const row = await store.row(id);
    if (!row || row.deleted) throw gone();
    const saved = await store.body(id);
    if (hasBody(saved)) return view(row.json, saved);
    return lock(`body:${id}`, async () => {
      const again = await store.body(id), now = await store.row(id);
      if (!now || now.deleted) throw gone();
      if (hasBody(again)) return view(now.json, again);
      if (!now.srv && !(await db.get('SELECT 1 FROM places WHERE message = ?', [id]))) return view(now.json, { html: '', text: '', designed: 0, extra: null }); // written here, and empty
      if (!host.online() && !quiet) throw new MailError('offline', 'This message is not on this device yet. It will open when you are online again.');
      const r = await fetchText(now) || await fetchWhole(now);
      if (!r) throw new MailError('notfound', 'The mail server no longer has this message.', { retry: false });
      return save(id, r);
    });
  }
  /** Only the text parts, so that a message with large files opens at once. Null when the parts are not known or do not fit. */
  async function fetchText({ id, json: m }) {
    if (!Array.isArray(m.parts) || !m.parts.length) return null;
    const list = m.parts.map((p) => { const [part, kind, group = '-', flow = ''] = String(p).split(' '); return { part, kind, group: group === '-' ? '' : group, flow }; });
    const encrypted = list.find((p) => p.part === '0')?.kind || null, texts = [], calendars = [];
    for (const p of list.filter((x) => x.part !== '0')) {
      const got = await ctx.parts.sync.part(id, p.part);
      if (!got?.bytes) return null;
      const params = { charset: got.charset, ...(p.flow && { format: 'flowed', delsp: p.flow.endsWith('+') ? 'yes' : '' }) };
      if (p.kind === 'calendar') calendars.push({ leaf: { part: p.part, params: {}, alternative: p.group, type: 'text/calendar' }, text: textOf(toBytes(got.bytes), params) });
      else texts.push({ html: p.kind === 'html', group: p.group, text: textOf(toBytes(got.bytes), params, p.kind === 'html') });
    }
    const r = finish({ texts, files: [], calendars, encrypted, subject: m.subject, msgid: m.msgid });
    // The files are known from the list entry; now it is clear which of them belong to the text.
    const all = [...(m.attachments || []), ...(m.inline || [])], used = new Set([...r.html.matchAll(/ src="cid:([^"]{1,1000})"/g)].map((x) => contentId(x[1].replace(/&amp;/g, '&')).toLowerCase()));
    const isInline = (f) => !!f.cid && used.has(f.cid.toLowerCase()), hidden = r.invite ? new Set(list.filter((p) => p.kind === 'calendar').map((p) => p.part)) : new Set();
    return { ...r, attachments: all.filter((f) => !isInline(f) && !hidden.has(f.part)), inline: all.filter(isInline) };
  }
  async function fetchWhole({ id, json: m }) {
    const raw = await ctx.parts.sync.raw(id);
    if (!raw?.length) return null;
    const r = await content.parse(raw), plain = ({ bytes: _, inline: __, ...f }) => f;
    const shown = r.files.filter((f) => !f.inline);
    for (const [f, old] of pairFiles(m, r.files)) f.id = old.id; // the interface may be showing them
    let room = 20e6;
    for (const f of r.files) if (f.bytes.length && (room -= f.bytes.length) >= 0) await files.keep(id, f, f.bytes);
    return { ...r, attachments: shown.map(plain), inline: r.files.filter((f) => f.inline).map(plain), headers: r.headers, facts: r.entry };
  }
  /** Store a text. The same lock as for changes by the person: a draft somebody types in must not be written over. */
  async function save(id, r) {
    await knowing();
    const shown = await lock('commit', async () => {
      const now = await store.row(id), old = await store.body(id);
      if (!now || now.deleted) throw gone();
      if (hasBody(old)) return view(now.json, old); // written meanwhile, and newer than what the server has
      const m = now.json, patch = { designed: r.designed || undefined, hasRemote: r.remote || undefined, attachments: r.attachments, ...(r.invite && { invite: cardOf(r.invite), hasInvite: true }), ...(!m.preview && r.text && { preview: previewOf(r.text) }) };
      if (r.facts) for (const k of ['msgid', 'inReplyTo', 'references', 'replyAddress', 'unsubscribe', 'forged', 'list', 'wantsReceipt', 'bcc']) if (r.facts[k] !== undefined && (m[k] === undefined || m[k] === '')) patch[k] = r.facts[k];
      if (m.folder === 'drafts' && (patch.wantsReceipt ?? m.wantsReceipt)) patch.readReceipt = true;
      if (!['sent', 'drafts'].includes(m.folder) && !m.phishing && phishing({ ...m, ...patch }, known)) patch.phishing = true;
      const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => !same(m[k], v)));
      const sum = m.folder === 'drafts' ? await content.signature({ ...m, ...changed }, r.html) : undefined;
      const extra = JSON.stringify({ headers: r.headers || pickHeaders(m), inline: r.inline, ...(r.ics && { ics: r.ics.slice(0, 1e6) }), ...(r.note && { note: r.note }), ...(sum && { sum }) });
      await ctx.change([{ kind: 'set', c: 'messages', id, patch: { ...changed, html: r.html, text: r.text } }], { from: 'server' });
      await db.run(['UPDATE bodies SET extra = ? WHERE message = ?', [extra, id]]);
      return view({ ...m, ...changed }, { html: r.html, text: r.text, designed: r.designed, extra });
    });
    if (r.invite) ctx.parts.planner?.incoming?.(id); // the calendar takes in the invitation, change or answer; nobody waits for that
    return shown;
  }
  /** Headers for "Message details" when only the text was fetched. */
  const pickHeaders = (m) => ({ ...(m.msgid && !m.msgid.startsWith('none-') && { 'message-id': `<${m.msgid}>` }), ...(m.inReplyTo && { 'in-reply-to': `<${m.inReplyTo}>` }), ...(m.references && { references: m.references.map((r) => `<${r}>`).join(' ') }) });

  // --- files --------------------------------------------------------------------------------------
  const busy = new Map(); // files being fetched, so that two clicks fetch once
  /** The description of a file of a message, by its id or by the Content-ID the text uses. */
  async function describe(message, ref, { deleted = false } = {}) {
    const row = message && (await store.row(message)), m = row?.json, inside = (list) => list?.find((a) => a.id === ref) || list?.find((a) => a.cid && lower(a.cid) === lower(contentId(ref)));
    if (row && (!row.deleted || deleted)) {
      let meta = inside(m.attachments) || inside(m.inline);
      if (!meta) meta = inside(parse((await store.body(message))?.extra).inline);
      if (meta) return { row, meta };
    }
    return { row: row?.deleted && !deleted ? null : row, meta: null };
  }
  /** { meta: { id, name, type, size }, bytes, file (host file id) } */
  async function getFile(message, ref, more) {
    const { row, meta } = await describe(message, ref, more);
    if (!meta) { // chosen a moment ago, its draft is not saved yet
      const c = await db.get("SELECT * FROM cache WHERE att = ? AND kind = 'attach'", [ref]), bytes = c && (await files.read(c.file));
      if (!bytes) throw lost();
      return { meta: { id: ref, name: c.name, type: c.type, size: bytes.length }, bytes, file: c.file };
    }
    const info = { ...meta, name: safeName(meta.name, meta.type), type: typeFor(meta.name, meta.type) }, file = await files.find(row.id, meta.id), bytes = file && (await files.read(file));
    if (bytes) return { meta: info, bytes, file };
    if (file) await files.drop(file); // the system cleaned up; fetch it again
    const key = `${row.id}/${meta.id}`;
    if (!busy.has(key)) busy.set(key, load(row, meta, info).finally(() => busy.delete(key)));
    return busy.get(key);
  }
  async function load(row, meta, info) {
    const say = info.size > BIG ? (done, total) => ctx.emit('file', { message: row.id, attachment: meta.id, done: Math.min(done, total || info.size), total: total || info.size }) : () => {};
    say(0, info.size);
    let bytes = null;
    // A forwarded file still belongs to the message it came from.
    // The list entry may still have the numbers of an earlier version of a draft; the files know better.
    const noted = (await files.row(row.id, meta.id))?.part, part = noted && !noted.startsWith('@') ? noted : meta.part;
    const held = ['drafts', 'outbox', 'scheduled'].includes(row.json.folder), origin = held && (await files.originOf(row.id, meta.id)), given = held && (origin || (part === meta.part && row.json.replyTo));
    if (given) {
      for (const from of new Set([origin, row.json.replyTo].filter((x) => x && x !== row.id))) if ((await describe(from, meta.id, { deleted: true })).meta) { bytes = (await getFile(from, meta.id, { deleted: true })).bytes; break; }
    }
    if (!bytes && row.srv) {
      if (!host.online()) throw new MailError('offline', `“${info.name}” is not on this device yet. Open it when you are online again.`);
      if (part && !given) bytes = toBytes((await ctx.parts.sync.part(row.id, part, { progress: (done, total) => say(total ? Math.round((done / total) * info.size) : done, info.size) }))?.bytes); // it counts the encoded bytes
      if (!bytes?.length && meta.size !== 0) bytes = await fromWhole(row, meta);
    }
    if (!bytes || (!bytes.length && meta.size > 0)) throw lost(info.name);
    say(bytes.length, bytes.length);
    const file = await files.keep(row.id, { ...meta, name: info.name, type: info.type }, bytes);
    return { meta: { ...info, size: bytes.length }, bytes, file };
  }
  /** When a server does not give a part by itself: take the message apart here. */
  async function fromWhole(row, meta) {
    const raw = await ctx.parts.sync.raw(row.id);
    if (!raw?.length) return null;
    for (const [f, old] of pairFiles(row.json, (await readMessage(raw)).files, meta)) if (old.id === meta.id) return f.bytes;
    return null;
  }

  /** What may be shown as what: the first bytes decide, not the label. Pages and scripts are only ever text. */
  function showable(type, bytes) {
    const real = sniff(bytes);
    if (real === 'image/svg+xml') return activeSvg(bytes) ? 'text/plain' : real;
    if (real) return real;
    if (/^image\/|pdf$/.test(type) && !/^image\/(heic|heif|tiff)$/.test(type)) return 'application/octet-stream';
    return /html|javascript|ecmascript|xml|svg|xsl/i.test(type) && !/openxmlformats/.test(type) ? 'text/plain' : type;
  }
  async function hand({ message, attachment }, to) { const f = await getFile(message, attachment), r = await to(f.file, f.meta.name, f.meta.type, f); return { ok: true, ...(r && typeof r === 'object' && r) }; }

  const pictureName = async (url) => `r-${await digest(url, 40)}`;
  const turns = { now: 0, queue: [] };
  async function polite(job) { // at most six pictures at a time
    if (turns.now >= 6) await new Promise((r) => { turns.queue.push(r); });
    turns.now++;
    try { return await job(); } finally { turns.now--; turns.queue.shift()?.(); }
  }

  // --- writing ------------------------------------------------------------------------------------
  /**
   * The bytes of a message written here.
   * draft: for the server's Drafts folder. msgid: the Message-ID to use. Returns { raw, copy, envelope, messageId, attachments, inline }:
   * raw is what is sent, copy (with the Bcc people) what is filed, attachments with the part numbers they have in it.
   */
  content.compose = async (id, { draft = false, msgid, date } = {}) => {
    const row = await store.row(id);
    if (!row || row.deleted) throw gone();
    const m = row.json, account = await store.account(m.account);
    if (!account) throw new MailError('notfound', 'The account of this message was removed.', { retry: false });
    const saved = await store.body(id), html = saved?.html ?? '', domain = lower(account.email).split('@')[1] || 'localhost.invalid';
    const origin = m.replyTo && (await store.row(m.replyTo)), links = threadOf(m, origin && !origin.deleted ? origin.json : null);
    const list = [], inline = new Map(), out = new Set();
    for (const src of new Set(pictures(html))) {
      const f = await pictureFor(id, m, src);
      if (!f) continue;
      const cid = f.cid || `${short(src).slice(0, 14)}.${list.length + 1}@${domain}`;
      if (!out.has(cid)) list.push({ meta: { id: f.id || `a-${short(`${id}\n${src}`)}`, name: f.name || `picture-${list.length + 1}.${f.type.split('/')[1].replace('jpeg', 'jpg')}`, type: f.type, cid }, bytes: f.bytes });
      out.add(cid); inline.set(src, cid);
    }
    const attached = [];
    for (const a of m.attachments || []) attached.push(await attachedFile(id, a));
    // Mail that somebody else wrote is only ever put back as it was, never sent.
    const foreign = draft && !['drafts', 'sent', ...LOCAL].includes(m.folder), own = lower(m.from?.email), from = foreign ? { name: m.from?.name || '', email: m.from?.email || account.email } : { name: m.from?.name ?? account.name ?? '', email: own && [account.email, ...(account.aliases || [])].some((x) => lower(x?.email ?? x) === own) ? m.from.email : account.email };
    const all = [...list, ...attached], messageId = bare(msgid) || (foreign && !m.msgid?.startsWith('none-') && bare(m.msgid)) || newMessageId(from.email);
    const built = await buildMessage({
      from, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, html, draft, messageId, date: date ?? (foreign ? m.date : undefined), ...links, importance: m.importance, receipt: !!m.readReceipt,
      files: all.map((x) => ({ name: x.meta.name, type: x.meta.type, bytes: x.bytes, cid: x.meta.cid })),
      picture: (src) => (inline.has(src) ? { cid: inline.get(src) } : /^https?:\/\//i.test(src) ? { url: src } : null),
    });
    const placed = all.map((x, i) => ({ ...x.meta, size: x.bytes.length, part: built.parts[i] }));
    return { raw: built.raw, copy: built.copy, envelope: built.envelope, messageId, links, attachments: placed.slice(list.length), inline: placed.slice(0, list.length) };
  };
  /** Threading: an answer names the message it answers; a forwarded one only stays in the conversation. */
  function threadOf(m, origin) {
    const real = (x) => x && !x.startsWith('none-') && /^[^\s<>]+$/.test(x);
    if (!origin) return { inReplyTo: m.kind === 'forward' ? undefined : m.inReplyTo, references: (m.references || []).filter(real) };
    const id = bare(origin.msgid), before = (origin.references || (origin.inReplyTo ? [origin.inReplyTo] : [])).map(bare).filter(real), refs = [...new Set([...before, ...(real(id) ? [id] : [])])];
    return { inReplyTo: m.kind !== 'forward' && real(id) ? id : undefined, references: refs.length > 20 ? [refs[0], ...refs.slice(-19)] : refs };
  }
  async function pictureFor(id, m, src) {
    if (/^data:image\//i.test(src)) {
      const at = src.indexOf(','), type = cleanType(src.slice(5, at)), bytes = /;base64/i.test(src.slice(0, at)) ? fromBase64(src.slice(at + 1)) : toBytes(decodeURIComponent(src.slice(at + 1)));
      const real = sniff(bytes);
      return bytes.length && real?.startsWith('image/') && real !== 'image/svg+xml' ? { type: real, bytes } : bytes.length && /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(type) ? { type, bytes } : null;
    }
    if (/^cid:/i.test(src)) {
      for (const from of [id, m.replyTo].filter(Boolean)) {
        if (!(await describe(from, src.slice(4))).meta) continue;
        const f = await getFile(from, src.slice(4));
        return { id: f.meta.id, type: f.meta.type, name: f.meta.name, bytes: f.bytes, cid: contentId(src.slice(4)) };
      }
      return null;
    }
    if (!/^https?:/i.test(src)) return null;
    // A web picture the person has already looked at goes along; others stay a link, so sending fetches nothing.
    const file = await db.get("SELECT file, type FROM cache WHERE file = ? AND kind = 'picture'", [await pictureName(src)]), bytes = file && (await files.read(file.file));
    return bytes ? { type: file.type, bytes } : null;
  }
  async function attachedFile(id, a) {
    if (a.dataUrl && !(await files.find(id, a.id))) { const at = a.dataUrl.indexOf(','); return { meta: { id: a.id, name: safeName(a.name, a.type), type: typeFor(a.name, a.type) }, bytes: fromBase64(a.dataUrl.slice(at + 1)) }; }
    try { const f = await getFile(id, a.id); return { meta: { id: a.id, name: f.meta.name, type: f.meta.type }, bytes: f.bytes }; } catch (e) {
      if (e?.code === 'notfound') throw new MailError('notfound', `The file “${safeName(a.name, a.type)}” is no longer available. Remove it from the message or attach it again.`, { retry: false, cause: e });
      throw e;
    }
  }
  /** A draft names files. Make sure their bytes are here before the message they came from can go away. */
  async function hold(m) {
    const missing = await files.claim(m.id, m.attachments, m.replyTo);
    for (const a of missing) try { await getFile(m.id, a.id); } catch (e) { if (!(e instanceof MailError)) ctx.log('error', `files: ${e?.stack || e}`); }
  }
  content.hold = (m) => lock(`files:${m.id}`, () => hold(m));
  /** After sending or saving: the files of this message are now also at these places in the server's copy. */
  content.placed = async (id, list) => { for (const f of list) await db.run(['INSERT INTO files (id, message, name, type, size, cid, part, inline) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET part = excluded.part, cid = excluded.cid', [`${id}/${f.id}`, id, f.name, f.type, f.size, f.cid || null, f.part, f.cid ? 1 : 0]]); };

  // --- reading ahead ------------------------------------------------------------------------------
  /** Fetch the text of recent mail, so that it opens at once and offline. Invitations first: the calendar waits for them. */
  async function ahead(account, { count = 25, until = Infinity } = {}) {
    const list = await db.all(`SELECT m.id, m.json FROM messages m LEFT JOIN bodies b ON b.message = m.id WHERE m.account = ? AND m.deleted = 0 AND m.date > ? AND b.message IS NULL AND m.srv IS NOT NULL AND m.folder NOT IN ('junk', 'trash') ORDER BY (m.folder = 'inbox') DESC, m.date DESC LIMIT 200`, [account.id, Date.now() - RECENT]);
    const wanted = list.map((r) => [r.id, JSON.parse(r.json)]).filter(([id, m]) => (skip.get(id) || 0) < Date.now() && (Array.isArray(m.parts) || (m.size || 0) < 3e6)).sort((a, b) => !!b[1].hasInvite - !!a[1].hasInvite).slice(0, count);
    let done = 0;
    for (const [id] of wanted) {
      if (stopped || !host.online() || Date.now() > until) break;
      try { await body(id, { quiet: true }); done++; } catch (e) {
        skip.set(id, Date.now() + 6 * 3600000);
        if (['offline', 'timeout', 'signin', 'auth', 'busy', 'cancelled', 'tls'].includes(e?.code)) { skip.delete(id); return { done, more: true }; }
        if (!(e instanceof MailError)) ctx.log('error', `read ahead: ${e?.stack || e}`);
      }
      await sleep(5); // others are waiting for the same connection
    }
    if (skip.size > 5000) skip.clear();
    return { done, more: wanted.length === count };
  }
  function round() { // one at a time; again while there is more, else only after something new has arrived
    if (running || stopped) return running;
    running = (async () => {
      const top = (await db.get('SELECT MAX(n) AS n FROM messages')).n || 0;
      if (top === mostRecent || !host.online()) return;
      let more = false;
      for (const a of await store.accounts()) { const r = await ahead(a); more ||= r.more; }
      if (!more) mostRecent = top;
    })().catch((e) => { if (!stopped) ctx.log('error', `read ahead: ${e?.stack || e}`); }).finally(() => { running = null; });
    return running;
  }
  const every = (ms, fn) => { const t = setInterval(fn, ms); timers.add(t); t.unref?.(); };
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); t.unref?.(); };

  return Object.assign(content, {
    body, getFile,
    async start() {
      later(4000, round); every(20000, round);
      later(60000, () => files.sweep().catch((e) => ctx.log('error', `files: ${e?.stack || e}`))); every(6 * 3600000, () => files.sweep().catch(() => {}));
    },
    async stop() { stopped = true; for (const t of timers) { clearInterval(t); clearTimeout(t); } timers.clear(); let t; await Promise.race([running, new Promise((done) => { t = setTimeout(done, 3000); })]); clearTimeout(t); },
    /** For a run in the background: what has just arrived, for a limited time. */
    async syncAccount(account, { reason } = {}) { if (reason === 'background') await ahead(account, { count: 40, until: Date.now() + 20000 }); },
    async removeAccount(account) { await files.forget(account.id); },
    async onCommit(changes) {
      if (changes.some((x) => ['contacts', 'accounts'].includes(x.op.c))) who.loaded = null, knowing();
      for (const { op, before, after } of changes) {
        if (op.c !== 'messages' || !after || !['drafts', 'outbox', 'scheduled'].includes(after.folder) || !after.attachments?.length) continue;
        if (before && same(before.attachments, after.attachments)) continue;
        await files.claim(after.id, after.attachments, after.replyTo); // quick; the bytes follow without holding up the person
        content.hold(after).catch((e) => ctx.log('error', `files: ${e?.stack || e}`));
      }
    },

    methods: {
      body: ({ id }) => body(id),
      /** Let the person choose files for a message. */
      async attach({ multiple = true, images = false } = {}) {
        const picked = (await host.files.pick({ multiple, images })) || [];
        return Promise.all(picked.map((f) => files.chosen({ file: f.id, name: f.name, type: f.type, size: f.size })));
      },
      /** Files that were pasted or dropped: { name, type, bytes } with bytes as base64, a data address or bytes. Also a list. */
      async attachData(given) {
        const out = [];
        for (const { name, type, bytes, data = bytes } of Array.isArray(given) ? given : given.files || [given]) {
          let raw, kind = type;
          if (typeof data === 'string') { const at = data.startsWith('data:') ? data.indexOf(',') : -1; if (at > 0) kind ||= cleanType(data.slice(5, at)); raw = fromBase64(data.slice(at + 1)); } else raw = toBytes(data);
          const file = newId('f');
          await files.put(raw, { kind: 'attach', file });
          out.push(await files.chosen({ file, name: safeName(name, kind || sniff(raw)), type: kind || sniff(raw) || '', size: raw.length }));
        }
        return out;
      },
      openFile: (p) => hand(p, (file, name, type, { bytes }) => {
        if (acts(name, type) || sniff(bytes) === 'image/svg+xml') throw new MailError('refused', 'This kind of file can run a program or a script on your device, so the app does not open it. If you trust the sender, save it and open it yourself.');
        return host.files.open(file, name, type);
      }),
      saveFile: (p) => hand(p, (file, name, type) => host.files.save(file, name, type)),
      shareFile: (p) => hand(p, (file, name, type) => host.files.share(file, name, type)),
      /** For showing a file inside the app: { name, type, size, data (base64) }; an attached message also as `mail`. */
      async fileData({ message, attachment }) {
        const about = (await describe(message, attachment)).meta;
        if (about?.size > SHOW_LIMIT) throw new MailError('toobig', 'This file is too large to show here. Save it to your device instead.');
        const { meta, bytes } = await getFile(message, attachment);
        if (bytes.length > SHOW_LIMIT) throw new MailError('toobig', 'This file is too large to show here. Save it to your device instead.');
        const out = { name: meta.name, type: showable(meta.type, bytes), size: bytes.length, data: toBase64(bytes) };
        if (meta.type === 'message/rfc822') { const r = await content.parse(bytes), { from, to, cc, subject, date } = r.entry; out.mail = { from, to, cc, subject, date, html: r.html, text: r.text, designed: r.designed, files: r.files.map(({ name, type, size }) => ({ name, type, size })) }; }
        return out;
      },
      /** A picture from the web that the person allowed: { type, size, data }. Kept on the device, so the sender learns of it once. */
      async remotePicture({ url }) {
        const file = await pictureName(url), show = ({ type, bytes }) => ({ type, size: bytes.length, data: toBase64(bytes) });
        return lock(`picture:${file}`, async () => {
          const have = await db.get("SELECT type FROM cache WHERE file = ? AND kind = 'picture'", [file]), bytes = have && (await files.read(file));
          if (bytes) return show({ type: have.type, bytes });
          if (!host.online()) throw new MailError('offline', 'Pictures from the web can be loaded when you are online.');
          const got = await polite(() => fetchPicture(host, url));
          await files.put(got.bytes, { kind: 'picture', type: got.type, file });
          return show(got);
        });
      },
    },
  });
}

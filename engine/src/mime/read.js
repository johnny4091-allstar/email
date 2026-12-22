// From the bytes of a message, or from its text parts alone, to what the app stores and shows.
import PostalMime from 'postal-mime';
import { toBytes, latin1, decodeCharset, decodeTransfer, unflow } from './bytes.js';
import { cleanType, typeFor } from './names.js';
import { incoming, contentId } from './clean.js';
import { toText, escape } from './html.js';
import { fromText, previewOf, previewOfHtml } from './text.js';
import { readInvite } from './invite.js';
import { headersOf, people, factsOf, keptHeaders, oneLine, sortParts, treeLeaves, imapLeaves, nameFor, fileId, isCalendar, phishing, partText, peopleIn, bare } from './message.js';

const TEXT_LIMIT = 4e6; // letters kept of one text part
const FORWARD = /^\s*(fw|fwd|wg|tr|rv|enc|i|doorst|vs|vb|pd|továbbítás)\s*:/i;
const ASKS = /^(REQUEST|CANCEL|REPLY|COUNTER|DECLINECOUNTER|ADD|REFRESH)$/;

/** The words of a text part from its bytes. */
export function textOf(bytes, params = {}, html = false) {
  let charset = params.charset;
  if (html && !charset) charset = /<meta[^>]{0,200}charset\s*=\s*["']?\s*([\w-]{2,40})/i.exec(latin1(bytes, 0, Math.min(bytes.length, 2048)))?.[1];
  const s = decodeCharset(bytes, charset).slice(0, TEXT_LIMIT).replace(/\u0000/g, '');
  return !html && /^flowed$/i.test(params.format || '') ? unflow(s, /^yes$/i.test(params.delsp || '')) : s.replace(/\r\n?/g, '\n');
}

/**
 * Puts text parts together: [{ html (is it HTML), group (of alternatives), text }] -> { html, text, designed, remote }.
 * Of alternatives the richest one is shown; parts that follow each other are shown one after the other.
 */
export function assemble(parts, { forward = false } = {}) {
  const groups = new Map();
  parts.forEach((p, i) => { const k = p.group || `-${i}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); });
  const rich = parts.some((p) => p.html && p.text.trim()), html = [], text = [];
  let remote = false, designed = false;
  for (const list of groups.values()) {
    const h = list.filter((p) => p.html && p.text.trim()), t = list.filter((p) => !p.html);
    const plain = t.map((p) => p.text).join('\n').trim();
    if (h.length) for (const p of h) { const c = incoming(p.text, { forward }); html.push(c.html); remote ||= c.remote; designed ||= c.designed; } else if (plain) html.push(fromText(plain, { fold: !forward }));
    // Some senders put only "your mail app cannot show this" into the plain part.
    const made = h.length && (plain.length < 20 || (plain.length < 300 && /\bhtml\b/i.test(plain))) ? html.slice(-h.length).map((x) => toText(x, { limit: 5e5 })).join('\n\n') : '';
    if (made || plain) text.push(made || plain);
  }
  return { html: html.join(rich && html.length > 1 ? '\n' : ''), text: text.join('\n\n').slice(0, TEXT_LIMIT), designed, remote };
}

const NOTE = {
  pgp: 'This message is encrypted with PGP. The app cannot open it; the encrypted text is attached.',
  smime: 'This message is encrypted with S/MIME. The app cannot open it; the encrypted message is attached.',
  signed: 'This message is packed in an S/MIME signature that the app cannot open. The original is attached.',
  broken: 'This message is built in a way the app cannot read. The original is attached.',
};
const inlineIds = (html) => new Set([...html.matchAll(/ src="cid:([^"]{1,1000})"/g)].map((m) => contentId(m[1].replace(/&amp;/g, '&')).toLowerCase()));

/**
 * The shared end of both ways to read a message.
 * files: sorted leaves with `bytes` where they are at hand. calendars: [{ leaf, text }].
 */
export function finish({ texts, files, calendars = [], encrypted = null, subject = '', msgid = '' }) {
  const forward = FORWARD.test(subject), body = assemble(texts, { forward });
  if (encrypted && !body.text) Object.assign(body, { text: NOTE[encrypted], html: `<p>${escape(NOTE[encrypted])}</p>`, note: encrypted });
  let invite = null, ics = null;
  const asked = calendars.slice(0, 20).map((c) => ({ ...c, found: readInvite(c.text, c.leaf.params?.method) })); // nobody sends more in good faith
  for (const { found, ...c } of asked) {
    if (found && ASKS.test(found.method) && (!invite || (c.leaf.alternative && found.uid === invite.uid))) { invite = found; ics = c.text; }
  }
  const used = inlineIds(body.html), names = new Set();
  const list = files.filter((f) => !(invite && isCalendar(f.type) && asked.some((c) => c.leaf.part === f.part && c.found?.uid === invite.uid))).map((f, i) => {
    const cid = contentId(f.cid), type = typeFor(f.filename, f.type);
    let name = nameFor(f, i, subject);
    for (let n = 2; names.has(name.toLowerCase()) && n < 100; n++) name = nameFor({ ...f, filename: nameFor(f, i, subject).replace(/(\.[^.]*)?$/, (e) => ` (${n})${e}`) }, i);
    names.add(name.toLowerCase());
    return { id: fileId(msgid, f.part, i), name, type, size: f.size || 0, part: f.part, ...(cid && { cid }), inline: !!cid && used.has(cid.toLowerCase()), ...(f.bytes && { bytes: f.bytes }) };
  });
  return { ...body, invite, ics, files: list };
}

/** Everything about a message from its bytes. Never throws because of what is in them. */
export async function readMessage(raw, { known } = {}) {
  const bytes = toBytes(raw), parser = new PostalMime({ forceRfc822Attachments: true });
  let mail = null, leaves = [];
  try { mail = await parser.parse(bytes); leaves = treeLeaves(parser.root); } catch { /* shown as unreadable below */ }
  const heads = headersOf(mail ? mail.headers : bytes), entry = headEntry(heads, mail);
  if (!mail || (!leaves.length && bytes.length > 0 && !heads.size)) {
    const file = { id: fileId(entry.msgid, '', 0), name: 'Original message.eml', type: 'message/rfc822', size: bytes.length, inline: false, bytes };
    return done({ html: `<p>${escape(NOTE.broken)}</p>`, text: NOTE.broken, designed: false, remote: false, invite: null, ics: null, files: [file] }, entry, heads, known);
  }
  const sorted = sortParts(leaves), content = (l) => toBytes(l.node.content);
  const texts = sorted.texts.filter((l, i) => !l.filename || i === 0).map((l) => ({ html: l.type === 'text/html', group: l.alternative, text: textOf(content(l), l.params, l.type === 'text/html') }));
  const files = sorted.files.map((l) => ({ ...l, node: null, bytes: content(l), subject: l.type === 'message/rfc822' ? innerSubject(content(l)) : '' }));
  const calendars = sorted.files.filter((l) => isCalendar(l.type) && l.size < 2e6).map((l) => ({ leaf: l, text: textOf(content(l), l.params) }));
  return done(finish({ texts, files, calendars, encrypted: sorted.encrypted, subject: entry.subject, msgid: entry.msgid }), entry, heads, known);
}
const innerSubject = (bytes) => { const v = headersOf(bytes.subarray(0, 65536)).get('subject')?.[0]; return v ? headEntry(new Map([['subject', [v]]])).subject : ''; };

/** People, subject, date and what the headers mean. */
function headEntry(heads, mail) {
  const first = (k) => heads.get(k)?.[0], from = people(mail?.from || mail?.sender)[0] || peopleIn(first('from'))[0] || peopleIn(first('sender'))[0] || { name: '', email: '' };
  const date = Date.parse(mail?.date || first('date') || '');
  return {
    from, to: people(mail?.to || peopleIn(first('to'))), cc: people(mail?.cc || peopleIn(first('cc'))), bcc: people(mail?.bcc || peopleIn(first('bcc'))),
    subject: oneLine(mail?.subject ?? peopleSafe(first('subject')), 2000), date: Number.isFinite(date) ? date : null, ...factsOf(heads, from),
  };
}
const peopleSafe = (v) => { const n = v ? people([{ name: v, address: '' }])[0]?.name : ''; return n || ''; }; // decodes encoded words
function done(r, entry, heads, known) {
  const { html, text, designed, remote, invite, ics, files, note } = r, shown = files.filter((f) => !f.inline);
  const { forged, list, ...rest } = entry;
  const whole = {
    ...rest, preview: note ? text : previewOf(text) || previewOfHtml(html), designed, hasRemote: remote || undefined, invite: invite ? cardOf(invite) : undefined,
    attachments: shown.map(({ bytes: _, inline: __, ...f }) => f), ...(phishing(entry, known) && { phishing: true }), ...(forged && { forged }), ...(list && { list }),
  };
  return { entry: whole, html, text, designed, headers: keptHeaders(heads), files, invite, ics, remote };
}
/** What the list keeps of an invitation: enough for the card, without long lists and notes. */
export const cardOf = ({ notes, guests, ...i }) => ({ ...i, notes: notes.slice(0, 1000), guests: guests.slice(0, 60) });

/**
 * A list entry from what IMAP gives without the text: { envelope, bodyStructure, headers, bodyParts, size, internalDate }.
 * Synchronous, and quick: it runs for every message of a mailbox.
 */
export function readEntry(m, { known, mentions } = {}) {
  const e = m.envelope || {}, heads = headersOf(m.headers), from = people(e.from)[0] || people(e.sender)[0] || { name: '', email: '' };
  const facts = factsOf(heads, from), { forged, list, ...rest } = facts;
  rest.msgid ||= bare(e.messageId) || undefined;
  if (!rest.inReplyTo && e.inReplyTo) { rest.inReplyTo = bare(e.inReplyTo) || undefined; rest.references ||= rest.inReplyTo && [rest.inReplyTo]; }
  if (!heads.has('reply-to') && e.replyTo?.length) { const r = people(e.replyTo)[0]; if (r?.email && r.email.toLowerCase() !== from.email.toLowerCase()) rest.replyAddress = r; }
  const { texts, files, encrypted } = sortParts(imapLeaves(m.bodyStructure)), subject = oneLine(e.subject, 2000);
  const date = +new Date(e.date), arrived = +new Date(m.internalDate) || 0;
  const invited = files.some((f) => f.type === 'text/calendar' && ASKS.test(String(f.params.method || '').toUpperCase()));
  const shown = files.filter((f) => !(invited && isCalendar(f.type)) && !(f.cid && f.related && /^image\//.test(typeFor(f.filename, f.type)) && f.disposition !== 'attachment'));
  const describe = (f) => { const i = files.indexOf(f), cid = contentId(f.cid); return { id: fileId(rest.msgid, f.part, i), name: nameFor(f, i, subject), type: typeFor(f.filename, f.type), size: f.size, part: f.part, ...(cid && { cid }) }; };
  const entry = {
    from, to: people(e.to), cc: people(e.cc), bcc: people(e.bcc), subject, ...rest, preview: encrypted ? '' : previewFrom(m, texts),
    date: Number.isFinite(date) && date > 0 && date < Date.now() + 864e5 ? date : arrived || undefined, size: m.size || undefined, headers: keptHeaders(heads),
    attachments: shown.map(describe),
    ...(files.length > shown.length && !invited && { inline: files.filter((f) => !shown.includes(f)).slice(0, 60).map((f) => describe(f)) }),
    // Where the text is, for reading it later without fetching the files: "part kind group flowed delsp"
    parts: [...texts.filter((t, i) => !t.filename || i === 0).slice(0, 20).map((t) => [t.part, t.type === 'text/html' ? 'html' : 'plain', t.alternative || '-', /^flowed$/i.test(t.params.format || '') ? `flowed${/^yes$/i.test(t.params.delsp || '') ? '+' : ''}` : ''].join(' ').trim()),
      ...files.filter((f) => isCalendar(f.type) && f.size < 2e6).slice(0, 3).map((f) => `${f.part} calendar ${f.alternative || '-'}`), ...(encrypted ? [`0 ${encrypted}`] : [])],
    ...(phishing({ from, ...facts }, known) && { phishing: true }), ...(forged && { forged }), ...(list && { list }), ...(invited && { hasInvite: true }),
  };
  if (mentions?.(entry.preview)) entry.mention = true;
  return entry;
}
function previewFrom(m, texts) {
  const at = (leaf) => { const p = m.bodyParts; return p && (p.get?.(leaf.part) || (texts.length === 1 && (p.get?.('text') || p.get?.('1')))) || null; };
  for (const kind of ['text/plain', 'text/html']) {
    for (const leaf of texts.filter((t) => t.type === kind).slice(0, 3)) {
      const bytes = at(leaf);
      if (!bytes?.length) continue;
      const binary = m.binaryParts?.has?.(leaf.part), s = partText(toBytes(bytes), binary ? { ...leaf, encoding: '' } : leaf, true);
      const line = kind === 'text/html' ? previewOfHtml(s) : previewOf(/^flowed$/i.test(leaf.params.format || '') ? unflow(s, /^yes$/i.test(leaf.params.delsp || '')) : s);
      if (line && !(kind === 'text/plain' && line.length < 80 && /\bhtml\b/i.test(line))) return line;
    }
  }
  return '';
}
export { decodeTransfer, cleanType };

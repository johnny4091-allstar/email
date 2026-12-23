// What a message says about itself: people, headers, parts. Everything here comes from strangers, so it is cut to
// sensible lengths and freed of characters that could show it as something else.
import { decodeWords, addressParser } from 'postal-mime';
import { latin1, decodeTransfer, decodeCharset } from './bytes.js';
import { safeName, typeFor, cleanType } from './names.js';
import { lower } from '../util.js';

const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;
/** Text for one line: a subject, a name. */
export const oneLine = (s, max = 1000) => String(s ?? '').slice(0, max * 4).replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim().slice(0, max).replace(/[\ud800-\udbff]$/, '');
const words = (s) => { try { return decodeWords(String(s ?? '')); } catch { return String(s ?? ''); } };
export const isAddress = (s) => /^[^\s@<>()[\],;:\\"\u0000-\u0020\u007f-\u00a0\u200b-\u200f\u2028-\u202e]{1,128}@[^\s@<>()[\],;:\\"\u0000-\u0020\u007f-\u00a0\u200b-\u200f\u2028-\u202e]{1,255}$/.test(s);

// --- headers ------------------------------------------------------------------------------------
/** Headers as name in lower case -> values, from bytes, text or the parser's list. */
export function headersOf(source) {
  const out = new Map(), add = (k, v) => { const key = k.toLowerCase(); if (!out.has(key)) out.set(key, []); if (out.get(key).length < 50) out.get(key).push(v.trim()); };
  if (Array.isArray(source)) { source.forEach((h) => add(h.key, String(h.value ?? ''))); return out; }
  let s = !source ? '' : typeof source === 'string' ? source : latin1(source, 0, Math.min(source.length, 512 * 1024));
  const end = /\r?\n\r?\n/.exec(s);
  if (end) s = s.slice(0, end.index);
  for (const line of s.replace(/\r?\n[ \t]/g, ' ').split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0 && /^[!-9;-~]+$/.test(line.slice(0, i).trimEnd())) add(line.slice(0, i).trimEnd(), line.slice(i + 1)); }
  return out;
}
export const bare = (id) => { const s = String(id ?? '').trim(); return (/<([^<>\s]{1,900})>/.exec(s)?.[1] ?? s.replace(/[<>\s]+/g, '')).slice(0, 900); };
export const idsIn = (s) => [...new Set([...String(s ?? '').slice(0, 100000).matchAll(/<([^<>\s]{1,400})>/g)].map((m) => m[1]))];

/** Addresses of the parser, of IMAP or of a header, as [{ name, email }]. Groups are opened, junk is left out. */
export function people(list, max = 1000) {
  const out = [], seen = new Set();
  const add = (p) => {
    if (!p || out.length >= max) return;
    if (p.group) { p.group.forEach(add); return; }
    let email = String(p.address ?? p.email ?? '').trim();
    email = /^[^@]*@/.test(email) ? email : '';
    const name = oneLine(words(p.name), 300).replace(/^["']+|["']+$/g, '');
    if (!email && !name) return;
    if (email && !isAddress(email)) { const inner = /<([^<>\s]+@[^<>\s]+)>|([^\s<>"',;]+@[^\s<>"',;]+)/.exec(email.slice(0, 1000)); email = inner ? inner[1] || inner[2] : ''; if (!isAddress(email)) return; }
    const key = `${lower(email)}\n${email ? '' : name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: lower(name) === lower(email) ? '' : name, email });
  };
  (Array.isArray(list) ? list : list ? [list] : []).forEach(add);
  return out;
}
export const peopleIn = (header) => { try { return people(addressParser(String(header ?? '').slice(0, 200000))); } catch { return []; } };

// The headers that go along to rules, to the automatic reply and to "Message details".
const KEEP = ['message-id', 'reply-to', 'sender', 'return-path', 'references', 'in-reply-to', 'list-id', 'list-unsubscribe', 'list-unsubscribe-post', 'list-post', 'precedence', 'auto-submitted', 'x-auto-response-suppress', 'importance', 'x-priority', 'x-mailer', 'user-agent', 'feedback-id', 'x-spam-flag', 'authentication-results', 'disposition-notification-to', 'content-type', 'date'];
export const keptHeaders = (heads) => Object.fromEntries(KEEP.filter((k) => heads.has(k)).map((k) => { const v = heads.get(k).slice(0, 5).map((x) => x.slice(0, 2000)); return [k, v.length > 1 ? v : v[0]]; }));

function importance(heads) {
  const first = (k) => lower(heads.get(k)?.[0]), v = first('importance') || first('x-msmail-priority'), n = parseInt(first('x-priority'), 10) || { urgent: 1, 'non-urgent': 5 }[first('priority')];
  if (/^high/.test(v) || (!v && n && n < 3)) return 'high';
  return /^low/.test(v) || (!v && n > 3) ? 'low' : 'normal';
}
function unsubscribe(heads) {
  const all = [...(heads.get('list-unsubscribe') || []).join(' ').slice(0, 8000).matchAll(/<\s*([^<>]{1,2000})\s*>/g)].map((m) => m[1].replace(/\s+/g, ''));
  const url = all.find((x) => /^https:\/\/[^/]/i.test(x)) || all.find((x) => /^http:\/\/[^/]/i.test(x)), mailto = all.find((x) => /^mailto:[^?]+@/i.test(x));
  if (!url && !mailto) return null;
  return { ...(url && { url }), ...(mailto && { mailto }), ...(url && /^https:/i.test(url) && /one-click/i.test(heads.get('list-unsubscribe-post')?.[0] || '') && { oneClick: true }) };
}
/** Did the receiving server find the sender's address forged? Only its own verdict counts, which it writes on top. */
function forged(heads) {
  const own = heads.get('authentication-results')?.[0] || '';
  return /\bdmarc=fail\b/i.test(own) && !/\bdmarc=fail\s*(\([^)]*\bp=none\b|action=none)/i.test(own) && !/\barc=pass\b/i.test(own) && !['list-id', 'list-post', 'mailing-list'].some((k) => heads.has(k));
}
/** What headers mean for a list entry. */
export function factsOf(heads, from) {
  const ids = [...idsIn(heads.get('references')?.join(' ')), ...idsIn(heads.get('in-reply-to')?.join(' '))], references = [...new Set(ids)], answers = idsIn(heads.get('in-reply-to')?.[0])[0] || '';
  const reply = peopleIn(heads.get('reply-to')?.[0])[0], stop = unsubscribe(heads), submitted = lower(heads.get('auto-submitted')?.[0]), receipt = peopleIn(heads.get('disposition-notification-to')?.[0])[0];
  return {
    msgid: bare(heads.get('message-id')?.[0]) || undefined, inReplyTo: answers || undefined,
    references: references.length ? (references.length > 12 ? [references[0], ...references.slice(-11)] : references) : undefined,
    replyAddress: reply?.email && lower(reply.email) !== lower(from?.email) ? reply : undefined,
    importance: importance(heads), unsubscribe: stop || undefined, forged: forged(heads) || undefined,
    auto: (submitted && !submitted.startsWith('no')) || undefined, list: heads.has('list-id') || heads.has('list-post') || undefined, wantsReceipt: receipt?.email ? receipt : undefined,
  };
}

const domainOf = (email) => lower(email).split('@')[1] || '';
/** The part of a domain somebody owns: "mail.bank.co.uk" -> "bank.co.uk". Good enough to compare two of them. */
export function owner(domain) {
  const p = lower(domain).replace(/\.$/, '').split('.');
  return p.slice(-(p.length > 2 && p.at(-1).length === 2 && /^(co|com|org|net|ac|gov|gob|edu|or|ne|go|gen|web|nom)$/.test(p.at(-2)) ? 3 : 2)).join('.');
}
/** Strong signs only: the name shows one address and the mail comes from another, or a sender the person knows is forged. */
export function phishing(m, known = { person: () => false, domain: () => false }) {
  const email = lower(m.from?.email), name = m.from?.name || '';
  if (!email) return false;
  if (m.forged && (known.person(email) || known.domain(domainOf(email)))) return true;
  const shown = /([^\s<>"'(),;:[\]@]{1,64})@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)/u.exec(name);
  if (!shown || m.list || known.person(email) || /\b(via|über|por|par|tramite|namens|on behalf of|for)\b/i.test(name)) return false;
  const [, local, domain] = shown, sender = email.split('@')[0];
  return owner(domain) !== owner(domainOf(email)) && lower(local) !== sender && !sender.replace(/[^a-z0-9]/g, '').includes(lower(local).replace(/[^a-z0-9]/g, ''));
}

// --- parts --------------------------------------------------------------------------------------
/** 53 bits, twice: a short name for a long text. Only a name, not a protection. */
export function short(text) {
  const half = (seed) => {
    let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  };
  return half(11) + half(977);
}
export const fileId = (msgid, part, i) => `a-${short(`${msgid || ''}\n${part || `#${i}`}`)}`;

const SIGNATURE = /^application\/(x-)?(pkcs7-signature|pgp-signature)$/i;
/**
 * One view of the parts of a message, whether IMAP described them or the parser read them:
 * leaf = { part, type, params, disposition, filename, cid, size, encoding, description, related, alternative }
 */
export function sortParts(leaves) {
  const texts = [], files = [];
  let encrypted = null;
  for (const l of leaves) {
    const type = cleanType(l.type || 'text/plain'), attached = l.disposition === 'attachment', leaf = { ...l, type };
    if (type === 'application/pgp-encrypted') { encrypted = 'pgp'; continue; }
    if (/^application\/(x-)?pkcs7-mime$/.test(type)) encrypted = /signed/i.test(l.params?.['smime-type'] || '') ? 'signed' : 'smime';
    if (SIGNATURE.test(type)) continue;
    if (/^text\/(plain|html)$/.test(type) && !attached) {
      texts.push(leaf);
      if (!l.filename || texts.length === 1) continue;
    }
    files.push(leaf);
  }
  return { texts, files, encrypted };
}
const PICTURE = /^image\//;
export const isCalendar = (type) => /^(text\/calendar|application\/ics)$/i.test(type);
/** The name to show for a part, also when the sender gave none. */
export function nameFor(leaf, i, subject = '') {
  if (leaf.type === 'application/ms-tnef') return 'winmail.dat';
  const type = typeFor(leaf.filename, leaf.type);
  const plain = type === 'message/rfc822' ? leaf.subject || subject || 'Message' : isCalendar(type) ? 'Invitation' : type === 'message/delivery-status' ? 'Delivery report' : PICTURE.test(type) ? `Picture ${i + 1}` : leaf.description || `Attachment ${i + 1}`;
  return safeName(leaf.filename || oneLine(plain, 80).replace(/[\\/]/g, '-'), type, `Attachment ${i + 1}`);
}

/** The leaves of an IMAP BODYSTRUCTURE. Attached messages count as one part. */
export function imapLeaves(node) {
  const out = [];
  const walk = (n, depth, related, alternative) => { // alternative: the outermost choice this part belongs to
    if (!n || depth > 40 || out.length > 1000) return;
    const type = lower(n.type);
    if (n.childNodes?.length && !type.startsWith('message/')) { n.childNodes.forEach((c) => walk(c, depth + 1, related || type === 'multipart/related', alternative || (type === 'multipart/alternative' ? `a${n.part || 0}` : ''))); return; }
    if (type.startsWith('multipart/')) return;
    const size = /^base64$/i.test(n.encoding || '') ? Math.round((n.size || 0) * 0.7307) : n.size || 0;
    out.push({ part: n.part || '1', type, params: n.parameters || {}, disposition: lower(n.disposition), filename: n.dispositionParameters?.filename || n.parameters?.name || '', cid: n.id, size, encoding: n.encoding, description: n.description, subject: n.envelope?.subject, related, alternative });
  };
  walk(node, 0, false, '');
  return out;
}
/** The leaves of the parser's tree, numbered the way IMAP numbers them. */
export function treeLeaves(root) {
  const out = [];
  const walk = (n, number, depth, related, alternative) => {
    if (!n || depth > 300 || out.length > 5000) return;
    const type = lower(n.contentType?.parsed?.value), multi = n.contentType?.multipart;
    if (multi) { n.childNodes.forEach((c, i) => walk(c, number ? `${number}.${i + 1}` : String(i + 1), depth + 1, related || multi === 'related', alternative || (multi === 'alternative' ? `a${number || 0}` : ''))); return; }
    const d = n.contentDisposition?.parsed || {}, params = n.contentType?.parsed?.params || {};
    out.push({ node: n, part: number || '1', type, params, disposition: lower(d.value), filename: words(String(d.params?.filename || params.name || '').replace(/\r?\n/g, '')), cid: n.contentId, size: n.content?.byteLength || 0, description: words(n.contentDescription || ''), related, alternative });
  };
  walk(root, '', 0, false, '');
  return out;
}
/** Text of a part, or of its first piece. */
export const partText = (bytes, leaf, cut) => decodeCharset(decodeTransfer(bytes, leaf.encoding), leaf.params?.charset, { cut });

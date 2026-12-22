// What a message looks like from the outside: its parts, its ids, and the list entry made from what the server tells.
import { latin1 } from '../mime/bytes.js';

/** Headers fetched with every new message: threads, mailing lists, priority, automatic mail, receipts. */
export const HEADERS = ['References', 'In-Reply-To', 'Message-ID', 'Reply-To', 'Sender', 'Return-Path', 'List-Id', 'List-Unsubscribe', 'List-Unsubscribe-Post', 'List-Post', 'Precedence', 'Auto-Submitted', 'X-Auto-Response-Suppress',
  'Importance', 'X-Priority', 'Priority', 'X-MSMail-Priority', 'X-Mailer', 'User-Agent', 'Disposition-Notification-To', 'Date', 'Feedback-ID', 'X-Spam-Flag', 'Authentication-Results', 'Content-Type'];

export const bare = (id) => { const s = String(id ?? '').trim(); return /<([^<>\s]+)>/.exec(s)?.[1] ?? s.replace(/[<>\s]/g, ''); };
/** All ids in a References or In-Reply-To value, oldest first, without repeats. */
export const idsIn = (text) => [...new Set([...String(text ?? '').matchAll(/<([^<>\s]{1,400})>/g)].map((m) => m[1]))];

/** The headers of a message or of a header block, unfolded: name in lower case -> values. */
export function headersOf(bytes) {
  let end = bytes.length;
  for (let i = 0; i < Math.min(bytes.length, 512 * 1024); i++) if (bytes[i] === 10 && (bytes[i + 1] === 10 || (bytes[i + 1] === 13 && bytes[i + 2] === 10))) { end = i; break; }
  const out = new Map();
  for (const line of latin1(bytes, 0, Math.min(end, 512 * 1024)).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = /^([!-9;-~]+)[ \t]*:(.*)$/.exec(line);
    if (m) { const k = m[1].toLowerCase(); if (!out.has(k)) out.set(k, []); out.get(k).push(m[2].trim()); }
  }
  return out;
}

/** Every part that is not a container, in order. */
export function* leaves(node, depth = 0) {
  if (!node || depth > 30) return;
  if (node.childNodes?.length && !/^message\//i.test(node.type || '')) for (const c of node.childNodes) yield* leaves(c, depth + 1);
  else yield node;
}
export function findPart(node, number) {
  const wanted = String(number);
  let hit = null;
  const walk = (n, depth) => { if (!n || hit || depth > 30) return; if ((n.part || (n.childNodes?.length ? '' : '1')) === wanted) { hit = n; return; } n.childNodes?.forEach((c) => walk(c, depth + 1)); };
  walk(node, 0);
  return hit;
}
/** The part whose first bytes make the preview: plain text when there is some, else HTML. */
export function textPart(structure) {
  const list = [...leaves(structure)].filter((n) => !/^attachment$/i.test(n.disposition || '') && !n.dispositionParameters?.filename);
  const n = list.find((x) => /^text\/plain$/i.test(x.type || '')) || list.find((x) => /^text\/html$/i.test(x.type || ''));
  return n ? { part: n.part || '1', html: /html/i.test(n.type) } : null;
}

const person = (p) => ({ name: String(p?.name || '').slice(0, 300), email: String(p?.address || '').slice(0, 320) });
/** A plain entry from the envelope alone, for when nothing better can be made of a message. It must never be missing from the list. */
export function plainEntry(m) {
  const e = m.envelope || {}, list = (x) => (x || []).slice(0, 500).map(person);
  return { from: person(e.from?.[0] || e.sender?.[0]), to: list(e.to), cc: list(e.cc), bcc: list(e.bcc), subject: String(e.subject || '').slice(0, 2000), preview: '', date: e.date ? +new Date(e.date) : NaN };
}
const EMPTY = () => ({ from: { name: '', email: '' }, to: [], cc: [], bcc: [], subject: '', preview: '', attachments: [], categories: [], importance: 'normal', pinned: false, snoozedUntil: null, sendAt: null, bucket: 'focused', tab: 'primary' });

/** 53 bits, twice: short names for long ids. Not a secret and not a protection, only a name. */
export function short(text) {
  const half = (seed) => {
    let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  };
  return half(7) + half(1031);
}

export const flagsOf = (m) => { const f = new Set([...(m.flags || [])].map((x) => x.toLowerCase())); return { unread: !f.has('\\seen'), flagged: f.has('\\flagged'), answered: f.has('\\answered') }; };
export const marked = (m) => [...(m.flags || [])].some((x) => x.toLowerCase() === '\\deleted');

/**
 * What the sync works with for one message from the server:
 *   entry  the list entry, without id, account, folder and thread
 *   facts  what the server says about it now: flags, size, time of arrival, Gmail's ids and labels
 *   refs   the ids it answers to, oldest first
 */
export function digestMessage(m, content) {
  const heads = m.headers ? headersOf(m.headers) : new Map(), at = +new Date(m.internalDate) || 0;
  let made;
  try { made = content?.entry?.(m); } catch { /* one odd message must not stop the others */ }
  const entry = { ...EMPTY(), ...(made || plainEntry(m)) }, facts = { ...flagsOf(m), size: m.size || 0, at };
  if (!Number.isFinite(entry.date) || entry.date <= 0 || entry.date > Date.now() + 864e5) entry.date = at || Date.now();
  entry.size ??= m.size || 0;
  // Without a Message-ID a name made from the message itself lets it be recognised after a move. It has no @, so nobody takes it for a real one.
  const id = bare(m.envelope?.messageId || heads.get('message-id')?.[0]) || bare(entry.msgid);
  entry.msgid = id || `none-${short([entry.date, entry.from?.email, entry.subject, facts.size].join('\n'))}`;
  if (m.emailId) facts.eid = String(m.emailId);
  if (m.threadId) facts.thread = String(m.threadId);
  if (m.labels) facts.labels = [...m.labels];
  const refs = [...idsIn(heads.get('references')?.join(' ')), ...idsIn(heads.get('in-reply-to')?.join(' ') || m.envelope?.inReplyTo)].filter((x) => x !== entry.msgid);
  return { uid: m.uid, entry, facts, refs: [...new Set(refs)] };
}

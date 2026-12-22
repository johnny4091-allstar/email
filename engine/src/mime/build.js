// Builds the bytes of an outgoing message.
import MailComposer from 'nodemailer/lib/mail-composer';
import { toBytes } from './bytes.js';
import { cleanType } from './names.js';
import { oneLine, isAddress } from './message.js';
import { outgoing, outgoingText } from './clean.js';
import { MailError, lower } from '../util.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n) => String(n).padStart(2, '0');
/** The Date header, on the clock of this device. */
export function dateHeader(time = Date.now()) {
  const d = new Date(time), o = -d.getTimezoneOffset(), a = Math.abs(o);
  return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${o < 0 ? '-' : '+'}${two(Math.floor(a / 60))}${two(a % 60)}`;
}
/** A Message-ID that says nothing about the device: random, at the sender's own domain. Without the brackets. */
export function newMessageId(email) {
  const domain = lower(email).split('@')[1] || '';
  return `${crypto.randomUUID()}@${/^[a-z0-9][a-z0-9.-]{0,200}$/.test(domain) ? domain : 'localhost.invalid'}`;
}
/** Recipients as the composer wants them. An address that cannot work is reported, or left out of a draft. */
function recipients(list, strict) {
  const out = [], seen = new Set();
  for (const p of list || []) {
    const email = String(p?.email ?? '').trim();
    if (!email && !p?.name) continue;
    if (!isAddress(email)) { if (strict) throw new MailError('invalid', `“${oneLine(email || p.name, 80)}” is not a complete email address. Correct it and send the message again.`); continue; }
    if (seen.has(lower(email))) continue;
    seen.add(lower(email));
    out.push({ name: oneLine(p.name, 200), address: email });
  }
  return out;
}

/**
 * -> { raw, copy, envelope: { from, to }, parts }
 * raw goes to the server and never names the Bcc people, copy does and is for Sent and Drafts. parts: file index -> part number.
 * files: [{ name, type, bytes, cid }], those with a cid belong to the text. picture: see clean.outgoing.
 */
export async function buildMessage({ from, to, cc, bcc, replyTo, subject, html = '', picture, files = [], date, messageId, inReplyTo, references = [], importance, receipt, draft = false }) {
  const strict = !draft, page = outgoing(html, { picture, draft }), lists = { to: recipients(to, strict), cc: recipients(cc, strict), bcc: recipients(bcc, strict) };
  if (strict && !lists.to.length && !lists.cc.length && !lists.bcc.length) throw new MailError('invalid', 'This message has no recipient. Add one and send it again.');
  const sender = { name: oneLine(from.name, 200), address: from.email };
  const composer = new MailComposer({
    from: sender, ...lists, ...(replyTo?.length && { replyTo: recipients(replyTo, strict) }), subject: oneLine(subject, 2000), text: outgoingText(page), html: page,
    messageId: `<${messageId}>`, date: dateHeader(date), ...(inReplyTo && { inReplyTo: `<${inReplyTo}>` }), ...(references.length && { references: references.map((r) => `<${r}>`).join(' ') }),
    headers: { ...(importance === 'high' && { 'X-Priority': '1 (Highest)', Importance: 'High' }), ...(importance === 'low' && { 'X-Priority': '5 (Lowest)', Importance: 'Low' }), ...(receipt && { 'Disposition-Notification-To': `<${from.email}>` }) },
    attachments: files.map((f) => ({ filename: f.name, content: toBytes(f.bytes), contentType: cleanType(f.type), contentDisposition: f.cid ? 'inline' : 'attachment', ...(f.cid && { cid: f.cid }) })),
    disableFileAccess: true, disableUrlAccess: true, boundaryPrefix: '----=_Part', newline: 'win',
  });
  const mail = composer.compile(), envelope = mail.getEnvelope();
  const raw = new Uint8Array(await mail.build());
  let copy = raw;
  // Other apps find the Bcc people only in the copy the sender keeps.
  if (lists.bcc.length) { mail.keepBcc = true; const again = composer.compile(); again.keepBcc = true; copy = new Uint8Array(await again.build()); }
  return { raw, copy, envelope: { from: envelope.from || from.email, to: [...new Set(envelope.to)] }, parts: partNumbers(mail, files) };
}
/** Where each file ended up, numbered the way IMAP does. */
function partNumbers(mail, files) {
  const leaves = [], walk = (n, number) => (n.multipart ? n.childNodes.forEach((c, i) => walk(c, number ? `${number}.${i + 1}` : String(i + 1))) : leaves.push({ number: number || '1', cid: (n.getHeader('Content-ID') || '').replace(/[<>]/g, ''), file: /^(inline|attachment)/.test(n.getHeader('Content-Disposition') || '') }));
  walk(mail, '');
  const plain = leaves.filter((l) => l.file && !l.cid);
  let i = 0;
  return files.map((f) => (f.cid ? leaves.find((l) => l.cid === f.cid) : plain[i++])?.number ?? null);
}

// A message as Graph describes it, turned into the list entry of the interface and the facts the sync compares.
import { bare, factsOf as meaning, fileId, headersOf, keptHeaders, nameFor, oneLine, people as clean, short } from '../mime/message.js';
import { cleanType } from '../mime/names.js';

const enc = encodeURIComponent;
/** Query part of an address: { $top: 50 } -> "$top=50". */
export const query = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${enc(v)}`).join('&');
export const messageUrl = (gid) => `/me/messages/${enc(gid)}`;

export const SELECT = 'id,subject,bodyPreview,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,sentDateTime,isRead,isDraft,flag,importance,inferenceClassification,conversationId,internetMessageId,hasAttachments,parentFolderId,lastModifiedDateTime';
// Size (PidTagMessageSize) and whether it was answered (PidTagLastVerbExecuted) are only there as extended properties.
const SIZE = 'Integer 0x0E08', VERB = 'Integer 0x1081';
export const EXPAND = `singleValueExtendedProperties($filter=id eq '${SIZE}' or id eq '${VERB}')`;
export const LIGHT = 'id,isRead,flag,receivedDateTime,parentFolderId'; // enough to compare
const ANSWERED = [102, 103]; // replied to the sender, replied to all

const extra = (m, id) => { const p = (m.singleValueExtendedProperties || []).find((x) => String(x?.id).toLowerCase() === id.toLowerCase()); const n = Number(p?.value); return Number.isFinite(n) ? n : null; };
const people = (list) => clean((Array.isArray(list) ? list : list ? [list] : []).map((r) => r?.emailAddress));
const time = (s) => { const t = Date.parse(s || ''); return Number.isFinite(t) && t > 0 ? t : 0; };
export const receivedAt = (m) => time(m.receivedDateTime) || time(m.sentDateTime);

/** The same conversation has the same name in every folder of the account. */
export const threadOf = (account, m) => (m.conversationId ? `tm-${short(`${account}\n${m.conversationId}`)}` : undefined);

/** What the server knows about a message that was found in the folder the interface calls `ui`. Only what the answer contains. */
export function factsOf(m, account, ui, old) {
  const f = { gids: { ...old?.gids, [account]: m.id }, folder: ui };
  if (typeof m.isRead === 'boolean') f.unread = !m.isRead;
  if (m.flag) f.flagged = m.flag.flagStatus === 'flagged';
  // Graph cannot be told that a message was answered, so "not answered" says nothing: it may have been answered here.
  if (ANSWERED.includes(extra(m, VERB))) f.answered = true;
  if (typeof m.isDraft === 'boolean') f.draft = m.isDraft || undefined;
  if (m.isDraft && isWhole(m)) { f.sum = sumOf(m); if (time(m.lastModifiedDateTime)) f.mod = time(m.lastModifiedDateTime); }
  if (receivedAt(m)) f.at = receivedAt(m);
  return f;
}
/** After a change Graph may name only the fields that changed. */
export const isWhole = (m) => ['subject', 'toRecipients', 'bodyPreview', 'receivedDateTime'].every((k) => k in m);
/** Tells whether a draft was edited somewhere else. Made from what Graph gives back unchanged. */
export const sumOf = (m) => short(JSON.stringify([m.subject || '', ...['toRecipients', 'ccRecipients', 'bccRecipients'].map((k) => people(m[k]).map((p) => p.email.toLowerCase())), String(m.bodyPreview || '').replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 150)]));

/** Did somebody else edit this draft since we wrote `srv`? Exchange itself touches a new draft for a few seconds. */
export const editedElsewhere = (m, srv) => !!m.isDraft && isWhole(m) && !!srv?.sum && sumOf(m) !== srv.sum && time(m.lastModifiedDateTime) > (srv.mod || 0) + 5000;

/** The list entry, without id, account, folder and the flags. */
export function entryOf(m, account) {
  const from = people(m.from || m.sender)[0] || { name: '', email: '' }, reply = people(m.replyTo).find((p) => p.email), size = extra(m, SIZE);
  const sent = time(m.sentDateTime), got = time(m.receivedDateTime);
  return {
    msgid: bare(m.internetMessageId) || `none-${short(m.id)}`, thread: threadOf(account, m) || `tm-${short(m.id)}`,
    from, to: people(m.toRecipients), cc: people(m.ccRecipients), bcc: people(m.bccRecipients),
    ...(reply && reply.email.toLowerCase() !== from.email.toLowerCase() && { replyAddress: reply }),
    subject: oneLine(m.subject), preview: oneLine(m.bodyPreview, 220), date: got || sent || Date.now(), ...(size !== null && { size }),
    importance: ['high', 'low'].includes(m.importance) ? m.importance : 'normal', categories: [], attachments: [], pinned: false, snoozedUntil: null, sendAt: null,
    bucket: m.inferenceClassification === 'other' ? 'other' : 'focused', tab: 'primary',
  };
}
/** What the headers add to an entry: mailing list, automatic mail, how to unsubscribe. `headers` goes along to the rules only. */
export function withHeaders(entry, list) {
  if (!Array.isArray(list) || !list.length) return entry;
  const heads = headersOf(list.map((h) => ({ key: String(h?.name || ''), value: h?.value }))), more = meaning(heads, entry.from);
  for (const k of ['msgid', 'importance', 'replyAddress']) delete more[k]; // Graph told us already
  return { ...entry, ...Object.fromEntries(Object.entries(more).filter(([, v]) => v !== undefined)), headers: keptHeaders(heads) };
}
/** Files named in an answer to .../attachments. Pictures inside the text are not files to the person. */
export const filesOf = (list, msgid) => (Array.isArray(list) ? list : []).filter((a) => a && !a.isInline).slice(0, 500).map((a, i) => (
  { id: fileId(msgid, null, i), name: nameFor({ filename: a.name, type: cleanType(a.contentType) }, i), type: cleanType(a.contentType), size: Number(a.size) || 0 }));

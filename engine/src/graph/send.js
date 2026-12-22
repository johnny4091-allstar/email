// Sending through Graph. One request sends the message, and it is never repeated when it is unclear whether it arrived.
//
//   small, nobody in Bcc    the message itself goes to sendMail
//   small, with Bcc         it becomes a draft, the Bcc people are added there, and the draft is sent. A Bcc line inside
//                           the message could reach the others.
//   large                   a draft field by field, the files one after the other, and the draft is sent
//
// Exchange answers "accepted" and files the message in Sent by itself.
import { MailError, lower, sleep } from '../util.js';
import { toBase64, toBytes, utf8 } from '../mime/bytes.js';
import { headersOf, bare, peopleIn } from '../mime/message.js';
import { tuning } from './client.js';
import { messageUrl } from './entry.js';
import { discardSql, discarded, known } from './places.js';
import { byMsgid } from './pull.js';
import { MIME_MAX, attach, createDraft, describe, dissect, divide, fileOf } from './upload.js';

const MOST_PEOPLE = 1000, MOST_BYTES = 200 * 1048576, PATIENCE = 30 * 60000;
const TOO_BIG = 'This message is too large to send. Outlook.com takes up to 25 MB and work accounts usually up to 35 MB, files included. Remove a file or send a link to it instead.';
export const looking = { tries: 6 }; // how often to look in Sent after an answer got lost

export function createSend(ctx, { graph, pull }) {
  const { db } = ctx;
  const fail = (e) => ({ state: 'failed', sent: false, unknown: false, error: e.code === 'toobig' ? new MailError('toobig', TOO_BIG, { cause: e }) : e });
  const DONE = { state: 'sent', sent: true, unknown: false, error: null };
  const unknown = (cause) => ({ state: 'unknown', sent: false, unknown: true, error: new MailError('server', 'The connection broke while the message was being sent, so it is not certain that it went out. Look in Sent at Outlook before you send it again.', { cause, retry: false }) });

  /**
   * raw: the message without a Bcc line. envelope: { from, to }, where `to` holds everybody.
   * Never throws. { state: 'sent' | 'failed' | 'unknown', error }: "failed" means that it certainly did not go out.
   */
  return async function send(account, { raw, envelope } = {}) {
    const g = graph(account.id), bytes = toBytes(raw), heads = headersOf(bytes), msgid = bare(heads.get('message-id')?.[0]);
    const lines = ['to', 'cc'].flatMap((k) => heads.get(k) || []), people = lines.flatMap(peopleIn).filter((p) => p.email).map((p) => lower(p.email)), named = new Set([...people, ...lines.flatMap((x) => lower(x).split(/[\s<>,;]+/))]); // the second way also knows unusual addresses
    const all = [...new Map((envelope?.to || []).map((x) => { const email = String(x?.email ?? x?.address ?? x).trim(); return [lower(email), email]; })).values()].filter(Boolean), meant = new Set(all.map(lower));
    const bcc = all.filter((x) => !named.has(lower(x))).map((email) => ({ name: '', email }));
    const started = Date.now();
    let gid = null;
    /** It was accepted. From now on it is not our draft any more, and it is never deleted. */
    const done = async () => { if (gid) await db.run(discarded(gid)); return DONE; };
    try {
      if (!all.length) throw new MailError('invalid', 'This message has no recipient. Add one and send it again.');
      if (all.length > MOST_PEOPLE) throw new MailError('invalid', `Microsoft sends a message to at most ${MOST_PEOPLE} people at once (500 at Outlook.com). Send it in several parts.`);
      if (bytes.length > MOST_BYTES) throw new MailError('toobig', TOO_BIG);
      if (heads.has('bcc')) throw new MailError('invalid', 'This message could not be sent as it is. Open it and send it again.'); // it would tell everybody who else got it
      if (people.some((x) => !meant.has(x))) throw new MailError('unsupported', 'Microsoft sends a message to everybody it names, and here only some of them were to get it. Nothing was sent.');
      // A connection that is long dead shows itself here and not in the request that must not be repeated.
      await g.get('/me/mailFolders/sentitems?$select=id', { urgent: true });
      if (bytes.length <= MIME_MAX && !bcc.length) {
        try { await g.call('POST', '/me/sendMail', { body: utf8(toBase64(bytes)), type: 'text/plain', once: true, urgent: true, timeout: tuning.transfer }); return DONE; } catch (e) {
          if (!e.maybe) return fail(e);
          return (await inSent(g, msgid)) ? DONE : unknown(e);
        }
      }
      // From here on there is a draft at the server that is ours. It is noted first, so that it goes away whatever happens.
      const keep = async (m) => { if (!m?.id) throw new MailError('server', 'Microsoft sent an answer the app could not read. It will be tried again.'); gid = m.id; pull.passing.add(gid); const [sql, values] = discardSql(account.id, gid); await db.run([sql, [values[0], JSON.stringify({ ...JSON.parse(values[1]), after: Date.now() + PATIENCE })]]); };
      if (bytes.length <= MIME_MAX) {
        await keep(await createDraft(g, bytes, { urgent: true }));
        const now = await g.patch(messageUrl(gid), { bccRecipients: bcc.map((p) => ({ emailAddress: { address: p.email } })) }, { urgent: true });
        if (now && 'bccRecipients' in now && now.bccRecipients.length < bcc.length) throw new MailError('server', 'Microsoft did not take all Bcc recipients, so nothing was sent.');
      } else {
        const mail = { ...(await dissect(bytes)), bcc };
        if (mail.sealed) throw new MailError('toobig', TOO_BIG); // put together anew it would not be the signed message any more
        const body = describe(mail), { along, after } = divide(mail.files, JSON.stringify(body).length);
        await keep(await g.post('/me/messages', { ...body, ...(along.length && { attachments: along.map(fileOf) }) }, { once: true, urgent: true, timeout: tuning.transfer }));
        if (after.length && (await attach(g, gid, after)) < mail.files.length) throw new MailError('server', 'Not all attachments reached Microsoft, so nothing was sent. It will be tried again.');
      }
    } catch (e) {
      if (gid) await discard(g, gid); else if (e.maybe && msgid) await stray(account, g, msgid, started);
      if (!(e instanceof MailError)) ctx.log('error', `graph: preparing a message to send failed: ${e?.name}`);
      return fail(e instanceof MailError ? e : new MailError('server', 'This message could not be prepared for sending. Please try again.', { cause: e }));
    }
    try { await g.call('POST', `${messageUrl(gid)}/send`, { once: true, urgent: true, timeout: tuning.transfer }); return await done(); } catch (e) {
      if (!e.maybe) { await discard(g, gid); return fail(e); }
      return (await inSent(g, msgid, gid)) ? done() : unknown(e); // the draft stays noted: when it is still a draft later, it is taken away
    }
  };

  async function discard(g, gid) {
    try { await g.remove(messageUrl(gid)); } catch (e) { if (e.code !== 'notfound') return; }
    await db.run(discarded(gid));
  }
  /** The answer to our new draft got lost. Nothing was sent, but it may stand in Drafts now. */
  async function stray(account, g, msgid, started) {
    try {
      const list = (await g.get(byMsgid('/me/mailFolders/drafts', msgid, 'id,isDraft,createdDateTime'), { urgent: true }))?.value || [], have = await known(db, account.id, list.map((m) => m.id));
      for (const m of list) if (m.isDraft && !have.has(m.id) && Date.parse(m.createdDateTime) > started - 60000) await discard(g, m.id);
    } catch { /* then a draft too many stays, which harms nobody */ }
  }
  /** Did it go out after all? It shows up in Sent, or our draft is no draft any more. */
  async function inSent(g, msgid, gid) {
    for (let i = 0; i < looking.tries; i++) {
      await sleep(tuning.backoff[Math.min(i, tuning.backoff.length - 1)]);
      try {
        if (msgid && (await g.get(byMsgid('/me/mailFolders/sentitems', msgid, 'id'), { urgent: true }))?.value?.length) return true;
        if (gid && (await g.get(`${messageUrl(gid)}?$select=id,isDraft`, { urgent: true }))?.isDraft === false) return true;
      } catch (e) { if (e.code === 'cancelled') return false; } // not reachable, or not there at this moment: ask again
    }
    return false;
  }
}

// The IMAP commands the sync uses, each made safe on its own: UIDs only, never a bare EXPUNGE over other people's
// deletions, and a clear difference between "done", "refused" (Refused) and "the connection went away, nobody knows".
import { Refused, sure } from './line.js';

export const has = (client, name) => client.capabilities.has(name) || (client.enabled.has('IMAP4REV2') && ['MOVE', 'UIDPLUS', 'UNSELECT'].includes(name));
export const isGmail = (client) => client.capabilities.has('X-GM-EXT-1');
const pieces = (uids, size = 400) => { const list = [...uids]; return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size)); };

/** 1,2,3,7 -> "1:3,7" */
export function pack(uids) {
  const list = [...new Set(uids)].sort((a, b) => a - b), out = [];
  for (let i = 0; i < list.length; i++) {
    const from = list[i];
    while (list[i + 1] === list[i] + 1) i++;
    out.push(from === list[i] ? `${from}` : `${from}:${list[i]}`);
  }
  return out.join(',');
}

/** Select a folder. Returns what it looked like at that moment. `fresh` asks again even when it is already open. */
export async function open(client, path, { fresh = false } = {}) {
  if (!fresh && client.mailbox?.path === path) return snapshot(client.mailbox);
  return snapshot(await sure(client, () => client.mailboxOpen(path)));
}
const snapshot = (box) => ({
  path: box.path, uidvalidity: String(box.uidValidity ?? ''), uidnext: Number(box.uidNext) || 0, exists: box.exists || 0,
  modseq: box.highestModseq && !box.noModseq ? String(box.highestModseq) : null, readOnly: !!box.readOnly,
});

export async function status(client, path) {
  const s = await sure(client, () => client.status(path, { messages: true, uidNext: true, uidValidity: true, unseen: true, ...(client.enabled.has('CONDSTORE') && { highestModseq: true }) }));
  return plainStatus(s);
}
export const plainStatus = (s) => s && !s.error && { uidvalidity: String(s.uidValidity ?? ''), uidnext: Number(s.uidNext) || 0, exists: s.messages ?? 0, unseen: s.unseen ?? 0, modseq: s.highestModseq ? String(s.highestModseq) : null };

/** UIDs that match, lowest first. A refused or unreadable answer throws: it must never look like "no messages". */
export async function search(client, query) {
  if (!client.mailbox?.exists) return [];
  const list = await sure(client, () => client.search(query, { uid: true, strict: true }));
  return [...list].sort((a, b) => a - b);
}
export async function fetch(client, uids, query, options = {}) {
  const set = typeof uids === 'string' ? uids : pack(uids);
  if (!set || !client.mailbox?.exists) return [];
  const list = await sure(client, () => client.fetchAll(set, { uid: true, ...query }, { uid: true, ...options }));
  // A server may add news about other messages, or split one message over several lines.
  const out = new Map();
  for (const m of list) if (m.uid) out.set(m.uid, { ...out.get(m.uid), ...m });
  return [...out.values()];
}

export async function setFlag(client, uids, flag, on) {
  for (const part of pieces(uids)) await sure(client, () => (on ? client.messageFlagsAdd(pack(part), [flag], { uid: true, silent: true }) : client.messageFlagsRemove(pack(part), [flag], { uid: true, silent: true })));
}
export async function setLabel(client, uids, label, on) {
  for (const part of pieces(uids)) await sure(client, () => (on ? client.messageFlagsAdd(pack(part), [label], { uid: true, useLabels: true }) : client.messageFlagsRemove(pack(part), [label], { uid: true, useLabels: true })));
}

/**
 * Take messages out of the open folder, and only these. Without UIDPLUS the server can only throw away everything that
 * is marked as deleted, so that is done only when nothing else is marked. Otherwise ours stay marked, which hides them.
 */
export async function erase(client, uids) {
  for (const part of pieces(uids)) {
    if (has(client, 'UIDPLUS')) { await sure(client, () => client.messageDelete(pack(part), { uid: true })); continue; }
    await setFlag(client, part, '\\Deleted', true);
    const marked = await search(client, { deleted: true });
    if (marked.length && marked.every((u) => part.includes(u))) await sure(client, async () => { const r = await client.exec('EXPUNGE'); r.next(); return true; });
  }
}
/** Move with one command. Returns old UID -> new UID, or null when the server does not say. Needs MOVE. */
export async function move(client, uids, path) {
  const done = new Map();
  let told = false;
  for (const part of pieces(uids)) {
    const r = await sure(client, () => client.messageMove(pack(part), path, { uid: true }));
    if (r.uidMap) { told = true; for (const [from, to] of r.uidMap) done.set(Number(from), Number(to)); }
  }
  return told ? done : null;
}
export async function copy(client, uids, path) {
  const done = new Map();
  let told = false;
  for (const part of pieces(uids)) {
    const r = await sure(client, () => client.messageCopy(pack(part), path, { uid: true }));
    if (r.uidMap) { told = true; for (const [from, to] of r.uidMap) done.set(Number(from), Number(to)); }
  }
  return told ? done : null;
}
/** Upload. Returns the new UID, or null when the server does not say. */
export async function append(client, path, raw, flags, date) {
  const r = await sure(client, () => client.append(path, raw, flags, date)).catch((e) => { throw e?.serverResponseCode === 'APPENDLIMIT' ? new Refused('TOOBIG') : e; }); // the library compares the size itself
  return r.uid || null;
}

/** The whole message, in pieces when it is large, so that other jobs of the connection are not kept waiting for ever. */
export async function source(client, uid, { piece = 4 * 1048576, limit = 200 * 1048576 } = {}) {
  const [head] = await fetch(client, [uid], { size: true, flags: true, internalDate: true });
  if (!head) return null;
  if (head.size > limit) throw new Refused('TOOBIG');
  if (head.size <= piece) {
    const m = await sure(client, async () => (await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true })) || { source: null });
    return m.source ? { ...head, raw: new Uint8Array(m.source) } : null;
  }
  const parts = [];
  let at = 0;
  while (at <= limit) {
    const m = await sure(client, async () => (await client.fetchOne(String(uid), { uid: true, source: { start: at, maxLength: piece } }, { uid: true })) || { source: null });
    if (!m.source && at < head.size) return null; // deleted while we were reading: half a message must never pass for a whole one
    if (!m.source) return { ...head, raw: join(parts, at) };
    if (m.source.length) parts.push(m.source);
    at += m.source.length;
    if (m.source.length < piece) return { ...head, raw: join(parts, at) };
  }
  throw new Refused('TOOBIG');
}
function join(parts, size) {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

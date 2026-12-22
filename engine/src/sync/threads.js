// Conversations. A message belongs to the oldest message it refers to, so the name of a conversation is made from that
// message's id: the same in every folder, and the same whether the question or the answer arrives first.
import { marks, chunks } from '../db.js';
import { bare, short } from './shape.js';

export const threadOf = (account, id) => `th-${short(`${account}\n${id}`)}`;
export const gmailThread = (account, thread) => `tg-${short(`${account}\n${thread}`)}`;
/** Rows by Message-ID, whichever way the id was written down. Returns id -> [rows]. */
export async function byMessageId(db, account, ids, columns = 'id, msgid, thread') {
  const out = new Map();
  for (const part of chunks([...new Set(ids)].filter(Boolean), 200)) {
    const both = part.flatMap((x) => [x, `<${x}>`]);
    for (const r of await db.all(`SELECT ${columns} FROM messages WHERE account = ? AND msgid IN (${marks(both.length)})`, [account, ...both])) {
      const k = bare(r.msgid);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(r);
    }
  }
  return out;
}

/**
 * Give every item ({ entry, facts, refs }) its thread. Returns the messages whose conversation got a new name, because
 * what they answered to has only arrived now: [{ id, thread }].
 */
export async function assignThreads(db, account, items) {
  if (!items.length) return [];
  const known = await byMessageId(db, account, items.flatMap((x) => [x.refs[0], ...x.refs.slice(-20)])), fresh = new Map(), renamed = new Map();
  const follow = (t) => { for (let i = 0; i < 50 && renamed.has(t); i++) t = renamed.get(t); return t; };
  const thread = (id) => fresh.get(id) || known.get(id)?.find((r) => r.thread)?.thread;
  // Oldest first, so that inside one batch the question comes before its answers.
  for (const x of [...items].sort((a, b) => a.refs.length - b.refs.length || a.entry.date - b.entry.date)) {
    const own = x.entry.msgid, root = x.refs[0], near = x.refs.slice(-3).reverse();
    x.entry.thread = x.facts.thread ? gmailThread(account, x.facts.thread) : follow(!root ? threadOf(account, own) : thread(root) || near.map(thread).find(Boolean) || threadOf(account, root));
    fresh.set(own, x.entry.thread);
    if (x.facts.thread) continue;
    // Answers that came before this message were filed under its own name, or under one that it now explains.
    for (const id of [own, ...x.refs.slice(1).slice(-20)]) {
      const waiting = threadOf(account, id);
      if (waiting !== x.entry.thread && (id === own || !thread(id)) && !renamed.has(waiting)) renamed.set(waiting, x.entry.thread);
    }
  }
  for (const x of items) x.entry.thread = follow(x.entry.thread);
  const moved = [];
  for (const part of chunks([...renamed.keys()], 200)) for (const r of await db.all(`SELECT id, thread FROM messages WHERE account = ? AND thread IN (${marks(part.length)})`, [account, ...part])) moved.push({ id: r.id, thread: follow(r.thread) });
  return moved.filter((r) => r.thread);
}

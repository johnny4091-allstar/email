// What the interface asks for that reaches further than the mail it has loaded.
import { MailError, lower } from './util.js';
import { chunks } from './db.js';

export function createBulk(ctx) {
  const { db, store } = ctx, page = 500;
  /** Changes in steps, so that a large mailbox does not hold up the interface. Answers what was done, with the old values for Undo. */
  async function change(ids, make) {
    const ops = [];
    for (const part of chunks(ids, page)) await ctx.lock('commit', async () => {
      const list = [];
      for (const m of await store.messages(part)) {
        const patch = make(m);
        if (patch) list.push({ kind: 'set', c: 'messages', id: m.id, patch, old: Object.fromEntries(Object.keys(patch).map((k) => [k, m[k] ?? null])) });
      }
      if (list.length) await ctx.change(list.map(({ old: _, ...op }) => op), { from: 'engine' });
      ops.push(...list);
    });
    return { ops };
  }

  return {
    methods: {
      /** List entries the interface does not have: by id, with their conversations when asked, or one whole conversation. */
      async messages({ ids = [], thread, threads = false } = {}) {
        const found = ids.length ? await store.messages(ids.slice(0, 5000)) : [], wanted = new Set(thread ? [thread] : threads ? found.map((m) => m.thread).filter(Boolean) : []);
        for (const t of wanted) for (const r of await db.all('SELECT json FROM messages WHERE thread = ? AND deleted = 0 ORDER BY date DESC LIMIT 1000', [t])) found.push(JSON.parse(r.json));
        return { messages: [...new Map(found.map((m) => [m.id, m])).values()] };
      },
      /** Tidy the inbox of everything from one sender. mode: 'all' | 'keep' (all but the latest) | 'archive'. -> { ops } */
      async sweep({ email, mode = 'all' } = {}) {
        const from = lower(email);
        if (!from) throw new MailError('invalid', 'This message has no sender to look for.');
        const rows = await db.all("SELECT id, json FROM messages WHERE folder = 'inbox' AND deleted = 0 AND snoozed IS NULL AND instr(lower(json), ?) > 0 ORDER BY date DESC", [from]);
        const ids = rows.filter((r) => lower(JSON.parse(r.json).from?.email) === from).map((r) => r.id);
        return change(mode === 'keep' ? ids.slice(1) : ids, (m) => (m.folder !== 'inbox' ? null : mode === 'archive' ? { folder: 'archive', snoozedUntil: null } : { folder: 'trash', snoozedUntil: null, trashedFrom: 'inbox' }));
      },
      /** Everything in a folder counts as read. `only`: the bucket or tab that is on the screen. -> { ops } */
      async readAll({ account = null, folder, only = null } = {}) {
        const rows = await db.all(`SELECT id, json FROM messages WHERE folder = ? AND unread = 1 AND deleted = 0 ${account && account !== 'all' ? 'AND account = ?' : ''}`, [folder, ...(account && account !== 'all' ? [account] : [])]);
        const fits = (m) => (!only || (only.bucket ? (m.bucket || 'focused') === only.bucket : (m.tab || 'primary') === only.tab)) && !((m.snoozedUntil || 0) > Date.now());
        return change(rows.filter((r) => fits(JSON.parse(r.json))).map((r) => r.id), (m) => (m.unread ? { unread: false } : null));
      },
      /** Delete everything in Deleted or Junk for good, here and on the server. */
      async emptyFolder({ accounts, folder } = {}) {
        if (!['trash', 'junk'].includes(folder)) throw new MailError('invalid', 'Only Deleted and Junk can be emptied.');
        const all = (await store.accounts()).filter((a) => !accounts || accounts.includes(a.id));
        let count = 0;
        for (const a of all) {
          const ids = (await db.all('SELECT id FROM messages WHERE account = ? AND folder = ? AND deleted = 0', [a.id, folder])).map((r) => r.id);
          for (const part of chunks(ids, page)) await ctx.lock('commit', () => ctx.change(part.map((id) => ({ kind: 'remove', c: 'messages', id })), { from: 'engine' }));
          count += ids.length;
          await ctx.parts.sync.empty?.(a, folder); // what only the server has
        }
        return { count };
      },
    },
  };
}

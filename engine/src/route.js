// Microsoft accounts are reached through Microsoft Graph, all others through IMAP. Both offer the same functions,
// so the rest of the engine does not need to know which one it talks to.
export const usesGraph = (account) => account?.private?.api === 'graph';

export function routeMail(ctx, imap, graph) {
  const forAccount = (a) => (usesGraph(a) ? graph : imap);
  /** Where a message is now. One that is being moved to another account is still in the old one. */
  const forMessage = async (id) => {
    const places = await ctx.db.all('SELECT f.account FROM places p JOIN folders f ON f.id = p.folder JOIN messages m ON m.id = p.message WHERE m.id = ? ORDER BY f.account = m.account DESC', [id]);
    for (const { account } of [...places, ...(await ctx.db.all('SELECT account FROM messages WHERE id = ?', [id]))]) { const a = await ctx.store.account(account); if (a) return forAccount(a); }
    return imap;
  };
  return {
    append: (account, ...rest) => forAccount(account).append(account, ...rest),
    find: (account, ...rest) => forAccount(account).find(account, ...rest),
    /** The outbox looks at accounts by itself, and may still wait for its turn when one is removed. */
    syncAccount: async (account, ...rest) => { if (await ctx.store.account(account.id)) return forAccount(account).syncAccount(account, ...rest); },
    removeAccount: (account) => forAccount(account).removeAccount?.(account),
    raw: async (id, ...rest) => (await forMessage(id)).raw(id, ...rest),
    part: async (id, ...rest) => (await forMessage(id)).part(id, ...rest),
    /** Graph sends by itself; null means: use SMTP. */
    sender: (account) => (usesGraph(account) ? graph.send : null),
    // Each side looks at its own accounts only.
    async onCommit(changes) { await imap.onCommit?.(changes); await graph.onCommit?.(changes); },
    async start() { await imap.start?.(); await graph.start?.(); },
    async stop() { await imap.stop?.(); await graph.stop?.(); },
    methods: { older: async ({ account, ...rest }) => forAccount(await ctx.store.account(account)).methods.older({ account, ...rest }) },
  };
}

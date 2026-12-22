// Folders at Microsoft and the folders the interface shows.
// The row in `folders` is what the server had last time, `accounts[].folders` is what the person wants: a difference
// between them is work. A folder is deleted at the server only when the person deleted it here (`extra.gone`), never
// because it is merely missing from a list.
// A folder inside Deleted Items keeps a row of its own, but the interface shows its mail under Deleted.
import { MailError, newId, same } from '../util.js';
import { chunks } from '../db.js';
import { createBook, cleanName, GRACE } from '../sync/folders.js';
import { writer } from './places.js';

const ROLE = { inbox: 'inbox', drafts: 'drafts', sentitems: 'sent', archive: 'archive', junkemail: 'junk', deleteditems: 'trash' };
const NEEDED = ['inbox', 'drafts', 'sentitems', 'deleteditems'];
/** Folders Exchange keeps for itself. */
const APART = ['msgfolderroot', 'outbox', 'syncissues', 'conflicts', 'localfailures', 'serverfailures', 'searchfolders'];
const NAMES = { inbox: 'Inbox', drafts: 'Drafts', sent: 'Sent', archive: 'Archive', junk: 'Junk', trash: 'Deleted' };
const FIELDS = '$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden', PAGE = `$top=100&${FIELDS}`;
const NEW = 5000; // the interface may have sent its list before it heard of a folder this new
const enc = encodeURIComponent;
export const folderUrl = (row) => `/me/mailFolders/${enc(row.path)}`;
const plain = (e) => e instanceof MailError && !e.retry && e.code !== 'signin';
const exists = (e) => e.detail?.status === 409 || (e.detail?.codes || []).includes('ErrorFolderExists');

export function createFolders(ctx, { graph }) {
  const { db, store, lock } = ctx, { still } = writer(ctx), book = createBook(db), names = new Map(); // account -> { inbox: id, …, root, apart: Set, at }
  const one = (id, job) => lock(`graph:folders:${id}`, job);

  const folders = {
    book, rows: book.rows,
    save: (row, { json, ...columns }) => (row.dropped ? null : book.update(row, { ...columns, ...(json && { extra: json }) })),
    /** The row behind a folder of the interface: the real one first, not a folder inside Deleted. */
    async byUi(account, ui) { const rows = (await book.rows(account)).filter((r) => !r.extra.missing); return rows.find((r) => r.role === ui) || rows.find((r) => r.ui === ui && !(ui in NAMES)) || null; },
    byPath: async (account, path) => (await book.rows(account)).find((r) => r.path === path && !r.extra.missing) || null,
    byId: book.byId,
    forget(account) { names.delete(account); book.forget(account); },
    refresh: (account) => one(account.id, () => refresh(account)),
    /** The server's own numbers for one folder. They are shown while the device does not have all of its mail. */
    async count(account, row) {
      const now = await graph(account.id).get(`${folderUrl(row)}?$select=id,totalItemCount,unreadItemCount`);
      await folders.save(row, { total: now?.totalItemCount ?? row.total, unseen: now?.unreadItemCount ?? row.unseen });
    },
    /** What we just changed there ourselves. The next answer of the server corrects it. */
    async recount(account, id, { total = 0, unseen = 0 }) {
      const row = (total || unseen) && (await book.byId(account, id));
      if (row && row.total !== null) await folders.save(row, { total: Math.max(0, row.total + total), unseen: Math.max(0, (row.unseen || 0) + unseen) });
    },

    /** Where mail for a folder of the interface goes. An Archive is made when the mailbox has none. Null when there is no such folder. */
    async target(account, ui) {
      const row = await folders.byUi(account.id, ui);
      if (row || !(ui in NAMES)) return row;
      return one(account.id, async () => {
        await refresh(account);
        const found = await folders.byUi(account.id, ui);
        if (found || ui !== 'archive') return found;
        const made = await create(graph(account.id), null, NAMES.archive), has = await folders.byPath(account.id, made.id);
        if (!has) return book.add(account.id, { path: made.id, ui: 'archive', role: 'archive', name: NAMES.archive, extra: { up: made.parentFolderId, added: Date.now() } });
        await rename(has, 'archive', 'archive'); // the person's own folder of that name
        await publish(account.id);
        return has;
      });
    },

    /** The interface changed its list of folders: remember which ones the person deleted. Returns whether there is something to do. */
    async note(id, before, after) {
      const was = before?.folders || [], now = after?.folders || [], kept = new Set(now.map((f) => f.id));
      if (same(was, now)) return false;
      const rows = await book.rows(id), back = [];
      for (const f of was) {
        const r = !kept.has(f.id) && rows.find((x) => x.ui === f.id && !x.role);
        if (!r) continue;
        if (Date.now() - (r.extra.added || 0) < NEW) back.push(f); else await book.update(r, { extra: { gone: Date.now() } });
      }
      if (back.length) await listed(id, (list) => [...list, ...back.filter((f) => !list.some((x) => x.id === f.id))], (ops) => ctx.change(ops, { from: 'server' })); // the lock is held already
      return true;
    },

    /** Carry out new, renamed and moved folders. Before messages are moved, because they may go there. Returns what the person should know. */
    push: (account) => one(account.id, async () => {
      const said = [], g = graph(account.id), rows = await book.rows(account.id), done = new Set(), list = async () => (await store.account(account.id))?.folders || [];
      const wanted = await list(), byUi = (ui) => rows.find((r) => r.ui === ui && !r.role && !r.extra.missing);
      const run = async (f) => {
        if (done.has(f.id)) return;
        done.add(f.id);
        const above = f.parent && wanted.find((x) => x.id === f.parent);
        if (above) await run(above); // parents before children
        const row = rows.find((r) => r.ui === f.id && !r.extra.missing), up = f.parent ? byUi(f.parent) : null, name = cleanName(f.name, '');
        if (row && (row.role || row.extra.gone)) return;
        try {
          if (!row) {
            if (f.parent && !up && above) return; // the folder around it could not be made
            const made = await create(g, up, name);
            if (rows.some((r) => r.path === made.id)) { said.push(`There is already a folder named "${name}".`); await setList(account.id, (l) => l.filter((x) => x.id !== f.id)); return; }
            await book.add(account.id, { path: made.id, ui: f.id, name: made.displayName || name, parent: up?.ui || null, extra: { up: made.parentFolderId, added: Date.now() } });
          } else {
            if (f.name !== row.name) { const got = await g.patch(folderUrl(row), { displayName: name }, { urgent: true }); await book.update(row, { name: got?.displayName || name }); }
            if ((f.parent || null) !== (row.parent || null) && (up || !f.parent)) {
              const got = await g.post(`${folderUrl(row)}/move`, { destinationId: up ? up.path : 'msgfolderroot' }, { urgent: true });
              await book.update(row, { parent: up?.ui || null, extra: { up: got?.parentFolderId } });
            }
          }
          const now = rows.find((r) => r.ui === f.id);
          if (now && now.name !== f.name) await setList(account.id, (l) => l.map((x) => (x.id === f.id && x.name === f.name ? { ...x, name: now.name } : x)));
        } catch (e) {
          if (!plain(e)) throw e;
          if (e.code === 'notfound' && row) return; // gone meanwhile, the next look at the folders sorts it out
          said.push(exists(e) ? `There is already a folder named "${name}".` : `Microsoft did not accept the change to the folder "${f.name}".`);
          await setList(account.id, (l) => (row ? l.map((x) => (x.id === f.id ? shaped({ ...x, name: row.name, parent: row.parent }) : x)) : l.filter((x) => x.id !== f.id)));
        }
      };
      for (const f of wanted) await run(f);
      return said;
    }),

    /** Folders the person deleted: those where Undo is over, and when to look again. */
    async condemned(account) {
      const rows = await book.rows(account.id), list = (await store.account(account.id))?.folders || [];
      for (const r of rows.filter((x) => x.extra.gone && list.some((f) => f.id === x.ui))) await book.update(r, { extra: { gone: undefined } }); // Undo
      const gone = rows.filter((r) => r.extra.gone && !r.role && !r.extra.missing);
      return { due: gone.filter((r) => r.extra.gone + GRACE <= Date.now()), next: Math.min(...gone.map((r) => r.extra.gone + GRACE)) };
    },
    /**
     * Delete a folder of the person's. The interface has moved the mail it knew to Deleted before. Whatever else is inside
     * was never seen here, so the folder goes to Deleted Items as it is, as in Outlook. Only an empty one is deleted.
     */
    remove: (account, row) => one(account.id, async () => {
      const g = graph(account.id);
      try {
        const now = await g.get(`${folderUrl(row)}?${FIELDS}`);
        if (now.totalItemCount || now.childFolderCount) {
          const move = () => g.post(`${folderUrl(row)}/move`, { destinationId: 'deleteditems' });
          try { await move(); } catch (e) {
            if (!exists(e)) throw e;
            await g.patch(folderUrl(row), { displayName: cleanName(`${row.name} ${new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.')}`, '') });
            await move();
          }
        } else await g.remove(folderUrl(row));
      } catch (e) {
        if (e.code === 'notfound') return null;
        if (!plain(e)) throw e;
        await book.update(row, { extra: { gone: undefined } });
        await publish(account.id);
        return `Microsoft did not delete the folder "${row.name}".`;
      }
      await refresh(account);
      return null;
    }),
  };

  // --- reading ------------------------------------------------------------------------------------------------
  async function refresh(account) {
    const g = graph(account.id), known = await wellKnown(account.id, g), tree = await readTree(g, known), rows = await book.rows(account.id);
    // An answer without an inbox is a server in trouble, not an empty mailbox.
    if (!tree.some((f) => f.id === known.inbox)) throw new MailError('server', 'Microsoft did not list the folders of this mailbox. It will be tried again.');
    const role = new Map(Object.entries(ROLE).filter(([k]) => known[k]).map(([k, r]) => [known[k], r]));
    if (!tree.some((f) => role.get(f.id) === 'archive')) { const f = tree.find((x) => !role.has(x.id) && x.parentFolderId === known.root && x.displayName === NAMES.archive); if (f) role.set(f.id, 'archive'); }
    const byPath = new Map(rows.map((r) => [r.path, r])), wishes = (await store.account(account.id))?.folders || [], wished = new Map(), thrown = new Set([known.deleteditems]);
    // Who holds the id of a role has to let go before another folder can take it.
    for (const r of rows) if (r.role && role.get(r.path) !== r.role) await rename(r, newId('f'), null);
    const order = [];
    for (const f of tree) { // from the top down, so the folder around it is known already
      const own = role.get(f.id) || null, up = byPath.get(f.parentFolderId), parent = up && !up.role && !thrown.has(up.path) ? up.ui : null, name = f.displayName || 'Folder';
      if (thrown.has(f.parentFolderId)) thrown.add(f.id);
      const ui = own || (thrown.has(f.id) ? 'trash' : null);
      let r = byPath.get(f.id);
      const counts = { total: f.totalItemCount ?? null, unseen: f.unreadItemCount ?? null };
      if (!r) {
        // The person may have made a folder of this name here while its answer got lost, or while another device made it.
        const wish = !ui && wishes.find((w) => cleanName(w.name, '') === name && (w.parent || null) === parent && !rows.some((x) => x.ui === w.id));
        r = await book.add(account.id, { path: f.id, ui: ui || wish?.id || newId('f'), role: own, name, parent, extra: { up: f.parentFolderId, added: Date.now() } });
        byPath.set(f.id, r);
        await book.update(r, counts);
      } else {
        if (r.role !== own || (ui && r.ui !== ui) || (!ui && r.ui in NAMES)) await rename(r, ui || newId('f'), own);
        const mine = wishes.find((w) => w.id === r.ui), patch = {};
        // What differs from the server's last state is the person's wish and is sent there. Everything else follows the server.
        if (mine && !ui && !r.extra.gone) wished.set(r, { name: mine.name !== r.name ? mine.name : name, parent: (mine.parent || null) !== (r.parent || null) ? mine.parent || null : parent });
        for (const [k, v] of Object.entries({ name, parent, ...counts })) if ((r[k] ?? null) !== v) patch[k] = v;
        if (r.extra.up !== f.parentFolderId || r.extra.missing) patch.extra = { up: f.parentFolderId, missing: undefined };
        if (Object.keys(patch).length) await book.update(r, patch);
      }
      order.push(r);
    }
    for (const r of rows.filter((x) => !order.includes(x) && !x.extra.missing)) {
      // Asked for by name once more, because a wrong answer here would forget a lot. Their mail is looked for afterwards.
      try { await g.get(`${folderUrl(r)}?$select=id`); } catch (e) { if (e.code !== 'notfound') throw e; await book.update(r, { extra: { missing: Date.now() } }); }
    }
    await publish(account.id, order, wished);
    return book.rows(account.id);
  }
  /** Put the server's folders in the interface's list. What the person changed and the server does not have yet stays. */
  async function publish(id, order, wished = new Map()) {
    const rows = await book.rows(id), sorted = order || rows, own = sorted.filter((r) => !r.role && !(r.ui in NAMES) && !r.extra.gone && !r.extra.missing), ids = new Set(own.map((r) => r.ui));
    await setList(id, (before) => {
      const had = new Map(before.map((f) => [f.id, f]));
      return [...own.map((r) => shaped({ ...had.get(r.ui), id: r.ui, name: r.name, parent: r.parent, ...wished.get(r) })), ...before.filter((f) => !ids.has(f.id) && !rows.some((r) => r.ui === f.id))];
    });
  }
  const shaped = ({ parent, ...f }) => ({ ...f, ...(parent && { parent }) });
  const setList = (id, make) => still((put) => listed(id, make, put));
  async function listed(id, make, put) {
    const account = await store.account(id);
    if (!account) return;
    const before = account.folders || [], list = make(before);
    if (!same(before, list)) await put([{ kind: 'set', c: 'accounts', id, patch: { folders: list } }]);
  }
  /** Messages point at a folder by the interface's id. When that id changes, they follow. */
  async function rename(row, ui, role) {
    const old = row.ui;
    await book.update(row, { ui, role, ...(ui in NAMES && { extra: { gone: undefined } }) });
    if (old === ui) return;
    if (!(old in NAMES)) await setList(row.account, (list) => list.filter((f) => f.id !== old)); // else it would look like a folder still to be made
    const found = await db.all('SELECT m.id FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ?', [row.id]);
    for (const part of chunks(found, 200)) await still(async (put) => {
      const ops = [];
      for (const { id } of part) { const r = await store.row(id); if (r && !r.deleted && r.srv?.folder === old) ops.push({ kind: 'set', c: 'messages', id, patch: r.json.folder === old && r.account === row.account ? { folder: ui } : {}, srv: { folder: ui } }); }
      await put(ops);
    });
  }

  async function wellKnown(id, g) {
    const have = names.get(id);
    if (have && Date.now() - have.at < 864e5) return have;
    const keys = [...Object.keys(ROLE), ...APART], got = await g.batch(keys.map((n) => ({ method: 'GET', url: `/me/mailFolders/${n}?$select=id` }))), out = { apart: new Set(), at: Date.now() };
    keys.forEach((n, i) => {
      const { data, error } = got[i];
      if (error && (NEEDED.includes(n) || !plain(error))) throw error;
      if (!data?.id) return;
      if (ROLE[n]) out[n] = data.id; else if (n === 'msgfolderroot') out.root = data.id; else out.apart.add(data.id);
    });
    names.set(id, out);
    return out;
  }
  /** Every folder with mail, from the top down, without hidden ones and searches. When a part fails, all of it does: half a list would look like deleted folders. */
  async function readTree(g, known) {
    const out = new Map(), use = (list) => list.filter((f) => f?.id && !f.isHidden && !known.apart.has(f.id) && !out.has(f.id) && !/mailSearchFolder/i.test(f['@odata.type'] || ''));
    let level = use(await pages(g, `/me/mailFolders?${PAGE}`));
    for (let depth = 0; level.length && depth < 50; depth++) {
      level.forEach((f) => out.set(f.id, f));
      const parents = level.filter((f) => f.childFolderCount > 0), got = await g.batch(parents.map((f) => ({ method: 'GET', url: `${folderUrl({ path: f.id })}/childFolders?${PAGE}` })));
      level = [];
      for (const r of got) {
        if (r.error?.code === 'notfound') continue; // deleted this moment
        if (r.error) throw r.error;
        level.push(...use([...(r.data?.value || []), ...(r.data?.['@odata.nextLink'] ? await pages(g, r.data['@odata.nextLink']) : [])]));
      }
    }
    return [...out.values()];
  }
  async function create(g, up, name) {
    const at = up ? `${folderUrl(up)}/childFolders` : '/me/mailFolders';
    try { return await g.post(at, { displayName: name }, { once: true, urgent: true }); } catch (e) {
      if (!e.maybe && !exists(e)) throw e;
      const there = (await pages(g, `${at}?${PAGE}`)).find((f) => f.displayName === name); // the answer got lost, or it was there already
      if (there) return there;
      throw e;
    }
  }
  return folders;
}
async function pages(g, url) {
  const out = [];
  for (let next = url, n = 0; next && n < 200; n++) { const page = await g.get(next); out.push(...(page?.value || [])); next = page?.['@odata.nextLink']; }
  return out;
}

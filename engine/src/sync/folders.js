// Folders: what the server lists, what the interface calls it, and changes in either direction.
import { MailError, newId, same } from '../util.js';
import { Refused, sure, tuning } from './line.js';
import { bare } from './shape.js';
import { fetch, isGmail, open, plainStatus, status } from './wire.js';

const ROLE = { '\\inbox': 'inbox', '\\drafts': 'drafts', '\\sent': 'sent', '\\archive': 'archive', '\\junk': 'junk', '\\trash': 'trash' };
/** Collections of messages that are really somewhere else. Reading them too would show everything twice. */
const MIRRORS = ['\\all', '\\flagged', '\\important'];
const NAMES = { archive: 'Archive', trash: 'Trash', sent: 'Sent', drafts: 'Drafts', junk: 'Junk' };
const STATUS = { messages: true, uidNext: true, uidValidity: true, unseen: true, highestModseq: true };

/** How long a deleted folder waits. The Microsoft part uses this, and the other helpers exported here, too. */
export const GRACE = tuning.grace;
const flags = (f) => new Set([...(f.flags || [])].map((x) => String(x).toLowerCase()));

/**
 * Sort out a LIST answer. Returns [{ path, name, role, parent (path), noselect, mirror, virtual, delimiter, status }].
 * Gmail: All Mail is the archive and holds everything; the inbox and the labels are only views of it (`virtual`).
 */
export function arrange(listed, { gmail = false, prefix = '' } = {}) {
  const out = [], list = [...listed], paths = new Map(list.map((f) => [f.path, f]));
  // "Home/Bills" can exist without "Home". Then the interface still needs something to show it in.
  for (const f of listed) for (let at = f, up; (up = at.parentPath) && f.delimiter && !paths.has(up) && up !== prefix.slice(0, -1); at = paths.get(up)) {
    const cut = up.lastIndexOf(f.delimiter), made = { path: up, name: up.slice(cut + 1), parentPath: cut > 0 ? up.slice(0, cut) : '', delimiter: f.delimiter, flags: new Set(['\\Noselect']), made: true };
    paths.set(up, made); list.splice(list.indexOf(at), 0, made);
  }
  const all = gmail && list.find((f) => f.specialUse === '\\All' || flags(f).has('\\all'));
  const top = (f) => { const up = f.parentPath || ''; return !up || up.toUpperCase() === 'INBOX' || up === prefix.slice(0, -1) || flags(paths.get(up) || {}).has('\\noselect') && /^\[g(oogle)?\s?mail\]$/i.test(up); };
  const taken = new Set();
  for (const f of list) {
    const fl = flags(f), special = String(f.specialUse || '').toLowerCase(), noselect = fl.has('\\noselect') || fl.has('\\nonexistent');
    const guessed = String(f.specialUseSource || '').startsWith('name'); // 'name' or 'name-guess'
    let role = f.path.toUpperCase() === 'INBOX' ? 'inbox' : ROLE[special];
    // A guess from the name counts only near the top: "Projects/Archive" is somebody's own folder.
    if (role && role !== 'inbox' && guessed && !top(f)) role = undefined;
    if (role && (noselect || taken.has(role))) role = undefined;
    const mirror = !role && MIRRORS.some((x) => fl.has(x) || (x === special && !guessed)); // a folder that is only called "Starred" is a real one
    if (all && f === all) role = 'archive'; else if (all && role === 'archive') role = undefined;
    if (mirror && f !== all) continue;
    if (role) taken.add(role);
    out.push({ path: f.path, name: role ? NAMES[role] || 'Inbox' : f.name || f.path, role: role || null, delimiter: f.delimiter || '', parent: f.parentPath || '', noselect, all: f === all, virtual: !!all && f !== all && !['junk', 'trash'].includes(role), status: plainStatus(f.status) || null });
  }
  // Containers without a folder of the person's own inside say nothing ("[Gmail]").
  const needed = new Set();
  for (const f of out) if (!f.noselect && !f.role) for (let up = f.parent; up && !needed.has(up); up = paths.get(up)?.parentPath) needed.add(up);
  return out.filter((f) => !f.noselect || needed.has(f.path));
}

/**
 * The rows of the `folders` table, kept in memory so that everybody works on the same objects: a change by one job can
 * never be undone by another one that still holds an older copy. `extra` is the `json` column.
 */
export function createBook(db) {
  const accounts = new Map();
  const book = {
    async rows(account) {
      if (!accounts.has(account)) {
        const reading = db.all('SELECT * FROM folders WHERE account = ? ORDER BY id', [account]).then((list) => list.map((r) => ({ ...r, extra: r.json ? JSON.parse(r.json) : {} })));
        accounts.set(account, reading);
        reading.catch(() => { if (accounts.get(account) === reading) accounts.delete(account); }); // the next question reads again
      }
      return accounts.get(account);
    },
    async byUi(account, ui) { return (await book.rows(account)).find((r) => r.ui === ui); },
    async byId(account, id) { return (await book.rows(account)).find((r) => r.id === id); },
    async add(account, { path, ui, role = null, name, parent = null, extra = {} }) {
      const rows = await book.rows(account), old = rows.find((r) => r.path === path);
      if (old) return old;
      const [r] = await db.run(['INSERT INTO folders (account, path, ui, role, name, parent, json) VALUES (?, ?, ?, ?, ?, ?, ?)', [account, path, ui, role, name, parent, JSON.stringify(extra)]]);
      const row = { id: r.lastId, account, path, ui, role, name, parent, uidvalidity: null, uidnext: null, modseq: null, lowest: null, complete: 0, total: null, unseen: null, extra };
      rows.push(row);
      return row;
    },
    async update(row, { extra, ...columns }) {
      Object.assign(row, columns);
      if (extra) { row.extra = { ...row.extra, ...extra }; columns.json = JSON.stringify(row.extra); }
      const keys = Object.keys(columns);
      if (keys.length) await db.run([`UPDATE folders SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => columns[k] ?? null), row.id]]);
    },
    async drop(row) {
      const rows = await book.rows(row.account), i = rows.indexOf(row);
      row.dropped = true;
      if (i >= 0) rows.splice(i, 1);
      await db.run(['DELETE FROM places WHERE folder = ?', [row.id]], ['DELETE FROM folders WHERE id = ?', [row.id]]);
    },
    forget(account) { accounts.delete(account); },
  };
  return book;
}

export function createFolders(ctx, { book, change }) {
  const { db, store } = ctx, { update } = book;

  async function setList(id, make) {
    const account = await store.account(id);
    if (!account) return;
    const before = account.folders || [], folders = make(before);
    if (!same(before, folders)) await change([{ kind: 'set', c: 'accounts', id, patch: { folders } }]);
  }
  /** Messages keep pointing at a folder by the interface's id. When that id changes, they follow. */
  async function rename(row, ui) {
    if (row.ui === ui) return;
    const old = row.ui;
    await update(row, { ui });
    for (;;) { // also messages that are on their way into this folder
      const rows = await db.all('SELECT id FROM messages WHERE account = ? AND folder = ? AND deleted = 0 AND id NOT IN (SELECT message FROM places WHERE folder = ?) LIMIT 300', [row.account, old, row.id]);
      if (!rows.length) break;
      await change(rows.map((r) => ({ kind: 'set', c: 'messages', id: r.id, patch: { folder: ui } })));
    }
    for (;;) {
      const rows = await db.all('SELECT m.id, m.json, m.srv FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ? AND m.deleted = 0 AND m.srv LIKE ? LIMIT 300', [row.id, `%"folder":${JSON.stringify(old)}%`]);
      if (!rows.length) return;
      await change(rows.map((r) => ({ kind: 'set', c: 'messages', id: r.id, patch: JSON.parse(r.json).folder === old ? { folder: ui } : {}, srv: { folder: ui } })));
    }
  }

  return {
    setList,
    /** Ask the server for its folders and bring both sides in line. Returns the rows with `now`, their state at this moment. */
    async refresh(client, account) {
      const gmail = isGmail(client), list = await sure(client, () => client.list({ statusQuery: STATUS })), found = arrange(list, { gmail, prefix: client.context.prefix });
      // An answer without an inbox is a server in trouble, not an empty mailbox.
      if (!found.some((f) => f.role === 'inbox')) throw new MailError('server', 'The mail server did not list its folders. It will be tried again.');
      const rows = await book.rows(account.id), byPath = new Map(rows.map((r) => [r.path, r])), wishes = (await store.account(account.id))?.folders || [], entry = new Map(wishes.map((f) => [f.id, f]));
      const missing = rows.filter((r) => !found.some((f) => f.path === r.path)), fresh = found.filter((f) => !byPath.has(f.path));
      // A folder that got another name keeps its messages, and with them everything the person attached to them.
      for (const f of [...fresh]) {
        const like = f.status && missing.filter((r) => !r.role && !f.role && r.uidvalidity && r.uidvalidity === f.status.uidvalidity && f.status.uidnext >= (r.uidnext || 0) && (r.extra.exists == null || Math.abs(r.extra.exists - f.status.exists) <= 20));
        const old = like?.length > 1 ? like.find((r) => r.name === f.name || r.path.split(f.delimiter).at(-1) === f.name) : like?.[0];
        if (!old || !(await this.sameMail(client, old, f.path))) continue;
        missing.splice(missing.indexOf(old), 1); fresh.splice(fresh.indexOf(f), 1); byPath.delete(old.path);
        await update(old, { path: f.path });
        byPath.set(f.path, old);
      }
      for (const f of fresh) {
        // The person may have made a folder of this name here while another device made it there: then it is that one.
        const parentUi = byPath.get(f.parent)?.ui, wish = !f.role && wishes.find((w) => w.name === f.name && (w.parent || undefined) === (entry.has(parentUi) ? parentUi : undefined) && !rows.some((r) => r.ui === w.id));
        const ui = f.role || wish?.id || newId('f');
        const row = await book.add(account.id, { path: f.path, ui, role: f.role, name: f.name, extra: { added: Date.now() } });
        row.fresh = true; row.isNew = f.virtual && !f.role;
        byPath.set(f.path, row);
      }
      // Roles first: who holds an id has to let go before another folder can take it.
      for (const f of found) { const r = byPath.get(f.path); if (r.role && r.role !== f.role) await rename(r, newId('f')); }
      for (const f of found) {
        const r = byPath.get(f.path), up = byPath.get(f.parent), parent = up && !up.role ? up.ui : null;
        if (f.role && r.ui !== f.role) await rename(r, f.role);
        const patch = {}, extra = { delimiter: f.delimiter, noselect: f.noselect || undefined, virtual: f.virtual || undefined, all: f.all || undefined, missing: undefined };
        const mine = entry.get(r.ui);
        // A name that differs from what the server had last time is the person's wish and is sent there. Otherwise the server's name counts.
        r.wished = !f.role && mine && !r.fresh && !r.extra.gone && (mine.name !== r.name || (mine.parent || null) !== (r.parent || null)) ? { name: mine.name !== r.name ? mine.name : f.name, parent: (mine.parent || null) !== (r.parent || null) ? mine.parent || null : parent } : null;
        if (r.role !== f.role) patch.role = f.role;
        if (r.name !== f.name) patch.name = f.name;
        if ((r.parent || null) !== parent) patch.parent = parent;
        if (!same({ ...r.extra, ...extra }, r.extra)) patch.extra = extra;
        if (Object.keys(patch).length) await update(r, patch);
        r.now = f.status; r.fresh = false; r.pos = found.indexOf(f);
      }
      for (const r of missing) await this.vanished(client, r);
      await this.publish(account.id);
      return rows;
    },
    /** The interface's list: every folder of the person's own, in the order of the server, and wishes not yet carried out. */
    async publish(id) {
      const rows = await book.rows(id);
      await setList(id, (before) => {
        const had = new Map(before.map((f) => [f.id, f])), own = rows.filter((r) => !r.role && (!r.extra.gone || had.has(r.ui))).sort((a, b) => (a.pos ?? 1e6) - (b.pos ?? 1e6)), ids = new Set(own.map((r) => r.ui));
        const out = own.map((r) => ({ ...had.get(r.ui), id: r.ui, name: r.wished?.name ?? r.name, parent: (r.wished ? r.wished.parent : r.parent) || undefined, noselect: r.extra.noselect || undefined }));
        const wanted = before.filter((f) => !ids.has(f.id) && !rows.some((r) => r.ui === f.id));
        return [...out, ...wanted].map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)));
      });
    },
    /** Is this really the folder we knew under another name? Some servers give all folders the same UIDVALIDITY, and then a UID could mean somebody else's message. */
    async sameMail(client, row, path) {
      const some = await db.all('SELECT p.uid, m.msgid FROM places p JOIN messages m ON m.id = p.message WHERE p.folder = ? ORDER BY p.uid DESC LIMIT 12', [row.id]);
      if (!some.length) return true;
      await open(client, path);
      const there = new Map((await fetch(client, some.map((x) => x.uid), { envelope: true })).map((m) => [m.uid, bare(m.envelope?.messageId)]));
      return some.some((x) => there.has(x.uid)) && some.every((x) => !there.get(x.uid) || !x.msgid || x.msgid.startsWith('none-') || there.get(x.uid) === bare(x.msgid));
    },
    /** A folder that is no longer listed. Asked for by name once more, because a wrong answer here would forget a lot. */
    async vanished(client, row) {
      try { row.now = await status(client, row.path); return; } catch (e) { if (!(e instanceof Refused) || e.passing) throw e; }
      await book.drop(row);
      if (!row.role) await setList(row.account, (list) => list.filter((f) => f.id !== row.ui));
    },

    /**
     * Carry out what the person did to folders here: new, renamed, moved into another, deleted.
     * Returns sentences for what the server refused; those changes are taken back.
     */
    async push(client, id, { toTrash }) {
      const refused = [], rows = await book.rows(id), gmail = rows.some((r) => r.extra.all), account = await store.account(id), byId = new Map(rows.map((r) => [r.ui, r])), delimiter = rows.find((r) => r.extra.delimiter)?.extra.delimiter || client.context.delimiter;
      const base = client.context.prefix, safe = (name) => cleanName(name, delimiter);
      const pathFor = (name, parent) => { const up = parent && byId.get(parent); return up ? `${up.path}${delimiter}${safe(name)}` : `${base}${safe(name)}`; };
      const wanted = (account?.folders || []).filter((f) => !byId.has(f.id)), done = new Set();
      // Parents before children.
      const create = async (f, depth = 0) => {
        if (done.has(f.id) || depth > 20) return;
        done.add(f.id);
        const up = f.parent && wanted.find((x) => x.id === f.parent);
        if (up) await create(up, depth + 1);
        const path = pathFor(f.name, f.parent);
        try {
          if (rows.some((r) => r.path === path)) throw new Refused('ALREADYEXISTS');
          await sure(client, () => client.mailboxCreate(path));
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          refused.push(e.code === 'ALREADYEXISTS' ? `There is already a folder named "${f.name}".` : `The mail server did not accept a folder named "${f.name}".`);
          return setList(id, (list) => list.filter((x) => x.id !== f.id && x.parent !== f.id));
        }
        const parent = byId.has(f.parent) && !byId.get(f.parent).role ? f.parent : null, name = safe(f.name), extra = { delimiter, virtual: gmail || undefined, added: Date.now() };
        const row = await book.add(id, { path, ui: f.id, name, parent, extra });
        try { row.now = await status(client, path); } catch (e) { if (!(e instanceof Refused)) throw e; }
        byId.set(f.id, row);
        if (name !== f.name) await setList(id, (list) => list.map((x) => (x.id === f.id ? { ...x, name } : x)));
      };
      for (const f of wanted) await create(f);

      for (const r of rows.filter((x) => x.wished)) {
        const { name, parent } = r.wished, from = r.path, stays = (parent || null) === (r.parent || null);
        // A folder that only gets another name stays where it is, also inside the inbox, which the interface does not show as its parent.
        const to = stays && from.includes(delimiter) ? from.slice(0, from.lastIndexOf(delimiter) + delimiter.length) + safe(name) : pathFor(name, parent);
        r.wished = null;
        if (to === from) { await update(r, { name: safe(name), parent }); await this.publish(id); continue; }
        try {
          if (rows.some((x) => x !== r && x.path === to)) throw new Refused('ALREADYEXISTS');
          if (`${to}${delimiter}`.startsWith(`${from}${delimiter}`)) throw new Refused('INSIDE');
          await sure(client, () => client.mailboxRename(from, to));
          for (const x of rows) if (x === r || x.path.startsWith(`${from}${delimiter}`)) await update(x, { path: to + x.path.slice(from.length) });
          await update(r, { name: safe(name), parent });
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          refused.push(e.code === 'ALREADYEXISTS' ? `There is already a folder named "${name}".` : `The mail server did not accept the change to the folder "${r.name}".`);
        }
        await this.publish(id);
      }

      const gone = rows.filter((r) => r.extra.gone && !r.role);
      for (const r of gone.sort((a, b) => b.path.length - a.path.length)) {
        if ((account?.folders || []).some((f) => f.id === r.ui)) { await update(r, { extra: { gone: undefined } }); continue; } // Undo
        if (r.extra.gone + tuning.grace > Date.now()) continue;
        try {
          if (!r.extra.noselect && !r.extra.virtual && !(await toTrash(r))) throw new Refused('NOTEMPTY');
          await sure(client, () => client.mailboxDelete(r.path)).catch((e) => { if (!(e instanceof Refused && e.code === 'NONEXISTENT')) throw e; }); // gone already, or it was never more than part of a name
          await book.drop(r);
          byId.delete(r.ui);
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          refused.push(`The mail server did not delete the folder "${r.name}".`);
          await update(r, { extra: { gone: undefined } });
          await this.publish(id);
        }
      }
      return refused;
    },
    /** The row for a folder of the interface, made on the server when it is one of the standard ones and missing. */
    async need(client, id, ui) {
      const row = await book.byUi(id, ui);
      if (row && !row.extra.noselect) return row;
      if (row) { await sure(client, () => client.mailboxCreate(row.path)); await update(row, { extra: { noselect: undefined } }); return row; } // a container becomes a real folder
      if (!NAMES[ui]) return null;
      const path = `${client.context.prefix}${NAMES[ui]}`;
      try { await sure(client, () => client.mailboxCreate(path)); } catch (e) { if (!(e instanceof Refused) || e.code !== 'ALREADYEXISTS') throw e; }
      const made = await book.add(id, { path, ui, role: ui, name: NAMES[ui], extra: { delimiter: client.context.delimiter, added: Date.now() } });
      if (made.ui !== ui) { await rename(made, ui); await update(made, { role: ui, name: NAMES[ui], parent: null, extra: { noselect: undefined } }); } // it was only a container so far
      return made;
    },
    /**
     * The interface changed accounts.folders. A folder that is missing now was deleted by the person, unless it is so new
     * that their list did not have it yet. Only marks: nothing here may wait for another change, because this runs inside one.
     * Returns { marked, back }: how many are to be deleted, and which have to be put back into the list.
     */
    async onCommit(before, after) {
      const kept = new Set((after.folders || []).map((f) => f.id)), lost = (before.folders || []).filter((f) => !kept.has(f.id));
      if (!lost.length) return { marked: 0, back: [] };
      let marked = 0;
      const rows = await book.rows(after.id), back = [];
      for (const f of lost) {
        const r = rows.find((x) => x.ui === f.id && !x.role);
        if (!r) continue;
        if (Date.now() - (r.extra.added || 0) < tuning.young) { back.push(f); continue; }
        await update(r, { extra: { gone: Date.now() } });
        marked++;
      }
      return { marked, back };
    },
  };
}
/** A folder name the server can take: no separator inside, no control characters, not empty, not the inbox. */
export function cleanName(name, delimiter) {
  let s = String(name || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (delimiter) s = s.split(delimiter).join(delimiter === '-' ? '_' : '-');
  if (!s || s.toUpperCase() === 'INBOX') s = s ? `${s} 2` : 'New folder';
  return [...s].slice(0, 120).join('');
}

// Mail: search box, folder pane, command bar, message list and reading pane.
import { html, cx, Icon, IconBtn, Btn, Avatar, ProviderMark, Tag, Side, Empty, DialogHead, openMenu, openDialog, promptDialog, toast, fmtSize, useMedia, arrows, PHONE, DRAWER, useState, useEffect, useLayoutEffect, useRef } from '../lib/ui.js';
import { state, ui, setUI, setSettings, transact, useApp, byId, accountOf } from '../store.js';
import { ROLES, TABS, conversations, threadMessages, badge, tabUnread, hasTabs, customFolders, folderName, isSnoozed, knownPeople, sizeOf } from '../select.js';
import { plain, words, OPERATORS } from '../search.js';
import { fmtStamp, fmtWhen, fmtFull, groupOf } from '../lib/dates.js';
import { MailBody, hasRemote, onPaper } from '../lib/mailbody.js';
import { offsets, stretches } from '../lib/rows.js';
import * as act from '../actions.js';
import { backend, shell } from '../backend.js';
import { useBody, retryBody, reasonOf, withBody, olderAt, loadOlder, moreFound, checkMail } from '../live.js';
import { Attachments, writeTo } from './files.js';
import { Composer, SendState } from './compose.js';
import { InviteCard, openEventEditor } from './calendar.js';
import { openContactCard } from './people.js';
import { taskFromMessage } from './todo.js';
import { openRuleEditor, openCategoryManager, openSettings } from './settings.js';
import { openAddAccount } from './accounts.js';
import { moveMenuItems, categoryMenuItems, snoozeMenuItems } from './keys.js';

const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
const nameOf = (p) => p?.name || p?.email || 'Unknown';
const mine = (p) => state.accounts.some((a) => a.email.toLowerCase() === p?.email?.toLowerCase());
/** What an account is called. Two with the same name are told apart by their address. */
const labelOf = (a) => (state.accounts.some((x) => x.id !== a.id && x.label === a.label) ? a.email : a.label);
const DRAG = 'text/x-aerogram-rows';

// --- search box in the top bar --------------------------------------------------------------------
export function SearchBox() {
  const { ui, state } = useApp();
  const [open, setOpen] = useState(false), [at, setAt] = useState(-1);
  const box = useRef(), input = useRef(), typed = useRef(''), q = ui.query, last = q.split(/\s+/).at(-1).toLowerCase();
  const run = (query) => { typed.current = query.trim() ? query : ''; if (query.trim()) setUI({ query, view: 'mail', picked: [], reading: false }); else act.endSearch(); };
  useEffect(() => { if (q !== typed.current) setOpen(false); }, [q]); // the search was ended or started somewhere else, with Back for instance
  // "from:pri", "to: ama": a person picked from the list answers the question that was asked.
  const asked = /(^|\s)(-?)(from|to|cc):\s*(\S*)$/i.exec(q);
  const swap = (text) => { run(`${q.slice(0, q.length - q.split(/\s+/).at(-1).length)}${text}`); input.current.focus(); setAt(-1); };
  const ops = OPERATORS.filter((o) => !last || o.op.startsWith(last)).slice(0, last ? 4 : 7).map((o) => ({ key: o.op, icon: 'search', text: o.op, hint: o.eg ? `${o.help}, as in ${o.eg}` : o.help, go: () => swap(o.op.endsWith(':') ? o.op : `${o.op} `) }));
  const word = asked ? asked[4].toLowerCase() : last;
  const about = (p) => { run(asked ? `${q.slice(0, asked.index)}${asked[1]}${asked[2]}${asked[3].toLowerCase()}:${p.email} ` : `${q.slice(0, q.length - last.length)}from:${p.email} `); input.current.focus(); setAt(-1); setOpen(false); };
  const who = word.length > 1 ? knownPeople(state).filter((p) => `${p.name} ${p.email}`.toLowerCase().includes(word)).slice(0, 4).map((p) => ({ key: p.email, person: p, text: p.name || p.email, hint: p.email, go: () => about(p) })) : [];
  const items = [...who, ...ops];
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (!box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (open) setOpen(false); else { run(''); e.target.blur(); } }
    if (!open && e.key === 'ArrowDown') { setOpen(true); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((at + (e.key === 'ArrowDown' ? 1 : -1) + items.length + 1) % (items.length + 1)); }
    if (e.key === 'Enter') { if (open && items[at]) items[at].go(); else setOpen(false); }
  };
  return html`<div class="search" ref=${box} role="search" onfocusout=${(e) => { if (e.relatedTarget && !box.current.contains(e.relatedTarget)) setOpen(false); }}>
    <${Icon} n="search" />
    <input id="search" ref=${input} type="text" role="combobox" aria-expanded=${String(open && items.length > 0)} aria-controls="search-tips" aria-activedescendant=${items[at] ? `tip-${at}` : undefined} autocomplete="off" spellcheck=${false} placeholder="Search mail" aria-label="Search mail" value=${q}
      onFocus=${() => setOpen(true)} onClick=${() => setOpen(true)} onInput=${(e) => { run(e.target.value); setOpen(true); setAt(-1); }} onKeyDown=${onKeyDown} />
    ${q && html`<button type="button" class="clear" aria-label="Clear search" onClick=${() => { run(''); input.current.focus(); }}><${Icon} n="x" size=${16} /></button>`}
    ${open && items.length > 0 && html`<div class="tips" id="search-tips" role="listbox" aria-label="Search suggestions">
      ${items.map((t, i) => html`<button type="button" key=${t.key} id=${`tip-${i}`} role="option" tabindex="-1" aria-selected=${String(i === at)} class=${i === at ? 'on' : ''} onMouseDown=${(e) => e.preventDefault()} onClick=${t.go}>${t.person ? html`<${Avatar} person=${t.person} size=${26} />` : html`<${Icon} n=${t.icon} size=${16} />`}<b>${t.text}</b><small class="clip">${t.hint}</small></button>`)}
    </div>`}
  </div>`;
}

// --- folder pane ----------------------------------------------------------------------------------
function FolderRow({ loc, icon, name, depth = 0, custom }) {
  const [over, setOver] = useState(false);
  const on = !ui.query && ui.view === 'mail' && ui.loc.account === loc.account && ui.loc.folder === loc.folder && ui.loc.category === loc.category;
  const waiting = loc.folder === 'outbox' ? stuck() : null, count = waiting ? waiting.length : badge(state, loc), role = ROLES.find((r) => r.id === loc.folder);
  const canDrop = loc.category || (!role?.virtual && !['drafts', 'scheduled', 'outbox', 'sent'].includes(loc.folder));
  const drop = (e) => {
    e.preventDefault(); setOver(false);
    const rows = JSON.parse(e.dataTransfer.getData(DRAG) || '[]');
    if (!rows.length) return;
    if (loc.category) act.toggleCategory(rows, loc.category);
    else act.move(rows, loc.folder, { account: loc.account === 'all' ? undefined : loc.account });
  };
  const menu = (e) => {
    e.preventDefault();
    openMenu(e, [
      { label: 'Mark all as read', icon: 'mail-open', disabled: !unreadIn(loc), onClick: () => (backend ? act.readAll(loc) : transact('Marked all as read', (t) => state.messages.filter((m) => m.unread && (loc.account === 'all' || m.account === loc.account) && m.folder === loc.folder).forEach((m) => t.set('messages', m.id, { unread: false })))) },
      loc.account !== 'all' && { label: custom ? 'New folder inside' : 'New folder', icon: 'folder-plus', onClick: () => newFolder(loc.account, custom && (backend || !custom.parent) ? custom.id : undefined) },
      custom && { label: 'Rename', icon: 'pencil', onClick: async () => { const v = await promptDialog({ title: 'Rename folder', label: 'Name', value: custom.name }); if (v) act.renameFolder(loc.account, custom.id, v); } },
      custom && { label: 'Delete folder', icon: 'trash-2', danger: true, onClick: () => act.deleteFolder(loc.account, custom.id) },
      ['trash', 'junk'].includes(loc.folder) && { label: `Empty ${name}`, icon: 'trash-2', danger: true, onClick: () => act.emptyFolder(loc) },
    ].filter(Boolean), { label: name });
  };
  return html`<button type="button" class=${cx('fold', on && 'on', over && 'over')} style=${{ paddingLeft: 10 + depth * 18 }} aria-current=${on ? 'page' : undefined} onClick=${() => act.goTo(loc)} onContextMenu=${loc.category ? undefined : menu}
    onDragOver=${canDrop ? (e) => { if ([...e.dataTransfer.types].includes(DRAG)) { e.preventDefault(); setOver(true); } } : undefined} onDragLeave=${() => setOver(false)} onDrop=${canDrop ? drop : undefined}>
    ${icon.startsWith('#') ? html`<i class="dot" style=${{ background: `color-mix(in srgb, ${icon} 68%, #e9f2f7)` }}></i>` : html`<${Icon} n=${icon} />`}<span class="clip">${name}${waiting && html` <small class=${whyWaiting(waiting).bad ? 'red' : ''}>${whyWaiting(waiting).text}</small>`}</span>${count > 0 && html`<em class="num">${count}</em>`}</button>`;
}
/** Is anything unread here? Asked when a menu opens, so it may look at every message. */
const unreadIn = (loc) => state.messages.some((m) => m.unread && (loc.account === 'all' || m.account === loc.account) && m.folder === loc.folder) || state.accounts.some((a) => (loc.account === 'all' || a.id === loc.account) && state.counts?.[a.id]?.[loc.folder]?.unread > 0);
/** Apps: messages that should be gone by now. One that waits for the moment of "Undo" does not count. */
const stuck = (account = 'all') => state.messages.filter((m) => m.folder === 'outbox' && (account === 'all' || m.account === account) && (m.sendStatus || m.sendAt < Date.now() - 15000));
function whyWaiting(list) {
  const states = new Set(list.map((m) => m.sendStatus?.state));
  if (states.has('unsure')) return { text: 'Needs your answer', bad: true };
  if (list.some((m) => m.sendStatus?.tries > 0)) return { text: 'Not sent yet', bad: true };
  return { text: !navigator.onLine || states.has('waiting') ? 'Offline' : 'Sending' }; // without a try behind it a message waits for the connection
}
async function newFolder(account, parent) {
  const name = await promptDialog({ title: 'New folder', label: 'Name', ok: 'Create' });
  if (name) act.addFolder(account, name, parent);
}
function AccountFolders({ a }) {
  const [open, setOpen] = useState(ui.loc.account === a.id);
  useEffect(() => { if (ui.loc.account === a.id) setOpen(true); }, [ui.loc.account]);
  const unread = badge(state, { account: a.id, folder: 'inbox' }), own = customFolders(state, a.id), at = ui.status[a.id], bad = ['signin', 'error'].includes(at?.state);
  /** The folders in this one, and theirs. A folder whose parent is not here stands at the top. */
  const nest = (parent, depth) => own.filter((f) => (parent ? f.parent === parent : !f.parent || !own.some((p) => p.id === f.parent))).map((f) => html`<${FolderRow} key=${f.id} custom=${f} loc=${{ account: a.id, folder: f.id }} icon="folder" name=${f.name} depth=${Math.min(depth, 6)} />${depth < 20 && nest(f.id, depth + 1)}`);
  const inner = ['inbox', 'drafts', 'sent', 'archive'].map((id) => ROLES.find((r) => r.id === id)), tail = ['junk', 'trash'].map((id) => ROLES.find((r) => r.id === id));
  const row = (r) => html`<${FolderRow} key=${r.id} loc=${{ account: a.id, folder: r.id }} icon=${r.icon} name=${r.name} depth=${1} />`;
  return html`<div class="acc">
    <div class="acch"><button type="button" class="tw" aria-expanded=${String(open)} aria-label=${`${labelOf(a)} folders`} onClick=${() => setOpen(!open)}><${Icon} n=${open ? 'chevron-down' : 'chevron-right'} size=${15} /></button>
      <button type="button" class="an" title=${bad ? `${a.email}. ${at.text}` : a.email} onClick=${() => { setOpen(true); act.goTo({ account: a.id, folder: 'inbox' }); }}><${ProviderMark} account=${a} /><span class="clip">${labelOf(a)}</span>${bad && html`<${Icon} n="triangle-alert" size=${15} cls="red" /><span class="sr">needs your attention</span>`}${!open && unread > 0 && html`<em class="num">${unread}</em>`}</button>
      <${IconBtn} n="folder-plus" size=${16} label=${`New folder in ${labelOf(a)}`} onClick=${() => newFolder(a.id)} /></div>
    ${open && html`${inner.map(row)}${nest(null, 1)}${tail.map(row)}`}
  </div>`;
}
function Folders() {
  const { state } = useApp();
  return html`<${Side} label="Folders" cls="folders"><div class="scroll-y">
    <h2 class="fh">All accounts</h2>
    ${ROLES.map((r) => html`<${FolderRow} key=${r.id} loc=${{ account: 'all', folder: r.id }} icon=${r.icon} name=${r.name} />${backend && r.id === 'scheduled' && (stuck().length > 0 || ui.loc.folder === 'outbox') && html`<${FolderRow} key="outbox" loc=${{ account: 'all', folder: 'outbox' }} icon="send-horizontal" name="Outbox" />`}`)}
    <h2 class="fh">Accounts<${IconBtn} n="plus" size=${16} label="Add account" onClick=${() => openAddAccount()} /></h2>
    ${state.accounts.map((a) => html`<${AccountFolders} key=${a.id} a=${a} />`)}
    <h2 class="fh">Categories<${IconBtn} n="pencil" size=${15} label="Manage categories" onClick=${() => openCategoryManager()} /></h2>
    ${state.categories.map((c) => html`<${FolderRow} key=${c.id} loc=${{ account: 'all', folder: 'category', category: c.id }} icon=${c.color} name=${c.name} />`)}
  </div>${!backend && html`<p class="note">Preview with sample mail. Nothing is sent.</p>`}<//>`;
}

// --- command bar ------------------------------------------------------------------------------------
const reportMenu = (rows) => [
  { label: 'Junk', icon: 'octagon-alert', onClick: () => act.junk(rows) },
  { label: 'Junk and block sender', icon: 'ban', onClick: () => act.junk(rows, { block: true }) },
  { label: 'Phishing', icon: 'shield-alert', onClick: () => act.junk(rows, { block: true }) },
];
function sweepMenu(m) {
  const who = nameOf(m.from);
  return [{ heading: `Mail from ${who}` },
    { label: 'Delete all in the inbox', icon: 'trash-2', onClick: () => act.sweep(m.from, 'all') },
    { label: 'Keep the latest, delete the rest', icon: 'layers', onClick: () => act.sweep(m.from, 'keep') },
    { label: 'Archive all in the inbox', icon: 'archive', onClick: () => act.sweep(m.from, 'archive') },
    '-', { label: 'Create a rule', icon: 'workflow', onClick: () => ruleFrom(m) }];
}
const ruleFrom = (m) => openRuleEditor({ name: `Mail from ${nameOf(m.from)}`, when: [{ field: 'from', op: 'is', value: m.from.email }], then: [{ do: 'move', value: '' }] });
const bucketItems = (rows) => state.settings.inboxStyle !== 'focused' || ui.loc.folder !== 'inbox' ? [] : (() => {
  const to = ui.tab === 'other' ? 'focused' : 'other', name = to === 'other' ? 'Other' : 'Focused';
  return ['-', { label: `Move to ${name}`, icon: 'corner-down-left', onClick: () => act.moveBucket(rows, to) }, { label: `Always move to ${name}`, icon: 'repeat', onClick: () => act.moveBucket(rows, to, true) }];
})();

/** Commands for the chosen conversations; used by the bar, the overflow menu and the right-click menu. */
function commands(rows) {
  const chosen = act.rowsFor(rows), one = chosen.length === 1 ? chosen[0] : null, none = !rows.length;
  const last = one && (state.settings.conversations ? threadMessages(state, one.thread, ui.loc) : [one.latest]).filter((m) => m.folder !== 'drafts').at(-1);
  const unread = chosen.some((c) => c.unread), flagged = chosen.some((c) => c.flagged), pinned = chosen.some((c) => c.pinned);
  const all = chosen.flatMap((c) => c.messages), allIn = (folder) => all.length > 0 && all.every((m) => m.folder === folder);
  // What is not sent yet stays where it is, and deleted mail does not come back from a snooze.
  const fixed = none || !act.fileable(rows).length, awake = none || !act.snoozable(rows).length;
  return [
    { id: 'delete', label: 'Delete', icon: 'trash-2', none, run: () => act.trash(rows) },
    { id: 'archive', label: 'Archive', icon: 'archive', none: fixed || allIn('archive'), run: () => act.archive(rows) },
    allIn('junk') ? { id: 'notjunk', label: 'Not junk', icon: 'mail-check', none, run: () => act.notJunk(rows) } : { id: 'report', label: 'Report', icon: 'octagon-alert', none: fixed, menu: () => reportMenu(rows) },
    { id: 'move', label: 'Move', icon: 'folder-input', none: fixed, menu: () => moveMenuItems(rows) },
    '|',
    { id: 'reply', label: 'Reply', icon: 'reply', none: !last, run: () => act.reply(last) },
    { id: 'replyall', label: 'Reply all', icon: 'reply-all', none: !last, run: () => act.reply(last, true) },
    { id: 'forward', label: 'Forward', icon: 'forward', none: !last, run: () => act.forward(last) },
    '|',
    { id: 'read', label: unread ? 'Mark as read' : 'Mark as unread', icon: unread ? 'mail-open' : 'mail', none, run: () => act.toggleRead(rows) },
    { id: 'flag', label: flagged ? 'Remove flag' : 'Flag', icon: 'flag', on: flagged, none, run: () => act.toggleFlag(rows) },
    { id: 'category', label: 'Category', icon: 'tag', none, menu: () => categoryMenuItems(rows) },
    { id: 'snooze', label: 'Snooze', icon: 'alarm-clock', none: awake, menu: () => snoozeMenuItems(rows) },
    { id: 'pin', label: pinned ? 'Unpin' : 'Pin to top', icon: pinned ? 'pin-off' : 'pin', none, run: () => act.togglePin(rows) },
    { id: 'sweep', label: 'Sweep', icon: 'brush', none: !one || mine(one.latest.from), menu: () => sweepMenu(one.latest) },
  ];
}
const asItems = (cmds) => cmds.map((c) => (c === '|' ? '-' : { id: c.id, label: c.label, icon: c.icon, disabled: c.none, ...(c.menu && !c.none ? { items: c.menu() } : { onClick: c.run }) }));

function CommandBar() {
  const { ui } = useApp();
  const ref = useRef(), [w, setW] = useState(900);
  useLayoutEffect(() => { const ro = new ResizeObserver(([e]) => setW(e.contentRect.width)); ro.observe(ref.current); return () => ro.disconnect(); }, []);
  const rows = act.targets(), all = commands(rows);
  const size = matchMedia('(pointer: coarse)').matches ? 46 : 36, labels = w > 1010;
  // Keep what fits; the rest goes into the menu at the end.
  let room = w - 160 - size - 12;
  const cost = (c) => (c === '|' ? 13 : labels && !['read', 'flag', 'pin', 'snooze', 'sweep', 'forward', 'replyall'].includes(c.id) ? 40 + c.label.length * 7.4 : size);
  let cut = all.length;
  for (let i = 0; i < all.length; i++) { room -= cost(all[i]); if (room < 0) { cut = i; break; } }
  const shown = all.slice(0, cut), rest = all.slice(cut);
  if (rest[0] === '|') rest.shift();
  const extra = [...asItems(rest), ...bucketItems(rows)];
  if (extra[0] === '-') extra.shift();
  return html`<div class="cmd frame" ref=${ref} role="toolbar" aria-label="Message actions">
    <${Btn} kind="send" icon="square-pen" onClick=${() => act.openCompose()}>New message<//>
    <i class="sep"></i>
    ${shown.map((c, i) => c === '|' ? html`<i class="sep" key=${`s${i}`}></i>` : cost(c) > 60
      ? html`<${Btn} key=${c.id} kind="quiet" icon=${c.icon} disabled=${c.none} aria-haspopup=${c.menu ? 'menu' : undefined} onClick=${(e) => (c.menu ? openMenu(e, c.menu(), { label: c.label }) : c.run())}>${c.label}<//>`
      : html`<${IconBtn} key=${c.id} n=${c.icon} label=${c.label} on=${c.on} fill=${c.on} disabled=${c.none} aria-haspopup=${c.menu ? 'menu' : undefined} onClick=${(e) => (c.menu ? openMenu(e, c.menu(), { label: c.label }) : c.run())} />`)}
    ${extra.length > 0 && html`<${IconBtn} n="ellipsis" label="More actions" aria-haspopup="menu" onClick=${(e) => openMenu(e, extra, { label: 'More actions', alignEnd: true })} />`}
  </div>`;
}

// --- message list -----------------------------------------------------------------------------------
const snippets = new WeakMap();
const snippet = (m) => { let s = snippets.get(m); if (s === undefined) snippets.set(m, s = (m.html == null || (backend && m.preview) ? m.preview || '' : plain(m.html.replace(/<div data-(quote|signature)[\s\S]*$/, ''))).slice(0, 220)); return s; };
/** Who your own message went to. Everybody may be in Cc or Bcc. */
const sentTo = (m) => { const [k, name] = [['to', 'To'], ['cc', 'Cc'], ['bcc', 'Bcc']].find(([x]) => m[x]?.length) || []; return k ? `${name}: ${m[k].map(nameOf).join(', ')}` : 'No recipient yet'; };
function Hi({ text, terms }) {
  if (!terms.length) return text;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'ig');
  return String(text).split(re).map((p, i) => (i % 2 ? html`<mark>${p}</mark>` : p));
}
/** Did the owner of this mailbox write it? In the apps mail from another account of yours shows its sender, like any other. */
const fromHere = (m) => mine(m.from) && (!backend || accountOf(m.account)?.email.toLowerCase() === m.from.email.toLowerCase());
function peopleOf(c) {
  if (['sent', 'drafts', 'scheduled', 'outbox'].includes(ui.loc.folder) && !ui.query) return sentTo(c.latest);
  if (c.count < 2) return fromHere(c.latest) ? sentTo(c.latest) : nameOf(c.latest.from);
  const names = [...new Set([c.latest, ...threadMessages(state, c.thread, ui.loc).reverse()].map((m) => (fromHere(m) ? 'You' : nameOf(m.from))))];
  return names.length > 1 ? names.slice(0, 3).map((x, i) => (i ? x.split(' ')[0] : x)).join(', ') : names[0];
}
const stampOf = (c) => (ui.loc.folder === 'snoozed' && !ui.query ? fmtWhen(c.latest.snoozedUntil) : c.latest.folder === 'scheduled' ? fmtWhen(c.latest.sendAt) : fmtStamp(c.latest.date));
const COARSE = globalThis.matchMedia?.('(pointer: coarse)');
/** What the row says of a message that did not simply go out. */
const troubleOf = (m) => (['drafts', 'outbox', 'scheduled'].includes(m.folder) && m.sendStatus?.text ? m.sendStatus : null);
const SWIPES = { archive: ['archive', 'Archive', (r) => act.archive(r)], trash: ['trash-2', 'Delete', (r) => act.trash(r)], read: ['mail-open', 'Read or unread', (r) => act.toggleRead(r)], flag: ['flag', 'Flag', (r) => act.toggleFlag(r)], snooze: ['alarm-clock', 'Snooze', (r, e) => openMenu(e, snoozeMenuItems(r), { label: 'Snooze' })] };

function Row({ c, terms, at, of, onOpen, onPick }) {
  const s = state.settings, picked = ui.picked.includes(c.id), open = ui.thread === c.id, m = c.latest, el = useRef(), sw = useRef(null);
  const [dx, setDx] = useState(0);
  const cats = c.categories.map((id) => byId('categories', id)).filter(Boolean);
  const acc = accountOf(c.account), who = peopleOf(c), face = (fromHere(m) && (m.to?.[0] || m.cc?.[0] || m.bcc?.[0])) || m.from;
  const files = c.messages.some((x) => !act.unsent(x)), naps = files && c.messages.some((x) => !['trash', 'junk'].includes(x.folder)), rows = () => (ui.picked.includes(c.id) ? ui.picked : [c.id]);
  const quick = (label, n, run, extra = {}) => html`<${IconBtn} n=${n} size=${17} label=${label} tabindex="-1" ...${extra} onClick=${(e) => { stop(e); run([c.id], e); }} />`;
  const down = (e) => { if (e.pointerType === 'touch') sw.current = { x: e.clientX, y: e.clientY }; };
  const moveBy = (e) => {
    const g = sw.current; if (!g) return;
    const d = e.clientX - g.x;
    if (!g.on) { if (Math.abs(e.clientY - g.y) > 12) { sw.current = null; return; } if (Math.abs(d) < 14) return; g.on = true; el.current.setPointerCapture?.(e.pointerId); }
    g.d = d; setDx(d);
  };
  const up = (e) => {
    const g = sw.current; sw.current = null; setDx(0);
    if (!g?.on) return;
    el.current.dataset.swiped = '1'; setTimeout(() => { if (el.current) delete el.current.dataset.swiped; }, 60);
    const a = SWIPES[g.d > 0 ? s.swipeRight : s.swipeLeft];
    if (a && Math.abs(g.d) > 90) a[2](rows(), { clientX: e.clientX, clientY: e.clientY });
  };
  const swipe = dx ? SWIPES[dx > 0 ? s.swipeRight : s.swipeLeft] : null;
  const menu = (e) => { e.preventDefault(); openMenu(e, [...asItems(commands(rows())), ...bucketItems(rows())], { label: 'Message actions' }); };
  const label = `${c.unread ? 'Unread. ' : ''}${who}. ${c.subject}. ${stampOf(c)}${c.flagged ? '. Flagged' : ''}${c.attachments.length ? '. Has attachments' : ''}`;
  return html`<li ref=${el} data-row=${c.id} class=${cx('row', c.unread && 'unread', open && 'open', picked && 'picked', s.density)} aria-posinset=${at} aria-setsize=${of} draggable=${!COARSE.matches} onContextMenu=${menu}
    onDragStart=${(e) => { const list = rows(); e.dataTransfer.setData(DRAG, JSON.stringify(list)); e.dataTransfer.effectAllowed = 'move'; const g = document.createElement('div'); g.className = 'ghost'; g.textContent = list.length > 1 ? `${list.length} conversations` : c.subject; document.body.append(g); e.dataTransfer.setDragImage(g, 12, 12); setTimeout(() => g.remove()); }}
    onPointerDown=${down} onPointerMove=${moveBy} onPointerUp=${up} onPointerCancel=${() => { sw.current = null; setDx(0); }}>
    ${swipe && html`<div class=${cx('under', dx < 0 && 'left')}><${Icon} n=${swipe[0]} />${Math.abs(dx) > 90 && swipe[1]}</div>`}
    <div class="slide" style=${dx ? { transform: `translateX(${dx}px)` } : undefined}>
      <button type="button" class="hit" aria-label=${label} aria-current=${open ? 'true' : undefined} onClick=${(e) => { if (el.current.dataset.swiped) return; onOpen(c, e); }}></button>
      <label class="face"><${Avatar} person=${face} size=${s.density === 'compact' ? 28 : 36} />${ui.loc.account === 'all' && html`<${ProviderMark} account=${acc} size=${16} />`}
        <input type="checkbox" aria-label=${`Select ${c.subject}`} checked=${picked} onClick=${(e) => { e.stopPropagation(); onPick(c, e.shiftKey); }} /></label>
      <span class="who clip" aria-hidden="true"><${Hi} text=${who} terms=${terms} />${c.count > 1 && html`<i class="num">${c.count}</i>`}</span>
      <span class="marks" aria-hidden="true">${c.latest.importance === 'high' && html`<${Icon} n="triangle-alert" size=${15} cls="red" />`}${c.messages.some((x) => x.invite) && html`<${Icon} n="calendar" size=${15} />`}${c.attachments.length > 0 && html`<${Icon} n="paperclip" size=${15} />`}${c.pinned && html`<${Icon} n="pin" size=${15} fill cls="blue" />`}${c.flagged && html`<${Icon} n="flag" size=${15} fill cls="red" />`}</span>
      <time class="num" aria-hidden="true">${stampOf(c)}</time>
      <span class="subj clip" aria-hidden="true">${m.folder === 'drafts' && html`<b class="draft">${troubleOf(m)?.state === 'failed' ? 'Not sent' : 'Draft'} </b>`}<${Hi} text=${c.subject} terms=${terms} /></span>
      <span class="snip" aria-hidden="true" style=${{ '--lines': Math.max(1, s.previewLines) }} hidden=${s.previewLines === 0 && !cats.length}>${cats.map((x) => html`<${Tag} key=${x.id} category=${x} />`)}${s.previewLines > 0 && html`<${Hi} text=${troubleOf(m)?.text || snippet(m)} terms=${terms} />`}</span>
      <span class="quick">${files && !c.messages.every((x) => x.folder === 'archive') && quick('Archive', 'archive', act.archive)}${quick('Delete', 'trash-2', act.trash)}${quick(c.flagged ? 'Remove flag' : 'Flag', 'flag', act.toggleFlag, { fill: c.flagged })}${naps && quick('Snooze', 'alarm-clock', (r, e) => openMenu(e, snoozeMenuItems(r), { label: 'Snooze' }))}</span>
    </div></li>`;
}

const FILTERS = [['all', 'All mail', 'mail'], ['unread', 'Unread', 'mail-warning'], ['flagged', 'Flagged', 'flag'], ['attachments', 'With attachments', 'paperclip'], ['mentions', 'Mentions you', 'at-sign']];
const SORTS = [['date', 'Date'], ['from', 'Sender'], ['subject', 'Subject'], ['size', 'Size']];

// Where the list stands. It outlives the list, because a phone takes the list away to show a message and comes back to it.
const stood = { where: '', top: 0, drawn: 0, marks: [], heights: new Map(), guess: 0, look: '', width: 0, newest: 0, tries: { rows: -1, n: 0 } };
const MARGIN = 900, TOP = 40; // pixels above and below what is seen that are drawn too; up to here the list counts as being at its top

/** Apps: the accounts of this place whose mail is being fetched for the first time, with how far that is, or null. */
function firstFetch(loc) {
  const all = backend ? state.accounts.filter((a) => (loc.account === 'all' || a.id === loc.account) && ui.status[a.id]?.state === 'syncing' && Number.isFinite(ui.status[a.id].progress)) : [];
  return all.length ? { text: ui.status[all[0].id].text || 'Fetching your mail', progress: all.reduce((n, a) => n + ui.status[a.id].progress, 0) / all.length } : null;
}
/** Apps: why there is no mail of this account at all: it has never been fetched. */
function neverFetched(loc) {
  const all = backend ? state.accounts.filter((a) => (loc.account === 'all' || a.id === loc.account)) : [], a = all.find((x) => ['signin', 'error', 'offline'].includes(ui.status[x.id]?.state));
  return a && all.every((x) => !Object.values(state.counts?.[x.id] || {}).some((c) => c.total > 0)) ? ui.status[a.id].text || 'This mailbox cannot be reached.' : null;
}
const Progress = ({ at }) => html`<div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${Math.round(at * 100)}><i style=${{ width: `${Math.max(3, Math.round(at * 100))}%` }}></i></div>`;
/** Apps: fetch more for the list on the screen when there is any. Mail that the filter or the tab hides is not a reason to go on forever. */
function fetchMore(rows) {
  if (ui.query.trim()) return moreFound();
  const o = olderAt(ui.loc), t = stood.tries;
  if (!o.places.length || o.busy || o.end || o.error || firstFetch(ui.loc) || neverFetched(ui.loc)) return;
  if (t.rows === rows) t.n++; else Object.assign(t, { rows, n: 0 });
  if (t.n < 5) loadOlder();
}
/** Apps: a category is not a folder on the server, so what is not loaded has to be searched for. */
const askForCategory = () => setUI({ query: `category:"${byId('categories', ui.loc.category)?.name || ''}"`, picked: [] });
/** The last line of the list: is there more, is it on its way, what went wrong? */
function ListEnd({ rows, scan }) {
  const q = ui.query.trim(), first = !q && firstFetch(ui.loc);
  if (!backend) return null;
  const line = (text, label, go) => html`<p role="status"><span>${text}</span>${label && html`<button type="button" onClick=${go}>${label}</button>`}</p>`;
  if (q) return !rows ? null : ui.found?.busy ? line('Searching at your mail provider') : ui.found?.more ? line('', 'More results', moreFound) : line('That is all');
  if (first) return !rows ? null : line(`${first.text}, ${Math.round(first.progress * 100)}%`);
  const o = olderAt(ui.loc);
  if (!o.places.length) return rows && ui.loc.category ? line('Older mail may be missing here.', 'Search for it', askForCategory) : null;
  if (o.busy) return line('Loading older mail');
  if (o.error) return line(o.error, 'Try again', () => loadOlder());
  if (o.end) return rows ? line('That is all') : null;
  return stood.tries.n >= 5 ? line(rows ? 'Older mail was not looked through yet.' : '', 'Look further back', () => { stood.tries.n = 0; scan(); }) : null;
}
/** Apps, above the results: is the search still going on, and what could not be searched? */
function SearchState() {
  const f = ui.found, name = (id) => { const a = state.accounts.find((x) => x.id === id); return a && labelOf(a); };
  if (!backend || !ui.query.trim() || !f?.failed.length) return null;
  // The same reason for several mailboxes is said once.
  const why = new Map(); for (const x of f.failed) why.set(x.message, [...(why.get(x.message) || []), name(x.account)].filter(Boolean));
  const all = ui.loc.account !== 'all' || state.accounts.length;
  return [...why].map(([text, names]) => html`<p class="fnote" key=${text} role="status"><span>${names.length && names.length < all ? `${names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')}: ` : ''}${text}</span></p>`);
}

function List({ width, phone }) {
  const { ui, state } = useApp();
  const rows = conversations(state, ui), terms = words(ui.query), q = ui.query.trim(), scroller = useRef(), anchor = useRef(null);
  const tabs = hasTabs(state, ui), style = state.settings.inboxStyle;
  const acc = ui.loc.account === 'all' ? null : accountOf(ui.loc.account);
  const title = q ? (!rows.length && backend && ui.found?.busy ? 'Searching' : `${rows.length}${backend && !ui.found?.busy && ui.found?.more ? '+' : ''} ${rows.length === 1 ? 'result' : 'results'}${backend && ui.found?.busy ? ' so far' : ''}`) : ui.loc.category ? byId('categories', ui.loc.category)?.name || 'Category' : folderName(state, ui.loc.folder);
  const where = JSON.stringify([ui.loc, ui.tab, ui.filter, !!q]);
  // Only the rows around what you see are drawn, with gaps for the others: measured where they were drawn before, else of the usual height.
  const [, redraw] = useState(0), draw = () => redraw((n) => n + 1), ul = useRef(), focused = useRef(null), look = [state.settings.density, state.settings.previewLines, ui.loc.folder].join();
  if (stood.where !== where) Object.assign(stood, { where, top: 0, marks: [], newest: 0, tries: { rows: -1, n: 0 } });
  if (stood.look !== look || stood.heights.size > 200000) { stood.look = look; stood.heights.clear(); stood.guess = 0; }
  const at = offsets(rows, stood.heights, stood.guess || 84), seen = scroller.current?.clientHeight || innerHeight, find = (id) => (id ? rows.findIndex((c) => c.id === id) : -1);
  // What was seen stays where it was when rows come or go above it. Not at the top: there new mail shows at once.
  const mark = stood.top > TOP ? stood.marks.map((x) => ({ i: find(x.id), y: x.y })).find((x) => x.i >= 0) : null, top = stood.drawn = mark ? Math.max(0, at[mark.i] - mark.y) : stood.top;
  const parts = stretches(at, top - MARGIN, top + seen + MARGIN, [0, find(ui.thread), focused.current === ui.thread ? -1 : find(focused.current)]);
  useLayoutEffect(() => { scroller.current.scrollTop = stood.top; stood.top = scroller.current.scrollTop; anchor.current = null; }, [where]);
  useLayoutEffect(() => { // measure what was drawn, and see whether the end is near
    let head = 0, sum = 0, k = 0;
    for (const li of ul.current?.children || []) { const h = li.dataset.gap ? 0 : li.getBoundingClientRect().height; if (!li.dataset.row) { head = h; continue; } stood.heights.set(li.dataset.row, h + head); head = 0; sum += h; k++; }
    if (!stood.guess && k > 4) { stood.guess = sum / k; if (parts.at(-1)[1] < rows.length) draw(); }
    const el = scroller.current, edge = el.getBoundingClientRect().top;
    if (el.scrollTop === stood.top && stood.top > TOP) for (const { id, y } of stood.marks) { // nobody has scrolled since
      const li = ul.current?.querySelector(`[data-row="${CSS.escape(id)}"]`);
      if (li) { const off = li.getBoundingClientRect().top - edge - y; if (Math.abs(off) > 0.5) el.scrollTop += off; break; }
    }
    remember();
    if (backend && el.scrollHeight - el.scrollTop - el.clientHeight < MARGIN) fetchMore(rows.length);
  });
  useEffect(() => { const ro = new ResizeObserver(([e]) => { const w = Math.round(e.contentRect.width); if (stood.width && w !== stood.width) { stood.heights.clear(); stood.guess = 0; } stood.width = w; draw(); }); ro.observe(scroller.current); return () => ro.disconnect(); }, []);
  /** Where the list is now, and which rows are seen where. */
  const remember = () => {
    const el = scroller.current, { top: from, bottom: to } = el.getBoundingClientRect(); stood.top = el.scrollTop; stood.marks = [];
    for (const li of ul.current?.children || []) if (li.dataset.row) { const r = li.getBoundingClientRect(); if (r.bottom > from + 1 && r.top < to) stood.marks.push({ id: li.dataset.row, y: r.top - from }); }
  };
  // New mail that came in above while you are further down.
  const byDate = ui.sort === 'date' && ui.sortDir === -1 && !q && !['drafts', 'scheduled', 'outbox', 'sent', 'snoozed'].includes(ui.loc.folder), away = stood.top > TOP;
  if (!away) stood.newest = rows.reduce((n, c) => Math.max(n, c.latest.date), 0);
  const fresh = away && byDate ? rows.filter((c) => c.latest.date > stood.newest && c.unread).length : 0;
  const onScroll = () => {
    const el = scroller.current, was = stood.top > TOP; remember();
    if (Math.abs(stood.top - stood.drawn) > MARGIN / 2 || was !== stood.top > TOP) draw();
    else if (backend && el.scrollHeight - el.scrollTop - el.clientHeight < MARGIN) fetchMore(rows.length);
  };
  const toTop = () => { const el = scroller.current; el.scrollTo({ top: 0, behavior: el.scrollTop > 4000 || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); };
  const ids = rows.map((r) => r.id), here = new Set(ids), pickedHere = ui.picked.filter((x) => here.has(x));
  // Rows that left the list are no longer chosen, whatever took them away: otherwise a command would reach mail nobody sees.
  useLayoutEffect(() => { if (pickedHere.length < ui.picked.length) setUI({ picked: pickedHere }); });
  const onPick = (c, shift) => {
    const cur = ids.indexOf(c.id), from = ids.indexOf(anchor.current);
    if (shift && from >= 0) { const [a, b] = from < cur ? [from, cur] : [cur, from]; setUI({ picked: [...new Set([...ui.picked, ...ids.slice(a, b + 1)])] }); return; }
    anchor.current = c.id;
    setUI({ picked: ui.picked.includes(c.id) ? ui.picked.filter((x) => x !== c.id) : [...ui.picked, c.id] });
  };
  const onOpen = (c, e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return onPick(c, e.shiftKey);
    anchor.current = c.id;
    if (ui.picked.length) setUI({ picked: [] });
    if (c.latest.folder === 'drafts' && ui.loc.folder === 'drafts') return act.editDraft(c.latest);
    act.openThread(c.id);
  };
  const some = ui.filter !== 'all' ? FILTERS.find((f) => f[0] === ui.filter)[1] : null;
  const empty = q ? ['No matches', 'Try fewer words, or add in:anywhere to look in Junk and Deleted too.'] : some ? [`Nothing under "${some}"`, 'Other mail in this folder is hidden by the filter.'] : { inbox: ['You have read everything', 'New mail lands here.'], outbox: ['Nothing is waiting', 'Mail that could not go out yet waits here.'], drafts: ['No drafts', 'Messages you start and close are kept here.'], snoozed: ['Nothing snoozed', 'Snoozed mail waits here until its time comes.'], scheduled: ['Nothing scheduled', 'Use Send later when you write a message.'], flagged: ['Nothing flagged', 'Flag a message to find it here.'], junk: ['No junk', 'Suspicious mail is kept here.'], trash: ['Nothing deleted', 'Deleted mail stays here until you empty it.'] }[ui.loc.folder] || ['This folder is empty', 'Drag messages here, or use Move.'];
  const filterBy = (filter) => setUI({ filter, picked: [], kept: null });
  // On a phone there is no command bar, so the header offers what can be done with the ticked rows.
  const toggleAll = { label: pickedHere.length === ids.length ? 'Select none' : 'Select all', onClick: () => setUI({ picked: pickedHere.length === ids.length ? [] : ids }) };
  const cmds = phone && pickedHere.length > 0 ? commands(pickedHere).filter((c) => c !== '|' && !c.none) : [], main = ['archive', 'delete', 'read'];
  const chosenBar = () => html`<${IconBtn} n="x" label="Clear selection" onClick=${() => setUI({ picked: [] })} /><h1 class="clip" aria-live="polite">${pickedHere.length} selected</h1>${!phone ? html`<${Btn} small kind="quiet" onClick=${toggleAll.onClick}>${toggleAll.label}<//>`
    : html`<span class="grow"></span>${main.map((id) => cmds.find((c) => c.id === id)).filter(Boolean).map((c) => html`<${IconBtn} key=${c.id} n=${c.icon} label=${c.label} onClick=${c.run} />`)}<${IconBtn} n="ellipsis-vertical" label="More actions" aria-haspopup="menu" onClick=${(e) => openMenu(e, [{ ...toggleAll, icon: 'check-check' }, '-', ...asItems(cmds.filter((c) => !main.includes(c.id))), ...bucketItems(pickedHere)], { label: 'More actions', alignEnd: true })} />`}`;
  const searchIn = (e) => { const go = (account) => setUI({ loc: { ...ui.loc, account }, before: ui.before || ui.loc, picked: [] }); openMenu(e, [{ heading: 'Search in' }, { label: 'All accounts', checked: !acc, onClick: () => go('all') }, ...state.accounts.map((a) => ({ id: a.id, label: a.label, hint: a.email, checked: ui.loc.account === a.id, onClick: () => go(a.id) }))], { label: 'Search in' }); };
  const groupAt = (i) => { const c = rows[i]; return !c || ui.sort !== 'date' ? null : c.pinned ? 'Pinned' : ['scheduled', 'snoozed'].includes(ui.loc.folder) && !q ? null : groupOf(c.latest.date, state.settings.weekStart); };
  const gap = (from, to, key) => at[to] - at[from] > 0.5 && html`<li class="gap" key=${key} data-gap="1" role="presentation" style=${{ height: `${at[to] - at[from]}px` }}></li>`;
  const body = parts.map(([from, to], k) => {
    let last = from ? groupAt(from - 1) : null;
    return [gap(k ? parts[k - 1][1] : 0, from, `gap-${k}`), ...rows.slice(from, to).map((c, j) => {
      const g = groupAt(from + j), head = g && g !== last ? html`<li class="gh" key=${`g-${g}`} role="presentation">${g}</li>` : null;
      if (g) last = g;
      return [head, html`<${Row} key=${c.id} c=${c} terms=${terms} at=${from + j + 1} of=${rows.length} onOpen=${onOpen} onPick=${onPick} />`];
    })];
  });
  const first = !q && firstFetch(ui.loc), never = !q && !first && neverFetched(ui.loc), older = backend && !q && !rows.length ? olderAt(ui.loc) : null, busy = q ? backend && ui.found?.busy : older && (older.busy || (older.places.length > 0 && !older.end && !older.error && stood.tries.n < 5));
  const nothing = () => (first ? html`<${Empty} title=${first.text} text="New mail shows here as it comes in."><${Progress} at=${first.progress} /><//>`
    : never ? html`<${Empty} title="No mail yet" text=${never}><${Btn} onClick=${() => checkMail()}>Try again<//><//>`
    : busy ? html`<div class="soon"><${Empty} title=${q ? 'Searching' : 'Looking for mail'} text=${q ? 'Nothing on this device so far. Your mail provider is still being asked.' : 'Older mail is being fetched.'} /></div>`
    : backend && !q && !some && ui.loc.category ? html`<${Empty} title="No mail here" text="Older mail may be missing here."><${Btn} onClick=${askForCategory}>Search for it<//><//>`
    : html`<${Empty} title=${empty[0]} text=${empty[1]}>${some && html`<${Btn} onClick=${() => filterBy('all')}>Show all mail<//>`}<//>`);
  return html`<section class="list panel" style=${width ? { flexBasis: `${width}px` } : undefined} aria-label="Messages">
    <header class="lh">
      ${pickedHere.length > 0 ? chosenBar()
        : html`<h1 class="clip">${title}</h1>${acc && !q && html`<small class="clip">${labelOf(acc)}</small>`}${q && html`<${Btn} small kind="quiet" cls="where" aria-haspopup="menu" onClick=${searchIn}><span class="clip">${acc ? `In ${labelOf(acc)}` : 'All accounts'}</span><${Icon} n="chevron-down" size=${14} /><//>`}<span class="grow"></span>
        ${!q && ['trash', 'junk'].includes(ui.loc.folder) && rows.length > 0 && html`<${Btn} small kind="quiet" onClick=${() => act.emptyFolder(ui.loc)}>Empty<//>`}
        <${IconBtn} n="list-filter" label=${some ? `Filter: ${some}` : 'Filter'} on=${ui.filter !== 'all'} aria-haspopup="menu" onClick=${(e) => openMenu(e, FILTERS.map(([v, label, icon]) => ({ label, icon, checked: ui.filter === v, onClick: () => filterBy(v) })), { label: 'Filter', alignEnd: true })} />
        <${IconBtn} n="arrow-up-down" label="Sort" aria-haspopup="menu" onClick=${(e) => openMenu(e, [{ heading: 'Sort by' }, ...SORTS.map(([v, label]) => ({ label, checked: ui.sort === v, onClick: () => setUI({ sort: v, sortDir: v === 'date' || v === 'size' ? -1 : 1 }) })), '-', { label: ui.sort === 'date' ? 'Newest first' : ui.sort === 'size' ? 'Largest first' : 'Z to A', checked: ui.sortDir === -1, onClick: () => setUI({ sortDir: -1 }) }, { label: ui.sort === 'date' ? 'Oldest first' : ui.sort === 'size' ? 'Smallest first' : 'A to Z', checked: ui.sortDir === 1, onClick: () => setUI({ sortDir: 1 }) }], { label: 'Sort', alignEnd: true })} />`}
    </header>
    ${tabs && html`<div class=${cx('tabs', style)} role="tablist" aria-label="Inbox tabs" onKeyDown=${arrows}>${(style === 'focused' ? [{ id: 'focused', name: 'Focused' }, { id: 'other', name: 'Other' }] : TABS).map((t) => { const on = ui.tab === t.id || (!['focused', 'other'].includes(t.id) && t.id === 'primary' && !TABS.some((x) => x.id === ui.tab)), k = tabUnread(state, ui, t.id); return html`<button type="button" role="tab" key=${t.id} tabindex=${on ? 0 : -1} aria-selected=${String(on)} class=${on ? 'on' : ''} title=${t.name} onClick=${() => setUI({ tab: t.id, picked: [], thread: null })}>${t.icon && html`<${Icon} n=${t.icon} size=${16} />`}<span>${t.name}</span>${k > 0 && html`<em class="num">${k}</em>`}</button>`; })}</div>`}
    ${some && html`<p class="fnote">${some}<button type="button" onClick=${() => filterBy('all')}>Show all</button></p>`}
    <${SearchState} />
    ${fresh > 0 && html`<div class="fresh"><button type="button" onClick=${toTop}><${Icon} n="arrow-up" size=${16} /><span role="status">${fresh === 1 ? 'New mail' : `${fresh} new conversations`}</span></button></div>`}
    <div class="scroll-y grow rows" ref=${scroller} onScroll=${onScroll}>${rows.length ? html`<ul id="list" ref=${ul} aria-label=${`Messages, ${rows.length} in this list`} onfocusin=${(e) => { focused.current = e.target.closest('[data-row]')?.dataset.row || null; }}>${body}${gap(parts.at(-1)[1], rows.length, 'gap-end')}</ul>` : nothing()}
      <div class="end"><${ListEnd} rows=${rows.length} scan=${() => fetchMore(rows.length)} /></div></div>
  </section>`;
}

// --- reading pane ------------------------------------------------------------------------------------
const listOf = (l) => (l || []).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email)).join(', ');
const HEADERS = { 'message-id': 'Message ID', 'list-id': 'Mailing list', 'x-mailer': 'Written with', 'user-agent': 'Written with', 'return-path': 'Returns go to', sender: 'Sent by', 'authentication-results': 'Checks by your provider' };
function Details({ m, close }) {
  const trouble = useBody(m), line = (k, v) => v && html`<tr key=${k}><th scope="row">${k}</th><td>${v}</td></tr>`, heads = m.headers || {}, text = (v) => [v].flat().join('\n');
  const other = Object.keys(heads).filter((k) => !HEADERS[k]);
  return html`<${DialogHead} title="Message details" onClose=${close} /><div class="dbody"><table class="kv"><tbody>${line('From', listOf([m.from]))}${line('Replies go to', m.replyAddress && listOf([m.replyAddress]))}${line('To', listOf(m.to))}${line('Cc', listOf(m.cc))}${line('Bcc', backend && listOf(m.bcc))}${line('Date', fmtFull(m.date))}${line('Subject', m.subject)}${line('Account', accountOf(m.account).email)}${line('Folder', folderName(state, m.folder))}${line('Size', fmtSize(sizeOf(m)))}
    ${backend ? Object.entries(HEADERS).map(([k, name]) => heads[k] && line(name, text(heads[k]))) : line('Message ID', `${m.id}@${m.from.email.split('@')[1]}`)}</tbody></table>
    ${other.length > 0 && html`<details class="heads"><summary>More from the message header</summary><dl>${other.map((k) => html`<dt key=${k}>${k}</dt><dd>${text(heads[k])}</dd>`)}</dl></details>`}
    ${backend && !m.headers && html`<p class="quiet" role="status">${trouble ? reasonOf(trouble) : 'Loading the message header'}</p>`}</div>`;
}
const details = ({ id }) => openDialog((close) => { const m = byId('messages', id); return m ? html`<${Details} m=${m} close=${close} />` : html`<${DialogHead} title="Message details" onClose=${close} /><div class="dbody"><p>That message is no longer here.</p></div>`; }, { label: 'Message details', width: 560 });

/** Does this message want pictures from the web? */
const wantsPictures = (m) => (m.html == null ? !!m.hasRemote : backend ? /data-remote=/.test(m.html) : hasRemote(m.html, !!m.designed));
/** May they be shown? In Junk and where it looks like a scam only when the person says so for this one message. */
const showsPictures = (m, s = state.settings) => !!m.showImages || (!(backend && (m.folder === 'junk' || m.phishing)) && (s.images === 'always' || (s.imageSenders || []).includes(m.from.email)));
/** Apps: hand the message to the printer of the system. */
export async function print({ id, from, subject }) {
  const m = await withBody(byId('messages', id));
  if (!m) return;
  let done = () => {}, on = true;
  const slow = setTimeout(() => { done = toast('Getting it ready to print', { icon: 'printer', ms: 120000, action: 'Stop', onAction: () => { on = false; } }); }, 300);
  try {
    const lines = [['From', listOf([from])], ['To', listOf(m.to)], ['Cc', listOf(m.cc)], ['Date', fmtFull(m.date)], ['Files', (m.attachments || []).map((a) => a.name).join(', ')]].filter(([, v]) => v);
    const page = await onPaper({ html: m.html, designed: !!m.designed, images: showsPictures(m), message: m.id, head: { title: subject || '(no subject)', lines }, wanted: () => on });
    clearTimeout(slow); done();
    if (page) await shell.shell.print(page, subject || 'Message');
  } catch { toast('This message could not be printed. Please try again.', { icon: 'triangle-alert', ms: 9000 }); } finally { clearTimeout(slow); done(); }
}
function messageMenu(m) {
  const own = mine(m.from), row = [state.settings.conversations ? m.thread : m.id];
  return [
    { label: 'Reply', icon: 'reply', onClick: () => act.reply(m) }, { label: 'Reply all', icon: 'reply-all', onClick: () => act.reply(m, true) }, { label: 'Forward', icon: 'forward', onClick: () => act.forward(m) }, '-',
    { label: 'Create event', icon: 'calendar-plus', onClick: () => openEventEditor({ account: m.account, title: m.subject.replace(/^((re|fwd?):\s*)+/i, ''), guests: [m.from, ...(m.to || []), ...(m.cc || [])].filter((p) => !mine(p)).map((p) => ({ name: p.name, email: p.email, status: 'waiting' })), notes: snippet(m) }) },
    { label: 'Create task', icon: 'square-check', onClick: () => taskFromMessage(m) },
    !own && { label: 'Create rule', icon: 'workflow', onClick: () => ruleFrom(m) }, '-',
    { label: 'Mark as unread', icon: 'mail', onClick: () => transact('Marked as unread', (t) => t.set('messages', m.id, { unread: true }), { quiet: true }) },
    { label: m.folder === 'trash' ? 'Delete for good' : 'Delete this message', icon: 'trash-2', onClick: () => act.trashMessage(m) },
    !own && { label: 'Find mail from this sender', icon: 'search', onClick: () => setUI({ query: `from:${m.from.email}`, reading: false }) },
    !own && { label: 'Block sender', icon: 'ban', onClick: () => act.junk(row, { block: true, sender: m.from }) }, '-',
    shell?.shell?.print && { label: 'Print', icon: 'printer', onClick: () => print(m) },
    { label: 'Message details', icon: 'info', onClick: () => details(m) },
  ].filter(Boolean);
}

function Message({ m, open, onToggle, terms }) {
  const [all, setAll] = useState(false), s = state.settings, trouble = useBody(m, open);
  const remote = open && !showsPictures(m, s) && wantsPictures(m);
  const to = (m.to || []).map((p) => (mine(p) ? 'you' : nameOf(p))), more = [...to, ...(m.cc || []).map((p) => (mine(p) ? 'you' : nameOf(p)))], hidden = !more.length && m.bcc?.length ? m.bcc.map(nameOf) : null;
  const names = hidden || more, reached = names.length ? `${hidden ? 'Bcc' : 'To'} ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}` : 'No recipient yet';
  const card = (p) => (e) => { stop(e); openContactCard(e, p); };
  if (!open) return html`<article class="msg shut"><button type="button" class="line" aria-expanded="false" onClick=${onToggle}><${Avatar} person=${m.from} size=${28} /><b class="clip">${mine(m.from) ? 'You' : nameOf(m.from)}</b><span class="clip">${m.folder === 'drafts' && html`<b class="draft">Draft </b>`}${snippet(m)}</span><time class="num">${fmtStamp(m.date)}</time></button></article>`;
  const who = (l) => l.map((p, i) => html`${i > 0 && ', '}<button type="button" class="person" onClick=${card(p)}>${nameOf(p)}${p.name && html` <small>${p.email}</small>`}</button>`);
  return html`<article class="msg" aria-label=${`Message from ${nameOf(m.from)}`}>
    <header>
      <button type="button" class="face" aria-label=${`Contact card for ${nameOf(m.from)}`} onClick=${card(m.from)}><${Avatar} person=${m.from} size=${40} /></button>
      <div class="from"><button type="button" class="person" onClick=${card(m.from)}><b>${nameOf(m.from)}</b> <small>${m.from.email}</small></button>
        ${all ? html`<div class="addr">${m.to?.length > 0 && html`<span>To: ${who(m.to)}</span>`}${m.cc?.length > 0 && html`<span>Cc: ${who(m.cc)}</span>`}${m.bcc?.length > 0 && html`<span>Bcc: ${who(m.bcc)}</span>`}<span>${fmtFull(m.date)}</span></div>` : null}
        <button type="button" class="tos" aria-expanded=${String(all)} onClick=${() => setAll(!all)}><span class="clip">${all ? 'Hide details' : reached}</span><${Icon} n=${all ? 'chevron-up' : 'chevron-down'} size=${14} /></button></div>
      <div class="when"><time class="num" title=${fmtFull(m.date)}>${fmtStamp(m.date)}</time>
        <span><${IconBtn} n="flag" size=${17} label=${m.flagged ? 'Remove flag' : 'Flag'} on=${m.flagged} fill=${m.flagged} cls="flagb" onClick=${() => transact(null, (t) => t.set('messages', m.id, { flagged: !m.flagged }))} />
        ${m.folder !== 'drafts' && html`<${IconBtn} n="reply" label="Reply" onClick=${() => act.reply(m)} />`}<${IconBtn} n="ellipsis-vertical" label="More for this message" aria-haspopup="menu" onClick=${(e) => openMenu(e, messageMenu(m), { label: 'Message', alignEnd: true })} /></span></div>
    </header>
    ${m.phishing && html`<p class="ban bad"><${Icon} n="shield-alert" /><span>This looks like a scam. The sender's address does not belong to the company it names. Do not open its links.</span></p>`}
    ${backend && m.forged && !m.phishing && html`<p class="ban bad"><${Icon} n="shield-alert" /><span>Your mail provider could not confirm that this comes from ${m.from.email}. Be careful with its links and files.</span></p>`}
    <${SendState} message=${m} />
    ${m.folder === 'drafts' && !m.sendStatus && html`<p class="ban"><${Icon} n="file-pen" /><span>You have not sent this yet.</span><${Btn} small onClick=${() => act.editDraft(m)}>Continue writing<//></p>`}
    ${m.folder === 'scheduled' && !m.sendStatus && html`<p class="ban"><${Icon} n="calendar-clock" /><span>Will be sent ${fmtWhen(m.sendAt)}.</span><${Btn} small onClick=${() => act.sendNow(m)}>Send now<//><${Btn} small onClick=${() => act.cancelScheduled(m)}>Edit<//></p>`}
    ${isSnoozed(m) && html`<p class="ban"><${Icon} n="alarm-clock" /><span>Snoozed until ${fmtWhen(m.snoozedUntil)}.</span><${Btn} small onClick=${() => act.snooze([state.settings.conversations ? m.thread : m.id], null)}>Unsnooze<//></p>`}
    ${remote && !m.phishing && html`<p class="ban"><${Icon} n="image" /><span>Pictures are blocked so the sender cannot see that you opened this.</span><${Btn} small onClick=${(e) => openMenu(e, [{ label: 'Show pictures in this message', icon: 'image', onClick: () => transact(null, (t) => t.set('messages', m.id, { showImages: true })) }, { label: `Always show from ${nameOf(m.from)}`, icon: 'check', onClick: () => setSettings({ imageSenders: [...(s.imageSenders || []), m.from.email] }) }, { label: 'Picture settings', icon: 'settings-2', onClick: () => openSettings('mail') }], { label: 'Pictures' })}>Show pictures<//></p>`}
    ${m.unsubscribe && html`<p class="unsub">${m.unsubscribed ? 'You unsubscribed from this list.' : html`Mailing list. <button type="button" onClick=${() => act.unsubscribe(m)}>Unsubscribe</button>`}</p>`}
    ${m.invite && html`<${InviteCard} message=${m} />`}
    ${trouble ? html`<div class="wait">${m.preview && html`<p>${m.preview}</p>`}<p class="ban"><${Icon} n="triangle-alert" /><span>${reasonOf(trouble)}</span><${Btn} small onClick=${() => retryBody(m.id)}>Try again<//></p></div>`
      : m.html == null ? html`<div class="wait" role="status">${m.preview && html`<p>${m.preview}</p>`}<p class="later">Loading the message</p></div>`
      : html`<${MailBody} html=${m.html} designed=${!!m.designed} images=${!remote} terms=${terms} message=${m.id} onMailto=${writeTo(m.account)} />`}
    ${m.attachments?.length > 0 && html`<${Attachments} m=${m} files=${m.attachments} />`}
  </article>`;
}

function Reader({ back }) {
  const { ui, state } = useApp();
  const [flip, setFlip] = useState({}), scroller = useRef(), end = useRef();
  const single = !state.settings.conversations && byId('messages', ui.thread);
  const inline = ui.composers.find((c) => c.mode === 'inline' && (c.draft.thread === ui.thread || (single && c.draft.thread === single.thread)));
  const editing = new Set(ui.composers.map((c) => c.draft.id));
  const msgs = (ui.thread ? (single ? [single] : threadMessages(state, ui.thread, ui.loc)) : []).filter((m) => !editing.has(m.id));
  // Which messages start open: the newest one, plus any that were unread when the conversation was opened.
  const seen = useRef({});
  if (seen.current.id !== ui.thread) seen.current = { id: ui.thread, open: new Set(msgs.filter((m) => m.unread).map((m) => m.id)) };
  useLayoutEffect(() => { setFlip({}); if (scroller.current) scroller.current.scrollTop = 0; }, [ui.thread]);
  useEffect(() => { if (inline) end.current?.scrollIntoView({ block: 'nearest' }); }, [inline?.id]);
  if (ui.picked.length > 1) return html`<section class="reader panel" aria-label="Reading pane"><${Empty} title=${`${ui.picked.length} conversations selected`} text="Use the buttons above, or drag them to a folder."><${Btn} onClick=${() => setUI({ picked: [] })}>Clear selection<//><//></section>`;
  if (!msgs.length && !inline) return html`<section class="reader panel" aria-label="Reading pane">${back && html`<div class="rbar"><${IconBtn} n="arrow-left" label="Back to the list" onClick=${() => setUI({ reading: false })} /></div>`}<${Empty} title="Nothing open" text="Pick a message to read it here." /></section>`;
  const first = msgs[0] || inline.draft, last = msgs.at(-1), acc = accountOf(first.account), row = [ui.thread], sent = msgs.filter((m) => m.folder !== 'drafts' && !(backend && ['outbox', 'scheduled'].includes(m.folder))).at(-1);
  const cats = [...new Set(msgs.flatMap((m) => m.categories || []))].map((id) => byId('categories', id)).filter(Boolean);
  const isOpen = (m) => flip[m.id] ?? (m === last || m === sent || seen.current.open.has(m.id));
  const several = sent && [...(sent.to || []), ...(sent.cc || [])].filter((p) => !mine(p)).length + (mine(sent.from) ? 0 : 1) > 1;
  const cmds = back ? commands(row).filter((c) => c !== '|') : null, c = (id) => cmds.find((x) => x.id === id);
  return html`<section class="reader panel" aria-label="Reading pane">
    ${back && html`<div class="rbar"><${IconBtn} n="arrow-left" label="Back to the list" onClick=${() => setUI({ reading: false })} /><span class="grow"></span>${['archive', 'delete', 'read'].map(c).filter((x) => x && !x.none).map((x) => html`<${IconBtn} key=${x.id} n=${x.icon} label=${x.label} onClick=${() => { x.run(); if (x.id === 'read') setUI({ reading: false }); }} />`)}<${IconBtn} n="ellipsis-vertical" label="More actions" aria-haspopup="menu" onClick=${(e) => openMenu(e, asItems(cmds.filter((x) => !['archive', 'delete', 'read'].includes(x.id))), { label: 'More actions', alignEnd: true })} /></div>`}
    <div class="scroll-y grow" ref=${scroller}><div class="conv">
      <header class="sh"><h1>${msgs[0] ? (last.subject || '(no subject)').replace(/^((re|fwd?):\s*)+/i, '') || '(no subject)' : inline.draft.subject}</h1>
        <p><${ProviderMark} account=${acc} size=${18} /><span>${labelOf(acc)}</span>${msgs.length > 1 && html`<span>${msgs.length} messages</span>`}${cats.map((x) => html`<${Tag} key=${x.id} category=${x} onRemove=${() => act.toggleCategory(row, x.id)} />`)}${msgs.length > 2 && html`<button type="button" class="lk" onClick=${() => { const on = msgs.some((m) => !isOpen(m)); setFlip(Object.fromEntries(msgs.map((m) => [m.id, on || m === last]))); }}>${msgs.some((m) => !isOpen(m)) ? 'Open all' : 'Close older'}</button>`}</p></header>
      ${msgs.map((m) => html`<${Message} key=${m.id} m=${m} terms=${words(ui.query)} open=${isOpen(m)} onToggle=${() => setFlip({ ...flip, [m.id]: true })} />`)}
      ${inline ? html`<div class="inl"><${Composer} key=${inline.id} id=${inline.id} /></div>` : sent && html`<div class="answer"><${Btn} icon="reply" onClick=${() => act.reply(sent)}>Reply<//>${several && html`<${Btn} icon="reply-all" onClick=${() => act.reply(sent, true)}>Reply all<//>`}<${Btn} icon="forward" onClick=${() => act.forward(sent)}>Forward<//></div>`}
      <i ref=${end}></i>
    </div></div>
  </section>`;
}

// --- the view ------------------------------------------------------------------------------------------
function Splitter({ value, onChange }) {
  const drag = (e) => {
    e.preventDefault();
    const x0 = e.clientX, w0 = value, move = (v) => onChange(w0 + v.clientX - x0), up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  };
  return html`<div class="split" role="separator" aria-orientation="vertical" aria-label="Width of the message list" aria-valuenow=${value} aria-valuemin="250" aria-valuemax="620" tabindex="0" onPointerDown=${drag} onKeyDown=${(e) => { const d = { ArrowLeft: -20, ArrowRight: 20 }[e.key]; if (d) { stop(e); onChange(value + d); } }}></div>`;
}
export function MailView() {
  const { ui, state } = useApp();
  const phone = useMedia(PHONE), narrow = useMedia(DRAWER), pane = phone ? 'off' : state.settings.readingPane;
  const covered = pane === 'off' && ui.reading && (ui.thread || ui.composers.some((c) => c.mode === 'inline'));
  const width = Math.round(Math.max(250, Math.min(620, narrow ? Math.min(state.settings.listWidth || 368, innerWidth * 0.41) : state.settings.listWidth || 368)));
  return html`<div class="mail"><${Folders} />
    <div class="mm">
      ${!phone && html`<${CommandBar} />`}
      <div class=${cx('panes', pane)}>
        ${!covered && html`<${List} width=${pane === 'right' ? width : 0} phone=${phone} />`}
        ${pane === 'right' && html`<${Splitter} value=${width} onChange=${(w) => setSettings({ listWidth: Math.max(250, Math.min(620, w)) })} />`}
        ${(pane !== 'off' || covered) && html`<${Reader} back=${pane === 'off'} />`}
      </div>
      ${phone && !covered && html`<button type="button" class="fab" onClick=${() => act.openCompose()}><${Icon} n="square-pen" size=${20} />New message</button>`}
    </div></div>`;
}

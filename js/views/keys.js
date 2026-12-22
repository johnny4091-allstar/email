// Keyboard shortcuts, the command palette, and the menus for moving, categorising and snoozing mail.
import { html, cx, Icon, IconBtn, Btn, Avatar, ProviderMark, Segmented, Field, DialogHead, openMenu, openDialog, promptDialog, layersOpen, toast, PHONE, useState, useEffect, useLayoutEffect, useMemo, useRef } from '../lib/ui.js';
import { state, ui, setUI, setSettings, useApp, byId, undo as undoLast, canUndo } from '../store.js';
import { ROLES, TABS, conversations, threadMessages, customFolders, hasTabs, isSnoozed, knownPeople } from '../select.js';
import { DAY, at, laterPresets, fmtStamp, fmtWhen, toDateInput, toTimeInput, fromInputs } from '../lib/dates.js';
import * as act from '../actions.js';
import { backend, platform } from '../backend.js';
import * as mail from './mail.js';
import { openAddAccount } from './accounts.js';
import { openEventEditor } from './calendar.js';
import { openContactEditor } from './people.js';
import { openSettings, openRuleEditor, openCategoryManager } from './settings.js';
import { taskFromMessage } from './todo.js';

const MAC = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || '');
const activeSet = () => (state.settings.keys === 'gmail' ? 'gmail' : 'outlook');
const show = (id) => { if (location.hash.slice(1) !== id) location.hash = id; setUI({ view: id, drawer: false }); };
const undoWithToast = () => { const l = undoLast(); toast(l ? `Undone: ${l}` : 'Nothing to undo', { ms: 2500 }); };
const later = (f) => setTimeout(() => { if (!layersOpen()) f(); }, 40);

// --- the message list, as the keyboard sees it ------------------------------------------------------
const order = () => conversations(state, ui).map((c) => c.id);
const rowEl = (id) => (id ? document.querySelector(`#list [data-row="${CSS.escape(id)}"]`) : null);
const focusedRow = () => document.activeElement?.closest?.('#list [data-row]')?.dataset.row;
const paneOff = () => matchMedia(PHONE).matches || state.settings.readingPane === 'off';
/** The reading pane is all there is to see: on phones, or with the reading pane switched off. */
const covered = () => paneOff() && ui.reading && !!(ui.thread || ui.composers.some((c) => c.mode === 'inline'));
/** What a shortcut acts on: the ticked rows, else the row with the focus, else the open conversation. */
const chosen = () => { const here = focusedRow(); return !ui.picked.length && here ? [here] : act.targets(); };

function focusRow(id) {
  const li = rowEl(id);
  if (!li) return;
  (li.querySelector('.hit') || li.querySelector('button'))?.focus({ preventScroll: true });
  if (li.previousElementSibling?.matches(':not([data-row])')) li.previousElementSibling.scrollIntoView({ block: 'nearest' }); // its day heading
  li.scrollIntoView({ block: 'nearest' });
}
/** Do something that may take rows out of the list; if the keyboard was there, put it on the row that took their place. */
function file(rows, run) {
  if (!rows.length) return false;
  const here = !!focusedRow(), i = Math.max(0, order().indexOf(rows[0]));
  run(rows);
  if (here) later(() => { const ids = order(); if (!focusedRow() && ids.length) focusRow(ids.includes(ui.thread) ? ui.thread : ids[Math.min(i, ids.length - 1)]); });
}
function step(to) {
  const ids = order();
  if (!ids.length) return false;
  const i = ids.indexOf(focusedRow() ?? ui.thread), id = ids[Math.max(0, Math.min(ids.length - 1, to(i, ids.length)))];
  if (covered()) { if (id !== ui.thread) act.openThread(id); return; }
  // While rows are ticked, or without a reading pane beside the list, only the place in the list moves.
  if (paneOff()) setUI({ thread: id, reading: false });
  else if (!ui.picked.length && id !== ui.thread) act.openThread(id);
  focusRow(id);
}
const intoReader = () => { const el = document.querySelector('.reader .scroll-y'); if (el) { el.tabIndex = -1; el.focus({ preventScroll: true }); } };
function openRow() {
  const id = focusedRow() ?? ui.thread, c = id && conversations(state, ui).find((x) => x.id === id);
  if (!c || covered()) return false;
  if (c.latest.folder === 'drafts' && ui.loc.folder === 'drafts') act.editDraft(c.latest);
  else if (!paneOff() && ui.thread === id && !ui.picked.length) intoReader();
  else { setUI({ picked: [] }); act.openThread(id); }
}
function backOut() {
  const id = ui.thread;
  if (covered()) { setUI({ reading: false }); later(() => focusRow(id)); }
  else if (ui.picked.length) setUI({ picked: [] });
  else if (ui.query) act.endSearch();
  else if (document.activeElement?.closest?.('.reader') && rowEl(id)) focusRow(id);
  else return false;
}
function toList() {
  if (covered()) return backOut();
  const id = rowEl(ui.thread) ? ui.thread : order()[0];
  if (!id) return false;
  focusRow(id);
}
function tick() {
  const id = focusedRow() ?? ui.thread;
  if (!rowEl(id)) return false;
  setUI({ picked: ui.picked.includes(id) ? ui.picked.filter((x) => x !== id) : [...ui.picked, id] });
}
function findMail() {
  const box = document.getElementById('search');
  if (!box) return false;
  box.focus(); box.select?.();
}

/** The newest message of the open conversation, or of the chosen one, on paper. */
function printOpen({ rows }) {
  const m = rows.length === 1 && lastOf(rows[0]);
  if (!m) return false;
  mail.print(m);
}

/** The message a reply answers: the newest one that is not a draft. */
const lastOf = (row) => (!state.settings.conversations && byId('messages', row)) || threadMessages(state, row, ui.loc).filter((m) => !['drafts', 'outbox'].includes(m.folder)).at(-1);
const answer = (how) => ({ rows }) => {
  const m = rows.length === 1 && lastOf(rows[0]);
  if (!m) return false;
  if (ui.picked.length) setUI({ picked: [] });
  if (ui.thread !== rows[0] || !ui.reading) act.openThread(rows[0]); // the answer is written under its conversation
  if (m.folder === 'drafts') act.editDraft(m); else how(m);
};
/** Open a menu below the row it is about, or near the top when the list is out of sight. */
const menuFor = (items, label) => ({ rows }) => {
  if (!rows.length) return false;
  const r = rowEl(rows[0])?.getBoundingClientRect(), seen = r && r.bottom > 80 && r.top < innerHeight - 40;
  openMenu(seen ? { x: r.left + 56, y: r.bottom - 10 } : { x: innerWidth / 2 - 110, y: 110 }, items(rows), { label });
};
/** For mail that cannot be moved or snoozed: the action itself says why, instead of a menu that leads nowhere. */
const unless = (can, why, run) => (ctx) => { if (ctx.rows.length && !can(ctx.rows).length) why(ctx.rows); else return run(ctx); };
/** In the apps a folder has more mail than is loaded: marking all as read is then done by the engine. */
const wholeFolder = () => !ui.query.trim() && ui.filter === 'all' && !ui.loc.category && !['flagged', 'snoozed'].includes(ui.loc.folder);
const tabPart = () => (!hasTabs(state, ui) ? null : state.settings.inboxStyle === 'focused' ? { bucket: ui.tab === 'other' ? 'other' : 'focused' } : { tab: TABS.some((t) => t.id === ui.tab) ? ui.tab : 'primary' });
const go = (folder) => ({ showView }) => { act.goTo({ account: ui.loc.account, folder }); showView('mail'); };
const view = (id) => ({ showView }) => showView(id);

// --- menus shared with the mail view ----------------------------------------------------------------
const pathOf = (f, all) => { const p = f.parent && all.find((x) => x.id === f.parent && x.account === f.account); return p ? `${pathOf(p, all)} / ${f.name}` : f.name; };
const accountsOf = (rowIds) => { const ids = new Set(act.messagesOf(rowIds).map((id) => byId('messages', id).account)); return state.accounts.filter((a) => ids.has(a.id)); };
const foldersOf = (a) => { const own = customFolders(state, a.id); const under = (f) => [f, ...own.filter((k) => k.parent === f.id).flatMap(under)]; return own.filter((f) => !f.parent || !own.some((p) => p.id === f.parent)).flatMap(under).map((f) => ({ id: f.id, account: a, path: pathOf(f, own) })); };
/** Folders the rows can go to, without the one they are all in already. */
function destinations(rowIds) {
  const from = new Set(act.messagesOf(rowIds).map((id) => { const m = byId('messages', id); return isSnoozed(m) ? 'snoozed' : m.folder; })), only = from.size === 1 ? [...from][0] : null;
  const run = { inbox: (r) => (only === 'junk' ? act.notJunk(r) : act.move(r, 'inbox')), archive: act.archive, junk: act.junk, trash: act.trash };
  return {
    roles: ROLES.filter((r) => run[r.id] && r.id !== only).map((r) => ({ id: r.id, name: r.name, icon: r.icon, run: () => file(rowIds, (rows) => run[r.id](rows)) })),
    groups: accountsOf(rowIds).map((a) => ({ account: a, folders: foldersOf(a).filter((f) => f.id !== only).map((f) => ({ ...f, run: () => file(rowIds, (rows) => act.move(rows, f.id)) })) })),
  };
}
async function moveToNew(rowIds, account) {
  const name = await promptDialog({ title: 'New folder', label: `Name of the new folder in ${account.label}`, ok: 'Create and move' });
  if (name) file(rowIds, (rows) => act.addFolder(account.id, name, undefined, rows)); // one step, so Undo takes back both
}
/** Menu items for "Move to". */
export function moveMenuItems(rowIds) {
  const { roles, groups } = destinations(rowIds), several = groups.length > 1, shown = groups.filter((g) => g.folders.length);
  return [
    ...roles.map((r) => ({ id: r.id, label: r.name, icon: r.icon, onClick: r.run })),
    ...shown.flatMap((g, i) => [i === 0 || !several ? '-' : null, several && { heading: g.account.label }, ...g.folders.map((f) => ({ id: f.id, label: f.path, icon: 'folder', onClick: f.run }))]),
    groups.length > 0 && '-',
    several ? { label: 'New folder', icon: 'folder-plus', items: groups.map((g) => ({ id: g.account.id, label: `In ${g.account.label}`, dot: g.account.color, onClick: () => moveToNew(rowIds, g.account) })) }
      : groups.length > 0 && { label: 'New folder', icon: 'folder-plus', onClick: () => moveToNew(rowIds, groups[0].account) },
  ].filter(Boolean);
}
const hasCategory = (rowIds, cat) => { const ids = act.messagesOf(rowIds); return ids.length > 0 && ids.every((id) => byId('messages', id)?.categories?.includes(cat)); };
/** Menu items for categories. The menu stays open, so `checked` is read afresh each time it is drawn. */
export const categoryMenuItems = (rowIds) => [
  ...state.categories.map((c) => ({ id: c.id, label: c.name, dot: c.color, keep: true, get checked() { return hasCategory(rowIds, c.id); }, onClick: () => act.toggleCategory(rowIds, c.id) })),
  state.categories.length > 0 && '-',
  { label: 'Manage categories', icon: 'tags', onClick: () => openCategoryManager() },
].filter(Boolean);

function PickTime({ close }) {
  const [day, setDay] = useState(toDateInput(at(1))), [time, setTime] = useState('08:00'), [wrong, setWrong] = useState('');
  const save = (e) => {
    e.preventDefault();
    const t = day && time ? fromInputs(day, time) : NaN;
    if (!(t > Date.now())) return setWrong(Number.isNaN(t) ? 'Choose a date and a time.' : 'That time has already passed.');
    close(t);
  };
  const edit = (set) => (e) => { set(e.target.value); setWrong(''); };
  return html`<${DialogHead} title="Snooze until" onClose=${() => close()} />
    <form onSubmit=${save} novalidate><div class="dbody"><div class="two">
      <${Field} label="Date" for="snooze-day"><input id="snooze-day" type="date" data-autofocus min=${toDateInput(Date.now())} value=${day} onInput=${edit(setDay)} /><//>
      <${Field} label="Time" for="snooze-time"><input id="snooze-time" type="time" value=${time} onInput=${edit(setTime)} /><//></div>
      ${wrong && html`<p class="wrong" role="alert">${wrong}</p>`}</div>
    <footer class="dfoot"><${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">Snooze<//></footer></form>`;
}
const pickSnooze = (rowIds) => openDialog((close) => html`<${PickTime} close=${close} />`, { label: 'Snooze until', width: 420, cls: 'snooze-at', onClose: (t) => { if (typeof t === 'number') file(rowIds, (rows) => act.snooze(rows, t)); } });
const asleep = (rowIds) => act.messagesOf(rowIds).some((id) => isSnoozed(byId('messages', id)));
/** Menu items for Snooze. */
export const snoozeMenuItems = (rowIds) => [
  ...laterPresets().map((p) => ({ id: p.id, label: p.label, icon: p.icon, hint: fmtWhen(p.at), onClick: () => file(rowIds, (rows) => act.snooze(rows, p.at)) })),
  '-',
  { label: 'Pick date and time', icon: 'calendar-clock', onClick: () => pickSnooze(rowIds) },
  asleep(rowIds) && { label: 'Unsnooze', icon: 'bell-off', onClick: () => file(rowIds, (rows) => act.snooze(rows, null)) },
].filter(Boolean);

// --- commands and their keys ------------------------------------------------------------------------
// One list feeds the key handler, the shortcuts dialog and the palette.
//   all: works in every view (others need Mail)   field: also while typing   repeat: when the key is held down
//   run(ctx) returns false when there is nothing to do, and then the browser keeps the key.
//   icon: shown in the palette   needs: only offered there while conversations are chosen
// APP: keys that a browser keeps for itself. The apps have them.
const APP = (...keys) => (backend ? keys : []);
const COMMANDS = [
  { id: 'new', group: 'Write', label: 'New message', icon: 'square-pen', words: 'compose write email mail', outlook: ['N', 'Ctrl+N'], gmail: ['C', 'Ctrl+N'], run: () => { act.openCompose(); } },
  { id: 'reply', group: 'Write', label: 'Reply', icon: 'reply', needs: true, words: 'answer', outlook: ['R', 'Ctrl+R'], gmail: ['R'], run: answer((m) => act.reply(m)) },
  { id: 'replyall', group: 'Write', label: 'Reply all', icon: 'reply-all', needs: true, words: 'answer everyone', outlook: ['Shift+R', 'Ctrl+Shift+R'], gmail: ['A'], run: answer((m) => act.reply(m, true)) },
  { id: 'forward', group: 'Write', label: 'Forward', icon: 'forward', needs: true, words: 'pass on', outlook: ['Shift+F', 'Ctrl+F'], gmail: ['F'], run: answer((m) => act.forward(m)) },
  ...(backend ? [{ id: 'print', group: 'Sort out', label: 'Print', icon: 'printer', needs: true, words: 'paper pdf', outlook: ['Ctrl+P'], gmail: ['Ctrl+P'], when: () => !!mail.print, run: printOpen }] : []),

  // Handled by the composer itself; listed so they can be looked up.
  ...[['send', 'Send', 'Ctrl+Enter'], ['save', 'Save the draft', 'Ctrl+S'], ['bold', 'Bold', 'Ctrl+B'], ['italic', 'Italic', 'Ctrl+I'], ['underline', 'Underline', 'Ctrl+U'], ['link', 'Link, with text selected', 'Ctrl+K'], ['minimise', 'Minimise the window', 'Escape']]
    .map(([id, label, combo]) => ({ id: `w-${id}`, group: 'While writing', label, outlook: [combo], gmail: [combo] })),

  { id: 'archive', group: 'Sort out', label: 'Archive', icon: 'archive', needs: true, words: 'done file', outlook: ['E', 'Backspace'], gmail: ['E'], run: ({ rows }) => (ui.loc.folder === 'archive' && !ui.query ? false : file(rows, act.archive)) },
  { id: 'delete', group: 'Sort out', label: 'Delete', icon: 'trash-2', needs: true, words: 'trash bin remove', outlook: ['Delete'], gmail: ['#', 'Delete'], run: ({ rows }) => file(rows, act.trash) },
  { id: 'junk', group: 'Sort out', label: 'Mark as junk', icon: 'octagon-alert', needs: true, words: 'spam report', outlook: [], gmail: ['!'], run: ({ rows }) => (ui.loc.folder === 'junk' && !ui.query ? false : file(rows, act.junk)) },
  { id: 'move', group: 'Sort out', label: 'Move to folder', icon: 'folder-input', needs: true, words: 'file', outlook: ['V', 'Ctrl+Shift+V'], gmail: ['V'], run: unless(act.fileable, (rows) => act.move(rows, 'inbox'), menuFor(moveMenuItems, 'Move to')) },
  { id: 'category', group: 'Sort out', label: 'Category', icon: 'tag', needs: true, words: 'label tag colour', outlook: ['C'], gmail: ['L'], run: menuFor(categoryMenuItems, 'Categories') },
  { id: 'snooze', group: 'Sort out', label: 'Snooze', icon: 'alarm-clock', needs: true, words: 'later remind', outlook: ['B'], gmail: ['B'], run: unless(act.snoozable, (rows) => act.snooze(rows, Date.now()), menuFor(snoozeMenuItems, 'Snooze')) },
  { id: 'undo', group: 'Sort out', label: 'Undo', icon: 'undo-2', all: true, words: 'take back revert', outlook: ['Ctrl+Z'], gmail: ['Z', 'Ctrl+Z'], run: ({ undo }) => { undo(); } },

  { id: 'read', group: 'Mark', label: 'Mark as read', icon: 'mail-open', needs: true, words: 'seen', outlook: ['Q', 'Ctrl+Q'], gmail: ['Shift+I'], run: ({ rows }) => { if (!rows.length) return false; act.markRead(rows, true); } },
  { id: 'unread', group: 'Mark', label: 'Mark as unread', icon: 'mail', needs: true, words: 'new', outlook: ['U', 'Ctrl+U'], gmail: ['Shift+U'], run: ({ rows }) => { if (!rows.length) return false; act.markRead(rows, false); if (covered()) backOut(); } },
  { id: 'flag', group: 'Mark', label: 'Flag', icon: 'flag', needs: true, words: 'star follow up important remove unflag', outlook: ['S', 'Insert'], gmail: ['S'], run: ({ rows }) => { if (!rows.length) return false; act.toggleFlag(rows); } },
  { id: 'tick', group: 'Mark', label: 'Select a conversation', outlook: ['X', 'Ctrl+Space'], gmail: ['X'], run: tick },
  { id: 'tickall', group: 'Mark', label: 'Select all, from within the list', outlook: ['Ctrl+A'], gmail: ['Ctrl+A'], run: () => { if (!focusedRow()) return false; setUI({ picked: order() }); } },

  { id: 'next', group: 'Move around', label: 'Next conversation', repeat: true, outlook: ['ArrowDown'], gmail: ['J', 'ArrowDown'], run: () => step((i) => i + 1) },
  { id: 'prev', group: 'Move around', label: 'Previous conversation', repeat: true, outlook: ['ArrowUp'], gmail: ['K', 'ArrowUp'], run: () => step((i) => i - 1) },
  { id: 'open', group: 'Move around', label: 'Open, then read with the arrow keys', outlook: ['Enter'], gmail: ['O', 'Enter'], run: openRow },
  { id: 'list', group: 'Move around', label: 'Back to the list', outlook: [], gmail: ['U'], run: toList },
  { id: 'close', group: 'Move around', label: 'Close, clear the selection or the search', outlook: ['Escape'], gmail: ['Escape'], run: backOut },
  { id: 'search', group: 'Move around', label: 'Search mail', icon: 'search', all: true, words: 'find', outlook: ['/', 'Ctrl+E', ...APP('F3')], gmail: ['/', ...APP('Ctrl+F', 'F3')], run: findMail },

  { id: 'inbox', group: 'Go to', label: 'Inbox', all: true, outlook: ['G I'], gmail: ['G I'], run: go('inbox') },
  { id: 'flagged', group: 'Go to', label: 'Flagged', all: true, outlook: ['G S'], gmail: ['G S'], run: go('flagged') },
  { id: 'drafts', group: 'Go to', label: 'Drafts', all: true, outlook: ['G D'], gmail: ['G D'], run: go('drafts') },
  { id: 'sent', group: 'Go to', label: 'Sent', all: true, outlook: ['G T'], gmail: ['G T'], run: go('sent') },
  { id: 'mail', group: 'Go to', label: 'Mail', icon: 'mail', all: true, field: true, words: 'messages view', outlook: ['G M', 'Ctrl+1'], gmail: ['G M'], run: view('mail') },
  { id: 'calendar', group: 'Go to', label: 'Calendar', icon: 'calendar-days', all: true, field: true, words: 'events schedule view', outlook: ['G C', 'Ctrl+2'], gmail: ['G C'], run: view('calendar') },
  { id: 'people', group: 'Go to', label: 'People', icon: 'users', all: true, field: true, words: 'contacts address book view', outlook: ['G P', 'Ctrl+3'], gmail: ['G P'], run: view('people') },
  { id: 'todo', group: 'Go to', label: 'To do', icon: 'circle-check', all: true, field: true, words: 'tasks lists view', outlook: ['G K', 'Ctrl+4'], gmail: ['G K'], run: view('todo') },

  { id: 'palette', group: 'Everywhere', label: 'Find a command', all: true, field: true, outlook: ['Ctrl+K', 'Ctrl+Shift+P'], gmail: ['Ctrl+K', 'Ctrl+Shift+P'], run: () => { openPalette(); } },
  { id: 'sync', group: 'Everywhere', label: 'Check for mail', icon: 'refresh-cw', all: true, field: true, words: 'sync refresh receive', outlook: ['F9', ...APP('F5')], gmail: ['F9', ...APP('F5')], run: () => { act.sync(); } },
  { id: 'shortcuts', group: 'Everywhere', label: 'Keyboard shortcuts', icon: 'keyboard', all: true, words: 'keys hotkeys help', outlook: ['?'], gmail: ['?'], run: () => { openShortcuts(); } },
  ...(platform === 'windows' ? [
    { id: 'shut', group: 'Everywhere', label: 'Close what is open, then the window', outlook: ['Ctrl+W'], gmail: ['Ctrl+W'] },
    { id: 'size', group: 'Everywhere', label: 'Larger, smaller, normal size', outlook: ['Ctrl+Plus', 'Ctrl+Minus', 'Ctrl+0'], gmail: ['Ctrl+Plus', 'Ctrl+Minus', 'Ctrl+0'] },
  ] : []),
];
const offered = (c) => !c.when || c.when();
const GROUPS = ['Write', 'Sort out', 'Mark', 'Move around', 'Go to', 'Everywhere', 'While writing'];

const CAPS = { Plus: '+', Minus: '-', ArrowDown: '\u2193', ArrowUp: '\u2191', Escape: 'Esc', Delete: 'Del', Insert: 'Ins', ...(MAC && { Ctrl: 'Cmd' }) };
/** 'Ctrl+Shift+V' and 'G I' to key names. */
const caps = (combo) => (combo.length > 1 ? combo.split(/[+ ]/) : [combo]).map((k) => CAPS[k] || k);
const keyText = (combo) => caps(combo).join(combo.startsWith('G ') ? ' then ' : ' ');
const Keys = ({ combo }) => html`<span class="combo">${caps(combo).map((k, i) => html`${i > 0 && combo.startsWith('G ') && html`<i>then</i>`}<kbd key=${k}>${k}</kbd>`)}</span>`;

// --- the key handler --------------------------------------------------------------------------------
const ALONE = ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Dead', 'Process', 'Unidentified'];
/** Name of a key press, as written in COMMANDS: 'N', 'Shift+R', 'Ctrl+Shift+V', '#', 'Delete'. */
function comboOf(e) {
  const altGr = e.getModifierState?.('AltGraph'), mod = (e.ctrlKey || e.metaKey) && !altGr;
  let k = e.key === ' ' ? 'Space' : e.key;
  // Keyboards without Latin letters still have the same keys; Ctrl with a digit goes by position too.
  if (k.length === 1 && k.charCodeAt(0) > 126 && /^Key[A-Z]$/.test(e.code)) k = e.code[3];
  if (mod && /^Digit\d$/.test(e.code)) k = e.code[5];
  const letter = /^[a-z]$/i.test(k);
  if (e.altKey && !altGr && (mod || letter || k.length > 1)) return null;
  if (letter) k = k.toUpperCase();
  return `${mod ? 'Ctrl+' : ''}${e.shiftKey && (letter || k.length > 1) ? 'Shift+' : ''}${k}`;
}
const isField = (el) => el.isContentEditable || el.matches('textarea, select, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"])');
// Arrow keys belong to these, and to a message someone is reading.
const OWN_ARROWS = '[role="menu"], [role="listbox"], [role="tree"], [role="tablist"], [role="radiogroup"], [role="grid"], [role="slider"], [role="separator"], video, audio';
let readingNow = false; // the last click was in the reading pane
if (globalThis.document) document.addEventListener('pointerdown', (e) => { readingNow = !!e.target.closest?.('.reader'); }, true);
function arrowsTaken(el) {
  if (el.closest(OWN_ARROWS) || covered()) return true;
  const inside = el.closest('.reader') || (readingNow && !el.closest('#list') && document.querySelector('.reader')), box = inside && inside.querySelector('.scroll-y');
  return !!box && box.scrollHeight > box.clientHeight + 2;
}
/** Up and Down walk through the folder pane when the keyboard is in it. */
function walkSide(el, by) {
  const all = [...el.closest('.side').querySelectorAll('button')].filter((b) => b.offsetParent && b.tabIndex >= 0);
  all[Math.max(0, Math.min(all.length - 1, all.indexOf(el.closest('button')) + by))]?.focus();
}

/** A message being written fills the window. */
const writing = () => ui.composers.some((c) => c.mode === 'max' || (c.mode === 'open' && matchMedia(PHONE).matches));

let gUntil = 0; // G waits this long for its second key
/** Called for every key press while no menu or dialog is open. */
export function keyAction(event, { showView = show, undo = undoWithToast } = {}) {
  const e = event;
  if (e.defaultPrevented || e.isComposing || ALONE.includes(e.key)) return;
  const from = e.composedPath?.()[0] ?? e.target, el = from?.closest ? from : document.body;
  const typing = isField(el);
  let combo = comboOf(e);
  if (!combo) return;
  const plainKey = !combo.startsWith('Ctrl+') && !/^F\d+$/.test(combo);
  // In a field every plain key is text. On a Mac, Ctrl with a letter edits text there; shortcuts use Cmd.
  if (typing && (plainKey || (MAC && e.ctrlKey && !e.metaKey))) return;
  if (plainKey && (el.closest('.compose, .cwin') || writing())) return;

  if (Date.now() < gUntil) combo = `G ${combo}`;
  else if (combo === 'G') { if (!e.repeat) gUntil = Date.now() + 1500; return; }
  gUntil = 0;

  const set = activeSet(), c = COMMANDS.find((x) => x.run && x[set].includes(combo) && offered(x));
  if (!c || (typing && !c.field) || (!c.all && ui.view !== 'mail')) return;
  if (e.repeat && !c.repeat) { e.preventDefault(); return; }
  if (combo === 'Enter' && el.closest('button, a[href], summary, input, [role="button"]') && !el.matches('#list .hit')) return; // the control answers itself
  if (c.repeat && combo.startsWith('Arrow')) {
    if (ui.view === 'mail' && el.closest('.side')) { e.preventDefault(); walkSide(el, combo === 'ArrowDown' ? 1 : -1); return; }
    if (arrowsTaken(el)) return;
  }
  if (c.repeat) readingNow = false;
  if (c.run({ rows: c.needs ? chosen() : [], showView, undo }) !== false) e.preventDefault();
}

/** The apps: keys that work everywhere, also in a dialog and while something is typed. Called before anything else sees the key. */
export function appKeys(e, { closeFront, closeWindow }) {
  const combo = e.isComposing ? null : comboOf(e);
  if (['Ctrl+W', 'Ctrl+F4'].includes(combo)) { e.preventDefault(); e.stopPropagation(); if (!e.repeat && !closeFront()) closeWindow?.(); }
  // While writing, these would act on the message behind it, which nobody sees.
  else if (['Ctrl+P', 'Ctrl+R', 'Ctrl+Shift+R', 'Ctrl+F5'].includes(combo) && (layersOpen() || writing() || isField(e.composedPath()[0]))) e.preventDefault();
}

// --- shortcuts dialog -------------------------------------------------------------------------------
const norm = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function Shortcuts({ close }) {
  useApp();
  const set = activeSet(), [q, setQ] = useState('');
  const words = norm(q).split(/[\s+]+/).filter(Boolean);
  const fits = (c) => { const text = ` ${norm(`${c.label} ${c.group} ${c.words || ''} ${c[set].map((k) => `${k.replace(/\+/g, ' ')} ${caps(k).join(' ')}`).join(' ')}`)}`; return words.every((w) => (w.length > 1 ? text.includes(w) : text.includes(` ${w} `) || text.endsWith(` ${w}`))); };
  const groups = GROUPS.map((name) => ({ name, list: COMMANDS.filter((c) => c.group === name && c[set].length && offered(c) && fits(c)) })).filter((g) => g.list.length);
  return html`<${DialogHead} title="Keyboard shortcuts" onClose=${close} />
    <div class="ktools"><span class="seek"><${Icon} n="search" size=${16} /><input type="search" data-autofocus=${matchMedia('(pointer: coarse)').matches ? undefined : ''} aria-label="Search shortcuts" placeholder="Search shortcuts" autocomplete="off" value=${q} onInput=${(e) => setQ(e.target.value)} /></span>
      <${Segmented} label="Shortcut set" value=${set} onChange=${(keys) => setSettings({ keys })} options=${[{ v: 'outlook', label: 'Outlook' }, { v: 'gmail', label: 'Gmail' }]} /></div>
    <div class="dbody" tabindex="0" role="region" aria-label="List of shortcuts"><div class="kgroups">${groups.map((g) => html`<section key=${g.name}><h3>${g.name}</h3><dl>${g.list.map((c) => html`<div key=${c.id}><dt>${c.label}</dt><dd>${c[set].map((k, i) => html`${i > 0 && html`<i>or</i>`}<${Keys} key=${k} combo=${k} />`)}</dd></div>`)}</dl></section>`)}</div>
      ${!groups.length && html`<p class="none">No shortcut matches "${q.trim()}".</p>`}
      ${!backend && !words.length && set === 'outlook' && html`<p class="kept">Browsers keep some keys to themselves, often ${CAPS.Ctrl || 'Ctrl'}+N and ${CAPS.Ctrl || 'Ctrl'}+1 to 4. The other key in the list does the same.</p>`}</div>`;
}
export function openShortcuts() { openDialog((close) => html`<${Shortcuts} close=${close} />`, { label: 'Keyboard shortcuts', width: 860, cls: 'shortcuts' }); }

// --- command palette --------------------------------------------------------------------------------
const LOOKS = [
  ['look', 'Look', 'theme colours appearance', [['dark', 'Aurora night', 'moon', 'dark northern lights'], ['light', 'Aurora day', 'sun', 'light bright'], ['system', 'Match device', 'monitor', 'auto system']]],
  ['density', 'Message list', 'density spacing rows size', [['compact', 'Compact', 'rows-3'], ['cosy', 'Cosy', 'rows-2'], ['roomy', 'Roomy', 'square']]],
  ['readingPane', 'Reading pane', 'layout preview split', [['right', 'Right', 'panel-right'], ['bottom', 'Bottom', 'panel-bottom', 'below'], ['off', 'Off', 'square', 'hide none']]],
  ['inboxStyle', 'Inbox style', 'layout split', [['focused', 'Focused and Other', 'inbox'], ['tabs', 'Tabs', 'layers', 'primary social promotions updates categories'], ['plain', 'One list', 'list', 'plain unified']]],
  ['conversations', 'Conversations', 'threads group messages', [[true, 'Grouped', 'message-square', 'on'], [false, 'Separate messages', 'list', 'off ungrouped']]],
  ['keys', 'Shortcut set', 'keyboard hotkeys', [['outlook', 'Outlook', 'keyboard'], ['gmail', 'Gmail', 'keyboard']]],
];
const PREFS = [['general', 'General', 'look density notifications spacing'], ['mail', 'Mail', 'inbox style reading pane pictures swipe'], ['accounts', 'Accounts', 'signature automatic replies out of office vacation provider'], ['compose', 'Writing', 'undo send delay attachment reminder'], ['categories', 'Categories', 'labels tags colours'], ['rules', 'Rules', 'filters automatic'], ['templates', 'Templates', 'canned quick parts'], ['junk', 'Junk and blocked', 'spam block senders'], ['calendar', 'Calendar', 'week start working hours'], ['keys', 'Keyboard', 'shortcuts hotkeys'],
  ...(backend ? [['device', 'This device', 'notifications start background battery default app'], ['about', 'About', 'version licences privacy updates']] : [])];

const newTask = () => {
  if (['flagged', 'planned'].includes(ui.taskList)) setUI({ taskList: 'myday' });
  show('todo');
  setTimeout(() => document.querySelector('.todo .addtask input')?.focus(), 60);
};
const reveal = (id) => { show('mail'); act.revealMessage(id); later(() => { if (!covered()) focusRow(ui.thread); }); };
const visit = (loc) => { act.goTo(loc); show('mail'); };

/** Everything the palette can offer right now. kind decides the weight and how many may show. */
function paletteItems(rows) {
  const out = [], set = activeSet(), add = (kind, item) => out.push({ kind, ...item });
  const ctx = { rows, showView: show, undo: undoWithToast };
  const chosenRows = act.rowsFor(rows), one = rows.length === 1 && lastOf(rows[0]), files = act.fileable(rows).length > 0, naps = act.snoozable(rows).length > 0;

  for (const c of COMMANDS) {
    if (!c.icon || !offered(c) || (c.needs && !rows.length) || (['reply', 'replyall', 'forward'].includes(c.id) && !one) || (c.id === 'undo' && !canUndo())) continue;
    if (c.id === 'read' && chosenRows.length && !chosenRows.some((x) => x.unread)) continue;
    if (c.id === 'unread' && chosenRows.some((x) => x.unread)) continue;
    if ((['archive', 'junk', 'move'].includes(c.id) && !files) || (c.id === 'snooze' && !naps)) continue;
    if ((c.id === 'archive' && ui.loc.folder === 'archive' && !ui.query) || (c.id === 'junk' && ui.loc.folder === 'junk' && !ui.query)) continue;
    const label = c.id === 'flag' && chosenRows.some((x) => x.flagged) ? 'Remove flag' : c.label;
    add(c.needs ? 'mail' : c.group === 'Go to' ? 'go' : 'do', { id: c.id, label, icon: c.icon, words: c.words, combo: c[set][0], run: () => c.run(ctx) });
  }
  add('do', { id: 'new-event', label: 'New event', icon: 'calendar-plus', words: 'create meeting appointment invite calendar', run: () => { show('calendar'); openEventEditor(); } });
  add('do', { id: 'new-task', label: 'New task', icon: 'square-check', words: 'create to do reminder', run: newTask });
  add('do', { id: 'new-contact', label: 'New contact', icon: 'user-plus', words: 'create person address people', run: () => { show('people'); openContactEditor(); } });
  add('do', { id: 'prefs', label: 'Preferences', icon: 'settings', words: 'settings options', run: () => openSettings() });

  if (rows.length) {
    const { roles, groups } = destinations(rows), inbox = roles.find((r) => r.id === 'inbox');
    const pinned = chosenRows.some((c) => c.pinned);
    add('mail2', { id: 'pin', label: pinned ? 'Unpin' : 'Pin to top', icon: pinned ? 'pin-off' : 'pin', run: () => act.togglePin(rows) });
    if (inbox && files) add('move', { id: 'to-inbox', label: 'Move to Inbox', icon: 'inbox', words: 'folder back', run: inbox.run });
    if (files) for (const g of groups) for (const f of g.folders) add('move', { id: `to-${f.id}`, label: `Move to ${f.path}`, hint: g.account.label, icon: 'folder-input', words: 'folder file', run: f.run });
    for (const c of state.categories) { const on = hasCategory(rows, c.id); add('move', { id: `cat-${c.id}`, label: `${on ? 'Remove' : 'Add'} category ${c.name}`, dot: c.color, words: 'label tag', run: () => act.toggleCategory(rows, c.id) }); }
    if (naps) for (const p of laterPresets()) add('mail2', { id: `zz-${p.id}`, label: `Snooze: ${p.label.toLowerCase()}`, hint: fmtWhen(p.at), icon: p.icon, words: 'later remind', run: () => file(rows, (r) => act.snooze(r, p.at)) });
    if (naps) add('mail2', { id: 'zz-pick', label: 'Snooze: pick date and time', icon: 'calendar-clock', words: 'later remind', run: () => pickSnooze(rows) });
    if (asleep(rows)) add('mail2', { id: 'zz-off', label: 'Unsnooze', icon: 'bell-off', words: 'wake', run: () => file(rows, (r) => act.snooze(r, null)) });
  }
  if (one) {
    const others = [one.from, ...(one.to || []), ...(one.cc || [])].filter((p) => !state.accounts.some((a) => a.email.toLowerCase() === p.email.toLowerCase())), title = one.subject.replace(/^((re|fwd?):\s*)+/i, '');
    add('mail2', { id: 'as-event', label: 'Create event from this conversation', icon: 'calendar-plus', words: 'meeting calendar', run: () => openEventEditor({ account: one.account, title, guests: others.map((p) => ({ name: p.name, email: p.email, status: 'waiting' })) }) });
    add('mail2', { id: 'as-task', label: 'Create task from this conversation', icon: 'square-check', words: 'to do', run: () => taskFromMessage(one) });
    if (others.includes(one.from)) {
      const who = one.from.name || one.from.email;
      add('more', { id: 'as-rule', label: `Create rule for ${who}`, icon: 'workflow', words: 'filter automatic', run: () => openRuleEditor({ name: `Mail from ${who}`, when: [{ field: 'from', op: 'is', value: one.from.email }], then: [{ do: 'move', value: '' }] }) });
      add('more', { id: 'block', label: `Block ${who}`, icon: 'ban', words: 'junk spam sender', run: () => file(rows, (r) => act.junk(r, { block: true, sender: one.from })) });
    }
  }

  const also = { trash: 'trash bin', junk: 'spam', archive: 'done', flagged: 'starred', scheduled: 'send later' };
  for (const r of ROLES) add('go', { id: `all-${r.id}`, label: r.name, hint: 'All accounts', icon: r.icon, words: `go to folder open ${also[r.id] || ''}`, combo: COMMANDS.find((c) => c.id === r.id && c.group === 'Go to')?.[set][0], run: () => visit({ account: 'all', folder: r.id }) });
  for (const a of state.accounts) {
    add('go', { id: `acc-${a.id}`, label: a.label, hint: a.email, account: a, words: 'go to account inbox mailbox switch', run: () => visit({ account: a.id, folder: 'inbox' }) });
    for (const id of ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash']) { const r = ROLES.find((x) => x.id === id); add('go2', { id: `${a.id}-${id}`, label: r.name, hint: a.label, icon: r.icon, words: `go to folder open ${also[id] || ''}`, run: () => visit({ account: a.id, folder: id }) }); }
    for (const f of foldersOf(a)) add('go', { id: f.id, label: f.path, hint: a.label, icon: 'folder', words: 'go to folder open', run: () => visit({ account: a.id, folder: f.id }) });
    add('do2', { id: `new-${a.id}`, label: `New message from ${a.label}`, hint: a.email, icon: 'square-pen', words: 'compose write', run: () => act.openCompose({ account: a.id }) });
    add('do2', { id: `folder-${a.id}`, label: `New folder in ${a.label}`, icon: 'folder-plus', words: 'create', run: async () => { const name = await promptDialog({ title: 'New folder', label: 'Name', ok: 'Create' }); if (name) act.addFolder(a.id, name); } });
  }
  for (const c of state.categories) add('go2', { id: `in-${c.id}`, label: c.name, hint: 'Category', dot: c.color, words: 'go to label tag', run: () => visit({ account: 'all', folder: 'category', category: c.id }) });
  for (const l of state.taskLists) add('go2', { id: `list-${l.id}`, label: l.name, hint: 'Task list', dot: l.color, words: 'to do go', run: () => { setUI({ taskList: l.id, taskId: null }); show('todo'); } });

  add('do2', { id: 'allread', label: 'Mark everything in this list as read', icon: 'check-check', words: 'all', run: () => (backend && wholeFolder() ? act.readAll(ui.loc, tabPart()) : act.markRead(order(), true)) });
  for (const [folder, name] of [['trash', 'Deleted'], ['junk', 'Junk']]) add('do2', { id: `empty-${folder}`, label: `Empty ${name}`, icon: 'trash-2', words: 'delete clear folder', run: () => act.emptyFolder({ account: 'all', folder }) });
  add('do2', { id: 'side', label: 'Show or hide folders', icon: 'panel-left', words: 'side pane collapse', run: () => (matchMedia('(max-width: 1079px)').matches ? setUI({ drawer: !ui.drawer }) : act.toggleSide()) });
  add('do2', { id: 'account', label: 'Add account', icon: 'plus', words: 'gmail outlook yahoo icloud imap mailbox connect', run: () => openAddAccount() });
  for (const [key, name, words, options] of LOOKS) for (const [v, label, icon, more = ''] of options) add('set', { id: `${key}-${v}`, label: `${name}: ${label.toLowerCase().replace(/^(outlook|gmail|focused|other)|\bother\b/g, (x) => x[0].toUpperCase() + x.slice(1))}`, hint: state.settings[key] === v ? 'Now' : '', icon, words: `${words} ${more} switch change`, run: () => { setSettings({ [key]: v }); if (key === 'keys') toast(`${label} shortcuts are on`, { ms: 3000 }); } });
  for (const [id, name, words] of PREFS) add('set', { id: `pref-${id}`, label: `Preferences: ${name}`, icon: 'settings-2', words: `settings ${words}`, run: () => openSettings(id) });

  // People you were last in touch with come first.
  const last = new Map();
  for (const m of state.messages) for (const p of [m.from, ...(m.to || [])]) { const k = p?.email?.toLowerCase(); if (k && !(last.get(k) > m.date)) last.set(k, m.date); }
  for (const p of knownPeople(state)) {
    const name = p.name || p.email, when = last.get(p.email.toLowerCase()) || 0, find = () => { show('mail'); setUI({ query: `from:${p.email}`, picked: [], reading: false }); };
    add('person', writeTo(p, when));
    add('person2', { id: `from-${p.email}`, label: `Mail from ${name}`, icon: 'search', when, words: `find ${p.email}`, run: find });
    if (p.contact) add('person2', { id: `card-${p.email}`, label: `Contact: ${name}`, icon: 'contact', when, words: `${p.email} people`, run: () => { setUI({ contactId: p.contact }); show('people'); } });
  }
  const threads = new Map();
  for (const m of state.messages) if (!['trash', 'junk', 'outbox'].includes(m.folder)) { const t = threads.get(m.thread) || { all: [] }; t.all.push(m); if (!t.m || m.date > t.m.date) t.m = m; threads.set(m.thread, t); }
  for (const [id, { m, all }] of threads) add('talk', { ...talk(m, id), when: m.date, words: [...new Set(all.flatMap((x) => [x.from.name, ...(x.to || []).map((p) => p.name)]))].join(' ') });
  return out;
}
const writeTo = (p, when = 0) => ({ id: `to-${p.email}`, label: `Write to ${p.name || p.email}`, hint: p.email, person: p, when, words: 'new message compose email', run: () => act.openCompose({ to: [{ name: p.name || '', email: p.email }] }) });
const talk = (m, thread = m.thread) => ({ id: `t-${thread}`, label: (m.subject || '').replace(/^((re|fwd?):\s*)+/i, '') || '(no subject)', hint: `${m.from?.name || m.from?.email || 'Unknown'}, ${fmtStamp(m.date)}`, icon: 'message-square', run: () => reveal(m.id) });

const NOBODY = { people: [], messages: [] };
/** The apps: people and mail the engine knows beyond what is loaded here. They follow a moment after the rest. */
function useMore(q) {
  const [more, setMore] = useState(NOBODY), text = q.trim();
  useEffect(() => {
    if (!backend || text.length < 2) { setMore(NOBODY); return; }
    let on = true;
    const timer = setTimeout(async () => {
      // The engine keeps one search at a time, so the one in the list behind this window has the right of way.
      const mine = !ui.found, [people, found] = await Promise.all([backend.call('people', { query: text, limit: 8 }).catch(() => []), mine ? backend.call('search', { query: text, limit: 20 }).catch(() => null) : null]);
      if (found && !ui.found) backend.call('search', { stop: true }).catch(() => {}); // what is on this device is enough here
      if (on) setMore({ people: people || [], messages: found?.messages || [] });
    }, 150);
    return () => { on = false; clearTimeout(timer); };
  }, [text]);
  return more;
}
/** Put them behind what was found here, before "Search mail for". */
function withMore(list, { people, messages }) {
  const has = new Set(list.map((x) => x.id)), fresh = (x) => !has.has(x.id) && has.add(x.id), own = new Set(state.accounts.map((a) => a.email.toLowerCase()));
  const add = [...people.filter((p) => p.email && !own.has(p.email.toLowerCase())).map((p) => writeTo(p)).filter(fresh).slice(0, 4), ...messages.map((m) => talk(m)).filter(fresh).slice(0, 7)];
  return [...list.slice(0, -1), ...add, list.at(-1)];
}

const WEIGHT = { mail: 9, do: 8, go: 7, person: 7, mail2: 5, move: 5, set: 4, go2: 4, do2: 4, person2: 2, talk: 2, more: 0 };
const LIMIT = { person: 5, person2: 4, talk: 7, move: 8, go2: 8, set: 8, go: 8 };
const tidy = (s) => ` ${norm(s).replace(/[^\p{L}\p{N}@.]+/gu, ' ').trim()} `;
/** How well an item answers the typed words. 0 means not at all. */
function rate(item, words, whole) {
  const { label, more } = item.index ??= { label: tidy(item.label), more: tidy(`${item.words || ''} ${item.hint || ''}`) };
  let points = 0;
  for (const w of words) {
    if (label.includes(` ${w} `)) points += 15;
    else if (label.includes(` ${w}`)) points += 12;
    else if (more.includes(` ${w}`)) points += item.kind === 'set' ? 3 : 5;
    else if (w.length > 2 && label.includes(w)) points += 4;
    else return whole.length > 1 && label.trim().split(' ').map((x) => x[0]).join('').startsWith(whole) ? 8 + WEIGHT[item.kind] : 0; // "nm" is New message
  }
  points /= words.length;
  if (label === ` ${whole} `) points += 14; else if (label.startsWith(` ${whole}`)) points += 8;
  return points + WEIGHT[item.kind] + (item.when ? Math.max(0, 1 - (Date.now() - item.when) / (90 * DAY)) : 0);
}
function look(all, q) {
  const whole = tidy(q).trim(), words = whole.split(' ').filter(Boolean), used = {};
  const found = words.length ? all.map((item) => ({ item, points: rate(item, words, whole) })).filter((x) => x.points > 0).sort((a, b) => b.points - a.points) : [];
  return [...found.filter(({ item: { kind } }) => (used[kind] = (used[kind] || 0) + 1) <= (LIMIT[kind] || 99)).slice(0, 30).map((x) => x.item),
    { id: 'find', label: `Search mail for "${q.trim()}"`, icon: 'search', run: () => { show('mail'); setUI({ query: q.trim(), picked: [], reading: false }); } }];
}

function Palette({ rows, close }) {
  const all = useMemo(() => paletteItems(rows), []);
  const [q, setQ] = useState(''), [at, setAt] = useState(0), box = useRef(), input = useRef(), moved = useRef(false), more = useMore(q);
  useLayoutEffect(() => { input.current.focus(); }, []); // at once, so the first letters are not lost
  const pick = (kinds) => all.filter((x) => kinds.includes(x.kind));
  const groups = (q.trim() ? [{ list: withMore(look(all, q), more) }] : [
    { name: rows.length > 1 ? `${rows.length} chosen conversations` : 'This conversation', list: pick(['mail']) },
    { name: 'Actions', list: pick(['do']) },
    { name: 'Go to', list: [all.find((x) => x.id === 'all-inbox'), ...pick(['go']).filter((x) => ['mail', 'calendar', 'people', 'todo'].includes(x.id))].filter((x) => x && x.id !== 'mail') },
    { name: 'People', list: pick(['person']).sort((a, b) => b.when - a.when).slice(0, 4) },
  ]).filter((g) => g.list.length);
  const flat = groups.flatMap((g) => g.list), now = Math.min(at, flat.length - 1);
  useEffect(() => { if (now === 0) box.current.scrollTop = 0; else box.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [now, q]);
  const run = (item) => { close(); item.run(); };
  const onKeyDown = (e) => {
    const to = { ArrowDown: (now + 1) % flat.length, ArrowUp: (now - 1 + flat.length) % flat.length, PageDown: Math.min(flat.length - 1, now + 8), PageUp: Math.max(0, now - 8) }[e.key];
    if (to !== undefined) { e.preventDefault(); moved.current = false; setAt(to); }
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); if (flat[now]) run(flat[now]); }
  };
  let i = -1;
  return html`<div class="pq"><${Icon} n="search" size=${20} />
      <input ref=${input} type="text" data-autofocus role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" aria-activedescendant=${`cmd-${now}`} aria-label="Find a command, person or conversation" placeholder="Commands, people, mail" autocomplete="off" spellcheck=${false} value=${q} onInput=${(e) => { setQ(e.target.value); setAt(0); }} onKeyDown=${onKeyDown} />
      <${IconBtn} n="x" label="Close" onClick=${() => close()} /></div>
    <div class="plist scroll-y" id="palette-list" role="listbox" aria-label="Commands" ref=${box} onPointerMove=${() => { moved.current = true; }}>
      ${groups.map((g) => html`<div role="group" key=${g.name || 'found'} aria-label=${g.name}>${g.name && html`<div class="ph" role="presentation">${g.name}</div>`}${g.list.map((x) => { const n = ++i; return html`
        <div key=${x.id} id=${`cmd-${n}`} role="option" aria-selected=${String(n === now)} class=${cx('po', n === now && 'on')} onMouseMove=${() => { if (moved.current && n !== now) setAt(n); }} onClick=${() => run(x)}>
          <span class="pi">${x.person ? html`<${Avatar} person=${x.person} size=${24} />` : x.account ? html`<${ProviderMark} account=${x.account} size=${18} />` : x.dot ? html`<i class="dot" style=${{ background: x.dot }}></i>` : html`<${Icon} n=${x.icon} />`}</span>
          <span class="pl clip">${x.label}</span>${x.hint && html`<small class="clip">${x.hint}</small>`}${x.combo && html`<kbd>${keyText(x.combo)}</kbd>`}</div>`; })}</div>`)}
    </div>`;
}
export function openPalette() {
  const rows = ui.view === 'mail' ? chosen() : [];
  openDialog((close) => html`<${Palette} rows=${rows} close=${close} />`, { label: 'Commands', width: 640, cls: 'palette' });
}

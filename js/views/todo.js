// To do: smart lists, the user's own lists, quick add that reads simple words, steps, repeats, and tasks made from mail.
import { html, cx, Icon, IconBtn, Btn, Side, Empty, useMedia, PHONE, DRAWER, openMenu, openPopover, openDialog, DialogHead, confirmDialog, promptDialog, toast, useState, useEffect, useLayoutEffect, useRef } from '../lib/ui.js';
import { useApp, setUI, transact, undo, uid, byId, state, ui } from '../store.js';
import { backend } from '../backend.js';
import { keep } from '../live.js';
import { revealMessage } from '../actions.js';
import { startOfDay, startOfWeek, addDays, addMonths, dayDiff, fmtDate, fmtDateLong, fmtDayYear, fmtWeekday, fmtStamp, toDateInput, fromInputs } from '../lib/dates.js';

const SMART = [
  { id: 'myday', name: 'My day', icon: 'sun' },
  { id: 'important', name: 'Important', icon: 'star' },
  { id: 'planned', name: 'Planned', icon: 'calendar-days' },
  { id: 'flagged', name: 'Flagged mail', icon: 'flag' },
  { id: 'all', name: 'All tasks', icon: 'circle-check' },
];
const COLOURS = [['Blue', '#1a43a8'], ['Teal', '#0f766e'], ['Green', '#17693a'], ['Amber', '#a15c07'], ['Red', '#c8202f'], ['Pink', '#b02a6b'], ['Purple', '#7c3aad'], ['Grey', '#596070']];
const SORTS = [['manual', 'My order'], ['due', 'Due date'], ['important', 'Importance'], ['title', 'Title'], ['created', 'Date added']];
const REPEATS = [['daily', 'Every day'], ['weekdays', 'Every weekday'], ['weekly', 'Every week'], ['monthly', 'Every month'], ['yearly', 'Every year']];
const EMPTY = {
  myday: ['Your day is clear', 'Add a task above, or put one from another list in My day.'],
  important: ['Nothing important', 'Tasks you star show up here.'],
  planned: ['Nothing planned', 'Tasks with a due date show up here.'],
  flagged: ['No flagged mail', 'Flag a message and it shows up here until you tick it off.'],
  all: ['No open tasks', 'Add the first one above.'],
};

// --- dates --------------------------------------------------------------------------------------
const STEP = {
  daily: (t, i) => addDays(t, i),
  weekdays: (t, i) => { let x = t; while (i > 0) { x = addDays(x, 1); if (new Date(x).getDay() % 6) i--; } return x; },
  weekly: (t, i) => addDays(t, 7 * i),
  monthly: (t, i) => addMonths(t, i),
  yearly: (t, i) => addMonths(t, 12 * i),
};
const lastOfMonth = (t) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); };
/** First date of a repeating series that falls after the given moment, or null. `day` is the wanted day of the month: a short month gets its last day. */
export function nextDate(from, repeat, after = from, day = new Date(from).getDate()) {
  const step = STEP[repeat], byMonth = repeat === 'monthly' || repeat === 'yearly';
  if (!step) return null;
  for (let i = 1; i < 1500; i++) { let x = step(from, i); if (byMonth) x = new Date(x).setDate(Math.min(day, lastOfMonth(x))); if (x > after) return x; }
  return null;
}
/** What the next task of a repeat gets: { due, repeatDay }. repeatDay remembers the 31st while a short month makes it the 28th or 30th. */
export function nextRepeat({ due, repeat, repeatDay }, after = startOfDay()) {
  const from = due ?? startOfDay(), on = new Date(from).getDate(), day = on === lastOfMonth(from) ? Math.max(on, repeatDay || 0) : on, next = nextDate(from, repeat, after, day);
  return next && { due: next, repeatDay: (repeat === 'monthly' || repeat === 'yearly') && new Date(next).getDate() < day ? day : null };
}
const dueText = (t) => {
  const d = dayDiff(t);
  if (d === 0) return 'Today';
  if (d === 1) return 'Tomorrow';
  if (d === -1) return 'Yesterday';
  return Math.abs(d) > 300 ? fmtDayYear(t) : fmtDate(t);
};
/** The same in the middle of a sentence. */
const dueInline = (t) => (Math.abs(dayDiff(t)) < 2 ? dueText(t).toLowerCase() : dueText(t));
const nextWeek = () => addDays(startOfWeek(Date.now(), 1), 7);
const duePresets = () => [
  { label: 'Today', at: startOfDay(), icon: 'sun' },
  { label: 'Tomorrow', at: addDays(startOfDay(), 1), icon: 'sunrise' },
  { label: 'Next week', at: nextWeek(), icon: 'calendar-days' },
];

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
// The words that lead up to a date go with it: "for Monday", "by the end of Friday", "until next week", "this Friday".
const DUE_WORDS = new RegExp(`^(.*?\\S)(\\s+(?:(?:by (?:the )?end of|by|on|due|for|before|until|till)\\s+)*(?:(?:this|next)\\s+(?=(?:${WEEKDAYS.join('|')})$))?(today|tonight|tomorrow|next week|${WEEKDAYS.join('|')}))$`, 'i');
const NAMED_DAY = /\b(?:black friday|good friday|cyber monday|easter (?:sunday|monday)|palm sunday|ash wednesday|shrove tuesday)$/i; // a name, not a date
/** Read dates and "!" at the end of typed text. Words in `skip` stay part of the title. */
export function understand(text, skip = []) {
  let title = text.trim(), tail = '', due = null, word = null, important = false, bang = false, m;
  for (;;) {
    if (!bang && (m = /^(.*[^\s!])(\s*!+)$/.exec(title))) {
      bang = true; title = m[1];
      if (skip.includes('!')) tail = m[2] + tail; else important = true;
    } else if (due == null && !NAMED_DAY.test(title) && (m = DUE_WORDS.exec(title))) {
      const w = m[3].toLowerCase();
      title = m[1];
      if (skip.includes(w)) { tail = m[2] + tail; continue; }
      const now = startOfDay(), gap = (WEEKDAYS.indexOf(w) - new Date(now).getDay() + 7) % 7 || 7;
      word = w;
      due = w === 'today' || w === 'tonight' ? now : w === 'tomorrow' ? addDays(now, 1) : w === 'next week' ? nextWeek() : addDays(now, gap);
    } else break;
  }
  return { title: title + tail, due, word, important };
}

// --- questions about the data -------------------------------------------------------------------
const homeList = () => byId('taskLists', 'l-tasks') || state.taskLists[0];
const listOf = (task) => byId('taskLists', task.list) || homeList();
const isOverdue = (k) => !k.done && k.due != null && dayDiff(k.due) < 0;
const flaggedMail = () => state.messages.filter((m) => m.flagged && !['trash', 'junk', 'outbox'].includes(m.folder)).sort((a, b) => b.date - a.date);
const asked = new Set();
/** Only the newest mail is loaded. This brings the messages that these tasks were made from. */
function useMailOf(tasks) {
  const ids = backend ? [...new Set(tasks.map((k) => k?.messageId))].filter((id) => id && !asked.has(id) && !byId('messages', id)) : [];
  useEffect(() => {
    if (!ids.length) return;
    ids.forEach((id) => asked.add(id));
    backend.call('messages', { ids }).then((r) => keep(r.messages), () => ids.forEach((id) => asked.delete(id)));
  }, [ids.join()]);
}
const BELONGS = {
  myday: (k) => k.myDay && (!k.done || dayDiff(k.doneAt || 0) === 0),
  important: (k) => k.important,
  planned: (k) => k.due != null,
  all: () => true,
};
const inList = (k, id) => (BELONGS[id] ? BELONGS[id](k) : k.list === id);
const openCount = (id) => (id === 'flagged' ? flaggedMail().length : state.tasks.filter((k) => !k.done && inList(k, id)).length);
/** Place of a task in "My order". Tasks never moved keep the order they came in. */
const orders = () => new Map(state.tasks.map((k, i) => [k.id, k.order ?? i]));
function sorter(sort, dir) {
  const ord = orders(), age = new Map(state.tasks.map((k, i) => [k.id, k.createdAt ?? i]));
  const by = {
    manual: () => 0,
    due: (a, b) => (a.due ?? Infinity) - (b.due ?? Infinity) || 0,
    important: (a, b) => !!b.important - !!a.important,
    title: (a, b) => a.title.localeCompare(b.title),
    created: (a, b) => age.get(b.id) - age.get(a.id),
  }[sort];
  return (a, b) => (by(a, b) || ord.get(a.id) - ord.get(b.id)) * dir;
}

// --- changes ------------------------------------------------------------------------------------
const newTask = (patch) => ({ id: uid('k'), list: homeList().id, title: '', notes: '', due: null, repeat: null, done: false, doneAt: null, important: false, myDay: false, steps: [], messageId: null, createdAt: Date.now(), order: Math.min(0, ...orders().values()) - 1, ...patch });
/** A date or repeat chosen by hand starts the series afresh, so the day of the month kept for it goes. */
const afresh = (k, patch) => (k?.repeatDay != null && ('due' in patch || 'repeat' in patch) ? { ...patch, repeatDay: null } : patch);
const patchTask = (label, id, patch, opts = { quiet: true }) => transact(label, (t) => t.set('tasks', id, afresh(byId('tasks', id), patch)), opts);
function setDone(k, done) {
  if (!done) return patchTask('Task reopened', k.id, { done: false, doneAt: null });
  const next = k.repeat && nextRepeat(k);
  transact(next ? `Completed. Next one ${dueInline(next.due)}` : 'Task completed', (t) => {
    // The repeat moves on to the next task, so ticking this one again cannot create a second copy.
    t.set('tasks', k.id, { done: true, doneAt: Date.now(), ...(next && { repeat: null }) });
    if (next) t.add('tasks', { ...k, id: uid('k'), ...next, done: false, doneAt: null, myDay: false, createdAt: Date.now(), order: orders().get(k.id), steps: (k.steps || []).map((s) => ({ ...s, id: uid('s'), done: false })) });
  });
}
function deleteTask(id) {
  transact('Task deleted', (t) => t.remove('tasks', id));
  if (ui.taskId === id) setUI({ taskId: null });
}
const moveToList = (id, list) => { if (byId('tasks', id).list !== list) transact(`Moved to ${byId('taskLists', list).name}`, (t) => t.set('tasks', id, { list })); };
/** Put a task before or after another. `shown` is the order on screen, which becomes "My order". */
function reorder(shown, id, target, after, patch) {
  if (id === target) return;
  const ord = orders(), ids = shown.filter((x) => x !== id);
  ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, id);
  const slots = ids.map((x) => ord.get(x)).sort((a, b) => a - b);
  for (let i = 1; i < slots.length; i++) if (slots[i] <= slots[i - 1]) slots[i] = slots[i - 1] + 0.001;
  const next = new Map([...ord, ...ids.map((x, i) => [x, slots[i]])]);
  transact('Task moved', (t) => state.tasks.forEach((k) => { if (k.order !== next.get(k.id) || (k.id === id && patch)) t.set('tasks', k.id, { order: next.get(k.id), ...(k.id === id && patch && afresh(k, patch)) }); }), { quiet: true });
  setUI({ taskSort: 'manual', taskSortDir: 1 });
}
const openList = (id) => setUI({ taskList: id, taskId: null, drawer: false });

async function addList() {
  const name = await promptDialog({ title: 'New list', label: 'Name', ok: 'Create list' });
  if (!name) return;
  const used = state.taskLists.map((l) => l.color), color = (COLOURS.find(([, c]) => !used.includes(c)) || COLOURS[state.taskLists.length % COLOURS.length])[1];
  const id = uid('l');
  transact(`List "${name}" created`, (t) => t.add('taskLists', { id, name, color }));
  openList(id);
}
async function renameList(l) {
  const name = await promptDialog({ title: 'Rename list', label: 'Name', value: l.name });
  if (name && name !== l.name) transact('List renamed', (t) => t.set('taskLists', l.id, { name }));
}
async function deleteList(l) {
  const inside = state.tasks.filter((k) => k.list === l.id);
  if (inside.length && !(await confirmDialog({ title: `Delete "${l.name}"?`, text: inside.length === 1 ? 'The task in it will be deleted too.' : `The ${inside.length} tasks in it will be deleted too.`, ok: 'Delete list', danger: true }))) return;
  const here = ui.taskList === l.id;
  transact('List deleted', (t) => { inside.forEach((k) => t.remove('tasks', k.id)); t.remove('taskLists', l.id); });
  if (here) openList(homeList().id);
  else if (!byId('tasks', ui.taskId)) setUI({ taskId: null });
}
function listMenu(e, l) {
  const done = state.tasks.filter((k) => k.list === l.id && k.done);
  openMenu(e, [
    { label: 'Rename', icon: 'pencil', onClick: () => renameList(l) },
    { label: 'Colour', icon: 'palette', items: COLOURS.map(([label, color]) => ({ label, dot: color, checked: l.color === color, onClick: () => transact('List colour changed', (t) => t.set('taskLists', l.id, { color }), { quiet: true }) })) },
    { label: 'Delete completed tasks', icon: 'check-check', disabled: !done.length, onClick: () => transact(done.length === 1 ? 'Completed task deleted' : `${done.length} completed tasks deleted`, (t) => done.forEach((k) => t.remove('tasks', k.id))) },
    l.id !== homeList().id && '-',
    l.id !== homeList().id && { label: 'Delete list', icon: 'trash-2', danger: true, onClick: () => deleteList(l) },
  ], { label: `Options for ${l.name}` });
}

const showTask = (task) => { if (location.hash !== '#todo') location.hash = 'todo'; setUI({ view: 'todo', drawer: false, taskList: task.list, taskId: task.id }); };
/** Make a task from a message: due today, linked back to the mail. */
export function taskFromMessage(message) {
  const old = state.tasks.find((k) => k.messageId === message.id && !k.done);
  if (old) return void toast(`Already in ${listOf(old).name}`, { action: 'Open', onAction: () => showTask(old), icon: 'circle-check' });
  const task = newTask({ title: message.subject?.trim() || `Reply to ${message.from.name || message.from.email}`, due: startOfDay(), messageId: message.id });
  transact('Task added', (t) => t.add('tasks', task), { quiet: true });
  const after = { ...state };
  toast('Task added, due today', {
    icon: 'circle-check', more: { label: 'Open', onClick: () => showTask(task) }, action: 'Undo', ms: 8000,
    // Take the last change back only when nothing else has happened since; otherwise remove just this task.
    onAction: () => { if (Object.keys(after).every((k) => after[k] === state[k])) undo(); else transact(null, (t) => t.remove('tasks', task.id)); },
  });
}

// --- small parts --------------------------------------------------------------------------------
const Tick = ({ on, label, onClick, flag }) => html`<button type="button" role="checkbox" class=${cx('tick', on && 'on', flag && 'flag')} aria-checked=${String(!!on)} aria-label=${label} title=${label} onClick=${onClick}><i><${Icon} n=${flag ? 'flag' : 'check'} size=${flag ? 16 : 14} fill=${flag} /></i></button>`;

/** Text that is edited in place: grows with its content, saves on Enter or when it loses focus. */
function EditText({ value, onSave, label, cls, placeholder, multiline, allowEmpty }) {
  const [text, setText] = useState(value), ref = useRef(), live = useRef({});
  live.current = { text, value, onSave };
  const save = () => {
    const { text, value, onSave } = live.current, v = multiline ? text.trimEnd() : text.replace(/\s+/g, ' ').trim();
    if (v === value) return;
    if (!v && !allowEmpty) return setText(value);
    onSave(v);
  };
  useEffect(() => setText(value), [value]);
  useEffect(() => () => save(), []);
  useLayoutEffect(() => { const el = ref.current; el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; }, [text]);
  return html`<textarea ref=${ref} rows=${multiline ? 3 : 1} class=${cx('edit', cls)} aria-label=${label} placeholder=${placeholder} value=${text}
    onInput=${(e) => setText(e.target.value)} onBlur=${save} onKeyDown=${(e) => { if (e.key === 'Enter' && !multiline) { e.preventDefault(); e.target.blur(); } }}></textarea>`;
}

function DuePicker({ value, onPick, close }) {
  const [day, setDay] = useState(toDateInput(value ?? Date.now()));
  const pick = (t) => { close(); onPick(t); };
  const valid = /^[12]\d{3}-\d\d-\d\d$/.test(day);
  return html`<div class="todo-due">
    ${duePresets().map((p) => html`<button type="button" class="mi" key=${p.label} onClick=${() => pick(p.at)}><${Icon} n=${p.icon} size=${16} /><span>${p.label}</span><small>${fmtWeekday(p.at)}</small></button>`)}
    ${value != null && html`<button type="button" class="mi" onClick=${() => pick(null)}><${Icon} n="x" size=${16} /><span>No due date</span></button>`}
    <form onSubmit=${(e) => { e.preventDefault(); if (valid) pick(fromInputs(day)); }}><input type="date" aria-label="Another date" value=${day} onInput=${(e) => setDay(e.target.value)} /><${Btn} type="submit" disabled=${!valid}>Set date<//></form>
  </div>`;
}
const pickDue = (e, value, onPick) => openPopover(e, (close) => html`<${DuePicker} value=${value} onPick=${onPick} close=${close} />`, { label: 'Due date', width: 264 });
const listItems = (current, onPick) => state.taskLists.map((l) => ({ id: l.id, label: l.name, dot: l.color, checked: l.id === current, onClick: () => onPick(l.id) }));

// --- quick add ----------------------------------------------------------------------------------
function AddTask({ view }) {
  const phone = useMedia(PHONE), ref = useRef();
  const own = byId('taskLists', view);
  const start = { skip: [], due: view === 'planned' ? startOfDay() : undefined, important: view === 'important' ? true : undefined, list: own?.id || homeList().id };
  const [text, setText] = useState(''), [set, patch] = useState(start);
  const change = (p) => patch((s) => ({ ...s, ...p }));
  useEffect(() => patch(start), [view, state.taskLists.length]);
  const got = understand(text, set.skip);
  // A date or star chosen by hand wins over the words typed; otherwise the words win over the list's own default.
  const due = set.byHand ? set.due : got.due ?? set.due, important = set.star ?? (got.important || set.important);
  const title = got.title, list = byId('taskLists', set.list) || homeList();
  const clear = () => { setText(''); patch(start); };
  const add = () => {
    if (!title) return ref.current.focus();
    const task = newTask({ title, due: due ?? null, important: !!important, list: list.id, myDay: view === 'myday' });
    const seen = inList(task, view);
    transact(seen ? 'Task added' : `Added to ${list.name}`, (t) => t.add('tasks', task), { quiet: seen });
    clear();
    ref.current.focus();
  };
  const dropDue = () => change({ due: null, byHand: false, skip: got.word ? [...set.skip, got.word] : set.skip });
  const dropStar = () => change({ important: false, star: undefined, skip: got.important ? [...set.skip, '!'] : set.skip });
  const chip = (icon, label, off, what) => html`<span class=${'got'}><${Icon} n=${icon} size=${16} fill=${icon === 'star'} />${label}<button type="button" aria-label=${`Remove ${what}`} title=${`Remove ${what}`} onClick=${() => { off(); ref.current.focus(); }}><${Icon} n="x" size=${14} /></button></span>`;
  return html`<form class=${cx('addtask', text && 'busy')} onSubmit=${(e) => { e.preventDefault(); add(); }} onKeyDown=${(e) => { if (e.key === 'Escape' && text) { e.stopPropagation(); clear(); } }}>
    <div class="type"><${Icon} n="plus" size=${20} /><input ref=${ref} type="text" class="quick" aria-label="Add a task" autocomplete="off" enterkeyhint="done" placeholder=${phone ? 'Add a task' : 'Add a task, such as "Call the sawmill tomorrow !"'} value=${text} onInput=${(e) => { const v = e.target.value; setText(v); if (!v.trim()) change({ skip: [] }); }} />${text.trim() && html`<${Btn} kind="solid" small type="submit" disabled=${!title}>Add<//>`}</div>
    ${text.trim() && html`<div class="read">
      <span class="chips" aria-live="polite">
        ${due != null && chip('calendar', dueText(due), dropDue, 'due date')}
        ${important && chip('star', 'Important', dropStar, 'importance')}
      </span>
      ${due == null && html`<${Btn} kind="quiet" small icon="calendar" onClick=${(e) => pickDue(e, null, (t) => { if (t != null) change({ due: t, byHand: true }); })}>Due date<//>`}
      ${!important && html`<${Btn} kind="quiet" small icon="star" onClick=${() => { change({ star: true }); ref.current.focus(); }}>Important<//>`}
      <button type="button" class="btn quiet small" aria-label=${`List: ${list.name}`} onClick=${(e) => openMenu(e, listItems(list.id, (id) => { change({ list: id }); }), { label: 'List' })}><i class="dot" style=${{ '--c': list.color }}></i><span class="clip">${list.name}</span></button>
    </div>`}
  </form>`;
}

// --- rows ---------------------------------------------------------------------------------------
let dragging = null; // id of the task being dragged
function rowKeys(e, onDelete, onShift) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') { if (e.key === 'Delete' && onDelete) { e.preventDefault(); onDelete(); } return; }
  e.preventDefault();
  if (e.altKey) return onShift?.(e.key === 'ArrowDown');
  const all = [...e.currentTarget.closest('.tasks').querySelectorAll('.trow .main')];
  all[all.indexOf(e.currentTarget) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
}

function TaskRow({ k, view, shown, canOrder, showList, suggestion, mouse }) {
  const [over, setOver] = useState(null), list = listOf(k), steps = k.steps || [], doneSteps = steps.filter((s) => s.done).length;
  const at = shown.indexOf(k.id), late = isOverdue(k), mail = k.messageId && byId('messages', k.messageId);
  const place = (target, after) => reorder(shown, k.id, target, after);
  const shift = (down) => { const target = shown[at + (down ? 1 : -1)]; if (canOrder && target) { place(target, down); requestAnimationFrame(() => document.querySelector(`.todo [data-task="${k.id}"] .main`)?.focus()); } };
  const complete = (e) => {
    const rows = [...document.querySelectorAll('.todo .tasks .trow')], next = rows[rows.indexOf(e.currentTarget.closest('.trow')) + 1]?.dataset.task;
    setDone(k, !k.done);
    // Keep the keyboard in the list when the ticked row moves away.
    requestAnimationFrame(() => { if (document.activeElement === document.body) document.querySelector(`.todo [data-task="${next}"] .tick`)?.focus(); });
  };
  const menu = (e) => {
    e.preventDefault();
    const due = (t) => patchTask(t == null ? 'Due date removed' : 'Due date set', k.id, { due: t, ...(t == null && { repeat: null }) }), p = { x: e.clientX, y: e.clientY };
    openMenu(p, [
      { label: 'Open', icon: 'panel-right', onClick: () => setUI({ taskId: k.id }) },
      { label: k.myDay ? 'Remove from My day' : 'Add to My day', icon: 'sun', onClick: () => patchTask(k.myDay ? 'Removed from My day' : 'Added to My day', k.id, { myDay: !k.myDay }) },
      { label: k.important ? 'Not important' : 'Mark as important', icon: 'star', onClick: () => patchTask('Importance changed', k.id, { important: !k.important }) },
      '-',
      ...duePresets().slice(0, 2).map((d) => ({ label: `Due ${d.label.toLowerCase()}`, icon: d.icon, checked: k.due === d.at || undefined, onClick: () => due(d.at) })),
      { label: 'Pick a date', icon: 'calendar', onClick: () => pickDue(p, k.due, due) },
      k.due != null && { label: 'No due date', icon: 'x', onClick: () => due(null) },
      '-',
      { label: 'Move to list', icon: 'list', items: listItems(k.list, (id) => moveToList(k.id, id)) },
      canOrder && at > 0 && { label: 'Move up', icon: 'arrow-up', kbd: 'Alt ↑', onClick: () => shift(false) },
      canOrder && at < shown.length - 1 && { label: 'Move down', icon: 'arrow-down', kbd: 'Alt ↓', onClick: () => shift(true) },
      (mail || (backend && k.messageId)) && { label: 'Open the message', icon: 'mail', onClick: () => revealMessage(k.messageId) },
      '-',
      { label: 'Delete task', icon: 'trash-2', danger: true, onClick: () => deleteTask(k.id) },
    ], { label: k.title });
  };
  const sideOf = (e) => { const r = e.currentTarget.getBoundingClientRect(); return e.clientY > r.top + r.height / 2 ? 'after' : 'before'; };
  const drop = canOrder && {
    onDragOver: (e) => { if (!dragging) return; e.preventDefault(); const s = sideOf(e); if (s !== over) setOver(s); },
    onDragLeave: () => setOver(null),
    onDrop: (e) => { if (!dragging) return; e.preventDefault(); const s = sideOf(e), moved = byId('tasks', dragging); setOver(null); reorder(shown, dragging, k.id, s === 'after', view === 'all' && showList === false && moved.list !== k.list ? { list: k.list } : undefined); },
  };
  return html`<li class=${cx('trow', k.done && 'done', ui.taskId === k.id && 'on', over)} data-task=${k.id} draggable=${mouse && !k.done ? 'true' : undefined} onContextMenu=${menu}
    onDragStart=${(e) => { dragging = k.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', k.title); }} onDragEnd=${() => { dragging = null; setOver(null); }} ...${drop}>
    <${Tick} on=${k.done} label=${k.done ? `Reopen ${k.title}` : `Complete ${k.title}`} onClick=${complete} />
    <button type="button" class="main" aria-current=${ui.taskId === k.id ? 'true' : undefined} onClick=${() => setUI({ taskId: k.id })} onKeyDown=${(e) => rowKeys(e, () => deleteTask(k.id), shift)}>
      <span class="t">${k.title}</span>
      <span class="meta">
        ${showList !== false && html`<span class="in"><i class="dot" style=${{ '--c': list.color }}></i>${list.name}</span>`}
        ${k.myDay && view !== 'myday' && html`<span><${Icon} n="sun" size=${14} />My day</span>`}
        ${steps.length > 0 && html`<span class="num"><${Icon} n="list-checks" size=${14} />${doneSteps} of ${steps.length}</span>`}
        ${k.due != null && html`<span class=${cx(late ? 'late' : !k.done && dayDiff(k.due) === 0 && 'now')}><${Icon} n="calendar" size=${14} />${late ? `Overdue, ${dueInline(k.due)}` : dueText(k.due)}</span>`}
        ${k.repeat && html`<span title=${REPEATS.find(([v]) => v === k.repeat)?.[1]}><${Icon} n="repeat" size=${14} /><span class="sr">Repeats</span></span>`}
        ${k.notes?.trim() && html`<span class="has" title="Has notes"><${Icon} n="file-text" size=${14} /><span class="sr">Has notes</span></span>`}
        ${mail && html`<span class="who" title=${`From ${mail.from.name || mail.from.email}`}><${Icon} n="mail" size=${14} /><span class="clip">${mail.from.name || mail.from.email}</span></span>`}
      </span>
    </button>
    ${suggestion
      ? html`<${Btn} kind="quiet" small icon="plus" onClick=${() => patchTask('Added to My day', k.id, { myDay: true })}>My day<//>`
      : html`<${IconBtn} n="star" label=${k.important ? 'Remove importance' : 'Mark as important'} on=${!!k.important} fill=${!!k.important} cls="star" onClick=${() => patchTask('Importance changed', k.id, { important: !k.important })} />`}
  </li>`;
}

function MailRow({ m }) {
  return html`<li class="trow mailrow">
    <${Tick} flag label=${`Remove the flag from ${m.subject || 'this message'}`} onClick=${() => transact('Flag removed', (t) => t.set('messages', m.id, { flagged: false }))} />
    <button type="button" class="main" onClick=${() => revealMessage(m.id)} onKeyDown=${(e) => rowKeys(e)}>
      <span class="t">${m.subject || '(no subject)'}</span>
      <span class="meta"><span>${m.from.name || m.from.email}</span><span class="num">${fmtStamp(m.date)}</span></span>
    </button>
    <${IconBtn} n="list-todo" label="Add as a task" onClick=${() => taskFromMessage(m)} />
  </li>`;
}

// --- detail -------------------------------------------------------------------------------------
function Option({ icon, label, on, onClick, onClear, clear, late, fill }) {
  return html`<div class=${cx('opt', on && 'on', late && 'late')}><button type="button" onClick=${onClick}><${Icon} n=${icon} size=${18} fill=${fill} /><span>${label}</span></button>${on && onClear && html`<${IconBtn} n="x" size=${16} label=${clear} onClick=${onClear} />`}</div>`;
}
function Detail({ id, close, sheet }) {
  useApp();
  const k = byId('tasks', id), [step, setStep] = useState('');
  useEffect(() => { if (!k) close(); }, [!k]);
  useMailOf([k]);
  if (!k) return null;
  const steps = k.steps || [], done = steps.filter((s) => s.done).length, list = listOf(k), mail = k.messageId && byId('messages', k.messageId), late = isOverdue(k);
  const set = (label, patch) => patchTask(label, id, patch);
  const setSteps = (label, f) => set(label, { steps: f(byId('tasks', id)?.steps || []) });
  const addStep = (e) => { e.preventDefault(); const title = step.trim(); if (title) { setSteps('Step added', (all) => [...all, { id: uid('s'), title, done: false }]); setStep(''); } };
  const due = (t) => set(t == null ? 'Due date removed' : 'Due date set', { due: t, ...(t == null && { repeat: null }) });
  const repeat = (v) => set(v ? 'Repeat set' : 'Repeat removed', { repeat: v, ...(v && k.due == null && { due: startOfDay() }) });
  const stamp = k.done && k.doneAt ? `Completed ${dueInline(k.doneAt)}` : k.createdAt ? `Added ${dueInline(k.createdAt)}` : '';
  return html`<div class="todo-detail" onKeyDown=${(e) => { if (e.key === 'Escape' && !sheet) { e.stopPropagation(); close(); } }}>
    <${DialogHead} title="Task" onClose=${() => close()} />
    <div class="scroll-y in">
      <div class=${cx('name', k.done && 'done')}>
        <${Tick} on=${k.done} label=${k.done ? 'Reopen task' : 'Complete task'} onClick=${() => setDone(k, !k.done)} />
        <${EditText} cls="big" label="Task title" value=${k.title} onSave=${(title) => set('Task renamed', { title })} />
        <${IconBtn} n="star" label=${k.important ? 'Remove importance' : 'Mark as important'} on=${!!k.important} fill=${!!k.important} cls="star" onClick=${() => set('Importance changed', { important: !k.important })} />
      </div>
      <div class="steps">
        ${steps.length > 0 && html`<div class="prog"><span class="num">${done} of ${steps.length} ${steps.length === 1 ? 'step' : 'steps'} done</span><progress max=${steps.length} value=${done} aria-label="Steps done"></progress></div>
        <ul>${steps.map((s) => html`<li key=${s.id || s.title} class=${s.done ? 'done' : ''}>
          <${Tick} on=${s.done} label=${s.done ? `Reopen ${s.title}` : `Complete ${s.title}`} onClick=${() => setSteps(s.done ? 'Step reopened' : 'Step done', (all) => all.map((x) => (x === s ? { ...x, done: !x.done } : x)))} />
          <${EditText} label="Step" value=${s.title} onSave=${(title) => setSteps('Step renamed', (all) => all.map((x) => ((s.id ? x.id === s.id : x.title === s.title) ? { ...x, title } : x)))} />
          <${IconBtn} n="x" size=${16} label=${`Delete step ${s.title}`} onClick=${() => setSteps('Step deleted', (all) => all.filter((x) => x !== s))} />
        </li>`)}</ul>`}
        <form class="addstep" onSubmit=${addStep}><${Icon} n="plus" size=${18} /><input type="text" class="quick" aria-label="Add a step" placeholder=${steps.length ? 'Next step' : 'Add a step'} value=${step} onInput=${(e) => setStep(e.target.value)} onBlur=${addStep} /></form>
      </div>
      <div class="opts">
        <${Option} icon="sun" on=${k.myDay} label=${k.myDay ? 'In My day' : 'Add to My day'} onClick=${() => set(k.myDay ? 'Removed from My day' : 'Added to My day', { myDay: !k.myDay })} clear="Remove from My day" onClear=${() => set('Removed from My day', { myDay: false })} />
        <${Option} icon="calendar" on=${k.due != null} late=${late} label=${k.due == null ? 'Add a due date' : `Due ${dueInline(k.due)}`} onClick=${(e) => pickDue(e, k.due, due)} clear="Remove due date" onClear=${() => due(null)} />
        <${Option} icon="repeat" on=${!!k.repeat} label=${REPEATS.find(([v]) => v === k.repeat)?.[1] || 'Repeat'} onClick=${(e) => openMenu(e, REPEATS.map(([v, label]) => ({ label, checked: k.repeat === v, onClick: () => repeat(v) })), { label: 'Repeat' })} clear="Stop repeating" onClear=${() => repeat(null)} />
        <div class="opt"><button type="button" aria-label=${`List: ${list.name}`} onClick=${(e) => openMenu(e, listItems(k.list, (l) => moveToList(id, l)), { label: 'Move to list' })}><i class="dot" style=${{ '--c': list.color }}></i><span>${list.name}</span><${Icon} n="chevron-down" size=${16} /></button></div>
      </div>
      ${mail && html`<button type="button" class="linked" onClick=${() => { if (sheet) close(); revealMessage(k.messageId); }}><${Icon} n="mail" size=${18} /><span><b class="clip">${mail.subject || '(no subject)'}</b><small class="clip">From ${mail.from.name || mail.from.email}, ${fmtStamp(mail.date)}</small></span><${Icon} n="chevron-right" size=${16} /></button>`}
      <${EditText} multiline allowEmpty cls="notes" label="Notes" placeholder="Add notes" value=${k.notes || ''} onSave=${(notes) => set('Notes changed', { notes })} />
    </div>
    <footer><small>${stamp}</small><${Btn} kind="quiet" icon="trash-2" cls="del" onClick=${() => { close(); deleteTask(id); }}>Delete<//></footer>
  </div>`;
}

// --- the page -----------------------------------------------------------------------------------
function SideItem({ id, name, icon, color, menu, onDropTask }) {
  const [over, setOver] = useState(false), on = ui.taskList === id, count = openCount(id);
  const drop = onDropTask && {
    onDragOver: (e) => { if (dragging) { e.preventDefault(); if (!over) setOver(true); } },
    onDragLeave: () => setOver(false),
    onDrop: (e) => { e.preventDefault(); setOver(false); if (dragging) onDropTask(dragging); dragging = null; },
  };
  return html`<div class=${cx('item', on && 'on', over && 'over', menu && 'has-menu')} ...${drop} onContextMenu=${menu && ((e) => { e.preventDefault(); menu(e); })}>
    <button type="button" class="go" aria-current=${on ? 'page' : undefined} onClick=${() => openList(id)}>${icon ? html`<${Icon} n=${icon} size=${18} />` : html`<span class="sw"><i class="dot" style=${{ '--c': color }}></i></span>`}<span class="clip">${name}</span>${count > 0 && html`<span class="n num" aria-label=${`${count} open`}>${count}</span>`}</button>
    ${menu && html`<${IconBtn} n="ellipsis" size=${16} label=${`Options for ${name}`} onClick=${menu} />`}
  </div>`;
}

const byDay = (tasks) => {
  const groups = [['Overdue', (d) => d < 0], ['Today', (d) => d === 0], ['Tomorrow', (d) => d === 1], ['Next 7 days', (d) => d > 1 && d <= 7], ['Later', (d) => d > 7]];
  return groups.map(([name, f]) => ({ name, late: name === 'Overdue', tasks: tasks.filter((k) => f(dayDiff(k.due))) })).filter((g) => g.tasks.length);
};

export function TodoView() {
  const { state, ui } = useApp();
  const wide = !useMedia(DRAWER), mouse = useMedia('(any-pointer: fine)'), [showDone, setShowDone] = useState(false), [showMore, setShowMore] = useState(true);
  const own = byId('taskLists', ui.taskList), smart = SMART.find((s) => s.id === ui.taskList) || (own ? null : SMART[0]);
  const view = own ? own.id : smart.id, name = own ? own.name : smart.name;
  const sort = ui.taskSort || 'manual', dir = ui.taskSortDir || 1;
  const task = ui.taskId && byId('tasks', ui.taskId);

  // Wide windows show the task in a pane; narrower ones in a sheet over the list.
  useEffect(() => {
    if (wide || !task) return;
    const id = ui.taskId;
    let mine = true;
    const close = openDialog((c) => html`<${Detail} key=${id} id=${id} close=${c} sheet />`, { label: 'Task', width: 480, cls: 'todo-sheet', onClose: () => { if (mine) { mine = false; if (ui.taskId === id) setUI({ taskId: null }); } } });
    return () => { mine = false; close(); };
  }, [wide, task ? ui.taskId : null]);

  const flagged = view === 'flagged', mails = flagged ? flaggedMail() : [];
  const all = flagged ? [] : state.tasks.filter((k) => inList(k, view));
  const open = all.filter((k) => !k.done).sort(sorter(sort, dir)), done = all.filter((k) => k.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  const more = view === 'myday' ? state.tasks.filter((k) => !k.done && !k.myDay && k.due != null && dayDiff(k.due) <= 0).sort((a, b) => a.due - b.due) : [];
  const byList = view === 'all' && sort === 'manual';
  const groups = view === 'planned' ? byDay([...open].sort((a, b) => (sort === 'manual' ? a.due - b.due : 0)))
    : byList ? state.taskLists.map((l) => ({ name: l.name, color: l.color, tasks: open.filter((k) => listOf(k).id === l.id) })).filter((g) => g.tasks.length)
    : [{ tasks: open }];
  const shown = groups.flatMap((g) => g.tasks.map((k) => k.id));
  const canOrder = view !== 'planned', showList = own || byList ? false : undefined;
  const row = (k, extra) => html`<${TaskRow} key=${k.id} k=${k} view=${view} shown=${shown} mouse=${mouse} canOrder=${canOrder && !k.done} showList=${showList} ...${extra} />`;
  const newTaskHere = () => { if (flagged) openList(homeList().id); setUI({ drawer: false }); setTimeout(() => document.querySelector('.todo .addtask .quick')?.focus(), 30); };
  const sortMenu = (e) => openMenu(e, [
    ...SORTS.map(([v, label]) => ({ label: view === 'planned' && v === 'manual' ? 'Date' : label, checked: sort === v, onClick: () => setUI({ taskSort: v, taskSortDir: 1 }) })).filter((x) => !(view === 'planned' && x.label === 'Due date')),
    '-', { label: 'Reverse order', icon: 'arrow-up-down', checked: dir < 0, onClick: () => setUI({ taskSortDir: -dir }) },
  ], { label: 'Sort', alignEnd: true });
  const sortName = SORTS.find(([v]) => v === sort)[1];
  useMailOf([...open, ...more]);

  return html`<div class="todo">
    <${Side} label="Task lists" cls="todo-side">
      <div class="top"><${Btn} kind="solid" icon="plus" onClick=${newTaskHere}>New task<//></div>
      <nav class="scroll-y" aria-label="Task lists">
        ${SMART.map((s) => html`<${SideItem} key=${s.id} ...${s} onDropTask=${{ myday: (id) => patchTask('Added to My day', id, { myDay: true }, {}), important: (id) => patchTask('Marked as important', id, { important: true }, {}), planned: (id) => patchTask('Due today', id, { due: startOfDay() }, {}) }[s.id]} />`)}
        <div class="h"><span>Lists</span><${IconBtn} n="plus" size=${16} label="New list" onClick=${addList} /></div>
        ${state.taskLists.map((l) => html`<${SideItem} key=${l.id} id=${l.id} name=${l.name} color=${l.color} menu=${(e) => listMenu(e, l)} onDropTask=${(id) => moveToList(id, l.id)} />`)}
        ${backend && html`<p class="nil">Tasks and lists stay on this device.</p>`}
      </nav>
    <//>
    <section class="board panel" aria-label=${name}>
      <header>
        <div class="ttl"><h1>${own && html`<i class="dot" style=${{ '--c': own.color }}></i>`}<span class="clip">${name}</span></h1>
          <small>${view === 'myday' ? fmtDateLong(Date.now()) : flagged ? `${mails.length} ${mails.length === 1 ? 'message' : 'messages'}` : `${open.length} open`}</small></div>
        ${!flagged && html`<${Btn} kind="quiet" icon="arrow-up-down" cls="sort" aria-label=${`Sort: ${sortName}`} onClick=${sortMenu}>${sort === 'manual' ? 'Sort' : sortName}<//>`}
        ${own && html`<${IconBtn} n="ellipsis" label="List options" onClick=${(e) => listMenu(e, own)} />`}
      </header>
      ${!flagged && html`<${AddTask} view=${view} />`}
      <div class="tasks scroll-y">
        ${flagged && (mails.length ? html`<ul>${mails.map((m) => html`<${MailRow} key=${m.id} m=${m} />`)}</ul>` : html`<${Empty} title=${EMPTY.flagged[0]} text=${EMPTY.flagged[1]} />`)}
        ${groups.map((g) => g.tasks.length > 0 && html`<div key=${g.name || 'open'}>${g.name && html`<h2 class=${cx('when', g.late && 'late')}>${g.color && html`<i class="dot" style=${{ '--c': g.color }}></i>`}${g.name}<small class="num">${g.tasks.length}</small></h2>`}<ul>${g.tasks.map((k) => row(k))}</ul></div>`)}
        ${!flagged && !open.length && !more.length && html`<${Empty} title=${(EMPTY[view] || ['No open tasks'])[0]} text=${EMPTY[view]?.[1] || 'Add the first one above.'} />`}
        ${!flagged && !open.length && more.length > 0 && html`<p class="none">Nothing in My day yet. These are due and waiting.</p>`}
        ${more.length > 0 && html`<${Fold} name="Due, not in My day" count=${more.length} open=${showMore} onToggle=${() => setShowMore(!showMore)}>${more.map((k) => row(k, { suggestion: true, canOrder: false }))}<//>`}
        ${done.length > 0 && html`<${Fold} name="Completed" count=${done.length} open=${showDone} onToggle=${() => setShowDone(!showDone)}>${done.map((k) => row(k))}<//>`}
      </div>
    </section>
    ${wide && task && html`<aside class="pane panel" aria-label="Task details"><${Detail} key=${task.id} id=${task.id} close=${() => { setUI({ taskId: null }); document.querySelector(`.todo [data-task="${task.id}"] .main`)?.focus(); }} /></aside>`}
  </div>`;
}
const Fold = ({ name, count, open, onToggle, children }) => html`<div class="group"><button type="button" class="grouphead" aria-expanded=${String(open)} onClick=${onToggle}><${Icon} n=${open ? 'chevron-down' : 'chevron-right'} size=${16} />${name}<small class="num">${count}</small></button>${open && html`<ul>${children}</ul>`}</div>`;

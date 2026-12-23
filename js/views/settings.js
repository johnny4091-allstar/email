// Preferences: one dialog with a section list, plus the rule and template editors.
import { html, useState, useEffect, useLayoutEffect, useRef, Icon, IconBtn, Btn, ProviderMark, Switch, Segmented, Select, Field, DialogHead, openDialog, openMenu, openPopover, promptDialog, toast, useMedia, PHONE, cx } from '../lib/ui.js';
import { state, ui, setUI, setSettings, transact, uid, byId, accountOf, useApp } from '../store.js';
import { backend, platform, shell } from '../backend.js';
import { ask } from '../live.js';
import { addFolder, emptyFolder, goTo, pruneRules, runRule } from '../actions.js';
import { ROLES, customFolders } from '../select.js';
import { FIELDS, OPS, ACTIONS, ruleMatches } from '../rules.js';
import { plain } from '../search.js';
import { cleanHtml, holdRemote } from '../lib/mailbody.js';
import { providerById } from '../data/providers.js';
import { DAY, startOfDay, toDateInput, toTimeInput, fromInputs, fmtWhen, fmtStamp, fmtTime } from '../lib/dates.js';
import { openAddAccount, openServers, openSignInAgain, removeAccount, connection, serverLine, useRequest, Busy, Swatches, Trouble, COLORS, RANGES } from './accounts.js';
import { DAV, signInName } from './connect.js';
import { openShortcuts } from './keys.js';
import { updateWords } from '../updates.js';

const SECTIONS = [
  { id: 'general', name: 'General', icon: 'sliders-horizontal' },
  { id: 'mail', name: 'Mail', icon: 'mail' },
  { id: 'accounts', name: 'Accounts', icon: 'at-sign' },
  { id: 'compose', name: 'Compose', icon: 'square-pen' },
  { id: 'categories', name: 'Categories', icon: 'tags' },
  { id: 'rules', name: 'Rules', icon: 'workflow' },
  { id: 'templates', name: 'Templates', icon: 'file-text' },
  { id: 'junk', name: 'Junk and blocked', icon: 'ban' },
  { id: 'calendar', name: 'Calendar', icon: 'calendar-days' },
  { id: 'keys', name: 'Keyboard', icon: 'keyboard' },
  ...(backend ? [{ id: 'device', name: 'This device', icon: platform === 'android' ? 'smartphone' : 'monitor' }, { id: 'about', name: 'About', icon: 'info' }] : []),
];
// What the search box looks through: section, row id, label, other words people may type.
const INDEX = [
  ['general', 'look', 'Look', 'theme dark mode light colours appearance night'],
  ['general', 'density', 'Message list spacing', 'density compact cosy roomy rows size'],
  ['general', 'preview', 'Lines of preview text', 'snippet message list'],
  ['general', 'notify', 'Notify me about new mail', 'notifications alerts notices'],
  ['general', 'after', 'After moving or deleting', 'archive message delete next return to list auto advance'],
  ['mail', 'inbox', 'Inbox style', 'focused other tabs primary social promotions updates'],
  ['mail', 'conv', 'Group messages into conversations', 'threads threading'],
  ['mail', 'pane', 'Reading pane', 'layout right bottom off split'],
  ['mail', 'images', 'Pictures from the internet', 'remote images external content tracking privacy'],
  ['mail', 'swipe', 'Swipe actions', 'touch phone gestures left right'],
  ['accounts', 'list', 'Mail accounts', 'add remove order provider gmail outlook imap mailbox'],
  ['accounts', 'default', 'Account for new mail', 'default sender from'],
  ['accounts', 'list', 'Signatures', 'signature sign off'],
  ['accounts', 'list', 'Automatic replies', 'out of office vacation away holiday'],
  ['compose', 'undo', 'Undo send', 'delay take back recall unsend'],
  ['compose', 'attach', 'Attachment reminder', 'forgotten missing file'],
  ['compose', 'from', 'Account for new mail', 'default sender from'],
  ['categories', 'cats', 'Categories', 'labels tags colours'],
  ['rules', 'rules', 'Rules for arriving mail', 'filters automatic move sort'],
  ['templates', 'tpl', 'Templates', 'canned responses quick parts snippets'],
  ['junk', 'blocked', 'Blocked senders', 'spam block unblock address'],
  ['junk', 'junkbox', 'Junk folder', 'spam empty'],
  ['calendar', 'week', 'First day of the week', 'week start monday sunday'],
  ['calendar', 'hours', 'Working hours', 'day start end'],
  ['keys', 'keys', 'Keyboard shortcuts', 'outlook gmail hotkeys'],
  ...(!backend ? [] : [
    ['accounts', 'list', 'Password and servers', 'imap smtp sign in again change sync calendar contacts'],
    ...(platform === 'android' ? [['device', 'notices', 'Notifications from Android', 'permission allow alerts'], ['device', 'battery', 'New mail while the app is closed', 'background battery saving late autostart'], ['device', 'links', 'Mail addresses in other apps', 'default mailto links']]
      : [['device', 'tray', 'Keep running when the window is closed', 'notification area tray background close quit'], ['device', 'login', 'Start with Windows', 'autostart sign in boot'], ['device', 'default', 'Default mail app', 'mailto links windows']]),
    ['about', 'version', 'Version', 'number build'], ['about', 'updates', 'New versions', 'update upgrade automatic check install beta test'], ['about', 'stored', 'What is stored where', 'privacy data files password encrypted folder'], ['about', 'privacy', 'Privacy policy', 'data protection rights'], ['about', 'licences', 'Licences', 'open source software'],
  ]),
];

// --- parts ----------------------------------------------------------------------------------------
/** One setting: name and explanation at the left, control at the right. `stack` puts the control below. */
const Row = ({ id, label, hint, children, stack, ...r }) => html`<div class=${cx('set-row', stack && 'stack')} data-row=${id}><div class="lbl">${r.for ? html`<label for=${r.for}>${label}</label>` : html`<span>${label}</span>`}${hint && html`<small>${hint}</small>`}</div>${children}</div>`;
const Group = ({ title, children, action }) => html`<section class="grp">${title && html`<header><h4>${title}</h4>${action}</header>`}${children}</section>`;
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** What the window around the page may do and is set to: shell.shell.get(), asked again when the person comes back from the system's settings. */
function useDevice() {
  const [now, set] = useState(null);
  useEffect(() => {
    const s = shell?.shell;
    if (!s?.get) return;
    let here = true;
    const look = () => s.get().then((x) => { if (here && x) set(x); }, () => {}), off = s.on?.('settings', look);
    look(); addEventListener('focus', look);
    return () => { here = false; off?.(); removeEventListener('focus', look); };
  }, []);
  return [now, async (patch) => { const x = await shell.shell.set(patch); if (x) set(x); }];
}
const quietSet = (label, collection, id, patch) => transact(label, (t) => t.set(collection, id, patch), { quiet: true });

/** Move an item one place up or down. */
function shift(collection, id, by) {
  const list = state[collection], i = list.findIndex((x) => x.id === id), j = i + by;
  if (i < 0 || j < 0 || j >= list.length) return;
  const from = Math.min(i, j), tail = list.slice(from + 2), [a, b] = list.slice(from, from + 2);
  transact('Order changed', (t) => { [a, b, ...tail].forEach((x) => t.remove(collection, x.id)); [b, a, ...tail].forEach((x) => t.add(collection, x)); }, { quiet: true });
}

const safeUrl = (v) => { const s = v.trim(); return /^(https?:|mailto:|tel:)/i.test(s) ? s : /^[^\s/@]+@[^\s/@]+$/.test(s) ? `mailto:${s}` : `https://${s.replace(/^[a-z][a-z0-9+.-]*:\/*/i, '')}`; };
/** Clean HTML for the editors here, which are part of the page: no styles that could cover it, and nothing that is fetched. */
function tidy(source) {
  const t = document.createElement('template');
  t.innerHTML = cleanHtml(source);
  for (const el of t.content.querySelectorAll('[style]')) el.removeAttribute('style');
  holdRemote(t.content);
  t.content.querySelectorAll('source, img:not([src])').forEach((el) => el.remove());
  return t.innerHTML;
}
/** Small formatted-text editor used for signatures, automatic replies and templates. Gives back cleaned HTML, '' when empty. */
function RichText({ value = '', onChange, label, placeholder, tall }) {
  const box = useRef(), last = useRef(null), range = useRef(null);
  const [marks, setMarks] = useState({});
  const [empty, setEmpty] = useState(!plain(value));
  useLayoutEffect(() => {
    if (value === last.current) return;
    box.current.innerHTML = tidy(value) || '<p><br></p>';
    last.current = value; setEmpty(!plain(value));
  }, [value]);
  const keep = () => { const s = getSelection(); if (s.rangeCount && box.current?.contains(s.anchorNode)) range.current = s.getRangeAt(0).cloneRange(); };
  useEffect(() => {
    document.execCommand('defaultParagraphSeparator', false, 'p');
    const f = () => {
      if (!box.current?.contains(getSelection().anchorNode)) return;
      keep();
      const node = getSelection().anchorNode, inLink = (node.nodeType === 1 ? node : node.parentElement)?.closest('a'); // links look underlined, but are not
      setMarks(Object.fromEntries(['bold', 'italic', 'underline', 'insertUnorderedList'].map((c) => [c, document.queryCommandState(c) && !(c === 'underline' && inLink)])));
    };
    document.addEventListener('selectionchange', f);
    return () => document.removeEventListener('selectionchange', f);
  }, []);
  const emit = () => {
    const out = tidy(box.current.innerHTML), none = !plain(out) && !/<img/i.test(out);
    last.current = none ? '' : out; setEmpty(none && !box.current.querySelector('li'));
    onChange(last.current);
  };
  const run = (cmd, arg) => {
    box.current.focus();
    if (range.current) { const s = getSelection(); s.removeAllRanges(); s.addRange(range.current); }
    document.execCommand(cmd, false, arg);
    keep(); emit();
  };
  const addLink = async () => {
    keep();
    const held = range.current, on = held?.startContainer.parentElement?.closest('a');
    const v = await promptDialog({ title: 'Link', label: 'Web or mail address', value: on?.getAttribute('href') || '', placeholder: 'www.company.example', ok: 'Insert link' });
    if (!v) return;
    range.current = held;
    const url = safeUrl(v), esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    if (on) { on.setAttribute('href', url); emit(); }
    else if (!held || held.collapsed) run('insertHTML', `<a href="${esc(url)}">${esc(v)}</a>`);
    else run('createLink', url);
  };
  const paste = (e) => {
    e.preventDefault();
    const rich = e.clipboardData.getData('text/html');
    if (rich) document.execCommand('insertHTML', false, tidy(rich)); else document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  };
  const tool = (n, name, cmd, kbd) => html`<${IconBtn} n=${n} label=${name} kbd=${kbd} size=${16} on=${cmd === 'removeFormat' ? undefined : !!marks[cmd]} onMouseDown=${(e) => e.preventDefault()} onClick=${() => run(cmd)} />`;
  return html`<div class=${cx('set-rich', tall && 'tall')}>
    <div class="tools" role="toolbar" aria-label="Formatting">${tool('bold', 'Bold', 'bold', 'Ctrl B')}${tool('italic', 'Italic', 'italic', 'Ctrl I')}${tool('underline', 'Underline', 'underline', 'Ctrl U')}${tool('list', 'Bulleted list', 'insertUnorderedList')}
      <${IconBtn} n="link" label="Link" size=${16} onMouseDown=${(e) => e.preventDefault()} onClick=${addLink} />${tool('remove-formatting', 'Clear formatting', 'removeFormat')}</div>
    <div class="set-text" ref=${box} contenteditable="true" role="textbox" aria-multiline="true" aria-label=${label} data-empty=${empty ? placeholder || '' : undefined} onInput=${emit} onPaste=${paste} onBlur=${keep}></div>
  </div>`;
}

const colourPop = (e, value, onPick, taken) => openPopover(e, (close) => html`<${Swatches} value=${value} taken=${taken} onChange=${(c) => { onPick(c); close(); }} />`, { label: 'Colour', cls: 'set set-pop' });

/** Text field that saves when you leave it or press Enter, and goes back to the old text when left empty. */
function NameInput({ value, onSave, check, label, id, cls }) {
  const [text, setText] = useState(value), [bad, setBad] = useState('');
  useEffect(() => { setText(value); setBad(''); }, [value]);
  const save = () => {
    const v = text.trim();
    if (!v || v === value) { setText(value); setBad(''); return; }
    const why = check?.(v) || '';
    setBad(why);
    if (!why) onSave(v);
  };
  return html`<span class=${cx('namefield', cls)}><input id=${id} type="text" maxlength="60" autocomplete="off" aria-label=${label} aria-invalid=${bad ? 'true' : undefined} value=${text} onInput=${(e) => { setText(e.target.value); setBad(''); }} onBlur=${save} onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} />${bad && html`<small class="err" role="alert">${bad}</small>`}</span>`;
}

// --- general, mail, writing -------------------------------------------------------------------------
function General({ go }) {
  const s = state.settings, [device] = useDevice(), held = platform === 'android' && ['ask', 'off'].includes(device?.notifications);
  return html`
    <${Row} id="look" label="Look"><${Segmented} label="Look" value=${s.look ?? 'dark'} onChange=${(look) => setSettings({ look })} options=${[{ v: 'dark', label: 'Aurora night', icon: 'moon' }, { v: 'light', label: 'Aurora day', icon: 'sun' }, { v: 'system', label: 'Match device', icon: 'monitor' }]} /><//>
    <${Row} id="density" label="Message list spacing"><${Segmented} label="Message list spacing" value=${s.density ?? 'cosy'} onChange=${(density) => setSettings({ density })} options=${[{ v: 'compact', label: 'Compact' }, { v: 'cosy', label: 'Cosy' }, { v: 'roomy', label: 'Roomy' }]} /><//>
    <${Row} id="preview" label="Lines of preview text" hint="Shown under the subject in the message list."><${Segmented} label="Lines of preview text" value=${s.previewLines ?? 1} onChange=${(previewLines) => setSettings({ previewLines })} options=${[{ v: 0, label: 'None' }, { v: 1, label: '1' }, { v: 2, label: '2' }, { v: 3, label: '3' }]} /><//>
    <${Row} id="notify" for="set-notify" label="Notify me about new mail" hint=${held && (s.notifications ?? true) ? html`Android does not let Aerogram show notifications. <button type="button" class="link" onClick=${() => go('device', 'notices')}>Change that</button>` : null}><${Switch} id="set-notify" label="Notify me about new mail" on=${s.notifications ?? true} onChange=${(notifications) => setSettings({ notifications })} /><//>
    <${Row} id="after" label="After moving or deleting" hint="On a phone the app always returns to the list."><${Segmented} label="After moving or deleting" value=${s.afterMove ?? 'next'} onChange=${(afterMove) => setSettings({ afterMove })} options=${[{ v: 'next', label: 'Open the next' }, { v: 'list', label: 'Return to list' }]} /><//>`;
}

const Lines = ({ y }) => html`${[0, 1, 2, 3, 4].filter((i) => y + i * 13 < 70).map((i) => html`<g key=${i}><circle cx="14" cy=${y + 4 + i * 13} r="4" fill="var(--line-2)" /><rect x="23" y=${y + i * 13} width=${[52, 64, 44, 58, 50][i]} height="3" rx="1.5" fill="var(--mute)" /><rect x="23" y=${y + 5 + i * 13} width=${[88, 74, 92, 80, 86][i]} height="3" rx="1.5" fill="var(--line-2)" /></g>`)}`;
const Drawing = ({ kind }) => html`<svg viewBox="0 0 132 76" aria-hidden="true"><rect width="132" height="76" fill="var(--paper)" />
  ${kind === 'focused' && html`<rect x="9" y="8" width="30" height="4" rx="2" fill="var(--blue)" /><rect x="9" y="16" width="30" height="2" fill="var(--blue)" /><rect x="50" y="8" width="22" height="4" rx="2" fill="var(--line-2)" />`}
  ${kind === 'tabs' && html`${[0, 1, 2, 3].map((i) => html`<g key=${i}><rect x=${8 + i * 30} y="7" width="6" height="6" rx="1.5" fill=${i ? 'var(--line-2)' : 'var(--blue)'} /><rect x=${17 + i * 30} y="8" width="14" height="4" rx="2" fill=${i ? 'var(--line-2)' : 'var(--blue)'} /></g>`)}<rect x="8" y="16" width="23" height="2" fill="var(--blue)" />`}
  ${kind !== 'plain' && html`<path d="M0 18.5h132" stroke="var(--line)" />`}<${Lines} y=${kind === 'plain' ? 9 : 25} /></svg>`;
const STYLES = [
  { v: 'focused', name: 'Focused and Other', text: 'Mail from people first, the rest in a second tab', tab: 'focused' },
  { v: 'tabs', name: 'Four tabs', text: 'Primary, Social, Promotions and Updates', tab: 'primary' },
  { v: 'plain', name: 'One list', text: 'Everything together, newest first', tab: 'focused' },
];
const SWIPES = [{ v: 'archive', label: 'Archive' }, { v: 'trash', label: 'Delete' }, { v: 'read', label: 'Mark read or unread' }, { v: 'flag', label: 'Flag' }, { v: 'snooze', label: 'Snooze' }, { v: 'none', label: 'Nothing' }];

/** Rows are conversations or single messages, so the open one needs its other id when this changes. */
function setConversations(on) {
  const m = on ? byId('messages', ui.thread) : state.messages.filter((x) => x.thread === ui.thread && x.folder === ui.loc.folder).sort((a, b) => a.date - b.date).at(-1);
  setSettings({ conversations: on });
  setUI({ picked: [], ...(ui.thread && { thread: m ? (on ? m.thread : m.id) : null }) });
}
function MailSection() {
  const s = state.settings;
  const keys = (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key], all = [...e.currentTarget.children];
    if (step) { e.preventDefault(); const next = all.at((all.indexOf(e.target.closest('button')) + step) % all.length); next.focus(); next.click(); }
  };
  return html`
    <${Row} id="inbox" label="Inbox style" stack>
      <div class="styles" role="radiogroup" aria-label="Inbox style" onKeyDown=${keys}>${STYLES.map((o) => html`
        <button type="button" key=${o.v} role="radio" tabindex=${o.v === s.inboxStyle ? 0 : -1} aria-checked=${String(o.v === s.inboxStyle)} onClick=${() => { setSettings({ inboxStyle: o.v }); setUI({ tab: o.tab }); }}><${Drawing} kind=${o.v} /><span><b>${o.name}</b><small>${o.text}</small></span></button>`)}</div><//>
    <${Row} id="conv" for="set-conv" label="Group messages into conversations" hint="Replies are kept together under one subject."><${Switch} id="set-conv" label="Group messages into conversations" on=${s.conversations ?? true} onChange=${setConversations} /><//>
    <${Row} id="pane" label="Reading pane"><${Segmented} label="Reading pane" value=${s.readingPane ?? 'right'} onChange=${(readingPane) => setSettings({ readingPane })} options=${[{ v: 'right', label: 'Right', icon: 'panel-right' }, { v: 'bottom', label: 'Bottom', icon: 'panel-bottom' }, { v: 'off', label: 'Off', icon: 'square' }]} /><//>
    <${Row} id="images" label="Pictures from the internet" hint="Loading them can tell the sender that you opened the message."><${Segmented} label="Pictures from the internet" value=${s.images ?? 'ask'} onChange=${(images) => setSettings({ images })} options=${[{ v: 'ask', label: 'Ask first' }, { v: 'always', label: 'Always load' }]} /><//>
    <${Group} title="Swipe actions on touch screens">
      <${Row} id="swipe" for="set-right" label="Swipe right"><${Select} id="set-right" value=${s.swipeRight ?? 'archive'} options=${SWIPES} onChange=${(swipeRight) => setSettings({ swipeRight })} /><//>
      <${Row} for="set-left" label="Swipe left"><${Select} id="set-left" value=${s.swipeLeft ?? 'trash'} options=${SWIPES} onChange=${(swipeLeft) => setSettings({ swipeLeft })} /><//>
    <//>`;
}

const accountOptions = () => state.accounts.map((a) => ({ v: a.id, label: a.email }));
const DefaultAccount = ({ id, row }) => html`<${Row} id=${row} for=${id} label="Account for new mail" hint="Used when you are looking at all accounts together."><${Select} id=${id} value=${accountOf(state.settings.defaultAccount).id} options=${accountOptions()} onChange=${(defaultAccount) => setSettings({ defaultAccount })} /><//>`;
function Writing({ go }) {
  const s = state.settings;
  return html`
    <${Row} id="undo" label="Undo send" hint="Sending waits this long, so you can still take a message back."><${Segmented} label="Undo send" value=${s.undoSend ?? 10} onChange=${(undoSend) => setSettings({ undoSend })} options=${[{ v: 0, label: 'Off' }, ...[5, 10, 20, 30].map((v) => ({ v, label: `${v} s` }))]} /><//>
    <${Row} id="attach" for="set-attach" label="Attachment reminder" hint="Asks before sending when the text mentions an attachment and there is none."><${Switch} id="set-attach" label="Attachment reminder" on=${s.attachmentCheck ?? true} onChange=${(attachmentCheck) => setSettings({ attachmentCheck })} /><//>
    <${DefaultAccount} id="set-from" row="from" />
    <${Row} label="Signatures" hint="Each account has its own."><${Btn} onClick=${() => go('accounts')}>Open accounts<//><//>`;
}

// --- accounts ---------------------------------------------------------------------------------------
const NOREPLY = { on: false, start: null, end: null, message: '' };
const awayState = (r) => (!r.on ? '' : r.start && Date.now() < r.start ? `Starts ${fmtWhen(r.start)}` : r.end && Date.now() > r.end ? `Ended ${fmtWhen(r.end)}` : r.end ? `On until ${fmtWhen(r.end)}` : 'On until you switch it off');

/** Apps: how an account is doing, with what helps when it is not well. */
function State({ acc, always }) {
  const away = navigator.onLine === false && ui.status[acc.id]?.state !== 'signin', s = away ? { state: 'offline', text: 'You are offline. Aerogram checks again when there is a connection.' } : ui.status[acc.id] || { state: 'idle' };
  const bad = ['signin', 'offline', 'error'].includes(s.state), busy = s.state === 'syncing';
  if (!backend || (!bad && !always)) return null;
  const check = async () => { if ((await ask('sync', { account: acc.id }))?.ok) toast(`${acc.email} is up to date`, { icon: 'check', ms: 3000 }); };
  return html`<div class=${cx('state', bad && 'bad', busy && 'now')} role="status"><${Icon} n=${bad ? 'triangle-alert' : busy ? 'refresh-cw' : 'circle-check'} /><span>${bad ? s.text : busy ? `${s.text || 'Checking for mail'}${s.progress != null ? `, ${Math.round(s.progress * 100)} %` : ''}` : 'Up to date'}</span>
    ${s.state === 'signin' ? html`<${Btn} small kind="solid" onClick=${() => openSignInAgain(acc.id)}>Sign in again<//>` : !away && html`<${Btn} small disabled=${busy} onClick=${check}>Check now<//>`}</div>`;
}

function Accounts({ sub, open }) {
  const acc = sub && byId('accounts', sub);
  if (acc) return html`<${Account} acc=${acc} key=${acc.id} open=${open} />`;
  const def = accountOf(state.settings.defaultAccount).id, list = state.accounts;
  return html`
    <ul class="list" data-row="list">${list.map((a, i) => html`<li key=${a.id} class="acc">
      <button type="button" class="main" onClick=${() => open(a.id)}><${ProviderMark} account=${a} size=${32} />
        <span><b>${a.label}</b><small class="clip">${a.email}</small><small>${[connection(a), a.id === def && 'used for new mail', a.autoReply?.on && 'automatic replies on', a.notifications === false && 'no notifications'].filter(Boolean).join(', ')}</small></span></button>
      ${list.length > 1 && html`<${IconBtn} n="arrow-up" label=${`Move ${a.label} up`} disabled=${i === 0} onClick=${() => shift('accounts', a.id, -1)} />
      <${IconBtn} n="arrow-down" label=${`Move ${a.label} down`} disabled=${i === list.length - 1} onClick=${() => shift('accounts', a.id, 1)} />`}
      <${IconBtn} n="chevron-right" label=${`Open ${a.label}`} onClick=${() => open(a.id)} />
      <${State} acc=${a} />
    </li>`)}</ul>
    <div class="bar-row"><${Btn} icon="plus" onClick=${() => openAddAccount()}>Add account<//></div>
    <${DefaultAccount} id="set-default" row="default" />`;
}

// The engine answers itself, for every kind of account (engine/src/arrivals.js).
const AWAY = platform === 'android' ? 'Aerogram sends the replies itself when it looks for new mail, also in the background, so they can be some time late. Nobody gets more than one in four days, and newsletters get none.'
  : 'Aerogram sends the replies itself, so they go out only while this computer is on and Aerogram runs. The notification area is enough. Nobody gets more than one in four days, and newsletters get none.';

/** Apps: how much is fetched, and the calendar and contacts of an account. Each change is tried by the engine before it counts. */
function Syncing({ acc, place }) {
  const { busy, error, run, drop } = useRequest(), [trouble, setTrouble] = useState([]), [web, setWeb] = useState(false), who = signInName(acc.provider);
  useEffect(() => { let here = true; backend.call('calendarTrouble').then((l) => { if (here) setTrouble(l.filter((x) => x.account === acc.id)); }, () => {}); return () => { here = false; }; }, [acc.id, ui.status[acc.id]?.state]);
  const change = (what, sync, more) => run(what, async () => {
    const { needs = [] } = await backend.call('updateAccount', { id: acc.id, sync, ...more });
    if (!needs.length) return true;
    setWeb(true);
    try {
      const got = await backend.call('allow', { id: acc.id, ...Object.fromEntries(DAV.map((k) => [k, needs.includes(k)])) }), no = needs.filter((k) => !got[k]);
      if (no.length) throw Object.assign(new Error(`You did not allow this at ${who}. Switch it on again and leave the box ticked.`), { code: 'refused' });
    } finally { setWeb(false); }
    return true;
  });
  const address = async (k) => {
    const url = await promptDialog({ title: k === 'calendar' ? 'Calendar address' : 'Contacts address', label: k === 'calendar' ? 'Address of the calendar (CalDAV)' : 'Address of the address book (CardDAV)', placeholder: 'https://', ok: 'Connect' });
    if (url) change(k, { [k]: true }, { dav: { [k]: url } });
  };
  const never = acc.provider === 'gmail' && acc.signIn === 'password', own = ['imap', 'exchange'].includes(acc.provider);
  const line = (k, name) => { const t = trouble.find((x) => x.what === k), on = busy === k ? !acc.sync[k] : acc.sync[k]; return html`
    <${Row} for=${`acc-${k}`} label=${name} hint=${never ? `Google opens it only to its own sign-in, not to an app password.` : acc.sync[k] && t ? html`<span class="err">${t.message}</span>` : null}>${never ? html`<span class="set-is">Not possible</span>` : html`<${Switch} id=${`acc-${k}`} label=${`Sync ${name.toLowerCase()}`} on=${on} onChange=${(v) => { if (!busy) change(k, { [k]: v }); }} />`}<//>
    ${busy === k && web && html`<div class="ask"><${Busy}>Waiting for ${who}. Answer there, then come back here.<//><${Btn} small onClick=${() => { backend.call('cancelSignIn').catch(() => {}); drop(); }}>Stop waiting<//></div>`}
    ${error?.on === k && html`<${Trouble} e=${error}>${own && error.code === 'unsupported' && html`<div><${Btn} small onClick=${() => address(k)}>Enter its address<//></div>`}<//>`}`; };
  return html`<${Group} title="What to sync">
    <${Row} id="range" for="acc-range" label="Mail to fetch in advance" hint=${`Older mail stays at ${own ? acc.email.split('@')[1] : place} and is fetched when you scroll to it or search for it.`}><${Select} id="acc-range" value=${acc.sync.range} disabled=${busy === 'range'} options=${RANGES} onChange=${(range) => change('range', { range })} /><//>
    ${error?.on === 'range' && html`<${Trouble} e=${error} />`}
    ${line('calendar', 'Calendar')}${line('contacts', 'Contacts')}<//>`;
}

function Account({ acc, open }) {
  const p = providerById(acc.provider), r = { ...NOREPLY, ...acc.autoReply }, isDefault = accountOf(state.settings.defaultAccount).id === acc.id;
  const set = (label, patch) => quietSet(label, 'accounts', acc.id, patch), setReply = (patch, label = null) => set(label, { autoReply: { ...r, ...patch } });
  // Two dates are edited as a pair, so a missing one gets a sensible value.
  if (r.start || r.end) { r.start ??= startOfDay(r.end - 7 * DAY); r.end ??= r.start + 7 * DAY; }
  const used = state.accounts.filter((a) => a.id !== acc.id).map((a) => a.color.toLowerCase());
  const servers = acc.servers || (p.auth === 'oauth' ? null : { imap: p.imap, smtp: p.smtp });
  const toggleReply = (on) => {
    const start = r.start && r.start > Date.now() - DAY ? r.start : startOfDay(), end = r.end && r.end > start ? r.end : startOfDay() + 7 * DAY + 17 * 36e5;
    setReply({ on, ...(on && { message: r.message || `<p>Thank you for your message. I am away at the moment and will reply when I am back.</p><p>${cleanHtml(acc.name)}</p>`, ...(r.end && { start, end }) }) }, on ? 'Automatic replies on' : 'Automatic replies off');
  };
  const dated = !!(r.start || r.end);
  const when = (key, date, time) => {
    if (!date) return;
    const t = fromInputs(date, time);
    if (key === 'start') setReply({ start: t, ...(r.end <= t && { end: t + DAY }) }); else setReply({ end: t });
  };
  const late = dated && r.end <= r.start;
  const dateTime = (key, name) => html`<div class="field"><label for=${`re-${key}`}>${name}</label><div class="pair"><input id=${`re-${key}`} type="date" value=${toDateInput(r[key])} onChange=${(e) => when(key, e.target.value, toTimeInput(r[key]))} /><input type="time" aria-label=${`${name}, time`} value=${toTimeInput(r[key])} onChange=${(e) => when(key, toDateInput(r[key]), e.target.value)} /></div></div>`;
  return html`
    <div class="who"><${ProviderMark} account=${acc} size=${36} /><div><b class="clip">${acc.email}</b><small>${p.name}</small></div></div>
    <${State} acc=${acc} always />
    <${Row} for="acc-label" label="Account name" hint="Shown in the folder list."><${NameInput} id="acc-label" value=${acc.label} onSave=${(label) => set('Account renamed', { label })} /><//>
    <${Row} for="acc-name" label="Your name" hint="Shown to the people you write to."><${NameInput} id="acc-name" value=${acc.name} onSave=${(name) => set('Name changed', { name })} /><//>
    <${Row} label="Colour" stack><${Swatches} label="Account colour" value=${acc.color} taken=${used} onChange=${(color) => set('Colour changed', { color })} /><//>
    <${Row} for="acc-notify" label="Notify me about new mail" hint=${(state.settings.notifications ?? true) ? null : 'Notifications are switched off for all accounts, under General.'}><${Switch} id="acc-notify" label=${`Notify me about new mail in ${acc.label}`} on=${acc.notifications ?? true} onChange=${(notifications) => set(notifications ? 'Notifications on' : 'Notifications off', { notifications })} /><//>
    <${Row} label="Account for new mail">${isDefault ? html`<span class="set-is"><${Icon} n="check" size=${16} />New mail goes from here</span>` : html`<${Btn} onClick=${() => setSettings({ defaultAccount: acc.id })}>Use for new mail<//>`}<//>
    <${Group} title="Signature"><${RichText} label=${`Signature for ${acc.label}`} placeholder="Added below every new message from this account" value=${acc.signature || ''} onChange=${(signature) => set(null, { signature })} /><//>
    <${Group} title="Automatic replies">
      <${Row} for="acc-away" label="Reply to people who write to me" hint=${awayState(r)}><${Switch} id="acc-away" label="Automatic replies" on=${r.on} onChange=${toggleReply} /><//>
      ${r.on && html`<label class="tick"><input type="checkbox" checked=${dated} onChange=${(e) => setReply(e.target.checked ? { start: startOfDay(), end: startOfDay() + 7 * DAY + 17 * 36e5 } : { start: null, end: null })} />Only between two dates</label>
        ${dated && html`<div class="dates">${dateTime('start', 'From')}${dateTime('end', 'Until')}${late && html`<p class="err" role="alert">The end has to be after the start, or nobody gets a reply.</p>`}</div>`}
        <${RichText} label="Text of the automatic reply" placeholder="Write what people should know while you are away" value=${r.message} onChange=${(message) => setReply({ message })} />
        ${backend && html`<p class="mute">${AWAY}</p>`}`}
    <//>
    ${backend && html`<${Syncing} acc=${acc} place=${p.name} />`}
    <${Group} title="Connection">
      <dl class="facts"><dt>Connected with</dt><dd>${connection(acc)}</dd>
        ${servers ? html`<dt>Incoming</dt><dd>${serverLine(servers.imap)}</dd><dt>Outgoing</dt><dd>${serverLine(servers.smtp)}</dd>` : html`<dt>Sign-in</dt><dd>On the provider's own page</dd>`}
        ${acc.sync && !backend && html`<dt>Mail kept here</dt><dd>${RANGES.find((x) => x.v === acc.sync.range)?.label}</dd>`}</dl>
      ${backend && html`<div class="btns">${acc.signIn === 'password' ? html`<${Btn} onClick=${() => openSignInAgain(acc.id, { fresh: true })}>Enter a new password<//>${acc.servers && html`<${Btn} onClick=${() => openServers(acc.id)}>Change the mail servers<//>`}` : html`<${Btn} onClick=${() => openSignInAgain(acc.id)}>Sign in again<//>`}</div>`}
    <//>
    <${Row} label="Remove from this app" hint=${backend || state.accounts.length > 1 ? `Its mail, calendars and events leave this app and stay at ${backend && ['imap', 'exchange'].includes(p.id) ? acc.email.split('@')[1] : p.name}.` : 'This is the only account. Add another one before removing it.'}><${Btn} icon="trash-2" disabled=${!backend && state.accounts.length < 2} onClick=${async () => { if (await removeAccount(acc.id)) open(null); }}>Remove account<//><//>`;
}

// --- categories -------------------------------------------------------------------------------------
function Categories() {
  const [name, setName] = useState(''), [bad, setBad] = useState('');
  const free = COLORS.find(([c]) => !state.categories.some((x) => x.color.toLowerCase() === c))?.[0] || COLORS[0][0];
  const [color, setColor] = useState(null), input = useRef();
  const clash = (v, id) => { const c = state.categories.find((x) => x.id !== id && x.name.toLowerCase() === v.toLowerCase()); return c ? `There is already a category called ${c.name}.` : ''; };
  const add = (e) => {
    e.preventDefault();
    const v = name.trim(), why = !v ? 'Give the category a name.' : clash(v);
    setBad(why); input.current.focus();
    if (why) return;
    transact(`Category ${v} added`, (t) => t.add('categories', { id: uid('c'), name: v, color: color || free }), { quiet: true });
    setName(''); setColor(null);
  };
  const remove = (c) => transact(`Category ${c.name} deleted`, (t) => {
    state.messages.filter((m) => m.categories?.includes(c.id)).forEach((m) => t.set('messages', m.id, { categories: m.categories.filter((x) => x !== c.id) }));
    pruneRules(t, (a) => a.do === 'category' && a.value === c.id);
    t.remove('categories', c.id);
    if (ui.loc.category === c.id) goTo({ account: 'all', folder: 'inbox' });
  });
  return html`
    ${state.categories.length ? html`<ul class="list" data-row="cats">${state.categories.map((c) => { const n = state.messages.filter((m) => m.categories?.includes(c.id)).length; return html`<li key=${c.id} class="cat">
      <button type="button" class="swatch" style=${{ background: c.color }} aria-label=${`Colour of ${c.name}`} title="Change colour" onClick=${(e) => colourPop(e, c.color, (color) => quietSet('Colour changed', 'categories', c.id, { color }))}></button>
      <${NameInput} label=${`Name of ${c.name}`} value=${c.name} check=${(v) => clash(v, c.id)} onSave=${(v) => quietSet('Category renamed', 'categories', c.id, { name: v })} />
      ${!backend && html`<small class="num">${n ? count(n, 'message') : 'Not used'}</small>`}
      <${IconBtn} n="trash-2" label=${`Delete ${c.name}`} onClick=${() => remove(c)} /></li>`; })}</ul>` : html`<p class="none">No categories yet. Add one below, then give it to messages from the message list.</p>`}
    <form class="addline" onSubmit=${add} novalidate>
      <button type="button" class="swatch" style=${{ background: color || free }} aria-label="Colour of the new category" title="Choose a colour" onClick=${(e) => colourPop(e, color || free, setColor)}></button>
      <input ref=${input} type="text" maxlength="40" autocomplete="off" aria-label="New category" placeholder="New category" value=${name} aria-invalid=${bad ? 'true' : undefined} onInput=${(e) => { setName(e.target.value); setBad(''); }} />
      <${Btn} type="submit">Add<//>
      ${bad && html`<small class="err" role="alert">${bad}</small>`}
    </form>`;
}

// --- rules ------------------------------------------------------------------------------------------
/** Places a rule can move mail to. */
const folderOptions = () => [
  ...['inbox', 'archive', 'junk', 'trash'].map((id) => ({ v: id, label: ROLES.find((r) => r.id === id).name })),
  ...customFolders(state).map((f) => { const up = f.parent && customFolders(state).find((x) => x.id === f.parent); return { v: f.id, label: `${byId('accounts', f.account).label}: ${up ? `${up.name} / ` : ''}${f.name}` }; }),
];
const folderLabel = (id) => { const f = customFolders(state).find((x) => x.id === id); return f ? `${f.name} in ${byId('accounts', f.account).label}` : ROLES.find((r) => r.id === id)?.name || 'a folder that no longer exists'; };
const series = (list, word) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(word === 'and' ? ', ' : ` ${word} `)} ${word} ${list.at(-1)}`);
function conditionText({ field, op, value }) {
  if (field === 'attachment') return op === 'absent' ? 'it has no attachment' : 'it has an attachment';
  if (field === 'account') return `it arrives in ${byId('accounts', value)?.label || 'an account that was removed'}`;
  const subject = { from: 'the sender', to: 'To or Cc', subject: 'the subject', body: 'the text' }[field] || field;
  return `${subject} ${OPS[op] || op} "${value ?? ''}"`;
}
function actionText(a) {
  if (a.do === 'move') return `move it to ${folderLabel(a.value)}`;
  if (a.do === 'category') return `add the category ${byId('categories', a.value)?.name || 'that was deleted'}`;
  return { flag: 'flag it', pin: 'pin it to the top', read: 'mark it as read', archive: 'archive it', trash: 'delete it', other: 'send it to Other' }[a.do] || a.do;
}
export const ruleText = (r) => {
  const when = (r.when || []).map(conditionText), then = (r.then || []).map(actionText);
  return `If ${series(when, r.match === 'any' ? 'or' : 'and') || 'nothing is chosen yet'}, ${series(then, 'and') || 'do nothing'}.${r.stop ? ' Later rules are skipped.' : ''}`;
};

/**
 * Open an editor that keeps what was typed when it is closed by accident: a notice brings it back.
 * `box` holds the text outside the editor: { draft, first }, where `first` is how it started.
 */
const openKept = (Editor, start, name, opts, box = {}) => openDialog((close) => html`<${Editor} start=${start} box=${box} close=${close} />`, { ...opts, onClose: (saved) => {
  if (!saved && JSON.stringify(box.draft) !== box.first) toast(`${name} not saved`, { action: 'Keep editing', onAction: () => openKept(Editor, start, name, opts, box), ms: 12000 });
} });
const keep = (box, draft) => { box.draft = draft; box.first ??= JSON.stringify(draft); };

const VALUELESS = ['attachment'];
function RuleEditor({ start, box, close }) {
  const exists = !!start?.id && !!byId('rules', start.id);
  // Suggest a folder of the account this mail comes in on.
  const custom = customFolders(state), account = start?.account || start?.when?.find((c) => c.field === 'account')?.value
    || (start?.when?.length && state.messages.find((m) => ruleMatches(m, { match: 'any', when: start.when }))?.account) || accountOf(state.settings.defaultAccount).id;
  const target = (custom.find((f) => f.account === account) || custom[0])?.id || 'archive';
  const filled = (a) => ({ ...a, ...(a.do === 'move' && !folderOptions().some((f) => f.v === a.value) && { value: target }), ...(a.do === 'category' && !a.value && { value: state.categories[0]?.id || '' }) });
  const [r, setR] = useState(() => box.draft || ({
    id: exists ? start.id : uid('r'), name: start?.name || '', on: start?.on ?? true, match: start?.match || 'all', stop: !!start?.stop,
    when: start?.when?.length ? start.when.map((c) => ({ field: 'from', op: 'contains', value: '', ...c })) : [{ field: 'from', op: 'contains', value: '' }],
    then: (start?.then?.length ? start.then : [{ do: 'move' }]).map(filled),
  }));
  keep(box, r);
  const [tried, setTried] = useState(false), [also, setAlso] = useState(false), form = useRef();
  const patch = (p) => setR({ ...r, ...p }), swap = (list, i, v) => list.map((x, j) => (j === i ? { ...x, ...v } : x));
  const gone = (c) => c.field === 'account' && !byId('accounts', c.value), blank = (c) => gone(c) || (!VALUELESS.includes(c.field) && !String(c.value ?? '').trim());
  const hits = state.messages.filter((m) => m.folder === 'inbox' && ruleMatches(m, r)).length;
  const setField = (i, field) => { const f = FIELDS.find((x) => x.id === field), old = r.when[i]; patch({ when: swap(r.when, i, { field, op: f.ops.includes(old.op) ? old.op : f.ops[0], value: field === 'account' ? account : old.field === 'account' || field === 'attachment' ? '' : old.value }) }); };
  const setTarget = async (i, v) => {
    if (v !== '+') return patch({ then: swap(r.then, i, { value: v }) });
    const acc = byId('accounts', r.when.find((c) => c.field === 'account')?.value) || accountOf(account);
    setR({ ...r }); // the select shows the old folder again until a new one exists
    const name = await promptDialog({ title: `New folder in ${acc.label}`, label: 'Folder name', ok: 'Create folder' });
    if (name) setR((x) => ({ ...x, then: swap(x.then, i, { value: addFolder(acc.id, name) }) }));
  };
  const save = (e) => {
    e.preventDefault();
    const at = r.when.findIndex(blank);
    if (at >= 0) { setTried(true); form.current.querySelectorAll('.cond')[at].querySelector('.val input, .val select')?.focus(); return; }
    const rule = { ...r, then: r.then.map(filled), name: r.name.trim() || suggestion(r), when: r.when.map((c) => ({ ...c, value: typeof c.value === 'string' ? c.value.trim() : c.value })) };
    const run = also && (hits > 0 || !!backend);
    transact(exists ? 'Rule saved' : 'Rule created', (t) => (exists ? t.set('rules', rule.id, rule) : t.add('rules', rule)), { quiet: run });
    close(true);
    if (run) runRule(rule);
  };
  const actions = ACTIONS.filter((a) => a.id !== 'category' || state.categories.length);
  return html`<${DialogHead} title=${exists ? 'Edit rule' : 'New rule'} onClose=${() => close()} />
  <form ref=${form} onSubmit=${save} novalidate>
    <div class="dbody">
      <${Field} label="Name" for="rule-name"><input id="rule-name" type="text" maxlength="80" autocomplete="off" placeholder=${suggestion(r)} value=${r.name} onInput=${(e) => patch({ name: e.target.value })} /><//>
      <section class="grp"><header><h4>When mail arrives and</h4>
        <${Select} label="How many conditions must be true" value=${r.match} options=${[{ v: 'all', label: 'all of these are true' }, { v: 'any', label: 'any of these is true' }]} onChange=${(match) => patch({ match })} /></header>
        ${r.when.map((c, i) => html`<div class="cond" key=${i}>
          <${Select} label=${`Condition ${i + 1}, what to check`} value=${c.field} options=${FIELDS.map((f) => ({ v: f.id, label: f.label }))} onChange=${(v) => setField(i, v)} />
          <${Select} label=${`Condition ${i + 1}, how`} value=${c.op} options=${(FIELDS.find((f) => f.id === c.field) || FIELDS[0]).ops.map((o) => ({ v: o, label: OPS[o] }))} onChange=${(op) => patch({ when: swap(r.when, i, { op }) })} />
          <span class="val">${c.field === 'account' ? html`<${Select} label=${`Condition ${i + 1}, account`} aria-invalid=${tried && gone(c) ? 'true' : undefined} value=${gone(c) ? '' : c.value} options=${[...(gone(c) ? [{ v: '', label: 'Choose an account' }] : []), ...state.accounts.map((a) => ({ v: a.id, label: a.label }))]} onChange=${(value) => patch({ when: swap(r.when, i, { value }) })} />`
            : !VALUELESS.includes(c.field) && html`<input type="text" autocomplete="off" aria-label=${`Condition ${i + 1}, text`} aria-invalid=${tried && blank(c) ? 'true' : undefined} placeholder=${{ from: 'Name or address', to: 'Name or address', subject: 'Words in the subject', body: 'Words in the message' }[c.field]} value=${c.value} onInput=${(e) => patch({ when: swap(r.when, i, { value: e.target.value }) })} />`}</span>
          <${IconBtn} n="x" label=${`Remove condition ${i + 1}`} disabled=${r.when.length < 2} onClick=${() => patch({ when: r.when.filter((_, j) => j !== i) })} /></div>`)}
        ${tried && r.when.some(blank) && html`<p class="err" role="alert">Fill in the empty condition or remove it.</p>`}
        <div><${Btn} small icon="plus" onClick=${() => patch({ when: [...r.when, { field: 'subject', op: 'contains', value: '' }] })}>Add condition<//></div>
      </section>
      <section class="grp"><header><h4>Do this</h4></header>
        ${r.then.map(filled).map((a, i) => { const kind = ACTIONS.find((x) => x.id === a.do)?.value; return html`<div class="cond act" key=${i}>
          <${Select} label=${`Action ${i + 1}`} value=${a.do} options=${actions.map((x) => ({ v: x.id, label: x.label }))} onChange=${(v) => patch({ then: r.then.map((x, j) => (j === i ? filled({ do: v }) : x)) })} />
          <span class="val">${kind === 'folder' && html`<${Select} label=${`Action ${i + 1}, folder`} value=${a.value} options=${[...folderOptions(), { v: '+', label: 'New folder' }]} onChange=${(v) => setTarget(i, v)} />`}
            ${kind === 'category' && html`<${Select} label=${`Action ${i + 1}, category`} value=${a.value} options=${state.categories.map((x) => ({ v: x.id, label: x.name }))} onChange=${(v) => setTarget(i, v)} />`}</span>
          <${IconBtn} n="x" label=${`Remove action ${i + 1}`} disabled=${r.then.length < 2} onClick=${() => patch({ then: r.then.filter((_, j) => j !== i) })} /></div>`; })}
        <div><${Btn} small icon="plus" onClick=${() => patch({ then: [...r.then, filled({ do: actions.find((x) => !r.then.some((y) => y.do === x.id))?.id || 'flag' })] })}>Add action<//></div>
      </section>
      <label class="tick"><input type="checkbox" checked=${r.stop} onChange=${(e) => patch({ stop: e.target.checked })} />Skip later rules when this one applies</label>
      ${backend ? html`<div class="match"><label class="tick"><input type="checkbox" checked=${also} onChange=${(e) => setAlso(e.target.checked)} />Run it now on the mail that is already in the inbox</label></div>` : html`<div class="match"><p aria-live="polite"><${Icon} n=${hits ? 'mail-check' : 'mail'} /><span>Matches ${count(hits, 'message')} in your inbox</span></p>
        ${hits > 0 && html`<label class="tick"><input type="checkbox" checked=${also} onChange=${(e) => setAlso(e.target.checked)} />Run it on ${hits === 1 ? 'that message' : 'those messages'} now</label>`}</div>`}
    </div>
    <footer class="dfoot"><${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">${exists ? 'Save rule' : 'Create rule'}<//></footer>
  </form>`;
}
/** Name for a rule that has none yet. */
function suggestion(r) {
  const c = r.when.find((x) => String(x.value ?? '').trim() || x.field === 'attachment');
  if (!c) return 'New rule';
  if (c.field === 'attachment') return c.op === 'absent' ? 'Mail without attachments' : 'Mail with attachments';
  if (c.field === 'account') return `Mail in ${byId('accounts', c.value)?.label || 'one account'}`;
  const v = String(c.value).trim();
  return { from: `Mail from ${v}`, to: `Mail to ${v}`, subject: `Subject: ${v}`, body: `Mentions ${v}` }[c.field] || 'New rule';
}
/** Edit a rule, or start one from partial fields such as { name, when: [{ field: 'from', op: 'is', value }] }. */
export const openRuleEditor = (partialRule) => { openKept(RuleEditor, partialRule, 'Rule', { label: partialRule?.id && byId('rules', partialRule.id) ? 'Edit rule' : 'New rule', width: 680, cls: 'set set-rule' }); };

function Rules() {
  const list = state.rules, [running, setRunning] = useState(null);
  const run = async (r) => { setRunning(r.id); try { await runRule(r); } finally { setRunning(null); } };
  const more = (e, r, i) => openMenu(e, [
    { label: 'Edit', icon: 'pencil', onClick: () => openRuleEditor(r) },
    { label: 'Copy', icon: 'copy', onClick: () => openRuleEditor({ ...r, id: undefined, name: `${r.name} (copy)` }) },
    { label: 'Move up', icon: 'arrow-up', disabled: i === 0, onClick: () => shift('rules', r.id, -1) },
    { label: 'Move down', icon: 'arrow-down', disabled: i === list.length - 1, onClick: () => shift('rules', r.id, 1) },
    '-',
    { label: 'Delete rule', icon: 'trash-2', danger: true, onClick: () => transact(`Rule "${r.name}" deleted`, (t) => t.remove('rules', r.id)) },
  ], { label: r.name, alignEnd: true });
  return html`
    <p class="lead">Rules sort mail as it arrives. They run from top to bottom.</p>
    ${list.length ? html`<ul class="list" data-row="rules">${list.map((r, i) => html`<li key=${r.id} class=${cx('rule', !r.on && 'off')}>
      <${Switch} label=${`Use rule ${r.name}`} on=${r.on} onChange=${(on) => quietSet(on ? 'Rule switched on' : 'Rule switched off', 'rules', r.id, { on })} />
      <div class="txt"><b>${r.name}</b><p>${ruleText(r)}</p></div>
      <${Btn} small disabled=${!!running} onClick=${() => run(r)}>${backend && running === r.id ? 'Running' : 'Run now'}<//>
      <${IconBtn} n="pencil" label=${`Edit ${r.name}`} onClick=${() => openRuleEditor(r)} />
      <${IconBtn} n="ellipsis" label=${`More for ${r.name}`} onClick=${(e) => more(e, r, i)} /></li>`)}</ul>` : html`<p class="none">No rules yet. A rule can move receipts to a folder, flag mail from your boss or keep newsletters out of the way.</p>`}
    <div class="bar-row"><${Btn} icon="plus" onClick=${() => openRuleEditor()}>New rule<//></div>`;
}

// --- templates --------------------------------------------------------------------------------------
function TemplateEditor({ start, box, close }) {
  const [t0, set] = useState(box.draft || { name: start?.name || '', subject: start?.subject || '', html: start?.html || '' }), [bad, setBad] = useState(''), name = useRef();
  keep(box, t0);
  const save = (e) => {
    e.preventDefault();
    if (!t0.name.trim()) { setBad('Give the template a name, so you can find it while writing.'); name.current.focus(); return; }
    const item = { ...t0, name: t0.name.trim(), subject: t0.subject.trim() };
    transact(start ? 'Template saved' : 'Template added', (t) => (start ? t.set('templates', start.id, item) : t.add('templates', { id: uid('tp'), ...item })), { quiet: true });
    close(true);
  };
  return html`<${DialogHead} title=${start ? 'Edit template' : 'New template'} onClose=${() => close()} />
  <form onSubmit=${save} novalidate><div class="dbody">
    <${Field} label="Name" for="tpl-name"><input id="tpl-name" ref=${name} data-autofocus type="text" maxlength="60" autocomplete="off" value=${t0.name} aria-invalid=${bad ? 'true' : undefined} onInput=${(e) => { set({ ...t0, name: e.target.value }); setBad(''); }} />${bad && html`<small class="err" role="alert">${bad}</small>`}<//>
    <${Field} label="Subject (optional)" for="tpl-subject"><input id="tpl-subject" type="text" maxlength="200" autocomplete="off" value=${t0.subject} onInput=${(e) => set({ ...t0, subject: e.target.value })} /><//>
    <div class="field"><label>Text</label><${RichText} tall label="Template text" placeholder="Write the text you send often" value=${t0.html} onChange=${(v) => set((x) => ({ ...x, html: v }))} /></div>
  </div><footer class="dfoot"><${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">Save template<//></footer></form>`;
}
const editTemplate = (tpl) => openKept(TemplateEditor, tpl, 'Template', { label: tpl ? 'Edit template' : 'New template', width: 600, cls: 'set set-tpl' });
function Templates() {
  return html`
    <p class="lead">Texts you send often. Insert one while writing a message.</p>
    ${state.templates.length ? html`<ul class="list" data-row="tpl">${state.templates.map((x) => html`<li key=${x.id} class="tpl">
      <button type="button" class="main" onClick=${() => editTemplate(x)}><span><b>${x.name}</b><small class="clip">${plain(x.html) || x.subject || 'No text yet'}</small></span></button>
      <${IconBtn} n="pencil" label=${`Edit ${x.name}`} onClick=${() => editTemplate(x)} />
      <${IconBtn} n="trash-2" label=${`Delete ${x.name}`} onClick=${() => transact(`Template "${x.name}" deleted`, (t) => t.remove('templates', x.id))} /></li>`)}</ul>` : html`<p class="none">No templates yet.</p>`}
    <div class="bar-row"><${Btn} icon="plus" onClick=${() => editTemplate()}>New template<//></div>`;
}

// --- junk, calendar, keyboard ----------------------------------------------------------------------
function Junk() {
  const [v, setV] = useState(''), [bad, setBad] = useState(''), input = useRef();
  const [emptying, setEmptying] = useState(false), loaded = state.messages.filter((m) => m.folder === 'junk').length;
  const junk = backend ? Math.max(loaded, state.accounts.reduce((n, a) => n + (state.counts?.[a.id]?.junk?.total || 0), 0)) : loaded; // the apps have only the newest mail here
  const empty = async () => { setEmptying(true); try { await emptyFolder({ account: 'all', folder: 'junk' }); } finally { setEmptying(false); } };
  const add = (e) => {
    e.preventDefault();
    const email = v.trim().toLowerCase(), why = !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? 'Enter a full address, such as offers@shop.example.' : state.blocked.some((b) => b.id === email) ? `${email} is already blocked.` : state.accounts.some((a) => a.email.toLowerCase() === email) ? 'This is one of your own addresses.' : '';
    setBad(why); input.current.focus();
    if (why) return;
    transact(`${email} blocked`, (t) => t.add('blocked', { id: email }), { quiet: true });
    setV('');
  };
  return html`
    <${Row} id="junkbox" label="Junk folder" hint=${junk ? count(junk, 'message') : 'Empty'}><${Btn} disabled=${!junk || emptying} onClick=${empty}>Empty Junk<//><//>
    <${Group} title="Blocked senders">
      <p class="lead">Mail from these addresses goes straight to Junk.</p>
      <form class="addline" data-row="blocked" onSubmit=${add} novalidate>
        <input ref=${input} type="email" autocomplete="off" autocapitalize="none" aria-label="Address to block" placeholder="offers@shop.example" value=${v} aria-invalid=${bad ? 'true' : undefined} onInput=${(e) => { setV(e.target.value); setBad(''); }} />
        <${Btn} type="submit">Block<//>${bad && html`<small class="err" role="alert">${bad}</small>`}</form>
      ${state.blocked.length ? html`<ul class="list">${state.blocked.map((b) => html`<li key=${b.id} class="blk"><${Icon} n="ban" /><span class="clip">${b.id}</span><${Btn} small onClick=${() => transact(`${b.id} unblocked`, (t) => t.remove('blocked', b.id))} aria-label=${`Unblock ${b.id}`}>Unblock<//></li>`)}</ul>` : html`<p class="none">Nobody is blocked.</p>`}
    <//>`;
}

function CalendarSection() {
  const s = state.settings, a = s.dayStart ?? 8, b = s.dayEnd ?? 18;
  const hours = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ v: from + i, label: from + i === 24 ? 'Midnight' : fmtTime(startOfDay() + (from + i) * 36e5) }));
  return html`
    <${Row} id="week" label="First day of the week"><${Segmented} label="First day of the week" value=${s.weekStart ?? 1} onChange=${(weekStart) => setSettings({ weekStart })} options=${[{ v: 1, label: 'Monday' }, { v: 0, label: 'Sunday' }]} /><//>
    <${Row} id="hours" label="Working hours" hint="The calendar opens at these hours and shades the rest."><div class="span"><${Select} label="Working hours start" value=${a} options=${hours(0, 23)} onChange=${(v) => setSettings({ dayStart: +v, ...(+v >= b && { dayEnd: Math.min(24, +v + 1) }) })} /><span>to</span><${Select} label="Working hours end" value=${b} options=${hours(a + 1, 24)} onChange=${(v) => setSettings({ dayEnd: +v })} /></div><//>`;
}

function Keys() {
  return html`
    <${Row} id="keys" label="Shortcut set" hint="Choose the one your fingers already know."><${Segmented} label="Shortcut set" value=${state.settings.keys ?? 'outlook'} onChange=${(keys) => setSettings({ keys })} options=${[{ v: 'outlook', label: 'Outlook' }, { v: 'gmail', label: 'Gmail' }]} /><//>
    <${Row} label="All shortcuts" hint="You can also press ? anywhere outside a text field."><${Btn} icon="keyboard" onClick=${() => openShortcuts()}>Show shortcuts<//><//>`;
}

// --- the apps: this device, about -------------------------------------------------------------------
const BACKGROUND = {
  free: 'Aerogram looks for new mail about every 15 minutes, also while it is closed.',
  saving: 'Aerogram looks for new mail about every 15 minutes, also while it is closed. To save battery, Android may let it wait longer, most of all at night.',
  blocked: 'This phone stops Aerogram while it is closed. New mail, reminders and scheduled messages come only when you open it. Open the settings, tap Battery and choose Optimized or Unrestricted. Some phones also have a switch called Autostart there.',
};
function Device() {
  const [d, set] = useDevice(), [asked, setAsked] = useState(null), s = shell.shell;
  if (!d) return html`<${Busy}>One moment<//>`;
  if (platform !== 'android') return html`
    <${Row} id="tray" for="dev-tray" label="Keep running when the window is closed" hint="Aerogram then sits in the notification area next to the clock. New mail, reminders and scheduled messages go on. Without this, they wait until you open it again."><${Switch} id="dev-tray" label="Keep running when the window is closed" on=${d.tray} onChange=${(tray) => set({ tray })} /><//>
    <${Row} id="login" for="dev-login" label="Start with Windows" hint="Aerogram starts in the notification area when you sign in to Windows, without opening its window."><${Switch} id="dev-login" label="Start with Windows" on=${d.startWithWindows} onChange=${(startWithWindows) => set({ startWithWindows })} /><//>
    <${Row} id="default" label="Default mail app" hint=${d.defaultMail ? 'Mail addresses you click in other programs open here.' : 'Then mail addresses you click in other programs open here. Windows asks you to choose on its own page.'}>${d.defaultMail ? html`<span class="set-is"><${Icon} n="check" size=${16} />Aerogram</span>` : html`<${Btn} onClick=${() => set({ defaultMail: true })}>Choose in Windows<//>`}<//>`;
  const notices = asked || d.notifications;
  return html`
    <${Row} id="notices" label="Notifications" hint=${notices === 'on' ? 'Android lets Aerogram show new mail and reminders.' : 'Android does not let Aerogram show anything, so you hear about new mail and reminders only in the app.'}>${notices === 'on' ? html`<${Btn} onClick=${() => s.openPage('notifications')}>Sound and more<//>` : html`<${Btn} kind="solid" onClick=${async () => setAsked(await s.askNotifications())}>Allow<//>`}<//>
    <${Row} id="battery" label="New mail while the app is closed" hint=${BACKGROUND[d.background] || BACKGROUND.saving}><${Btn} kind=${d.background === 'blocked' ? 'solid' : 'line'} onClick=${() => s.openPage('battery')}>Open settings<//><//>
    <${Row} id="links" label="Mail addresses in other apps" hint="When you tap one, Android asks which app to use. Its settings show what you chose before."><${Btn} onClick=${() => s.openPage('links')}>Open settings<//><//>`;
}

const STORED = platform === 'android' ? [
  ['Mail, contacts, calendars', 'In the private storage of the app on this phone. Other apps cannot read it, and it is not part of any backup: after a change of phone it is fetched from your providers again.'],
  ['Passwords and sign-ins', 'In the same place, encrypted with a key that the phone keeps for this app alone.'],
] : [
  ['Mail, contacts, calendars', 'On this computer, in the folder AppData\\Roaming\\Aerogram of your Windows account. These files are not encrypted by Aerogram, so whoever uses your Windows account can read them.'],
  ['Passwords and sign-ins', 'In the same folder, encrypted by Windows for your Windows account.'],
];
const WHERE = [...STORED,
  ['Only here', 'Rules, categories, templates, signatures, snoozed and pinned mail, and all settings. They are not copied to your other devices.'],
  ['Mail on its way', 'It travels encrypted and directly between this device and your mail providers. No other server sees it.'],
  ['New versions', 'Aerogram asks the update server a few times a day. It learns the version and whether it is for Windows or Android, nothing about you or your mail.'],
  ['Adding an account', 'To find the servers, Aerogram asks the domain behind the @ and a public list by Mozilla. They learn the domain, not your address.'],
];
function Updates() {
  const u = useApp().ui.update;
  if (!u) return null;
  const android = platform === 'android', w = updateWords(u, { android, when: u.checked ? fmtStamp(u.checked) : '' });
  return html`<${Group} title="New versions">
    <${Row} id="updates" label=${w.text} hint=${w.hint}>${w.busy ? html`<${Busy} />` : html`<span class="acts">
      ${w.page && html`<${Btn} onClick=${() => open(u.page, '_blank', 'noopener')}>Download by hand<//>`}
      ${w.button && html`<${Btn} kind=${w.check ? 'line' : 'solid'} onClick=${() => ask(w.check ? 'checkUpdate' : 'installUpdate')}>${w.button}<//>`}</span>`}<//>
    ${u.version && u.notes && html`<details><summary>What is new in version ${u.version}</summary><p class="pre">${u.notes}</p></details>`}
    ${u.how === 'self' && u.state !== 'off' && html`
      <${Row} id="update-auto" for="up-auto" label=${android ? 'Load new versions automatically' : 'Install new versions automatically'} hint=${android ? 'Over a connection that does not cost extra. Android always asks you before it installs one.' : 'Loaded over a connection that does not cost extra, and installed when Aerogram starts. Without this you are only told.'}><${Switch} id="up-auto" label="Install new versions automatically" on=${u.automatic} onChange=${(automatic) => ask('setUpdates', { automatic })} /><//>
      <${Row} id="update-channel" label="Which versions" hint=${u.channel === 'beta' ? 'Test versions come earlier and can have faults. When you go back, the version you have stays until a newer normal one is out.' : 'Test versions come earlier and can have faults.'}><${Segmented} label="Which versions" value=${u.channel} onChange=${(channel) => ask('setUpdates', { channel })} options=${[{ v: 'stable', label: 'Normal' }, { v: 'beta', label: 'Test' }]} /><//>`}
  <//>`;
}
const PRIVACY = 'https://aerogram-updates-eo3a.onrender.com/privacy'; // admin/src/privacy.js. Google Play asks for it here and in the store
function About() {
  const [list, setList] = useState(null), [d] = useDevice();
  const show = (e) => { if (e.currentTarget.open && !list) import('../data/licences.js').then((m) => setList(m.LICENCES.filter((x) => !x.on || x.on === platform)), () => setList([])); };
  return html`
    <${Row} id="version" label=${`Aerogram ${state.version && state.version !== 'live' ? state.version : ''}`} hint=${platform === 'android' ? `For Android${d?.webview ? `, with WebView ${d.webview}` : ''}` : 'For Windows'}><//>
    <${Updates} />
    <${Group} title="What is stored where"><dl class="where" data-row="stored">${WHERE.filter(([k]) => k !== 'New versions' || ui.update?.how !== 'store').map(([k, v]) => html`<div key=${k}><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>
      <p><a class="btn line" data-row="privacy" href=${PRIVACY} target="_blank" rel="noopener noreferrer"><span>Privacy policy</span></a></p><//>
    <${Group} title="Licences"><p class="mute">Aerogram uses free software by other people. Thank you.</p>
      <details data-row="licences" onToggle=${show}><summary>Show the programs and their licences</summary>
        ${!list ? html`<${Busy}>One moment<//>` : html`<ul class="lic">${list.map((x) => html`<li key=${x.name}><details><summary>${x.name}<small>${[x.use, x.licence].join(', ')}</small></summary><pre>${x.text}</pre></details></li>`)}</ul>`}</details><//>`;
}

// --- the dialog ------------------------------------------------------------------------------------
const PAGES = { general: General, mail: MailSection, accounts: Accounts, compose: Writing, categories: Categories, rules: Rules, templates: Templates, junk: Junk, calendar: CalendarSection, keys: Keys, device: Device, about: About };
let jump = null; // set while Preferences is open, so a second request moves to the section instead of stacking dialogs

function Preferences({ start, account, close }) {
  useApp();
  const phone = useMedia(PHONE);
  const [at, setAt] = useState({ section: start || null, sub: account || null, row: null }), [q, setQ] = useState('');
  const page = useRef(), nav = useRef(), title = useRef(), first = useRef(true);
  const section = SECTIONS.find((s) => s.id === at.section) || (phone ? null : SECTIONS[0]);
  const go = (id, row = null, sub = null) => setAt({ section: id, sub, row });
  const acc = section?.id === 'accounts' && at.sub ? byId('accounts', at.sub) : null;
  useEffect(() => { jump = (id, sub) => go(id, null, sub); return () => { jump = null; }; }, []);
  // A new page starts at its top; a search hit is brought into view and marked for a moment.
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
    const row = at.row && page.current?.querySelector(`[data-row="${at.row}"]`);
    if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('hit'); setTimeout(() => row.classList.remove('hit'), 1800); }
    if (first.current) { first.current = false; return; }
    if (phone || at.sub) title.current?.focus({ preventScroll: true });
  }, [at.section, at.sub, at.row]);
  useEffect(() => { if (!state.accounts.length) close(); }, [!state.accounts.length]); // the last mailbox was removed: the first screen is behind this
  if (!state.accounts.length) return null;

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length ? INDEX.filter(([sec, , label, more]) => { const text = `${SECTIONS.find((s) => s.id === sec).name} ${label} ${more}`.toLowerCase(); return words.every((w) => text.includes(w)); }) : null;
  const arrows = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    const all = [...nav.current.querySelectorAll('li button')], i = all.indexOf(document.activeElement);
    e.preventDefault();
    if (i + step < 0) nav.current.querySelector('input').focus(); else all[Math.min(all.length - 1, i + step)]?.focus();
  };
  const Page = section && PAGES[section.id];
  const back = acc ? () => go('accounts') : phone && section ? () => go(null) : null;
  const heading = acc ? acc.label : section?.name;
  const head = phone && section
    ? html`<header class="dhead"><${IconBtn} n="arrow-left" label=${acc ? 'Back to accounts' : 'Back to all preferences'} onClick=${back} /><h2 ref=${title} tabindex="-1" class="clip">${heading}</h2><${IconBtn} n="x" label="Close" onClick=${() => close()} /></header>`
    : html`<${DialogHead} title="Preferences" onClose=${() => close()} />`;
  return html`${head}<div class="cols">
    ${(!phone || !section) && html`<nav ref=${nav} aria-label="Preferences sections" onKeyDown=${arrows}>
      <div class="seek"><${Icon} n="search" size=${16} /><input type="search" aria-label="Search preferences" placeholder="Search" autocomplete="off" value=${q} onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && hits?.[0]) go(hits[0][0], hits[0][1]); if (e.key === 'Escape' && q) { e.preventDefault(); e.stopPropagation(); setQ(''); } }} /></div>
      <ul class="scroll-y">${hits ? hits.map(([sec, row, label]) => html`<li key=${`${sec}-${label}`}><button type="button" class="found" onClick=${() => go(sec, row)}><span>${label}<small>${SECTIONS.find((s) => s.id === sec).name}</small></span></button></li>`)
        : SECTIONS.map((s) => html`<li key=${s.id}><button type="button" class=${!phone && s === section ? 'on' : ''} aria-current=${!phone && s === section ? 'page' : undefined} onClick=${() => go(s.id)}><${Icon} n=${s.icon} /><span>${s.name}</span>${phone && html`<${Icon} n="chevron-right" size=${16} />`}</button></li>`)}
        ${hits && !hits.length && html`<li class="none">Nothing found for "${q.trim()}".</li>`}</ul></nav>`}
    ${section && html`<div class="page scroll-y" ref=${page}>
      ${!phone && html`<div class="ptitle">${acc && html`<${IconBtn} n="arrow-left" label="Back to accounts" onClick=${back} />`}<h3 ref=${title} tabindex="-1">${heading}</h3></div>`}
      <${Page} key=${section.id} go=${go} sub=${at.sub} open=${(id) => go('accounts', null, id)} /></div>`}
  </div>`;
}

/** Open Preferences, at a section or at the start. With 'accounts' the id of one account can follow. */
export function openSettings(section, account = null) {
  const id = SECTIONS.some((s) => s.id === section) ? section : null;
  if (jump) { if (id) jump(id, account); return; }
  openDialog((close) => html`<${Preferences} start=${id} account=${account} close=${close} />`, { label: 'Preferences', width: 940, cls: 'set set-prefs' });
}
export const openCategoryManager = () => openSettings('categories');

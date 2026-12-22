// Adding and removing mail accounts, plus the small account parts Preferences shares.
import { html, useState, useEffect, useRef, Icon, Btn, ProviderMark, Switch, Select, Field, DialogHead, openDialog, confirmDialog, closeAll, toast, cx } from '../lib/ui.js';
import { state, ui, setUI, subscribe, transact, uid, byId } from '../store.js';
import { goTo, pruneRules } from '../actions.js';
import { folderExists } from '../select.js';
import { PROVIDERS, providerById, discover } from '../data/providers.js';
import { HOUR, MIN, at, fmtWeekdayLong, fmtTime } from '../lib/dates.js';

// --- shared with Preferences ----------------------------------------------------------------------
export const COLORS = [
  ['#0a63c9', 'Blue'], ['#1d3f8f', 'Navy'], ['#0e7490', 'Teal'], ['#0f766e', 'Pine'], ['#17693a', 'Green'], ['#4d7c0f', 'Olive'], ['#a16207', 'Ochre'],
  ['#b45309', 'Amber'], ['#c8202f', 'Red'], ['#b02a6b', 'Rose'], ['#7c3aad', 'Purple'], ['#5b3fd6', 'Violet'], ['#6b4f3a', 'Brown'], ['#475569', 'Slate'],
];
/** Row of colour choices. `taken` colours are left out unless one of them is the current value. */
export function Swatches({ value, onChange, label = 'Colour', taken = [] }) {
  const free = COLORS.filter(([c]) => c === value || !taken.includes(c));
  const list = free.some(([c]) => c === value) || !value ? free : [[value, 'Current colour'], ...free];
  const keys = (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...e.currentTarget.children], here = all.indexOf(e.target.closest('button'));
    all[(here + step + all.length) % all.length]?.focus(); // Enter or Space picks it
  };
  const at = Math.max(0, list.findIndex(([c]) => c === value));
  return html`<div class="set-swatches" role="radiogroup" aria-label=${label} onKeyDown=${keys}>${list.map(([c, name], i) => html`
    <button type="button" key=${c} role="radio" tabindex=${i === at ? 0 : -1} aria-checked=${String(c === value)} aria-label=${name} title=${name} style=${{ background: c }} onClick=${() => onChange(c)}>${c === value && html`<${Icon} n="check" size=${16} />`}</button>`)}</div>`;
}

/** How an account is connected, in a few words. */
export function connection(account) {
  const p = providerById(account.provider);
  return p.api || (p.bridge ? 'IMAP through Proton Mail Bridge' : p.auth === 'server' ? 'Exchange' : 'IMAP');
}
export const serverLine = (s) => (s?.host ? `${s.host}, port ${s.port}, ${s.security}` : 'Not set');

/** Remove an account with its messages, calendars and events. One Undo brings everything back. */
export function dropAccount(id, { contact } = {}) {
  const acc = byId('accounts', id), rest = state.accounts.filter((a) => a.id !== id);
  if (!acc || !rest.length) return;
  const cals = state.calendars.filter((c) => c.account === id).map((c) => c.id), folders = (acc.folders || []).map((f) => f.id);
  const open = new Set(ui.composers.filter((c) => c.draft.account === id).map((c) => c.draft.id));
  if (open.size) setUI({ composers: ui.composers.map((c) => (open.has(c.draft.id) ? { ...c, draft: { ...c.draft, account: rest[0].id } } : c)) });
  transact(`${acc.label || acc.email} removed`, (t) => {
    // A message still being written moves to another account instead of disappearing.
    state.messages.filter((m) => m.account === id).forEach((m) => (open.has(m.id) ? t.set('messages', m.id, { account: rest[0].id }) : t.remove('messages', m.id)));
    state.events.filter((e) => cals.includes(e.calendar)).forEach((e) => t.remove('events', e.id));
    cals.forEach((c) => t.remove('calendars', c));
    pruneRules(t, (a) => a.do === 'move' && folders.includes(a.value));
    // A rule for mail in this account has nothing left to look at.
    for (const r of state.rules) {
      const here = (c) => c.field === 'account' && c.value === id, off = r.match === 'any' ? r.when.length > 0 && r.when.every(here) : r.when.some(here);
      if (off && r.on) t.set('rules', r.id, { on: false });
    }
    if (contact) t.remove('contacts', contact);
    t.remove('accounts', id);
  });
  if (ui.thread && !state.messages.some((m) => m.thread === ui.thread || m.id === ui.thread)) setUI({ thread: null, picked: [], reading: false });
}
export async function removeAccount(id) {
  const acc = byId('accounts', id), count = state.messages.filter((m) => m.account === id).length;
  const ok = await confirmDialog({ title: `Remove ${acc.label || acc.email}?`, text: `${count === 1 ? 'One message' : `${count} messages`} and the calendars and events of ${acc.email} will leave this app. Nothing is deleted at ${providerById(acc.provider).name}.`, ok: 'Remove account', danger: true });
  if (ok) dropAccount(id);
  return ok;
}
// If the place on screen disappears (account removed, folder deleted or its creation undone), show the common inbox.
subscribe(() => {
  if (!state) return;
  const { account, folder, category } = ui.loc;
  if ((account !== 'all' && !byId('accounts', account)) || (category ? !byId('categories', category) : folder && !folderExists(state, folder)))
    setUI({ loc: { account: account !== 'all' && byId('accounts', account) ? account : 'all', folder: 'inbox' }, before: null, thread: null, picked: [], reading: false });
});

// --- the sample mailbox ---------------------------------------------------------------------------
export const RANGES = [{ v: 'month', label: 'Last month' }, { v: 'quarter', label: 'Last 3 months' }, { v: 'year', label: 'Last year' }, { v: 'all', label: 'All mail' }];

function sampleMailbox(acc) {
  const first = acc.name.split(' ')[0], me = { name: acc.name, email: acc.email }, p = providerById(acc.provider), now = Date.now();
  const practice = at(2, 19), cal = { id: uid('cal'), account: acc.id, name: acc.label, color: acc.color, visible: true };
  const elin = { name: 'Elin Strand', email: 'elin.strand@harbourchoir.example' };
  const msg = (from, subject, date, body, extra) => ({
    id: uid('m'), account: acc.id, folder: 'inbox', thread: uid('t'), from, to: [me], cc: [], bcc: [], subject, html: body, date,
    unread: true, flagged: false, pinned: false, importance: 'normal', categories: [], bucket: 'focused', tab: 'primary', attachments: [], ...extra,
  });
  return {
    messages: [
      msg({ name: 'Aerogram', email: 'hello@aerogram.example', color: '#1a43a8', square: true }, `Your ${acc.label} mailbox is ready`, now - MIN,
        `<p>Hi ${first},</p><p>This is a sample mailbox for ${acc.email}. The preview did not contact ${p.name}, so the messages here are made up and nothing you write leaves your browser.</p><p>A few things to try:</p><ul><li>Write to one of your other addresses. The message arrives there.</li><li>Create a rule from a message, then run it on the inbox.</li><li>Add a signature for this account in Preferences.</li></ul>`),
      msg(elin, `Choir practice moves to ${fmtWeekdayLong(practice)}`, now - 2 * HOUR,
        `<p>Hi ${first},</p><p>The school needs the hall this week, so we sing on ${fmtWeekdayLong(practice)} at ${fmtTime(practice)} instead. Same room, side entrance.</p><p>Could you bring the folder with the spring programme? I think it went home with you.</p><p>Elin</p>`),
      msg({ name: 'Harbour Library', email: 'loans@harbourlibrary.example', color: '#0e7490', square: true }, 'Two loans are due next week', at(-1, 9, 5),
        `<p>Hello ${first},</p><p>These loans are due back in seven days:</p><ul><li>Building with Larch</li><li>A Field Guide to Coastal Birds</li></ul><p>Nobody is waiting for either of them, so you can renew both once more.</p><p>Harbour Library</p>`, { bucket: 'other', tab: 'updates', unread: false }),
      msg({ name: 'Hollow Oak Books', email: 'news@hollowoakbooks.example', color: '#6b4f3a', square: true }, 'New on the shelves this month', at(-3, 16, 20),
        '<p>Twelve new titles arrived this week, among them three on joinery and a reprint of the old harbour maps.</p><p>We are open until eight on Thursdays, and the kettle is on.</p>', { bucket: 'other', tab: 'promotions', unsubscribe: true }),
    ],
    calendar: cal,
    event: { id: uid('e'), calendar: cal.id, title: 'Choir practice', start: practice, end: practice + 1.5 * HOUR, allDay: false, location: 'School hall, side entrance', online: false, notes: '', guests: [], organizer: null, response: null, reminder: 30, repeat: null },
    contact: { id: uid('p'), name: elin.name, email: elin.email, emails: [{ label: 'Home', value: elin.email }], phones: [{ label: 'Mobile', value: '555 0187' }], company: 'Harbour Choir', title: '', birthday: '', address: '', notes: '', favourite: false, groups: [] },
  };
}
function addAccount({ account, box }) {
  closeAll();
  transact(`${account.label} added`, (t) => {
    t.add('accounts', account);
    box.messages.forEach((m) => t.add('messages', m));
    if (account.sync.calendar) { t.add('calendars', box.calendar); t.add('events', box.event); }
    if (account.sync.contacts && !state.contacts.some((c) => c.email === box.contact.email)) t.add('contacts', box.contact);
  }, { quiet: true });
  goTo({ account: account.id, folder: 'inbox' });
  toast(`${account.email} added`, { icon: 'check', action: 'Undo', onAction: () => dropAccount(account.id, { contact: box.contact.id }) });
}

// --- the dialog -----------------------------------------------------------------------------------
const valid = (email) => /^[^\s@<>(),;:"]+@[^\s@]+$/.test(email.trim()) && !!discover(email);
const known = (email) => state.accounts.find((a) => a.email.toLowerCase() === email.trim().toLowerCase());
const SECURITY = [{ v: 'SSL/TLS', label: 'SSL/TLS' }, { v: 'STARTTLS', label: 'STARTTLS' }];
const USUAL = { imap: { 'SSL/TLS': 993, STARTTLS: 143 }, smtp: { 'SSL/TLS': 465, STARTTLS: 587 } };
const badServer = (s) => (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(s.host.trim()) ? 'Enter a server name, such as imap.company.example.' : !(+s.port >= 1 && +s.port <= 65535) ? 'The port is a number from 1 to 65535.' : '');

/** Server settings to start from: the provider's own, or a guess from the address. */
function serversFor(p, email) {
  const f = discover(email), domain = email.trim().toLowerCase().split('@')[1];
  if (p.imap.host) return { imap: { ...p.imap }, smtp: { ...p.smtp }, guessed: false };
  if (p.id === 'exchange') return { imap: { ...p.imap, host: `mail.${domain}` }, smtp: { ...p.smtp, host: `mail.${domain}` }, guessed: true };
  return { imap: { ...f.imap }, smtp: { ...f.smtp }, guessed: f.guessed };
}
function freeLabel(p, email) {
  const domain = email.trim().toLowerCase().split('@')[1].split('.')[0];
  const base = ['imap', 'exchange', 'microsoft365'].includes(p.id) ? domain[0].toUpperCase() + domain.slice(1) : p.name.replace(/( Mail|\.com)$/, '');
  const used = state.accounts.map((a) => a.label.toLowerCase());
  let label = base, i = 2;
  while (used.includes(label.toLowerCase())) label = `${base} ${i++}`;
  return label;
}

function ServerFields({ id, title, kind, value, error, onChange }) {
  const security = (v) => onChange({ ...value, security: v, port: Object.values(USUAL[kind]).includes(+value.port) ? USUAL[kind][v] : value.port });
  return html`<fieldset class="srv"><legend>${title}</legend>
    <${Field} label="Server" for=${`${id}-host`}><input id=${`${id}-host`} type="text" spellcheck="false" autocapitalize="none" autocomplete="off" placeholder=${`${kind}.company.example`} value=${value.host} aria-invalid=${error ? 'true' : undefined} aria-describedby=${error ? `${id}-err` : undefined} onInput=${(e) => onChange({ ...value, host: e.target.value })} /><//>
    <${Field} label="Port" for=${`${id}-port`}><input id=${`${id}-port`} type="text" inputmode="numeric" autocomplete="off" value=${value.port} onInput=${(e) => onChange({ ...value, port: e.target.value.replace(/\D/g, '').slice(0, 5) })} /><//>
    <${Field} label="Security" for=${`${id}-sec`}><${Select} id=${`${id}-sec`} value=${value.security} options=${SECURITY} onChange=${security} /><//>
    ${error && html`<p class="err" id=${`${id}-err`} role="alert">${error}</p>`}
  </fieldset>`;
}

const Preview = ({ children }) => html`<p class="note"><${Icon} n="info" /><span>${children}</span></p>`;

function AddAccount({ close, onReady }) {
  const [step, setStep] = useState('address'); // address | sign-in | servers | options | adding
  const [email, setEmail] = useState('');
  const [picked, setPicked] = useState(null);
  const [error, setError] = useState('');
  const [srv, setSrv] = useState(null);
  const [srvError, setSrvError] = useState({});
  const [opts, setOpts] = useState(null);
  const [done, setDone] = useState(0);
  const field = useRef(), body = useRef(), moved = useRef(false);
  const address = email.trim(), found = valid(email) ? discover(email) : null, twin = known(email);
  const p = picked ? providerById(picked) : found?.provider;

  // Each step starts at its first control, so the keyboard and screen readers follow along.
  useEffect(() => {
    if (!moved.current) { moved.current = true; return; }
    if (body.current) body.current.scrollTop = 0;
    (step === 'address' ? field.current : document.querySelector('.set-add .step-title'))?.focus();
  }, [step]);

  const steps = [
    { label: 'Folders', done: 'Folders set up' },
    { label: `Mail, ${RANGES.find((r) => r.v === opts?.range)?.label.toLowerCase()}`, done: '4 sample messages' },
    opts?.calendar && { label: 'Calendar', done: 'Calendar with one event' },
    opts?.contacts && { label: 'Contacts', done: 'One contact' },
  ].filter(Boolean);
  useEffect(() => {
    if (step !== 'adding' || done >= steps.length) return;
    const t = setTimeout(() => setDone(done + 1), done ? 480 : 650);
    return () => clearTimeout(t);
  }, [step, done]);
  const ready = step === 'adding' && done >= steps.length;
  useEffect(() => {
    if (!ready) return;
    const account = {
      id: uid('acc'), provider: p.id, label: opts.label.trim() || freeLabel(p, address), name: state.accounts[0].name, email: address, color: opts.color, signature: '', folders: [],
      autoReply: { on: false, start: null, end: null, message: '' }, sync: { range: opts.range, calendar: opts.calendar, contacts: opts.contacts },
      ...(p.auth !== 'oauth' && { servers: { imap: { ...srv.imap, port: +srv.imap.port }, smtp: { ...srv.smtp, port: +srv.smtp.port } } }),
    };
    onReady({ account, box: sampleMailbox(account) });
    document.querySelector('.set-add [data-done]')?.focus();
  }, [ready]);

  const connect = (id) => {
    const q = id ? providerById(id) : p;
    if (!address) { setError(q ? '' : 'Enter the address of the mailbox you want to add.'); field.current.focus(); return; }
    if (!valid(email)) { setError('Enter a full address, such as name@company.example.'); field.current.focus(); return; }
    if (twin) { field.current.focus(); return; }
    setError(''); setSrvError({});
    setSrv(serversFor(q, email));
    setOpts(null);
    setStep(q.auth === 'oauth' ? 'sign-in' : 'servers');
  };
  const toOptions = () => {
    if (step === 'servers') {
      const bad = { imap: badServer(srv.imap), smtp: badServer(srv.smtp) };
      setSrvError(bad);
      if (bad.imap || bad.smtp) { document.getElementById(bad.imap ? 'in-host' : 'out-host')?.focus(); return; }
    }
    const used = state.accounts.map((a) => a.color.toLowerCase());
    if (!opts) setOpts({ label: freeLabel(p, address), color: !used.includes(p.color) ? p.color : COLORS.find(([c]) => !used.includes(c))?.[0] || p.color, range: 'quarter', calendar: true, contacts: true });
    setStep('options');
  };
  const submit = (e) => {
    e.preventDefault();
    if (step === 'address') connect();
    else if (step === 'sign-in' || step === 'servers') toOptions();
    else if (step === 'options') { setDone(0); setStep('adding'); }
    else if (ready) close();
  };
  const back = () => setStep(step === 'options' ? (p.auth === 'oauth' ? 'sign-in' : 'servers') : 'address');
  const type = (v) => {
    setEmail(v); setError('');
    const f = valid(v) && discover(v);
    if (f && !f.guessed) setPicked(null); // a known domain decides
  };
  const pick = (id) => { setPicked(id); connect(id); };
  const title = { address: 'Add account', 'sign-in': `Connect ${p?.name}`, servers: p?.id === 'imap' ? 'Mail servers' : `Connect ${p?.name}`, options: 'What to sync', adding: ready ? 'Mailbox added' : 'Adding the mailbox' }[step];
  const problem = twin ? `${twin.email} is already added${twin.label ? ` as ${twin.label}` : ''}.` : error;

  return html`<${DialogHead} title="Add account" onClose=${() => close()} />
  <form onSubmit=${submit} novalidate>
    <div class="dbody" ref=${body}>
      ${step !== 'address' && html`<div class="who"><${ProviderMark} account=${opts ? { provider: p.id, color: opts.color } : undefined} provider=${p.id} size=${32} /><div><h3 class="step-title" tabindex="-1">${title}</h3><small class="clip">${address}</small></div></div>`}

      ${step === 'address' && html`
        <${Field} label=${picked && !address ? `Email address for ${providerById(picked).name}` : 'Email address'} for="add-email">
          <div class="addr"><input id="add-email" ref=${field} type="email" data-autofocus autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="name@company.example" value=${email} aria-invalid=${problem ? 'true' : undefined} aria-describedby="add-note" onInput=${(e) => type(e.target.value)} />${p && html`<${ProviderMark} provider=${p.id} size=${22} />`}</div>
          <p id="add-note" class=${problem ? 'err' : 'say'} aria-live="polite">${problem || (!found ? (picked ? `Type the address you use with ${p.name}.` : 'The mail service is recognised from the address. You can also choose it below.')
            : picked || !found.guessed ? `${p.name}. ${p.auth === 'oauth' ? 'You sign in on its own page.' : p.bridge ? 'Connects through Proton Mail Bridge on this computer.' : p.auth === 'server' ? 'Connects to your company server.' : 'Connects with IMAP and SMTP.'}`
            : `${found.provider.name}. Server names are guessed from ${address.split('@')[1]}, and you can correct them.`)}</p>
        <//>
        <div class="grid" role="group" aria-label="Mail services">${PROVIDERS.map((x) => html`
          <button type="button" key=${x.id} class=${cx('prov', p?.id === x.id && 'on')} aria-pressed=${String(p?.id === x.id)} onClick=${() => pick(x.id)}><${ProviderMark} provider=${x.id} size=${30} /><span><b>${x.name}</b><small>${x.hint}</small></span></button>`)}</div>`}

      ${step === 'sign-in' && html`
        <p>In the full app, ${p.name} opens its own sign-in page and asks you to allow Aerogram. Your password goes to ${p.name} only, and Aerogram never sees it.</p>
        <div><h4>Aerogram asks for access to</h4>
          <ul class="scopes">
            <li><${Icon} n="mail" />Read, send and sort your mail</li>
            <li><${Icon} n="folder" />See and change your folders</li>
            <li><${Icon} n="book-user" />Read and save your contacts</li>
            <li><${Icon} n="calendar" />Read and change your calendars</li>
          </ul></div>
        <${Preview}>This preview does not contact ${p.name}. It adds a sample mailbox for ${address} instead.<//>`}

      ${step === 'servers' && html`
        ${p.bridge && html`<p>Proton Mail is encrypted on your own computer. Mail apps reach it through Proton Mail Bridge, which has to be installed and running here. These are the local addresses Bridge uses.</p>`}
        ${p.appPassword && html`<p>${p.name} lets mail apps in with an app password, which you create in the security settings of your account there. The full app asks for it when it connects. This preview never does.</p>`}
        ${p.auth === 'server' && html`<p>Ask your IT department for these names if you do not know them.</p>`}
        ${srv.guessed && html`<p class="note"><${Icon} n="wand-sparkles" /><span>These servers are guessed from ${address.split('@')[1]}. Check them with your mail provider.</span></p>`}
        <${ServerFields} id="in" title="Incoming mail (IMAP)" kind="imap" value=${srv.imap} error=${srvError.imap} onChange=${(imap) => { setSrv({ ...srv, imap }); setSrvError({ ...srvError, imap: '' }); }} />
        <${ServerFields} id="out" title="Outgoing mail (SMTP)" kind="smtp" value=${srv.smtp} error=${srvError.smtp} onChange=${(smtp) => { setSrv({ ...srv, smtp }); setSrvError({ ...srvError, smtp: '' }); }} />
        <${Preview}>This preview does not contact ${p.id === 'imap' || p.id === 'exchange' ? 'these servers' : p.name}. It adds a sample mailbox for ${address} instead.<//>`}

      ${step === 'options' && html`
        <${Field} label="Account name" for="add-label" hint="Shown in the folder list."><input id="add-label" type="text" maxlength="40" autocomplete="off" value=${opts.label} onInput=${(e) => setOpts({ ...opts, label: e.target.value })} /><//>
        <div class="field"><label>Colour</label><${Swatches} value=${opts.color} taken=${state.accounts.map((a) => a.color.toLowerCase())} onChange=${(color) => setOpts({ ...opts, color })} label="Account colour" /></div>
        <div class="rows">
          <div class="set-row"><label for="add-range">Mail to keep on this device</label><${Select} id="add-range" value=${opts.range} options=${RANGES} onChange=${(range) => setOpts({ ...opts, range })} /></div>
          <div class="set-row"><label for="add-cal">Calendar</label><${Switch} id="add-cal" label="Sync calendar" on=${opts.calendar} onChange=${(calendar) => setOpts({ ...opts, calendar })} /></div>
          <div class="set-row"><label for="add-con">Contacts</label><${Switch} id="add-con" label="Sync contacts" on=${opts.contacts} onChange=${(contacts) => setOpts({ ...opts, contacts })} /></div>
        </div>`}

      ${step === 'adding' && html`<ul class="prog" aria-live="polite">${steps.map((s, i) => html`<li key=${s.label} class=${i < done ? 'done' : i === done ? 'now' : ''}><${Icon} n=${i < done ? 'circle-check' : i === done ? 'refresh-cw' : 'circle'} /><span>${i < done ? s.done : s.label}</span></li>`)}</ul>`}
    </div>
    <footer class="dfoot">
      ${step === 'address' && html`<${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">Continue<//>`}
      ${(step === 'sign-in' || step === 'servers') && html`<${Btn} onClick=${back}>Back<//><${Btn} kind="solid" type="submit">Add sample mailbox<//>`}
      ${step === 'options' && html`<${Btn} onClick=${back}>Back<//><${Btn} kind="solid" type="submit">Add account<//>`}
      ${step === 'adding' && html`<${Btn} kind="solid" type="submit" data-done disabled=${!ready}>Done<//>`}
    </footer>
  </form>`;
}

/** Add a mail account, step by step. Closing it before the progress list has finished adds nothing. */
export function openAddAccount() {
  let ready = null;
  openDialog((close) => html`<${AddAccount} close=${close} onReady=${(r) => { ready = r; }} />`, { label: 'Add account', width: 640, cls: 'set set-add', onClose: () => { if (ready) addAccount(ready); } });
}

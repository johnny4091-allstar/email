// Adding and removing mail accounts, plus the small account parts Preferences shares.
import { html, useState, useEffect, useRef, Icon, Btn, ProviderMark, Switch, Select, Field, DialogHead, openDialog, confirmDialog, closeAll, toast, cx } from '../lib/ui.js';
import { state, ui, setUI, subscribe, transact, uid, byId } from '../store.js';
import { backend, platform, shell } from '../backend.js';
import { ask, delivered, reasonOf } from '../live.js';
import { goTo, pruneRules } from '../actions.js';
import { folderExists } from '../select.js';
import { PROVIDERS, providerById, discover, settingsFor } from '../data/providers.js';
import { HOUR, MIN, at, fmtWeekdayLong, fmtTime } from '../lib/dates.js';
import { COLORS, Connecting, DAV, badServer, dav, fieldOf, firstChoices, freeLabel, known, secretName, serversFor, signInName, taken, valid } from './connect.js';

// --- shared with Preferences ----------------------------------------------------------------------
export { COLORS };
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
  if (p.api && account.signIn === 'password') return 'IMAP with an app password';
  return p.api || (p.bridge ? 'IMAP through Proton Mail Bridge' : p.auth === 'server' ? 'Exchange' : 'IMAP');
}
export const serverLine = (s) => (s?.host ? `${s.host}, port ${s.port}, ${s.security}` : 'Not set');

/** Rules let go of an account and its folders. One for mail in this account has nothing left to look at. */
function leaveRules(t, id, folders) {
  pruneRules(t, (a) => a.do === 'move' && folders.includes(a.value));
  for (const r of state.rules) {
    const here = (c) => c.field === 'account' && c.value === id, off = r.match === 'any' ? r.when.length > 0 && r.when.every(here) : r.when.some(here);
    if (off && r.on) t.set('rules', r.id, { on: false });
  }
}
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
    leaveRules(t, id, folders);
    if (contact) t.remove('contacts', contact);
    t.remove('accounts', id);
  });
  if (ui.thread && !state.messages.some((m) => m.thread === ui.thread || m.id === ui.thread)) setUI({ thread: null, picked: [], reading: false });
}
/** Apps: gone from this device, and there is no Undo. */
async function removeForGood(acc) {
  const p = providerById(acc.provider), rest = state.accounts.find((a) => a.id !== acc.id), mine = (c) => c.draft.account === acc.id, writing = ui.composers.filter(mine).map((c) => c.draft.id);
  const waiting = state.messages.filter((m) => m.account === acc.id && ['outbox', 'scheduled'].includes(m.folder)).length;
  const ok = await confirmDialog({ title: `Remove ${acc.label || acc.email}?`, text: [
    `The mail, calendars and contacts of ${acc.email} leave this app. Nothing is deleted at ${placeName(p, acc)}.`,
    acc.provider === 'gmail' && acc.signIn === 'oauth' && 'Google withdraws the access of this app everywhere, so on your other devices you have to sign in again.',
    waiting && `${waiting === 1 ? 'One message that waits' : `${waiting} messages that wait`} to be sent will not go out.`,
    writing.length && !rest && 'The message you are writing is lost.',
    'This cannot be undone, but you can add the mailbox again at any time.',
  ].filter(Boolean).join(' '), ok: 'Remove account', danger: true });
  if (!ok || !byId('accounts', acc.id)) return false;
  if (writing.length) {
    setUI({ composers: rest ? ui.composers.map((c) => (mine(c) ? { ...c, draft: { ...c.draft, account: rest.id } } : c)) : ui.composers.filter((c) => !mine(c)) });
    if (rest) transact(null, (t) => writing.filter((x) => byId('messages', x)).forEach((x) => t.set('messages', x, { account: rest.id })));
    await delivered();
  }
  const done = toast(`Removing ${acc.email}`, { icon: 'refresh-cw', ms: 60000 }), folders = (byId('accounts', acc.id)?.folders || []).map((f) => f.id), r = await ask('removeAccount', { id: acc.id });
  done();
  if (!r) return false;
  transact(null, (t) => leaveRules(t, acc.id, folders));
  toast(`${acc.email} is no longer in this app`, { icon: 'check' });
  return true;
}
/** The provider by name, or the domain where nobody knows a name. */
const placeName = (p, acc) => (['imap', 'exchange'].includes(p.id) ? acc.email.split('@')[1] : p.name);
export async function removeAccount(id) {
  if (backend) return removeForGood(byId('accounts', id));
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
const SECURITY = [{ v: 'SSL/TLS', label: 'SSL/TLS' }, { v: 'STARTTLS', label: 'STARTTLS' }];
const USUAL = { imap: { 'SSL/TLS': 993, STARTTLS: 143 }, smtp: { 'SSL/TLS': 465, STARTTLS: 587 } };

function ServerFields({ id, title, kind, value, error, onChange }) {
  const security = (v) => onChange({ ...value, security: v, port: Object.values(USUAL[kind]).includes(+value.port) ? USUAL[kind][v] : value.port });
  return html`<fieldset class="srv"><legend>${title}</legend>
    <${Field} label="Server" for=${`${id}-host`}><input id=${`${id}-host`} type="text" spellcheck="false" autocapitalize="none" autocomplete="off" placeholder=${`${kind}.company.example`} value=${value.host} aria-invalid=${error ? 'true' : undefined} aria-describedby=${error ? `${id}-err` : undefined} onInput=${(e) => onChange({ ...value, host: e.target.value })} /><//>
    <${Field} label="Port" for=${`${id}-port`}><input id=${`${id}-port`} type="text" inputmode="numeric" autocomplete="off" value=${value.port} onInput=${(e) => onChange({ ...value, port: e.target.value.replace(/\D/g, '').slice(0, 5) })} /><//>
    <${Field} label="Security" for=${`${id}-sec`}><${Select} id=${`${id}-sec`} value=${value.security} options=${SECURITY} onChange=${security} /><//>
    ${error && html`<p class="err" id=${`${id}-err`} role="alert">${error}</p>`}
  </fieldset>`;
}

/** The address with a hint, and the mail services to pick from. `ways` is what the engine says about them (apps). */
export function Address({ field, email, picked, problem, ways, services = PROVIDERS, cls = 'grid', busy, onType, onPick, children }) {
  const address = email.trim(), found = valid(email) ? discover(email) : null, p = picked ? providerById(picked) : found?.provider, way = p && ways?.[p.id];
  const how = !p ? '' : way?.cannot ? 'It cannot be added yet. Continue to read why.' : p.auth === 'oauth' && way?.signIn !== false ? 'You sign in on its own page.' : p.bridge ? 'Connects through Proton Mail Bridge on this computer.' : p.auth === 'server' ? 'Connects to your company server.' : p.auth === 'oauth' || p.appPassword ? 'Connects with an app password.' : 'Connects with IMAP and SMTP.';
  const note = problem || (!found ? (picked ? `Type the address you use with ${p.name}.` : 'The mail service is recognised from the address. You can also choose it below.')
    : picked || !found.guessed ? `${p.name}. ${backend || !p.appPassword ? how : 'Connects with IMAP and SMTP.'}`
    : backend ? `The mail servers of ${address.split('@')[1]} are looked up in the next step.` : `${found.provider.name}. Server names are guessed from ${address.split('@')[1]}, and you can correct them.`);
  return html`
    <${Field} label=${picked && !address ? `Email address for ${providerById(picked).name}` : 'Email address'} for="add-email">
      <div class="line"><div class="addr"><input id="add-email" ref=${field} type="email" data-autofocus autocomplete=${backend ? 'email' : 'off'} autocapitalize="none" spellcheck="false" enterkeyhint="go" placeholder="name@company.example" value=${email} aria-invalid=${problem ? 'true' : undefined} aria-describedby="add-note" onInput=${(e) => onType(e.target.value)} />${p && html`<${ProviderMark} provider=${p.id} size=${22} />`}</div>${children}</div>
      <p id="add-note" class=${problem ? 'err' : 'say'} aria-live="polite">${note}</p>
    <//>
    <div class=${cls} role="group" aria-label="Mail services">${services.map((x) => html`
      <button type="button" key=${x.id} class=${cx('prov', p?.id === x.id && 'on')} disabled=${busy} aria-pressed=${String(p?.id === x.id)} onClick=${() => onPick(x.id)}><${ProviderMark} provider=${x.id} size=${30} /><span><b>${x.name}</b><small>${ways?.[x.id]?.cannot ? 'Cannot be added here yet' : x.hint}</small></span></button>`)}</div>`;
}
/** Names, colour and what to sync. `can` says whether this mailbox brings a calendar or contacts along. */
function Choices({ opts, onChange, can = () => true, person, why }) {
  return html`
    <${Field} label="Account name" for="add-label" hint="Shown in the folder list."><input id="add-label" type="text" maxlength="40" autocomplete="off" value=${opts.label} onInput=${(e) => onChange({ label: e.target.value })} /><//>
    ${person && html`<${Field} label="Your name" for="add-name" hint="Shown to the people you write to."><input id="add-name" type="text" maxlength="60" autocomplete="off" placeholder=${person} value=${opts.name} onInput=${(e) => onChange({ name: e.target.value })} /><//>`}
    <div class="field"><label>Colour</label><${Swatches} value=${opts.color} taken=${state.accounts.map((a) => a.color.toLowerCase())} onChange=${(color) => onChange({ color })} label="Account colour" /></div>
    <div class="rows">
      <div class="set-row"><label for="add-range">${backend ? 'Mail to fetch in advance' : 'Mail to keep on this device'}</label><${Select} id="add-range" value=${opts.range} options=${RANGES} onChange=${(range) => onChange({ range })} /></div>
      ${can('calendar') && html`<div class="set-row"><label for="add-cal">Calendar</label><${Switch} id="add-cal" label="Sync calendar" on=${opts.calendar} onChange=${(calendar) => onChange({ calendar })} /></div>`}
      ${can('contacts') && html`<div class="set-row"><label for="add-con">Contacts</label><${Switch} id="add-con" label="Sync contacts" on=${opts.contacts} onChange=${(contacts) => onChange({ contacts })} /></div>`}
    </div>
    ${why && html`<small>${why}</small>`}`;
}

const Preview = ({ children }) => html`<p class="tell"><${Icon} n="info" /><span>${children}</span></p>`;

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
    if (!opts) setOpts(firstChoices(p, address));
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
  const problem = twin ? taken(twin) : error;

  return html`<${DialogHead} title="Add account" onClose=${() => close()} />
  <form onSubmit=${submit} novalidate>
    <div class="dbody" ref=${body}>
      ${step !== 'address' && html`<div class="who"><${ProviderMark} account=${opts ? { provider: p.id, color: opts.color } : undefined} provider=${p.id} size=${32} /><div><h3 class="step-title" tabindex="-1">${title}</h3><small class="clip">${address}</small></div></div>`}

      ${step === 'address' && html`<${Address} field=${field} email=${email} picked=${picked} problem=${problem} onType=${type} onPick=${pick} />`}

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
        ${srv.guessed && html`<p class="tell"><${Icon} n="wand-sparkles" /><span>These servers are guessed from ${address.split('@')[1]}. Check them with your mail provider.</span></p>`}
        <${ServerFields} id="in" title="Incoming mail (IMAP)" kind="imap" value=${srv.imap} error=${srvError.imap} onChange=${(imap) => { setSrv({ ...srv, imap }); setSrvError({ ...srvError, imap: '' }); }} />
        <${ServerFields} id="out" title="Outgoing mail (SMTP)" kind="smtp" value=${srv.smtp} error=${srvError.smtp} onChange=${(smtp) => { setSrv({ ...srv, smtp }); setSrvError({ ...srvError, smtp: '' }); }} />
        <${Preview}>This preview does not contact ${p.id === 'imap' || p.id === 'exchange' ? 'these servers' : p.name}. It adds a sample mailbox for ${address} instead.<//>`}

      ${step === 'options' && html`<${Choices} opts=${opts} onChange=${(patch) => setOpts({ ...opts, ...patch })} />`}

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

/**
 * Add a mail account, step by step. `start` may bring { email, provider } to go on from there.
 * In the preview, closing it before the progress list has finished adds nothing.
 */
export function openAddAccount(start) {
  if (backend) return connectMailbox(start);
  let ready = null;
  openDialog((close) => html`<${AddAccount} close=${close} onReady=${(r) => { ready = r; }} />`, { label: 'Add account', width: 640, cls: 'set set-add', onClose: () => { if (ready) addAccount(ready); } });
}

// --- the apps: a real mailbox ------------------------------------------------------------------------
// What happens is in connect.js. A password is typed here and nowhere else, and sent to the engine once.
const the = (word) => `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`, capital = (s) => s[0].toUpperCase() + s.slice(1);
/** A page of the provider, opened in the browser. */
const Web = ({ url, children }) => /^https:\/\//.test(url || '') && html`<a class="btn line small" href=${url} target="_blank" rel="noopener noreferrer"><${Icon} n="external-link" size=${16} /><span>${children}</span></a>`;
const Steps = ({ steps = [], url, label }) => html`${steps.length > 0 && html`<ol class="how">${steps.map((s) => html`<li key=${s}>${s}</li>`)}</ol>`}<div><${Web} url=${url}>${label}<//></div>`;
/** What went wrong and what helps, next to the field it is about. */
export const Trouble = ({ e, id, shown, children }) => e?.message && html`<div class="oops"><p class="err" id=${id} role="alert">${e.message}</p>${e.help && e.help.url !== shown && html`<${Steps} ...${e.help} />`}${children}</div>`;
/** Something is going on. It appears only when it takes longer than a moment. */
export const Busy = ({ children }) => html`<p class="busy" role="status"><${Icon} n="refresh-cw" /><span>${children}</span></p>`;

/** How to get the password this provider wants. */
function PasswordHelp({ name, help = {} }) {
  const app = help.password, always = app?.when === 'always';
  return html`
    ${always && html`<section class="howto"><p>${name} lets mail apps in with ${the(app.name)}, not with your usual password. This is how you get one:</p><${Steps} steps=${app.steps} url=${app.url} label=${`Open the page at ${name}`} /></section>`}
    ${app && !always && html`<details><summary>If you use two-step sign-in, you need ${the(app.name)}</summary><${Steps} steps=${app.steps} url=${app.url} label=${`How it works at ${name}`} /></details>`}
    ${help.enable && html`<details><summary>Access for mail apps may be switched off at ${name}</summary><${Steps} steps=${help.enable.steps} url=${help.enable.url} label=${`How it works at ${name}`} /></details>`}
    ${(help.paid || help.note) && html`<p class="mute">${[help.paid, help.note].filter(Boolean).join(' ')}</p>`}`;
}
const Password = ({ id, label, hint, value, error, shown, onInput }) => html`<${Field} label=${label} for=${id} hint=${hint}>
  <input id=${id} type="password" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" value=${value} aria-invalid=${error?.message ? 'true' : undefined} aria-describedby=${error ? `${id}-err` : undefined} onInput=${(e) => onInput(e.target.value)} /><//>
  <${Trouble} e=${error} id=${`${id}-err`} shown=${shown} />`;
/** Both servers of a mailbox, and the user name. */
function Servers({ of, errors, onChange, userHint = 'Leave it empty to use your address.' }) {
  return html`
    <${ServerFields} id="in" title="Incoming mail (IMAP)" kind="imap" value=${of.imap} error=${errors.imap?.message} onChange=${(imap) => onChange({ imap })} />
    ${errors.imap?.help && html`<${Steps} ...${errors.imap.help} />`}
    <${ServerFields} id="out" title="Outgoing mail (SMTP)" kind="smtp" value=${of.smtp} error=${errors.smtp?.message} onChange=${(smtp) => onChange({ smtp })} />
    ${errors.smtp?.help && html`<${Steps} ...${errors.smtp.help} />`}
    <${Field} label="User name (optional)" for="in-user" hint=${userHint}><input id="in-user" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" value=${of.user} onInput=${(e) => onChange({ user: e.target.value })} /><//>`;
}

/** What the engine can do with each service, asked once. */
let ways = null;
export function useWays() {
  const [now, set] = useState(ways);
  useEffect(() => { if (backend && !ways) backend.call('providers').then((w) => { ways = w; set(w); }, () => {}); }, []);
  return now;
}

/** The mailbox is there and fills. */
function Filling({ j }) {
  const s = ui.status[j.id] || { state: 'syncing' }, n = state.counts?.[j.id]?.inbox?.total ?? 0, bad = ['signin', 'offline', 'error'].includes(s.state), part = s.state === 'syncing' && s.progress != null ? Math.round(s.progress * 100) : null;
  const [notices, setNotices] = useState(null), who = signInName(j.found.provider);
  useEffect(() => { if (platform === 'android') shell.shell?.get?.().then((x) => setNotices(x?.notifications), () => {}); }, []);
  return html`
    <p>${bad ? 'The mailbox is added. You can read what has arrived so far.' : s.state !== 'idle' ? 'You can start reading now. The rest arrives in the meantime.' : n ? 'You can start reading now. The newest mail is here.' : 'Its inbox is empty at the moment. New mail lands there from now on.'}</p>
    <div class="fill" role="status">
      <p class=${cx(bad && 'bad', s.state === 'syncing' && 'now')}><${Icon} n=${bad ? 'triangle-alert' : s.state === 'idle' ? 'circle-check' : 'refresh-cw'} /><span>${bad ? s.text : s.state === 'idle' ? 'Up to date' : `${s.text || 'Fetching your mail'}${part != null ? `, ${part} %` : ''}`}</span>${n > 0 && html`<small class="num">${n === 1 ? 'One message' : `${n.toLocaleString()} messages`} in the inbox</small>`}</p>
      ${part != null && html`<div class="meter" role="progressbar" aria-valuenow=${part} aria-valuemin="0" aria-valuemax="100" aria-label="Mail fetched"><i style=${{ width: `${part}%` }}></i></div>`}</div>
    ${j.busy === 'allow' ? html`<div class="ask"><${Busy}>${who} asks once more, for your ${dav(j.missing)}. Answer in your browser.<//><${Btn} small onClick=${() => j.skip()}>Skip<//></div>`
      : j.missing.length > 0 && html`<div class="ask"><p>Your ${dav(j.missing)} ${j.missing.length > 1 || j.missing[0] === 'contacts' ? 'are' : 'is'} not connected.</p><${Btn} small onClick=${() => j.allow()}>Connect<//></div>`}
    <${Trouble} e=${j.errors.step} />
    ${['ask', 'off'].includes(notices) && html`<div class="ask"><p>Android does not let Aerogram tell you about new mail yet.</p><${Btn} small icon="bell" onClick=${async () => setNotices(await shell.shell.askNotifications())}>Allow<//></div>`}`;
}

function Connect({ j, close }) {
  const [, draw] = useState(0), field = useRef(), body = useRef(), first = useRef(true);
  j.changed = () => draw((n) => n + 1);
  const { step, busy, found, errors, opts } = j, w = useWays(), p = found && providerById(found.provider), who = found && signInName(found.provider), help = found?.help || {}, domain = j.address.split('@')[1];
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (body.current) body.current.scrollTop = 0;
    (step === 'address' ? field.current : body.current?.querySelector(step === 'password' && !matchMedia('(pointer: coarse)').matches ? '#add-pass' : '.step-title'))?.focus();
  }, [step]);
  // What is wrong comes into view, and the keyboard goes to its field.
  useEffect(() => {
    const at = { email: '#add-email', password: '#add-pass', imap: '#in-host', smtp: '#out-host', dav: '#dav-calendar', step: '.oops' }[Object.keys(errors)[0]], el = at && body.current?.querySelector(at);
    if (el) { el.focus?.(); el.scrollIntoView({ block: 'nearest' }); }
  }, [errors]);
  const submit = (e) => {
    e.preventDefault();
    if (busy) return;
    if (step === 'address') j.look(); else if (step === 'sign-in') j.signIn(); else if (step === 'other') j.choices(); else if (step === 'password') j.check(); else if (step === 'options') j.add(); else if (step === 'done') read(); else if (step === 'cannot') j.back();
  };
  const read = () => { const id = j.id; closeAll(); if (byId('accounts', id)) goTo({ account: state.accounts.length > 1 ? id : 'all', folder: 'inbox' }); };
  const patch = (x) => { const errors = { ...j.errors }; for (const k of Object.keys(x)) delete errors[k === 'user' ? 'password' : k]; j.set({ ...x, errors }); };
  const title = { cannot: `${found?.name} cannot be added yet`, 'sign-in': `Connect ${found?.name}`, other: 'This is another address', password: j.form && found?.provider === 'imap' ? 'Password and mail servers' : `Connect ${found?.name}`, options: 'What to sync', done: 'Mailbox added' }[step];
  const noPage = p?.auth === 'oauth' && !found.signIn, label = capital(secretName(help));

  return html`<${DialogHead} title="Add account" onClose=${() => close()} />
  <form onSubmit=${submit} novalidate>
    <div class="dbody" ref=${body}>
      ${step !== 'address' && html`<div class="who"><${ProviderMark} account=${opts ? { provider: p.id, color: opts.color } : undefined} provider=${p.id} size=${32} /><div><h3 class="step-title" tabindex="-1">${title}</h3>${j.address && html`<small class="clip">${j.address}</small>`}</div></div>`}

      ${step === 'address' && html`<${Address} field=${field} email=${j.email} picked=${j.provider} problem=${errors.email?.message} ways=${w} busy=${!!busy} onType=${(v) => j.type(v)} onPick=${(id) => j.pick(id)} />
        ${busy === 'look' && html`<${Busy}>${valid(j.email) ? `Looking up how ${j.email.trim().split('@')[1]} is connected` : 'One moment'}<//>`}<${Trouble} e=${errors.step} />`}

      ${step === 'cannot' && html`<p>${found.cannot}</p>
        ${p.auth === 'oauth' && html`<p>What is missing is not on your side: Microsoft lets in only apps that are registered with it, and this version of Aerogram is not. A later version can bring that. Until then you can read this mailbox on Microsoft's own page and add your other mailboxes here.</p>
          <div><${Web} url=${found.provider === 'outlook' ? 'https://outlook.live.com/' : 'https://outlook.office.com/'}>Open Outlook in the browser<//></div>`}
        ${found.source !== 'table' && domain && html`<p class="mute">Your organisation may also run a mail server of its own. If you know its names, you can <button type="button" class="link" onClick=${() => j.look('imap')}>enter them yourself</button>.</p>`}`}

      ${step === 'sign-in' && html`
        <p>${platform === 'android' && found.provider === 'gmail' ? 'Android asks which Google account to use and whether Aerogram may open its mail.' : `${who} opens its own sign-in page in your browser and asks you to allow Aerogram.`} Your password goes to ${who} only, and Aerogram never sees it.</p>
        ${busy === 'browser' ? html`<div class="ask"><${Busy}>Waiting for ${who}. Sign in there, then come back here.<//><${Btn} small onClick=${() => { j.stop(); j.signIn(); }}>Open it again<//></div>` : html`<${Trouble} e=${errors.step} />`}
        <div><h4>Aerogram asks for access to</h4>
          <ul class="scopes">
            <li><${Icon} n="mail" />Read, send and sort your mail</li>
            <li><${Icon} n="folder" />See and change your folders</li>
            <li><${Icon} n="calendar" />Read and change your calendars${who === 'Google' ? ', asked separately' : ''}</li>
            <li><${Icon} n="book-user" />Read and save your contacts${who === 'Google' ? ', asked separately' : ''}</li>
          </ul></div>
        ${found.password && html`<p class="mute">You can also <button type="button" class="link" onClick=${() => j.usePassword()}>use ${the(secretName(help))}</button>. It opens mail only${help.password ? '' : ', without calendar and contacts'}.</p>`}`}

      ${step === 'other' && html`<p>You signed in as <b>${j.ticket.email}</b>, but typed <b>${j.email.trim()}</b>. Which mailbox do you want to add?</p>`}

      ${step === 'password' && html`
        ${noPage && html`<p class="tell"><${Icon} n="info" /><span>${who} opens its own sign-in page only for apps that are registered with it, and this version of Aerogram is not. ${capital(the(secretName(help)))} works for mail.</span></p>`}
        ${found.bridge && html`<p>Proton Mail is encrypted on your own computer. Mail apps reach it through Proton Mail Bridge, which has to be installed and running here.</p>`}
        <${PasswordHelp} name=${found.provider === 'imap' ? domain : found.name} help=${help} />
        <${Password} id="add-pass" label=${label} value=${j.password} error=${errors.password} shown=${help.password?.when === 'always' ? help.password.url : null} onInput=${(password) => patch({ password })} />
        ${errors.password?.moved && html`<div><${Btn} small onClick=${() => j.look(errors.password.moved.to)}>Connect as ${providerById(errors.password.moved.to).name}<//></div>`}
        ${j.form ? html`
          ${['imap', 'exchange'].includes(found.provider) && html`<p class="tell"><${Icon} n="server" /><span>${found.source === 'none' ? `${domain} does not say which mail servers it uses, so these names are guesses. Your mail provider${found.provider === 'exchange' ? ' or IT department' : ''} can tell you the right ones.` : `These servers were found for ${domain}. Your password goes to them, so check names that look unfamiliar.`}</span></p>`}
          <${Servers} of=${j} errors=${errors} onChange=${patch} />
          ${['imap', 'exchange'].includes(found.provider) && html`<details open=${!!(j.dav.calendar || j.dav.contacts || errors.dav)}><summary>Calendar and contacts (optional)</summary>
            <div class="two">${DAV.map((k) => html`<${Field} key=${k} label=${k === 'calendar' ? 'Calendar address (CalDAV)' : 'Contacts address (CardDAV)'} for=${`dav-${k}`}><input id=${`dav-${k}`} type="url" autocomplete="off" spellcheck="false" placeholder="https://" value=${j.dav[k]} aria-invalid=${errors.dav ? 'true' : undefined} onInput=${(e) => patch({ dav: { ...j.dav, [k]: e.target.value } })} /><//>`)}</div>
            <${Trouble} e=${errors.dav} /></details>`}`
        : html`<div><${Btn} small kind="quiet" icon="server" onClick=${() => j.set({ form: true })}>Change the mail servers<//></div>`}
        ${(found.others || []).map((o) => html`<p class="mute" key=${o.provider}>The mail of ${domain} may also be at ${o.name}. <button type="button" class="link" onClick=${() => j.arrive(o)}>Connect it as ${o.name}</button></p>`)}
        ${busy === 'test' && html`<${Busy}>Signing in at ${j.form && j.imap.host ? j.imap.host : found.name}<//>`}<${Trouble} e=${errors.step} />`}

      ${step === 'options' && html`<${Choices} opts=${opts} onChange=${(x) => j.set({ opts: { ...j.opts, ...x } })} can=${(k) => j.offers(k)} person=${j.address.split('@')[0]}
        why=${`Older mail stays at ${['imap', 'exchange'].includes(found.provider) ? domain : found.name} and is fetched when you scroll to it or search for it.${DAV.some((k) => j.offers(k)) ? '' : found.provider === 'gmail' ? ' Google Calendar and Contacts need the Google sign-in, so they are not part of this account.' : ' No calendar or contacts are known for this mailbox.'}`} />
        ${busy === 'add' && html`<${Busy}>Adding the mailbox<//>`}<${Trouble} e=${errors.step} />`}

      ${step === 'done' && html`<${Filling} j=${j} />`}
    </div>
    <footer class="dfoot">
      ${step === 'address' && html`<${Btn} onClick=${() => (busy ? j.stop() : close())}>${busy ? 'Stop' : 'Cancel'}<//><${Btn} kind="solid" type="submit" disabled=${!!busy}>Continue<//>`}
      ${step === 'cannot' && html`<${Btn} onClick=${() => close()}>Close<//><${Btn} kind="solid" type="submit">Use another address<//>`}
      ${step === 'sign-in' && (busy ? html`<${Btn} onClick=${() => j.stop()}>Stop waiting<//>` : html`<${Btn} onClick=${() => j.back()}>Back<//><${Btn} kind="solid" type="submit">Sign in with ${who}<//>`)}
      ${step === 'other' && html`<${Btn} onClick=${() => j.signIn()}>Sign in again<//><${Btn} kind="solid" type="submit">Add ${j.ticket.email}<//>`}
      ${step === 'password' && html`<${Btn} onClick=${() => (busy ? j.stop() : j.back())}>${busy ? 'Stop' : 'Back'}<//><${Btn} kind="solid" type="submit" disabled=${!!busy}>Connect<//>`}
      ${step === 'options' && html`<${Btn} disabled=${!!busy} onClick=${() => j.back()}>Back<//><${Btn} kind="solid" type="submit" disabled=${!!busy}>Add account<//>`}
      ${step === 'done' && html`<${Btn} onClick=${() => { closeAll(); connectMailbox(); }}>Add another account<//><${Btn} kind="solid" type="submit">Start reading<//>`}
    </footer>
  </form>`;
}

let now = null; // the mailbox that is being added, while its dialog is open
function connectMailbox({ email = '', provider = null, ticket = null } = {}, kept = null) {
  if (now) { if (ticket) now.came(ticket); return; }
  const j = now = kept || new Connecting();
  j.open = true;
  j.told = (text, icon) => toast(text, { icon, ms: 9000 });
  if (!kept) Object.assign(j, { email, provider });
  openDialog((close) => html`<${Connect} j=${j} close=${close} />`, { label: 'Add account', width: 640, cls: 'set set-add', onClose: () => {
    now = null; j.changed = null;
    j.leave();
    if (j.step === 'done' || j.busy === 'add') return;
    if (['address', 'cannot'].includes(j.step)) { j.forget(); return; }
    // Closed by accident, perhaps on the way back from the browser: for a moment everything is still here.
    const end = setTimeout(() => j.forget(), 12500);
    toast(`${j.address || j.found.name} is not added yet`, { action: 'Continue', onAction: () => { clearTimeout(end); connectMailbox({}, j); }, ms: 12000 });
  } });
  if (kept) return;
  if (ticket) j.came(ticket); else if (email) j.look(provider); else if (provider) j.pick(provider);
}

// --- signing in again, and other servers -----------------------------------------------------------
/** One request at a time for a dialog or a page: { busy, error, run(name, job) }. An answer that is no longer waited for is dropped. */
export function useRequest() {
  const [now, set] = useState({ busy: '', error: null }), turn = useRef(0);
  useEffect(() => () => { turn.current = -1e9; }, []);
  const run = async (busy, job) => {
    const mine = ++turn.current, here = () => mine === turn.current;
    set({ busy, error: null });
    try { const r = await job(); if (here()) set({ busy: '', error: null }); return here() ? r ?? true : undefined; } catch (e) {
      if (here()) set({ busy: '', error: e.code === 'cancelled' && e.reason !== 'denied' ? null : { ...e, message: reasonOf(e), on: busy } });
      return undefined;
    }
  };
  return { ...now, run, drop: () => { turn.current++; set({ busy: '', error: null }); } };
}
const placeOf = (acc) => placeName(providerById(acc.provider), acc);

function SignInAgain({ id, close, line, fresh }) {
  const acc = byId('accounts', id), p = providerById(acc?.provider), byPassword = acc?.signIn === 'password', who = acc && signInName(acc.provider), help = acc ? settingsFor(p, acc.email.split('@')[1]).help || {} : {};
  const { busy, error, run, drop } = useRequest(), [password, setPassword] = useState(''), field = useRef();
  const stop = () => { if (line.waits) { line.waits = false; line.stopped = backend.call('cancelSignIn').catch(() => {}); } drop(); };
  const browser = async (job) => { await line.stopped; line.waits = true; try { return await job(); } finally { line.waits = false; } };
  const go = async () => {
    const r = await run('go', () => (byPassword ? backend.call('signInAgain', { id, password }) : browser(() => backend.call('signInAgain', { id }))));
    if (!r) return;
    const more = r.needs || [];
    if (more.length) await run('more', () => browser(() => backend.call('allow', { id, ...Object.fromEntries(DAV.map((k) => [k, more.includes(k)])) })));
    close(true);
    toast(byPassword && fresh ? 'The new password is saved' : `${acc.email} is signed in again`, { icon: 'check' });
  };
  useEffect(() => { if (!byPassword) go(); else if (!matchMedia('(pointer: coarse)').matches) document.getElementById('again-pass')?.focus(); }, []);
  useEffect(() => { if (!acc) close(); }, [!acc]);
  if (!acc) return null;
  const s = ui.status[id], at = error && byPassword ? fieldOf(error, acc.servers) : 'step', secret = secretName(help);
  return html`<${DialogHead} title=${fresh ? 'New password' : 'Sign in again'} onClose=${() => close()} />
  <form onSubmit=${(e) => { e.preventDefault(); if (busy) return; if (byPassword && !password) document.getElementById('again-pass').focus(); else go(); }} novalidate>
    <div class="dbody">
      <div class="who"><${ProviderMark} account=${acc} size=${32} /><div><h3 class="step-title clip" tabindex="-1">${acc.email}</h3><small>${placeOf(acc)}</small></div></div>
      ${s?.state === 'signin' && !error && html`<p>${s.text}</p>`}
      ${byPassword ? html`
        <${PasswordHelp} name=${placeOf(acc)} help=${help} />
        <${Password} id="again-pass" label=${capital(secret)} value=${password} error=${at === 'password' ? error : null} shown=${help.password?.when === 'always' ? help.password.url : null} onInput=${setPassword} />
        ${at !== 'password' && html`<${Trouble} e=${error}>${['imap', 'smtp'].includes(at) && html`<div><${Btn} small icon="server" onClick=${() => { close(); openServers(id); }}>Change the mail servers<//></div>`}<//>`}
        ${busy && html`<${Busy}>Signing in at ${acc.servers?.imap?.host || placeOf(acc)}<//>`}`
      : html`<p>${platform === 'android' && acc.provider === 'gmail' ? 'Android asks whether Aerogram may open this account.' : `${who} opens its sign-in page in your browser. Use ${acc.email} there.`} Mail, settings and everything you wrote stay as they are.</p>
        ${busy ? html`<div class="ask"><${Busy}>${busy === 'more' ? `${who} asks once more, for your calendar and contacts.` : `Waiting for ${who}. Sign in there, then come back here.`}<//><${Btn} small onClick=${() => { stop(); go(); }}>Open it again<//></div>` : html`<${Trouble} e=${error} />`}`}
    </div>
    <footer class="dfoot">${busy ? html`<${Btn} onClick=${stop}>${byPassword ? 'Stop' : 'Stop waiting'}<//>` : html`<${Btn} onClick=${() => close()}>Cancel<//>`}
      ${(byPassword || !busy) && html`<${Btn} kind="solid" type="submit" disabled=${!!busy}>${byPassword ? (fresh ? 'Save password' : 'Sign in') : `Sign in with ${who}`}<//>`}</footer>
  </form>`;
}
/** The way back in for an account whose sign-in stopped working: its provider's page, or a field for the password. Apps only. */
export function openSignInAgain(accountId, { fresh = false } = {}) {
  if (!backend || !byId('accounts', accountId)) return;
  const line = { waits: false, stopped: null };
  openDialog((close) => html`<${SignInAgain} id=${accountId} close=${close} line=${line} fresh=${fresh} />`, { label: fresh ? 'New password' : 'Sign in again', width: 560, cls: 'set set-add', onClose: () => { if (line.waits) backend.call('cancelSignIn').catch(() => {}); } });
}

function AccountServers({ id, close }) {
  const acc = byId('accounts', id), { busy, error, run, drop } = useRequest(), [v, set] = useState(() => ({ imap: { ...acc.servers.imap }, smtp: { ...acc.servers.smtp }, user: '' })), [password, setPassword] = useState(''), [bad, setBad] = useState({});
  useEffect(() => { if (!acc) close(); }, [!acc]);
  if (!acc) return null;
  const at = error && fieldOf(error, v), errors = { ...bad, ...(at && { [at]: error }) }, num = (s) => ({ ...s, host: s.host.trim(), port: +s.port });
  const save = async (e) => {
    e.preventDefault();
    if (busy) return;
    const wrong = Object.fromEntries(['imap', 'smtp'].map((k) => [k, badServer(v[k])]).filter(([, m]) => m).map(([k, message]) => [k, { message }]));
    setBad(wrong);
    if (Object.keys(wrong).length) return document.getElementById(wrong.imap ? 'in-host' : 'out-host')?.focus();
    if (await run('save', () => backend.call('updateAccount', { id, imap: num(v.imap), smtp: num(v.smtp), ...(v.user.trim() && { user: v.user.trim() }), ...(password && { password }) }))) { close(true); toast('The mail servers are saved', { icon: 'check' }); }
  };
  return html`<${DialogHead} title="Mail servers" onClose=${() => close()} /><form onSubmit=${save} novalidate><div class="dbody">
    <p>Aerogram signs in to these servers before it keeps them. If that fails, everything stays as it was.</p>
    <${Servers} of=${v} errors=${errors} onChange=${(x) => { set({ ...v, ...x }); setBad({}); if (error) drop(); }} userHint="Leave it empty to keep the one in use." />
    <${Password} id="srv-pass" label="Password (optional)" hint="Only when it changes, too." value=${password} error=${errors.password} onInput=${setPassword} />
    <${Trouble} e=${errors.step} />${busy && html`<${Busy}>Signing in at ${v.imap.host}<//>`}
  </div><footer class="dfoot"><${Btn} onClick=${() => (busy ? drop() : close())}>${busy ? 'Stop' : 'Cancel'}<//><${Btn} kind="solid" type="submit" disabled=${!!busy}>Save servers<//></footer></form>`;
}
/** Other servers for a mailbox that signs in with a password. Apps only. */
export function openServers(accountId) {
  if (backend && byId('accounts', accountId)?.servers) openDialog((close) => html`<${AccountServers} id=${accountId} close=${close} />`, { label: 'Mail servers', width: 600, cls: 'set set-add' });
}

// --- a sign-in that ended after Android had stopped the app (docs/ANDROID-BRIDGE.md) -------------------
let last = '';
export function signedIn(news) {
  const mark = JSON.stringify(news);
  if (!news || mark === last) return; // the same news can come as an event and as an answer
  last = mark;
  const acc = byId('accounts', news.id);
  if (news.for === 'add') connectMailbox({ ticket: news });
  else if (news.error) { if (now) now.wrong('step', news.error.message, { help: news.error.help }); else toast(news.error.message, { icon: 'triangle-alert', ms: 12000 }); }
  else if (acc && news.for === 'allow') { const got = DAV.filter((k) => news[k]); toast(got.length ? `${capital(dav(got))} of ${acc.email} ${got.length > 1 || got[0] === 'contacts' ? 'are' : 'is'} connected` : `Calendar and contacts of ${acc.email} are not connected`, { icon: got.length ? 'check' : 'info', ms: 9000 }); }
  else if (acc && news.for === 'again') toast(`${acc.email} is signed in again`, { icon: 'check', ms: 9000, ...(news.needs?.length && { action: `Connect ${dav(news.needs)}`, onAction: () => ask('allow', { id: acc.id, ...Object.fromEntries(DAV.map((k) => [k, news.needs.includes(k)])) }) }) });
}
if (backend) {
  const kept = () => backend.call('signedIn').catch(() => null); // answers once, and forgets it
  backend.on('signedIn', (news) => { signedIn(news); kept(); });
  const off = subscribe(() => { if (state) { off(); kept().then(signedIn); } });
}

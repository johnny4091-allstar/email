// People: the address book, a contact's page with their mail and events, the contact card popover and the editor.
import { html, cx, Icon, IconBtn, Btn, Avatar, Side, Empty, Field, Select, Switch, DialogHead, useMedia, PHONE, openMenu, openPopover, openDialog, confirmDialog, toast, useState, useEffect, useRef } from '../lib/ui.js';
import { useApp, setUI, transact, uid, byId, state, ui } from '../store.js';
import { backend } from '../backend.js';
import { keep as keepMail } from '../live.js';
import { openCompose, revealMessage } from '../actions.js';
import { plain } from '../search.js';
import { startOfDay, addDays, dayDiff, fmtStamp, fmtTime, fmtDate } from '../lib/dates.js';
import { openEventEditor, occurrences, Trouble } from './calendar.js';

const SOON = 60; // days ahead for "Birthdays soon"
const low = (s) => String(s || '').trim().toLowerCase();
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// --- questions about the data -------------------------------------------------------------------
const emailsOf = (c) => (c.emails?.length ? c.emails : c.email ? [{ label: 'Email', value: c.email }] : []);
const phonesOf = (c) => c.phones || [];
const nameOf = (p) => p.name || p.email || 'No name';
const roleOf = (c) => [c.title, c.company !== c.name && c.company].filter(Boolean).join(', ');
const contactFor = (email) => state.contacts.find((c) => emailsOf(c).some((e) => low(e.value) === low(email)));
const isMine = (email) => state.accounts.some((a) => low(a.email) === low(email));
const isBlocked = (email) => state.blocked.some((b) => low(b.id) === low(email));
const groupNames = () => [...new Set(state.contacts.flatMap((c) => c.groups || []))].sort((a, b) => a.localeCompare(b));
const byName = (a, b) => nameOf(a).localeCompare(nameOf(b));
const letterOf = (c) => { const l = nameOf(c).normalize('NFD')[0].toUpperCase(); return /\p{L}/u.test(l) ? l : '#'; };
const asPerson = (c) => ({ name: c.name, email: c.email || emailsOf(c)[0]?.value || '' });

const monthLong = new Intl.DateTimeFormat(undefined, { month: 'long' }), dayMonth = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long' });
const MONTHS = Array.from({ length: 12 }, (_, i) => monthLong.format(new Date(2024, i, 1)));
/** Birthdays are stored as MM-DD; a leading year is accepted too. */
function birthday(c) {
  const m = /^(?:(\d{4})-)?(\d\d)-(\d\d)$/.exec(c.birthday || '');
  if (!m) return null;
  const on = (y) => new Date(y, m[2] - 1, +m[3]).getTime(), now = new Date();
  let next = on(now.getFullYear());
  if (next < startOfDay()) next = on(now.getFullYear() + 1);
  const days = dayDiff(next);
  return { next, days, text: dayMonth.format(new Date(2024, m[2] - 1, +m[3])), when: days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days` };
}
const birthdaysSoon = () => state.contacts.map((c) => ({ c, b: birthday(c) })).filter((x) => x.b && x.b.days <= SOON).sort((a, b) => a.b.next - b.b.next).map((x) => x.c);

/** Accounts whose address book is in the app. The other contacts are on this device only. */
const books = () => state.accounts.filter((a) => a.sync?.contacts);
const homeOf = (c) => byId('accounts', c.account)?.email || 'This device';
const firstBook = () => (books().find((a) => a.id === state.settings.defaultAccount) || books()[0])?.id || '';

// Pictures come from the account, and only for the people on the screen. Null while there is none.
const faces = new Map(), waiting = new Map();
const watch = backend && globalThis.IntersectionObserver && new IntersectionObserver((list) => list.forEach((x) => { if (x.isIntersecting) { const f = waiting.get(x.target); watch.unobserve(x.target); waiting.delete(x.target); f?.(); } }), { rootMargin: '120px' });
/** Avatar of a contact, with the picture once it is there. */
function Face({ c, size }) {
  const key = c?.photo ? `${c.id} ${c.photo}` : '', [, seen] = useState(0), el = useRef(), url = faces.get(key);
  useEffect(() => {
    if (!backend || !key || faces.has(key)) return;
    const node = el.current;
    waiting.set(node, () => {
      faces.set(key, null);
      backend.call('contactPhoto', { id: c.id }).then((r) => { if (r?.url) faces.set(key, r.url); seen((n) => n + 1); }, () => faces.delete(key));
    });
    watch.observe(node);
    return () => { watch.unobserve(node); waiting.delete(node); };
  }, [key]);
  return html`<span class="people-face" ref=${el}><${Avatar} person=${c} size=${size} />${url && html`<img src=${url} alt="" width=${size} height=${size} />`}</span>`;
}

/** The latest conversations with any of these addresses. */
function recentMail(emails, max = 6) {
  const set = new Set(emails.map(low)), rows = new Map();
  for (const m of state.messages) {
    if (['trash', 'junk', 'outbox', 'drafts', 'scheduled'].includes(m.folder)) continue;
    if (![m.from, ...(m.to || []), ...(m.cc || [])].some((p) => set.has(low(p?.email)))) continue;
    const old = rows.get(m.thread);
    if (!old || m.date > old.date) rows.set(m.thread, m);
  }
  return [...rows.values()].sort((a, b) => b.date - a.date).slice(0, max);
}
/** What to look for: mail from or to any of these addresses. */
const mailQuery = (emails) => emails.flatMap((x) => [`from:${x}`, `to:${x}`]).join(' OR ');
/** The screens hold the newest mail only. The engine adds what else is on this device, then what the server finds. True while it looks. */
function useOlderMail(emails) {
  const query = mailQuery(emails), [busy, setBusy] = useState(!!backend && !!query);
  useEffect(() => {
    if (!backend || !query) { setBusy(false); return; }
    let on = true;
    setBusy(true);
    const take = (r, more) => { if (on) { keepMail(r.messages || []); setBusy(more); } }, off = backend.on('search', (r) => { if (r.query === query) take(r, !r.done); });
    const later = setTimeout(() => backend.call('search', { query, account: 'all', limit: 30 }).then((r) => take(r, !!r.searching), () => { if (on) setBusy(false); }), 250); // not for everybody somebody passes with the arrow keys
    return () => { on = false; off(); clearTimeout(later); backend.call('search', { stop: true }).catch(() => {}); };
  }, [query]);
  return busy;
}
/** Coming events they are invited to or organise, with the next date of repeating ones. Deleted repeats do not count. */
function upcoming(emails, max = 6) {
  const set = new Set(emails.map(low)), now = Date.now(), next = new Map();
  const theirs = state.events.filter((e) => !e.cancelled && [e.organizer, ...(e.guests || [])].some((p) => p && set.has(low(p.email))));
  for (const o of occurrences(now, addDays(now, 400), { hidden: true, events: theirs.filter((e) => e.repeat) })) if (!next.has(o.e.id)) next.set(o.e.id, o.start);
  const once = new Set(), first = ({ e }) => { const id = e.series || e.id, yes = !once.has(id); once.add(id); return yes; }; // a special repeat is an event for each day
  return theirs.map((e) => ({ e, start: e.repeat ? next.get(e.id) : e.end >= now ? e.start : undefined })).filter((x) => x.start !== undefined).sort((a, b) => a.start - b.start).filter(first).slice(0, max);
}

// --- going elsewhere and changing things --------------------------------------------------------
const go = (view, patch) => { if (location.hash.slice(1) !== view) location.hash = view; setUI({ view, drawer: false, ...patch }); };
/** Mail from or to any of these addresses, as listed on the contact's page. */
const findMail = (...emails) => go('mail', { query: mailQuery(emails), loc: { account: 'all', folder: 'inbox' }, filter: 'all', thread: null, picked: [], reading: false });
const write = (people) => { const to = people.filter((p) => p.email); if (to.length) openCompose({ to }); else toast('No email address saved'); };
const newEvent = (people) => openEventEditor({ guests: people.filter((p) => p.email).map((p) => ({ name: p.name || p.email, email: p.email, status: 'waiting' })) });
const showContact = (id) => go('people', { contactId: id });
const copy = (text) => { try { navigator.clipboard.writeText(text).then(() => toast('Copied', { icon: 'check', ms: 2000 }), () => toast('Copying is not allowed here')); } catch { toast('Copying is not allowed here'); } };
function setBlocked(emails, block, name) {
  transact(block ? `${name} blocked` : `${name} unblocked`, (t) => emails.forEach((email) => {
    if (block) { if (!isBlocked(email)) t.add('blocked', { id: email }); } else state.blocked.filter((b) => low(b.id) === low(email)).forEach((b) => t.remove('blocked', b.id));
  }));
}
const setFavourite = (c, on) => transact(on ? 'Added to Favourites' : 'Removed from Favourites', (t) => t.set('contacts', c.id, { favourite: on }), { quiet: true });
function deleteContacts(ids, next = null) {
  transact(ids.length === 1 ? `${nameOf(byId('contacts', ids[0]))} deleted` : `${ids.length} contacts deleted`, (t) => ids.forEach((id) => t.remove('contacts', id)));
  if (ids.includes(ui.contactId)) setUI({ contactId: next });
}

// --- contact card -------------------------------------------------------------------------------
/** Popover with who a person is and what to do with them. person: { name, email } */
export function openContactCard(anchorEvent, person) {
  return openPopover(anchorEvent, (close) => html`<${ContactCard} person=${person} close=${close} />`, { label: `Contact card for ${nameOf(person)}`, width: 324, cls: 'people-card' });
}
function ContactCard({ person, close }) {
  useApp();
  const c = contactFor(person.email), who = { ...person, name: c?.name || person.name }, blocked = isBlocked(person.email), mine = isMine(person.email);
  const then = (f) => () => { close(); f(); };
  const phone = c && phonesOf(c)[0];
  return html`
    <div class="top">${c ? html`<${Face} c=${c} size=${52} />` : html`<${Avatar} person=${who} size=${52} />`}<div><h2>${nameOf(who)}</h2>${c && roleOf(c) ? html`<p>${roleOf(c)}</p>` : mine ? html`<p>This is you</p>` : !c && html`<p>Not in your contacts</p>`}</div></div>
    <div class="facts">
      <div><${Icon} n="mail" size=${16} /><span class="clip" title=${person.email}>${person.email}</span><${IconBtn} n="copy" size=${15} label="Copy address" onClick=${() => copy(person.email)} /></div>
      ${phone && html`<div><${Icon} n="phone" size=${16} /><span class="clip">${phone.value}</span><${IconBtn} n="copy" size=${15} label="Copy phone number" onClick=${() => copy(phone.value)} /></div>`}
      ${c?.birthday && birthday(c)?.days <= 30 && html`<div><${Icon} n="cake" size=${16} /><span>Birthday ${birthday(c).when}</span></div>`}
      ${blocked && html`<div class="bad"><${Icon} n="ban" size=${16} /><span>Blocked. Their mail goes to Junk.</span></div>`}
    </div>
    <div class="acts">
      <button type="button" data-autofocus onClick=${then(() => write([who]))}><${Icon} n="mail-plus" size=${20} />Message</button>
      <button type="button" onClick=${then(() => newEvent([who]))}><${Icon} n="calendar-plus" size=${20} />Event</button>
      <button type="button" onClick=${then(() => findMail(...(c ? emailsOf(c).map((e) => e.value) : [person.email])))}><${Icon} n="search" size=${20} />Find mail</button>
    </div>
    ${!mine && html`<div class="more">
      ${c ? html`<button type="button" class="mi" onClick=${then(() => showContact(c.id))}><${Icon} n="contact" size=${16} /><span>Open in contacts</span></button>`
        : html`<button type="button" class="mi" onClick=${then(() => openContactEditor(person))}><${Icon} n="user-plus" size=${16} /><span>Add to contacts</span></button>`}
      <button type="button" class="mi" onClick=${() => setBlocked([person.email], !blocked, nameOf(who))}><${Icon} n=${blocked ? 'check' : 'ban'} size=${16} /><span>${blocked ? 'Unblock' : 'Block sender'}</span></button>
    </div>`}`;
}

// --- editor -------------------------------------------------------------------------------------
/**
 * A dialog with a form that keeps its text: when it closes without saving, a toast opens it again as it was.
 * The form gets a `box`, puts what is typed into it with keep() on every draw, and sets box.saved when it saves.
 */
function openForm(draw, lost, options, box = {}) {
  return openDialog((close) => draw(box, close), { cls: 'people-form', ...options, onClose: () => {
    if (!box.saved && JSON.stringify(box.draft) !== box.first) toast(lost, { action: 'Keep editing', onAction: () => { openForm(draw, lost, options, { draft: box.draft, first: box.first }); } });
  } });
}
const keep = (box, draft) => { box.first ??= JSON.stringify(draft); box.draft = draft; };
const isSaved = (c) => !!(c.id && byId('contacts', c.id));

/** Dialog to add or change a contact. Pass a saved contact, or anything known about a new one such as { name, email }. */
export function openContactEditor(contactOrPartial = {}) {
  const known = isSaved(contactOrPartial);
  return openForm((box, close) => html`<${ContactForm} from=${contactOrPartial} box=${box} close=${close} />`, known ? 'Changes not saved' : 'Contact not saved', { label: known ? 'Edit contact' : 'New contact', width: 580 });
}
const LABELS = { emails: ['Work', 'Home', 'Other'], phones: ['Mobile', 'Work', 'Home', 'Other'] };
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function ContactForm({ from, box, close }) {
  const [f, setF] = useState(() => {
    if (box.draft) return box.draft.f;
    const b = /^(\d{4}-)?(\d\d)-(\d\d)$/.exec(from.birthday || ''), row = (x) => ({ key: uid('w'), ...x });
    const emails = emailsOf(from).map(row), phones = phonesOf(from).map(row);
    return { name: from.name || '', title: from.title || '', company: from.company || '', emails: emails.length ? emails : [row({ label: 'Work', value: '' })], phones: phones.length ? phones : [row({ label: 'Mobile', value: '' })], year: b?.[1] || '', month: b?.[2] || '', day: b?.[3] || '', address: from.address || '', notes: from.notes || '', favourite: !!from.favourite, groups: from.groups || [], account: from.account && isSaved(from) ? from.account : isSaved(from) ? '' : firstBook() };
  });
  const [errors, setErrors] = useState({}), [group, setGroup] = useState(box.draft?.group || ''), ref = useRef(), focusRow = useRef(null), known = isSaved(from);
  keep(box, { f, group });
  const set = (p) => setF((x) => ({ ...x, ...p }));
  const bind = (k) => ({ value: f[k], onInput: (e) => set({ [k]: e.target.value }) });
  useEffect(() => { if (focusRow.current) { document.getElementById(focusRow.current)?.focus(); focusRow.current = null; } });
  const allGroups = [...new Set([...groupNames(), ...f.groups])].sort((a, b) => a.localeCompare(b));
  const addGroup = () => { const g = group.trim(), same = allGroups.find((x) => low(x) === low(g)); if (g) { set({ groups: [...new Set([...f.groups, same || g])] }); setGroup(''); } };
  const save = (e) => {
    e.preventDefault();
    const trim = (list) => list.map(({ label, value }) => ({ label, value: value.trim() })).filter((x) => x.value);
    const emails = trim(f.emails), phones = trim(f.phones), name = f.name.trim(), bad = {};
    f.emails.forEach((x) => { if (x.value.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.value.trim())) bad[x.key] = 'This address is not complete'; });
    if (!name && !emails.length) bad.name = 'Add a name or an email address';
    setErrors(bad);
    const first = Object.keys(bad)[0];
    if (first) return ref.current.querySelector(first === 'name' ? '#pc-name' : `#${first}`)?.focus();
    const typed = group.trim(), groups = typed ? [...new Set([...f.groups, allGroups.find((x) => low(x) === low(typed)) || typed])] : f.groups;
    const data = { name: name || emails[0].value.split('@')[0], title: f.title.trim(), company: f.company.trim(), email: emails[0]?.value || '', emails, phones, birthday: f.month && f.day ? `${f.year}${f.month}-${f.day}` : '', address: f.address.trim(), notes: f.notes.trim(), favourite: f.favourite, groups, ...(backend && { account: byId('accounts', f.account) ? f.account : null }) };
    box.saved = true;
    if (isSaved(from)) transact('Contact saved', (t) => t.set('contacts', from.id, data));
    else { // new, or deleted elsewhere in the meantime
      const id = uid('p');
      transact(`${data.name} added to contacts`, (t) => t.add('contacts', { id, ...data }));
      if (ui.view === 'people') setUI({ contactId: id });
    }
    close();
  };
  const rows = (kind, type, what) => html`<div class="field rows"><span class="lb">${kind === 'emails' ? 'Email addresses' : 'Phone numbers'}</span>
    ${f[kind].map((x) => {
      const change = (p) => { if (errors[x.key]) setErrors({}); set({ [kind]: f[kind].map((y) => (y.key === x.key ? { ...y, ...p } : y)) }); }, labels = [...new Set([...LABELS[kind], x.label])].filter(Boolean);
      const other = kind === 'emails' && x.value.includes('@') && contactFor(x.value), taken = other && other.id !== from.id;
      return html`<div class="multi" key=${x.key}>
        <${Select} label=${`Label for this ${what}`} value=${x.label} options=${labels.map((v) => ({ v, label: v }))} onChange=${(label) => change({ label })} />
        <input id=${x.key} type=${type} aria-label=${kind === 'emails' ? 'Email address' : 'Phone number'} aria-invalid=${errors[x.key] ? 'true' : undefined} autocomplete="off" value=${x.value} onInput=${(e) => change({ value: e.target.value })} />
        <${IconBtn} n="x" size=${16} label=${`Remove this ${what}`} disabled=${f[kind].length === 1 && !x.value} onClick=${() => { const rest = f[kind].filter((y) => y.key !== x.key); set({ [kind]: rest.length ? rest : [{ key: uid('w'), label: LABELS[kind][0], value: '' }] }); }} />
        ${errors[x.key] ? html`<small class="err">${errors[x.key]}</small>` : taken && html`<small class="err warn">Also saved for ${nameOf(other)}</small>`}
      </div>`;
    })}
    <${Btn} kind="quiet" small icon="plus" cls="addrow" onClick=${() => { const key = uid('w'), used = f[kind].map((x) => x.label); focusRow.current = key; set({ [kind]: [...f[kind], { key, label: LABELS[kind].find((l) => !used.includes(l)) || 'Other', value: '' }] }); }}>Add ${what}<//>
  </div>`;
  const settled = !!from.account && known, places = backend && !settled && books().length > 0 && [...books().map((a) => ({ v: a.id, label: a.email })), { v: '', label: 'This device only' }];
  const pad = (n) => String(n).padStart(2, '0'), max = f.month ? DAYS[f.month - 1] : 31;
  return html`<${DialogHead} title=${known ? 'Edit contact' : 'New contact'} onClose=${() => close()} />
  <form ref=${ref} onSubmit=${save} novalidate><div class="dbody">
    <div class="who">${f.name.trim() || f.emails[0].value ? html`<${Face} c=${{ id: from.id, photo: known && from.photo, name: f.name, email: f.emails[0].value }} size=${56} />` : html`<span class="blank"><${Icon} n="user" size=${26} /></span>`}
      <${Field} label="Name" for="pc-name"><input id="pc-name" type="text" data-autofocus autocomplete="off" aria-invalid=${errors.name ? 'true' : undefined} ...${bind('name')} />${errors.name && html`<small class="err">${errors.name}</small>`}<//></div>
    <div class="two"><${Field} label="Role" for="pc-title"><input id="pc-title" type="text" autocomplete="off" ...${bind('title')} /><//><${Field} label="Company" for="pc-company"><input id="pc-company" type="text" autocomplete="off" ...${bind('company')} /><//></div>
    ${places && html`<${Field} label="Save in" for="pc-home"><${Select} id="pc-home" value=${f.account} options=${places} onChange=${(account) => set({ account })} /><//>`}
    ${rows('emails', 'email', 'address')}
    ${rows('phones', 'tel', 'number')}
    <div class="field rows"><span class="lb">Birthday</span><div class="bday">
      <${Select} label="Day" value=${f.day} options=${[{ v: '', label: 'Day' }, ...Array.from({ length: max }, (_, i) => ({ v: pad(i + 1), label: String(i + 1) }))]} onChange=${(day) => set({ day })} />
      <${Select} label="Month" value=${f.month} options=${[{ v: '', label: 'Month' }, ...MONTHS.map((label, i) => ({ v: pad(i + 1), label }))]} onChange=${(month) => set({ month, day: month && +f.day > DAYS[month - 1] ? pad(DAYS[month - 1]) : f.day })} />
      ${(f.day || f.month) && html`<${Btn} kind="quiet" small onClick=${() => set({ day: '', month: '' })}>Clear<//>`}
    </div></div>
    <${Field} label="Postal address" for="pc-address"><textarea id="pc-address" rows="2" ...${bind('address')}></textarea><//>
    <div class="field rows"><span class="lb">Groups</span><div class="gr">
      ${allGroups.map((g) => { const on = f.groups.includes(g); return html`<button type="button" key=${g} class=${cx('people-chip', on && 'on')} aria-pressed=${String(on)} onClick=${() => set({ groups: on ? f.groups.filter((x) => x !== g) : [...f.groups, g] })}>${on && html`<${Icon} n="check" size=${14} />`}${g}</button>`; })}
      <span class="newg"><input type="text" aria-label="New group" placeholder="New group" value=${group} onInput=${(e) => setGroup(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); addGroup(); } }} />${group.trim() && html`<${IconBtn} n="plus" label="Add group" onClick=${addGroup} />`}</span>
    </div></div>
    <${Field} label="Notes" for="pc-notes"><textarea id="pc-notes" rows="3" ...${bind('notes')}></textarea><//>
    <div class="fav"><label for="pc-fav">Favourite</label><${Switch} id="pc-fav" label="Favourite" on=${f.favourite} onChange=${(favourite) => set({ favourite })} /></div>
  </div>
  <footer class="dfoot"><${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">${known ? 'Save' : 'Add contact'}<//></footer></form>`;
}

// --- groups -------------------------------------------------------------------------------------
const openGroupEditor = (name, members, onSaved) => openForm((box, close) => html`<${GroupForm} name=${name} members=${members} onSaved=${onSaved} box=${box} close=${close} />`, name ? 'Changes not saved' : 'Group not saved', { label: name ? 'Edit group' : 'New group', width: 440 });
function GroupForm({ name, members, onSaved, box, close }) {
  const [text, setText] = useState(box.draft?.text ?? (name || '')), [ids, setIds] = useState(box.draft?.ids || members), [q, setQ] = useState(''), [error, setError] = useState('');
  keep(box, { text, ids: [...ids].sort() });
  const shown = [...state.contacts].sort(byName).filter((c) => low(nameOf(c)).includes(low(q)));
  const save = (e) => {
    e.preventDefault();
    const next = text.trim();
    if (!next) return setError('Give the group a name');
    if (low(next) !== low(name) && groupNames().some((g) => low(g) === low(next))) return setError('There is already a group with this name');
    if (!ids.length) return setError('Choose at least one person');
    box.saved = true;
    transact(name ? 'Group saved' : `Group "${next}" created`, (t) => state.contacts.forEach((c) => {
      const old = c.groups || [], rest = old.filter((g) => g !== name && g !== next), groups = ids.includes(c.id) ? [...rest, next] : rest;
      if (groups.length !== old.length || groups.some((g) => !old.includes(g))) t.set('contacts', c.id, { groups });
    }));
    onSaved?.(next);
    close();
  };
  return html`<${DialogHead} title=${name ? 'Edit group' : 'New group'} onClose=${() => close()} />
  <form onSubmit=${save} novalidate><div class="dbody">
    <${Field} label="Name" for="pg-name"><input id="pg-name" type="text" data-autofocus autocomplete="off" value=${text} onInput=${(e) => { setText(e.target.value); setError(''); }} /><//>
    <div class="field rows"><label class="lb" for="pg-find">People, ${ids.length} chosen</label><input id="pg-find" type="search" placeholder="Find a person" value=${q} onInput=${(e) => setQ(e.target.value)} />
      <div class="choose scroll-y">${shown.map((c) => html`<label key=${c.id}><input type="checkbox" checked=${ids.includes(c.id)} onChange=${(e) => { setIds(e.target.checked ? [...ids, c.id] : ids.filter((x) => x !== c.id)); setError(''); }} /><${Face} c=${c} size=${28} /><span class="clip">${nameOf(c)}</span></label>`)}${!shown.length && html`<p>${state.contacts.length ? 'No match' : 'No contacts yet. Add a contact first.'}</p>`}</div>
    </div>
    ${error && html`<small class="err" role="alert">${error}</small>`}
  </div>
  <footer class="dfoot"><${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" type="submit">${name ? 'Save' : 'Create group'}<//></footer></form>`;
}

// --- a contact's page ---------------------------------------------------------------------------
function Detail({ c, onBack, onGroup, next }) {
  const emails = emailsOf(c), phones = phonesOf(c), all = emails.map((e) => e.value), who = asPerson(c), b = birthday(c);
  const looking = useOlderMail(all), blocked = all.length > 0 && all.every(isBlocked), mail = recentMail(all), events = upcoming(all);
  const line = (x, kind) => html`<li key=${x.value}>${kind === 'mail' ? html`<button type="button" class="lk" title=${`Write to ${x.value}`} onClick=${() => write([{ name: c.name, email: x.value }])}>${x.value.split('@')[0]}<wbr />${x.value.slice(x.value.split('@')[0].length)}</button>` : html`<span>${x.value}</span>`}${x.label && html`<small>${x.label}</small>`}<${IconBtn} n="copy" size=${15} label=${`Copy ${x.value}`} onClick=${() => copy(x.value)} /></li>`;
  const more = (e) => openMenu(e, [
    { label: blocked ? 'Unblock' : 'Block', icon: blocked ? 'check' : 'ban', disabled: !all.length, onClick: () => setBlocked(all, !blocked, nameOf(c)) },
    '-', { label: 'Delete contact', icon: 'trash-2', danger: true, onClick: () => deleteContacts([c.id], next) },
  ], { label: 'More', alignEnd: true });
  return html`<article class="person panel scroll-y" aria-label=${nameOf(c)}>
    <div class="bar2">${onBack && html`<${IconBtn} n="arrow-left" label="Back to contacts" onClick=${onBack} />`}<span></span>
      <${IconBtn} n="star" label=${c.favourite ? 'Remove from Favourites' : 'Add to Favourites'} on=${!!c.favourite} fill=${!!c.favourite} onClick=${() => setFavourite(c, !c.favourite)} />
      <${IconBtn} n="pencil" label="Edit contact" onClick=${() => openContactEditor(c)} />
      <${IconBtn} n="ellipsis" label="More" onClick=${more} />
    </div>
    <div class="body">
      <header><${Face} c=${c} size=${76} /><div><h1>${nameOf(c)}</h1>${roleOf(c) && html`<p>${roleOf(c)}</p>`}</div></header>
      <div class="acts">
        <${Btn} kind="send" icon="mail-plus" disabled=${!all.length} onClick=${() => write([who])}>New message<//>
        <${Btn} icon="calendar-plus" disabled=${!all.length} onClick=${() => newEvent([who])}>New event<//>
        <${Btn} icon="search" disabled=${!all.length} onClick=${() => findMail(...all)}>Find mail<//>
      </div>
      ${blocked && html`<p class="blocked"><${Icon} n="ban" size=${16} /><span>Blocked. Mail from this person goes to Junk.</span><button type="button" class="lk" onClick=${() => setBlocked(all, false, nameOf(c))}>Unblock</button></p>`}
      <dl>
        ${emails.length > 0 && html`<div><dt>Email</dt><dd><ul>${emails.map((x) => line(x, 'mail'))}</ul></dd></div>`}
        ${phones.length > 0 && html`<div><dt>Phone</dt><dd><ul>${phones.map((x) => line(x))}</ul></dd></div>`}
        ${b && html`<div><dt>Birthday</dt><dd>${b.text}<small class=${b.days <= 7 ? 'near' : ''}>${b.when}</small></dd></div>`}
        ${c.address && html`<div><dt>Address</dt><dd class="pre">${c.address}</dd></div>`}
        ${c.groups?.length > 0 && html`<div><dt>Groups</dt><dd class="grs">${c.groups.map((g) => html`<button type="button" key=${g} class="people-chip" onClick=${() => onGroup(g)}>${g}</button>`)}</dd></div>`}
        ${c.notes && html`<div><dt>Notes</dt><dd class="pre">${c.notes}</dd></div>`}
        ${backend && html`<div><dt>Saved in</dt><dd>${homeOf(c)}</dd></div>`}
        ${!emails.length && !phones.length && !b && !c.address && !c.notes && html`<div><dt></dt><dd><button type="button" class="lk" onClick=${() => openContactEditor(c)}>Add an address or phone number</button></dd></div>`}
      </dl>
      <section><h2>Coming up</h2>
        ${events.length ? html`<ul class="lines">${events.map(({ e, start }) => html`<li key=${e.id}><button type="button" onClick=${() => go('calendar', { calDate: start, eventId: e.id })}>
          <i class="dot" style=${{ background: byId('calendars', e.calendar)?.color }}></i><span class="a clip">${e.title}</span><span class="b clip">${e.location || ''}</span><span class="d num">${dayDiff(start) === 0 ? 'Today' : dayDiff(start) === 1 ? 'Tomorrow' : fmtDate(start)}${e.allDay ? '' : `, ${fmtTime(start)}`}</span></button></li>`)}</ul>`
          : html`<p class="nil">No events with ${nameOf(c).split(' ')[0]}.</p>`}
      </section>
      <section><h2>Recent mail${mail.length > 0 && html`<button type="button" class="lk" onClick=${() => findMail(...all)}>Show all</button>`}</h2>
        ${mail.length ? html`<ul class="lines">${mail.map((m) => html`<li key=${m.id}><button type="button" class=${m.unread ? 'unread' : ''} onClick=${() => revealMessage(m.id)}>
          <${Icon} n=${isMine(m.from.email) ? 'reply' : m.unread ? 'mail' : 'mail-open'} size=${16} /><span class="a clip">${m.subject || '(no subject)'}</span><span class="b clip">${isMine(m.from.email) ? 'You: ' : ''}${(plain(m.html) || m.preview || '').slice(0, 120)}</span><span class="d num">${fmtStamp(m.date)}</span></button></li>`)}</ul>`
          : html`<p class="nil">${looking ? 'Looking for mail' : `No mail with ${nameOf(c).split(' ')[0]} yet.`}</p>`}
      </section>
    </div>
  </article>`;
}

// --- the page -----------------------------------------------------------------------------------
export function PeopleView() {
  const { state, ui } = useApp();
  const phone = useMedia(PHONE), [scopeKey, setScope] = useState('all'), [q, setQ] = useState(''), [ticked, setTicked] = useState([]), [selecting, setSelecting] = useState(false), listRef = useRef();
  const groups = groupNames(), soon = birthdaysSoon();
  const scope = scopeKey.startsWith('g:') && !groups.includes(scopeKey.slice(2)) ? 'all' : scopeKey, group = scope.startsWith('g:') ? scope.slice(2) : null;
  const base = scope === 'fav' ? state.contacts.filter((c) => c.favourite) : scope === 'bday' ? soon : group ? state.contacts.filter((c) => c.groups?.includes(group)) : state.contacts;
  const find = low(q), hit = (c) => !find || low([c.name, c.company, c.title, ...emailsOf(c).map((e) => e.value), ...phonesOf(c).map((p) => p.value), ...(c.groups || [])].join(' ')).includes(find);
  const list = scope === 'bday' ? base.filter(hit) : base.filter(hit).sort(byName);
  const open = byId('contacts', ui.contactId) || (phone ? null : list[0]);
  const picked = ticked.filter((id) => byId('contacts', id)), choosing = selecting || picked.length > 0;
  const title = { all: 'All contacts', fav: 'Favourites', bday: 'Birthdays soon' }[scope] || group;
  const pick = (key) => { setScope(key); setTicked([]); setSelecting(false); setQ(''); setUI({ drawer: false, contactId: null }); listRef.current?.scrollTo(0, 0); };
  const toggle = (id) => setTicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const stop = () => { setTicked([]); setSelecting(false); };
  const chosen = () => picked.map((id) => asPerson(byId('contacts', id)));
  const nextOf = (id) => { if (phone) return null; const i = list.findIndex((c) => c.id === id); return (list[i + 1] || list[i - 1])?.id || null; };

  const groupMenu = (e, g) => {
    e.preventDefault();
    const inside = state.contacts.filter((c) => c.groups?.includes(g));
    openMenu(e, [
      { label: 'Email this group', icon: 'mail-plus', onClick: () => write(inside.map(asPerson)) },
      { label: 'Edit group', icon: 'pencil', onClick: () => openGroupEditor(g, inside.map((c) => c.id), (n) => { if (scope === `g:${g}`) setScope(`g:${n}`); }) },
      '-', { label: 'Delete group', icon: 'trash-2', danger: true, onClick: () => transact(`Group "${g}" deleted`, (t) => inside.forEach((c) => t.set('contacts', c.id, { groups: c.groups.filter((x) => x !== g) }))) },
    ], { label: `Options for ${g}` });
  };
  const addToGroup = (e) => openMenu(e, [
    ...groups.map((g) => ({ label: g, icon: 'users', onClick: () => { transact(`${count(picked.length, 'contact')} added to ${g}`, (t) => picked.forEach((id) => { const c = byId('contacts', id); if (!c.groups?.includes(g)) t.set('contacts', id, { groups: [...(c.groups || []), g] }); })); stop(); } })),
    groups.length > 0 && '-', { label: 'New group', icon: 'plus', onClick: () => openGroupEditor('', picked, (n) => { stop(); setScope(`g:${n}`); }) },
  ], { label: 'Add to group' });
  const remove = async () => {
    if (picked.length > 1 && !(await confirmDialog({ title: `Delete ${picked.length} contacts?`, text: 'Their mail stays where it is.', ok: 'Delete', danger: true }))) return;
    deleteContacts(picked); stop();
  };
  const move = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) { if (e.key === 'Escape' && choosing) { e.stopPropagation(); stop(); } return; }
    e.preventDefault();
    const rows = [...listRef.current.querySelectorAll('.who')], to = rows[rows.indexOf(e.currentTarget) + step];
    if (to) { to.focus(); if (!phone && !choosing) setUI({ contactId: to.dataset.id }); }
  };

  useEffect(() => { listRef.current?.querySelector('.prow.on')?.scrollIntoView({ block: 'nearest' }); }, [open?.id]);

  const heading = (c) => (scope === 'bday' ? MONTHS[new Date(birthday(c).next).getMonth()] : letterOf(c));
  let last = null;
  const item = (key, icon, name, n, menu) => html`<div key=${key} class=${cx('item', scope === key && 'on', menu && 'has-menu')} onContextMenu=${menu}><button type="button" class="go" aria-current=${scope === key ? 'page' : undefined} onClick=${() => pick(key)}><${Icon} n=${icon} size=${18} /><span class="clip">${name}</span><span class="n num">${n}</span></button>${menu && html`<${IconBtn} n="ellipsis" size=${16} label=${`Options for ${name}`} onClick=${menu} />`}</div>`;

  return html`<div class="people">
    <${Side} label="Contact lists" cls="people-side">
      <div class="top"><${Btn} kind="solid" icon="user-plus" onClick=${() => { setUI({ drawer: false }); openContactEditor(group ? { groups: [group] } : {}); }}>New contact<//></div>
      <nav class="scroll-y" aria-label="Contact lists">
        ${item('all', 'book-user', 'All contacts', state.contacts.length)}
        ${item('fav', 'star', 'Favourites', state.contacts.filter((c) => c.favourite).length)}
        ${item('bday', 'cake', 'Birthdays soon', soon.length)}
        <div class="h"><span>Groups</span><${IconBtn} n="plus" size=${16} label="New group" onClick=${() => openGroupEditor('', [], (n) => { pick(`g:${n}`); })} /></div>
        ${groups.map((g) => item(`g:${g}`, 'users', g, state.contacts.filter((c) => c.groups?.includes(g)).length, (e) => groupMenu(e, g)))}
        ${!groups.length && html`<p class="nil">No groups yet</p>`}
        <${Trouble} what="contacts" />
      </nav>
    <//>
    ${!(phone && open) && html`<section class="book panel" aria-label=${title}>
      ${choosing ? html`<header class="sel"><input type="checkbox" aria-label="Select all" checked=${list.length > 0 && list.every((c) => picked.includes(c.id))} onChange=${(e) => { setSelecting(true); setTicked(e.target.checked ? list.map((c) => c.id) : []); }} /><b class="num">${picked.length} selected</b>
          <${IconBtn} n="mail-plus" label="Email all" disabled=${!picked.length} onClick=${() => { write(chosen()); stop(); }} />
          <${IconBtn} n="users" label="Add to group" disabled=${!picked.length} onClick=${addToGroup} />
          <${IconBtn} n="trash-2" label="Delete" disabled=${!picked.length} onClick=${remove} />
          <${IconBtn} n="x" label="Cancel selection" onClick=${stop} /></header>`
        : html`<header><h1 class="clip">${title}</h1><small class="num">${base.length}</small><span class="sp"></span>
          ${group && html`<${IconBtn} n="mail-plus" label="Email this group" onClick=${() => write(base.map(asPerson))} />`}
          <${IconBtn} n="list-checks" label="Select contacts" disabled=${!list.length} onClick=${() => setSelecting(true)} />
          ${phone && html`<${IconBtn} n="user-plus" label="New contact" onClick=${() => openContactEditor(group ? { groups: [group] } : {})} />`}</header>`}
      <div class="seek"><${Icon} n="search" size=${16} /><input type="search" aria-label="Search contacts" placeholder="Search contacts" value=${q} onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => { if (e.key === 'ArrowDown') { e.preventDefault(); listRef.current.querySelector('.who')?.focus(); } if (e.key === 'Escape' && q) { e.stopPropagation(); setQ(''); } }} /></div>
      <ul class=${cx('names scroll-y', choosing && 'choosing')} ref=${listRef}>
        ${list.flatMap((c) => {
          const h = heading(c), first = h !== last, on = picked.includes(c.id);
          last = h;
          return html`${first && html`<li class="az" key=${`h-${h}`}><h2>${h}</h2></li>`}
            <li key=${c.id} class=${cx('prow', open?.id === c.id && 'on', on && 'ticked')} onContextMenu=${(e) => { e.preventDefault(); openMenu(e, [
              { label: 'New message', icon: 'mail-plus', disabled: !emailsOf(c).length, onClick: () => write([asPerson(c)]) }, { label: 'Edit', icon: 'pencil', onClick: () => openContactEditor(c) },
              { label: c.favourite ? 'Remove from Favourites' : 'Add to Favourites', icon: 'star', onClick: () => setFavourite(c, !c.favourite) }, { label: 'Select', icon: 'check', onClick: () => toggle(c.id) },
              '-', { label: 'Delete contact', icon: 'trash-2', danger: true, onClick: () => deleteContacts([c.id], nextOf(c.id)) }], { label: nameOf(c) }); }}>
              <button type="button" class="pic" role="checkbox" aria-checked=${String(on)} aria-label=${`Select ${nameOf(c)}`} onClick=${() => toggle(c.id)}><${Face} c=${c} size=${36} /><i><${Icon} n="check" size=${15} /></i></button>
              <button type="button" class="who" data-id=${c.id} aria-current=${open?.id === c.id ? 'true' : undefined} onKeyDown=${move} onClick=${() => (selecting || (phone && choosing) ? toggle(c.id) : setUI({ contactId: c.id }))}>
                <span class="nm"><span class="clip">${nameOf(c)}</span>${c.favourite && html`<${Icon} n="star" size=${13} fill />`}</span>
                <small class="clip">${scope === 'bday' ? `${birthday(c).text}, ${birthday(c).when}` : roleOf(c) || asPerson(c).email || phonesOf(c)[0]?.value || ''}</small></button>
            </li>`;
        })}
        ${!list.length && html`<li><${Empty} title=${find ? 'No match' : scope === 'bday' ? 'No birthdays soon' : scope === 'fav' ? 'No favourites yet' : 'No contacts yet'} text=${find ? `Nobody here matches "${q.trim()}".` : scope === 'bday' ? `Nobody has a birthday in the next ${SOON} days.` : scope === 'fav' ? 'Star a contact to keep it here.' : 'Add the people you write to.'}>${find && scope !== 'all' && html`<${Btn} onClick=${() => setScope('all')}>Search all contacts<//>`}${backend && !state.contacts.length && html`<${Btn} icon="user-plus" onClick=${() => openContactEditor()}>New contact<//>`}<//></li>`}
      </ul>
    </section>`}
    ${open ? html`<${Detail} key=${open.id} c=${open} onBack=${phone && (() => setUI({ contactId: null }))} next=${nextOf(open.id)} onGroup=${(g) => pick(`g:${g}`)} />` : !phone && html`<div class="person panel"></div>`}
  </div>`;
}

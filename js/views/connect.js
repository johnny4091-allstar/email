// Adding a mailbox, without the screen: names and servers to start from, and for the apps the whole way through the engine,
// from an address to a mailbox that fills. accounts.js draws it.
// The password lives in here only, until the mailbox is added or the dialog is gone. It is never put into the store.
import { backend } from '../backend.js';
import { state, byId } from '../store.js';
import { reasonOf } from '../live.js';
import { providerById, discover, settingsFor } from '../data/providers.js';

export const COLORS = [
  ['#0a63c9', 'Blue'], ['#1d3f8f', 'Navy'], ['#0e7490', 'Teal'], ['#0f766e', 'Pine'], ['#17693a', 'Green'], ['#4d7c0f', 'Olive'], ['#a16207', 'Ochre'],
  ['#b45309', 'Amber'], ['#c8202f', 'Red'], ['#b02a6b', 'Rose'], ['#7c3aad', 'Purple'], ['#5b3fd6', 'Violet'], ['#6b4f3a', 'Brown'], ['#475569', 'Slate'],
];
const low = (s) => String(s ?? '').trim().toLowerCase();
export const valid = (email) => /^[^\s@<>(),;:"]+@[^\s@]+$/.test(email.trim()) && !!discover(email);
/** The account that has this address already. */
export const known = (email) => state.accounts.find((a) => low(a.email) === low(email));
export const taken = (twin) => `${twin.email} is already added${twin.label ? ` as ${twin.label}` : ''}.`;
export const badServer = (s) => (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(s.host.trim()) ? 'Enter a server name, such as imap.company.example.' : !(+s.port >= 1 && +s.port <= 65535) ? 'The port is a number from 1 to 65535.' : '');

/** Server settings to start from: the provider's own, or a guess from the address. */
export function serversFor(p, email) {
  const f = discover(email), domain = low(email).split('@')[1];
  if (p.imap.host) return { imap: { ...p.imap }, smtp: { ...p.smtp }, guessed: false };
  if (p.id === 'exchange') return { imap: { ...p.imap, host: `mail.${domain}` }, smtp: { ...p.smtp, host: `mail.${domain}` }, guessed: true };
  return { imap: { ...f.imap }, smtp: { ...f.smtp }, guessed: f.guessed };
}
export function freeLabel(p, email) {
  const domain = low(email).split('@')[1].split('.')[0];
  const base = ['imap', 'exchange', 'microsoft365'].includes(p.id) ? domain[0].toUpperCase() + domain.slice(1) : p.name.replace(/( Mail|\.com)$/, '');
  const used = state.accounts.map((a) => a.label.toLowerCase());
  let label = base, i = 2;
  while (used.includes(label.toLowerCase())) label = `${base} ${i++}`;
  return label;
}
/** What the last step starts with. */
export function firstChoices(p, email) {
  const used = state.accounts.map((a) => a.color.toLowerCase());
  return { label: freeLabel(p, email), color: !used.includes(p.color) ? p.color : COLORS.find(([c]) => !used.includes(c))?.[0] || p.color, range: 'quarter', calendar: true, contacts: true };
}

// --- the apps -------------------------------------------------------------------------------------
export const DAV = ['calendar', 'contacts'];
export const dav = (list) => (list.length > 1 ? 'calendar and contacts' : list[0] || '');
/** Services whose servers the person has to see and confirm: nobody but the domain itself vouches for them. */
const OWN = ['imap', 'exchange'];
/** Who the sign-in page belongs to. */
export const signInName = (provider) => ({ gmail: 'Google', outlook: 'Microsoft', microsoft365: 'Microsoft' })[provider] || providerById(provider).name;
/** What the provider calls the password for apps, when it always wants one. */
export const secretName = (help) => (help?.password?.when === 'always' ? help.password.name : 'password');

/** The field an answer is about: 'password' | 'imap' | 'smtp' | 'dav' | 'step' (none of them). `servers` helps when the answer names a server only in its text. */
export function fieldOf({ where, reason, message = '' }, servers = {}) {
  if (['password', 'app-password', 'switched-off', 'locked'].includes(reason)) return 'password';
  if (['offline', 'busy', 'late', 'no-mailbox', 'provider', 'other-account'].includes(reason)) return 'step';
  if (['imap', 'smtp'].includes(where)) return where;
  if (/calendar or address book/.test(message)) return 'dav';
  if (/Enter the (new )?password/.test(message)) return 'password';
  const named = (kind, word) => new RegExp(`\\b${word} server\\b`).test(message) || (servers[kind]?.host && message.includes(servers[kind].host));
  if (named('imap', 'incoming') !== named('smtp', 'outgoing')) return named('imap', 'incoming') ? 'imap' : 'smtp';
  return reason && !['answer', 'app', 'scope', 'state', 'organisation', 'denied'].includes(reason) && servers.imap ? 'imap' : 'step';
}
const problem = (e) => ({ message: reasonOf(e), help: e?.help || null, reason: e?.reason });
const tell = (method, params) => backend.call(method, params).catch(() => {}); // clearing up: nothing to say when it fails

export class Connecting {
  step = 'address'; // address | cannot | sign-in | other | password | options | done
  busy = '';        // look | browser | test | add | allow: what the engine is doing right now
  email = ''; provider = null; // typed, and the service that was picked by hand
  found = null;     // the engine's answer to `discover`
  ticket = null;    // { ticket, email, name }: a finished sign-in
  password = ''; user = ''; imap = null; smtp = null; dav = { calendar: '', contacts: '' }; form = false;
  opts = null; errors = {};
  id = null; missing = []; // the new account, and what its provider has not allowed yet
  changed = null; open = true; told = null; // told(text): how it ended when nobody looks any more
  #turn = 0; #stopping = null;

  set(patch) { Object.assign(this, patch); this.changed?.(); }
  wrong(at, message, more = {}) { this.set({ errors: { [at]: { message, ...more } } }); return false; }
  /** One thing at a time. What was given up answers later, and is ignored or cleared away. */
  async #run(busy, job, { failed, late } = {}) {
    const mine = ++this.#turn;
    this.set({ busy, errors: {} });
    try {
      const r = await job();
      if (mine !== this.#turn) { late?.(r); return undefined; }
      this.set({ busy: '' });
      return r;
    } catch (e) {
      if (mine !== this.#turn) return undefined;
      this.busy = '';
      if (e?.code === 'cancelled' && e.reason !== 'denied') this.set({}); else if (failed) failed(e); else this.wrong('step', reasonOf(e), problem(e));
      return undefined;
    }
  }
  /** Give up what is under way. A mailbox that is being added is finished all the same. */
  stop() {
    const was = this.busy;
    if (!was || was === 'add') return;
    this.#turn++;
    if (was === 'look') tell('cancelDiscover');
    if (was === 'browser' || was === 'allow') this.#stopping = tell('cancelSignIn');
    this.set({ busy: '' });
  }
  /** The dialog is closed. What was typed stays until forget(), so that it can be opened again. */
  leave() { this.open = false; if (this.busy !== 'allow') this.stop(); }
  /** Throw away the password, and the sign-in at the provider that led to nothing. */
  forget() { this.password = ''; if (this.ticket) tell('cancelSignIn', { ticket: this.ticket.ticket }); this.ticket = null; }

  // --- the address ---
  type(email) {
    const f = valid(email) && discover(email);
    this.set({ email, errors: {}, ...(f && !f.guessed && { provider: null }) }); // a known domain decides
  }
  /** Find out how this address is connected. `provider` when the person picked a service. */
  async look(provider = this.provider) {
    const email = this.email.trim();
    this.provider = provider;
    if (!email) return this.wrong('email', provider ? '' : 'Enter the address of the mailbox you want to add.');
    if (!valid(email)) return this.wrong('email', 'Enter a full address, such as name@company.example.');
    const twin = known(email);
    if (twin) return this.wrong('email', taken(twin));
    const found = await this.#run('look', () => backend.call('discover', { email, ...(provider && { provider }) }), { failed: (e) => this.wrong('email', reasonOf(e)) });
    return found && this.arrive(found);
  }
  /** A service was picked. With no address yet, its own page can still ask who it is. */
  async pick(provider) {
    if (this.email.trim()) return this.look(provider);
    const way = await this.#run('look', async () => (await backend.call('providers'))[provider]), p = providerById(provider);
    if (!way) return false;
    if (way.signIn || way.cannot) return this.arrive({ provider, name: p.name, ...way, imap: p.imap, smtp: p.smtp, dav: p.dav || null, help: settingsFor(p, '').help || {}, others: [] });
    this.provider = provider;
    return this.wrong('email', '');
  }
  /** The way for this provider is known: go it. */
  arrive(found) {
    this.set({ found, imap: { ...found.imap }, smtp: { ...found.smtp }, dav: { calendar: (OWN.includes(found.provider) && found.dav?.calendar) || '', contacts: (OWN.includes(found.provider) && found.dav?.contacts) || '' },
      form: OWN.includes(found.provider) || !!found.guessed || !!found.bridge, user: '', opts: null, errors: {}, step: found.cannot ? 'cannot' : found.signIn ? 'sign-in' : 'password' });
    return this.step !== 'sign-in' || this.signIn();
  }
  get address() { return this.ticket?.email || this.email.trim(); }
  back() {
    this.stop();
    if (this.step === 'options' && !this.ticket) return this.set({ step: 'password', errors: {} });
    this.forget();
    return this.set({ step: 'address', provider: null, errors: {}, opts: null });
  }

  // --- the provider's own page ---
  async signIn() {
    await this.#stopping; // or it would stop the new one
    this.forget();
    this.set({ step: 'sign-in' });
    const provider = this.found.provider, drop = (r) => r?.ticket && tell('cancelSignIn', { ticket: r.ticket });
    const r = await this.#run('browser', () => backend.call('signIn', { provider, email: this.email.trim() }), { late: drop });
    return r && this.signed(r);
  }
  /** A sign-in that began before the app was started again has ended. The rest of the dialog goes on from there. */
  came({ provider, ...ticket }) {
    const p = providerById(provider);
    this.stop();
    this.set({ found: { provider, name: p.name, signIn: true, password: provider === 'gmail', cannot: null, help: settingsFor(p, '').help || {}, others: [] }, form: false, opts: null });
    return this.signed(ticket);
  }
  /** Somebody signed in. It may be another person than the address says. */
  signed(ticket) {
    this.ticket = ticket;
    const twin = known(ticket.email);
    if (twin) { this.forget(); this.set({ step: 'sign-in' }); return this.wrong('step', `You signed in as ${ticket.email}. ${taken(twin)}`); }
    if (this.email.trim() && low(ticket.email) !== low(this.email)) return this.set({ step: 'other', errors: {} });
    return this.choices();
  }
  /** An app password instead, where the provider takes one. */
  usePassword() {
    this.stop(); this.forget();
    if (!valid(this.email)) { this.provider = this.found.provider; this.set({ step: 'address' }); return this.wrong('email', ''); }
    return this.set({ step: 'password', form: false, errors: {} });
  }

  // --- a password ---
  params() {
    const { found, ticket } = this, server = (s) => ({ host: s.host.trim(), port: +s.port, security: s.security });
    if (ticket) return { ticket: ticket.ticket, provider: found.provider, email: ticket.email };
    return { email: this.email.trim(), provider: found.provider, user: this.user.trim(), password: this.password, ...(this.form && { imap: server(this.imap), smtp: server(this.smtp) }),
      ...(OWN.includes(found.provider) && { dav: Object.fromEntries(DAV.map((k) => [k, this.dav[k].trim() || null])) }) };
  }
  async check() {
    const bad = this.form ? { imap: badServer(this.imap), smtp: badServer(this.smtp) } : {}, errors = {};
    if (!this.password) errors.password = { message: `Enter the ${secretName(this.found.help)} of this mailbox.` };
    for (const k of ['imap', 'smtp']) if (bad[k]) errors[k] = { message: bad[k] };
    if (OWN.includes(this.found.provider) && DAV.some((k) => this.dav[k].trim() && !/^https:\/\/\S+$/i.test(this.dav[k].trim()))) errors.dav = { message: 'Enter the whole address, starting with https://' };
    if (Object.keys(errors).length) { this.set({ errors }); return false; }
    const r = await this.#run('test', () => backend.call('test', this.params()), { failed: (e) => this.refused(e) });
    if (!r) return false;
    return r.ok ? this.choices() : this.refused(r);
  }
  /** The mailbox did not open. The reason goes next to the field it is about, and hidden fields come up for it. */
  refused(e) {
    const at = fieldOf(e, { imap: this.imap, smtp: this.smtp });
    if (['imap', 'smtp', 'dav'].includes(at)) this.form = true;
    return this.wrong(at, reasonOf({ code: 'known', ...e, message: e.message }), { help: e.help || null, moved: e.moved || null, reason: e.reason });
  }

  // --- names, and what to sync ---
  /** Can this mailbox bring a calendar or contacts along? */
  offers(k) {
    if (this.ticket) return true;
    if (this.found.provider === 'gmail') return false;
    return OWN.includes(this.found.provider) ? !!this.dav[k].trim() : !!this.found.dav?.[k];
  }
  choices() {
    const p = providerById(this.found.provider);
    this.opts ??= { ...firstChoices(p, this.address), name: this.ticket?.name || state.accounts[0]?.name || '' };
    this.set({ step: 'options', errors: {} });
    return true;
  }
  async add() {
    const o = this.opts, sync = { range: o.range, ...Object.fromEntries(DAV.map((k) => [k, this.offers(k) && o[k]])) }, email = this.address;
    const r = await this.#run('add', () => backend.call('addAccount', { ...this.params(), label: o.label.trim(), name: o.name.trim(), color: o.color, sync }), { failed: (e) => {
      if (!this.open) { this.forget(); this.told?.(`${email} was not added. ${reasonOf(e)}`, 'triangle-alert'); return; }
      if (e.reason === 'late') { this.ticket = null; this.step = 'sign-in'; } else if (e.reason) this.step = this.ticket ? 'sign-in' : 'password';
      if (this.step === 'password') this.refused(e); else this.wrong('step', reasonOf(e), problem(e));
    } });
    if (!r) return false;
    this.password = ''; this.ticket = null;
    this.set({ email, id: r.id, step: 'done', missing: r.needs || [] });
    if (!this.open) this.told?.(`${email} added`, 'check');
    if (this.missing.length && this.open) this.allow();
    return true;
  }
  /** Google asks for the calendar and the contacts on a page of their own. */
  async allow() {
    const asked = this.missing, wants = Object.fromEntries(DAV.map((k) => [k, asked.includes(k)])), email = byId('accounts', this.id)?.email || this.email;
    await this.#stopping;
    const r = await this.#run('allow', () => backend.call('allow', { id: this.id, ...wants }));
    if (!r) return false;
    this.set({ missing: asked.filter((k) => !r[k]) });
    if (!this.open && !this.missing.length) this.told?.(`The ${dav(asked)} of ${email} ${asked.length > 1 || asked[0] === 'contacts' ? 'are' : 'is'} connected`, 'check');
    return true;
  }
  skip() { this.stop(); }
}

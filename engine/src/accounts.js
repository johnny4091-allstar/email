// Accounts: how to connect a mailbox, signing in, the saved secrets, and adding, changing and removing accounts.
// What the interface sees of an account is `json`; servers, user names and the way of signing in are `private`;
// passwords and tokens are in host.secrets only (auth/tokens.js).
import { MailError, newId, lower, same } from './util.js';
import { ALL_PROVIDERS, providerById, providerFor, settingsFor, parseAddress } from '../../js/data/providers.js';
import { createDiscovery, ownerOf } from './discover.js';
import { createOAuth, serviceOf, serviceName, authError, askJson } from './auth/oauth.js';
import { createTokens, notNow } from './auth/tokens.js';
import { checkMail, checkGraph, explain, isLoopback, namesFor } from './auth/check.js';

const TICKET_LIFE = 10 * 60 * 1000, TEST_LIFE = 3 * 60 * 1000;
const DAYS = { month: 30, quarter: 90, year: 365, all: 0 };
const DAV = ['calendar', 'contacts'];
const NO_GOOGLE_DAV = 'Google Calendar and Contacts need the Google sign-in. They cannot be reached with an app password.';
const oneLine = (s, max = 120) => String(s ?? '').replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, max);

export function createAccounts(ctx) {
  const { store, host, db, change, lock, parts } = ctx;
  const oauth = createOAuth(ctx), tokens = createTokens(ctx, oauth), discovery = createDiscovery(ctx);
  const tickets = new Map(); // ticket -> { service, provider, tokens, email, … , timer }
  const passed = new Map();  // fingerprint of settings that worked a moment ago -> { at, result }
  const renewedPassword = new Map(); // account -> when its password was replaced
  const gone = new Set(); // accounts whose secrets were deleted; nothing may be saved for them any more
  let stops = 0; // how often a sign-in was stopped
  let news = null; // { what, until }: how a sign-in ended that began before the app was started again
  const passwordKey = (id) => `${id}/password`, mainKey = (id) => `${id}/tokens`, moreKey = (id) => `${id}/tokens-more`;

  // --- what is possible for a provider ------------------------------------------------------------------------
  /** { auth: 'oauth' | 'password' | 'none', signIn, password, cannot }: what the interface may offer. */
  function waysFor(provider) {
    const service = serviceOf(provider.id), signIn = !!service && !!oauth.client(service), only = service === 'microsoft';
    let cannot = provider.cannot?.any || provider.cannot?.[host.platform] || null;
    if (only && !signIn) cannot = `This version of the app cannot sign in with Microsoft yet, and ${provider.name} does not let mail apps in with a password.`;
    return { auth: cannot ? 'none' : signIn ? 'oauth' : 'password', signIn: signIn && !cannot, password: !cannot && !only, cannot };
  }
  const describe = (f) => ({
    provider: f.provider.id, name: f.provider.id === 'imap' && f.name ? f.name : f.provider.name, ...waysFor(f.provider), imap: f.imap, smtp: f.smtp, dav: f.dav, savesSent: !!f.provider.savesSent,
    guessed: f.guessed, source: f.source, help: f.help, appPassword: !!f.provider.appPassword, bridge: !!f.provider.bridge, moved: f.provider.moved || null,
  });

  // --- checking the settings of a mailbox ----------------------------------------------------------------------
  function cleanServer(s, what) {
    let name = '';
    try { const u = new URL(`https://${String(s?.host ?? '').trim()}`); if (u.href === `https://${u.host}/` && !u.port) name = u.hostname.replace(/^\[|\]$/g, ''); } catch { /* not a server name */ }
    const port = Number(s?.port);
    if (!name) throw new MailError('invalid', `Enter the name of the ${what} server, such as ${what === 'incoming' ? 'imap' : 'smtp'}.company.example.`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MailError('invalid', `The port of the ${what} server is a number from 1 to 65535.`);
    if (!['SSL/TLS', 'STARTTLS'].includes(s.security)) throw new MailError('refused', `Choose SSL/TLS or STARTTLS for the ${what} server. The app does not send a password over an unprotected connection.`);
    return { host: name, port, security: s.security };
  }
  /** The address of a calendar or address book the person typed in. Empty means none. */
  function typedAddress(url) {
    if (!String(url ?? '').trim()) return null;
    const clean = cleanAddress(String(url).trim());
    if (!clean) throw new MailError('invalid', 'Enter the whole address of the calendar or address book, starting with https://');
    return clean;
  }
  const cleanAddress = (url) => { try { const u = new URL(url); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch { return null; } };
  const plainServer = ({ host: h, port, security }) => ({ host: h, port, security });

  /** Everything that follows from what the person entered: provider, servers, names. */
  function plan({ email, provider: id, imap, smtp, dav, user }, ticket = null) {
    const address = parseAddress(ticket?.email || email);
    if (!address) throw new MailError('invalid', 'Enter a full address, such as name@company.example.');
    const provider = ticket ? providerById(ticket.provider) : id ? providerById(id) : providerFor(address.domain) || providerById('imap');
    const table = settingsFor(provider, address.domain, []), own = provider.id === 'imap' || provider.id === 'exchange', hint = discovery.recent(address.domain);
    // A token goes to its own provider only. Tests may name other servers together with their endpoints.
    const test = ticket ? host.services[ticket.service]?.endpoints && { ...host.services[ticket.service].servers, ...(imap && { imap, smtp }) } : null;
    // Discovery found this service for the domain: its servers come from our table. Anything else it heard is a guess that
    // could be forged: those servers are used only when the person confirmed them, which means they are in `imap` and `smtp`.
    const found = hint?.provider?.id === provider.id ? hint : null, heard = hint && !hint.provider && provider.id === 'imap' ? hint : null;
    const near = (url) => { try { return url && [address.domain, imap?.host].filter(Boolean).map(ownerOf).includes(ownerOf(new URL(url).hostname)) ? url : null; } catch { return null; } };
    const from = ticket ? { ...table, ...test } : {
      ...table, ...(found && { imap: found.imap, smtp: found.smtp, user: found.user, dav: found.dav }), ...(imap && { imap }), ...(smtp && { smtp }),
      ...(heard && { user: heard.user || table.user, dav: Object.fromEntries(DAV.map((k) => [k, near(heard.dav?.[k])])) }),
    };
    // The second address for sending belongs to the first one, not to a server the person typed in.
    const spare = [found, table, heard?.smtpAlso?.host === heard?.smtp?.host ? heard : null].filter((x) => x?.smtp?.host && from.smtp && same(plainServer(x.smtp), plainServer(from.smtp))).map((x) => x.smtpAlso).filter(Boolean).slice(0, 1);
    const places = Object.fromEntries(DAV.map((k) => [k, own && dav && k in dav ? typedAddress(dav[k]) : cleanAddress(String(from.dav?.[k] ?? '').replace('{email}', encodeURIComponent(address.address)))]));
    return {
      provider, email: address.address, domain: address.domain, user: oneLine(user, 320), settings: from, spare,
      // Google opens its calendars to its own sign-in only, never to an app password.
      dav: provider.id === 'gmail' && !ticket ? { calendar: null, contacts: null } : places,
    };
  }
  /** Google and Apple show app passwords in groups. The spaces are not part of them. */
  const cleanPassword = (password, provider) => (provider.appPassword || provider.id === 'gmail' ? String(password).replace(/\s+/g, '') : String(password));
  const digest = async (x) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(x))))].map((b) => b.toString(16).padStart(2, '0')).join('');

  /** Log in with these settings. -> { ok: true, … } or { ok: false, where, code, reason, message, help, moved } */
  async function verify(params, ticket) {
    const p = plan(params, ticket), about = { provider: p.provider, help: p.settings.help || {}, online: host.online() }, ways = waysFor(p.provider);
    if (ticket?.service === 'microsoft') {
      const base = oauth.client('microsoft')?.endpoints.graph;
      return { ...(base ? await checkGraph({ base, ask: (url) => askJson(host, url, { token: ticket.tokens.access }) }) : { ok: true }), plan: p };
    }
    if (!ticket && !ways.password) return { ok: false, where: 'provider', code: 'unsupported', reason: 'provider', message: ways.cannot || `${p.provider.name} lets apps in through its own sign-in page only.`, help: null };
    if (!ticket && !params.password) throw new MailError('invalid', 'Enter the password of this mailbox.');
    const imap = cleanServer(p.settings.imap, 'incoming'), smtp = cleanServer(p.settings.smtp, 'outgoing');
    const names = (kind) => namesFor(kind, { email: p.email, user: ticket ? ticket.login || ticket.email : p.user, settings: p.settings, provider: p.provider });
    const job = { ways: { imap: [imap], smtp: [smtp, ...p.spare] }, names: { imap: names('imap'), smtp: names('smtp') }, secret: ticket ? { accessToken: ticket.tokens.access } : { pass: cleanPassword(params.password, p.provider) } };
    const key = await digest(job), old = passed.get(key);
    if (old && Date.now() - old.at < TEST_LIFE) return old.result;
    const result = { ...(await checkMail({ ...job, about })), plan: p };
    if (result.ok) { if (passed.size > 20) passed.clear(); passed.set(key, { at: Date.now(), result }); return result; }
    if (p.provider.moved && ['password', 'app-password'].includes(result.reason)) Object.assign(result, { moved: p.provider.moved, message: `${result.message} ${p.provider.moved.text}` });
    return result;
  }
  const problem = (r) => Object.assign(authError(r.code, r.reason, r.message, { help: r.help, retry: ['offline', 'timeout', 'busy'].includes(r.code) }), { where: r.where });

  // --- tickets: a finished sign-in that waits for the rest of the dialog ------------------------------------------
  const drop = (id) => { const t = tickets.get(id); if (t) { clearTimeout(t.timer); tickets.delete(id); if (news?.what.ticket === id) news = null; } return t; };
  function ticketFor(id) {
    const t = tickets.get(id);
    if (!t || t.until < Date.now()) { drop(id); throw authError('timeout', 'late', 'Too much time has passed since you signed in. Please sign in again.'); }
    return t;
  }
  /**
   * Sign in at the provider and go on from there. `job` says how: { for: a name in `after`, service, wants, email, … }.
   * It is kept while the browser is open, because Android may stop the app meanwhile (see `signedIn`).
   */
  const signInFor = async (job, options) => (await goOn(() => oauth.signIn(job, options))).result;
  async function goOn(signIn) {
    const round = stops, { job, ...got } = await signIn(), who = await oauth.who(job.service, got);
    if (job.wants.includes('mail') && !got.tokens.can.mail) throw authError('refused', 'scope', `${serviceName(job.service)} did not get your permission to open the mail. Sign in again and leave the box for mail ticked.`);
    if (round !== stops) throw authError('cancelled', 'cancelled', 'Signing in was stopped.');
    return { job, result: await after[job.for](job, { tokens: got.tokens, who: { ...who, email: parseAddress(who.email)?.address || '' } }) };
  }
  const after = {
    /** A new account: the tokens stay here under a ticket until the dialog is done. */
    async add({ service, provider, email }, { tokens: set, who }) {
      const address = who.email || email, name = oneLine(who.name);
      if (!address) throw authError('server', 'answer', `${serviceName(service)} did not say which address this is. Type your address first, then sign in.`);
      const id = newId('ticket'), timer = setTimeout(() => drop(id), TICKET_LIFE);
      timer.unref?.();
      tickets.set(id, { service, provider, tokens: set, email: address, login: who.login || '', name, sub: who.sub, until: Date.now() + TICKET_LIFE, timer });
      return { ticket: id, email: address, name };
    },
    async allow({ service, account: id, wants, calendar, contacts }, got) {
      const a = await known(id), apart = service === 'google', { can } = got.tokens, asked = { calendar, contacts };
      mustBe(a, got.who);
      await keep(id, () => tokens.put(apart ? moreKey(id) : mainKey(id), got.tokens));
      // The person may have left a box unticked, also one that was ticked before.
      await saveSync(id, (now) => ({ ...now, ...Object.fromEntries(DAV.filter((k) => !apart || wants.includes(k)).map((k) => [k, !!can[k] && (asked[k] || !!now[k])])) }));
      syncSoon(id, 'allowed');
      return { calendar: !!can.calendar, contacts: !!can.contacts, settings: !!can.settings };
    },
    async again(job, got) {
      const id = job.account;
      if (!job.wants.includes('mail')) { await after.allow(job, got); return { ok: true, needs: [] }; }
      const a = await known(id);
      mustBe(a, got.who);
      await keep(id, () => tokens.put(mainKey(id), got.tokens));
      const used = await apartFor(a), works = !used.length || (await tokens.access(moreKey(id), { service: used[0] }).then(() => true, (e) => e?.code !== 'signin'));
      syncSoon(id, 'signed-in');
      return { ok: true, needs: works ? [] : used };
    },
  };
  /** What to ask the provider for: what is wanted now, and what it has allowed before. */
  async function wish(a, { calendar = false, contacts = false, settings = false }) {
    const service = a.private.oauth;
    if (!service) throw new MailError('unsupported', a.provider === 'gmail' ? NO_GOOGLE_DAV : `${a.email} signs in with a password, there is nothing to allow.`);
    const apart = service === 'google', had = (await tokens.can(apart ? moreKey(a.id) : mainKey(a.id))) || {};
    const wants = apart ? DAV.filter((k) => (k === 'calendar' ? calendar : contacts) || had[k]) : settings || had.settings ? ['mail', 'settings'] : ['mail'];
    return { for: 'allow', account: a.id, service, wants, email: a.private.user || a.email, calendar, contacts };
  }
  /** Calendar and contacts that are synced with tokens of their own. */
  const apartFor = async (a) => { const more = await tokens.can(moreKey(a.id)); return DAV.filter((k) => more?.[k] && a.private.sync?.[k]); };

  // --- saved accounts ---------------------------------------------------------------------------------------------
  const twinOf = async (email, sub = '', except = '') => (await store.accounts()).find((a) => a.id !== except && ([a.email, a.private.user].some((x) => lower(x) === lower(email)) || (sub && a.private.sub === sub)));
  const known = async (id) => { const a = await store.account(id); if (!a) throw new MailError('notfound', 'This account is no longer in the app.'); return a; };
  /** Which saved token covers a service: Google keeps calendar and contacts apart from mail. */
  async function keyFor(a, service) {
    if (a.private.oauth !== 'google' || !DAV.includes(service)) return mainKey(a.id);
    return (await tokens.can(mainKey(a.id)))?.[service] ? mainKey(a.id) : moreKey(a.id);
  }
  /** Run a pass over one account without waiting for it. */
  function syncSoon(id, reason) {
    (async () => {
      const a = await store.account(id);
      if (!a) return;
      if (ctx.sync) { await ctx.sync({ account: id, reason }); return; }
      await lock(`sync:${id}`, async () => {
        ctx.status(id, 'syncing', reason === 'added' ? 'Fetching your mail' : 'Checking for mail');
        try { for (const p of [parts.outbox, parts.sync, parts.planner]) { const now = await store.account(id); if (now) await p?.syncAccount?.(now, { reason }); } ctx.status(id, 'idle'); } catch (e) { ctx.fail(id, e); }
      });
    })().catch((e) => ctx.log('error', `first sync: ${e?.stack || e}`));
  }
  /** Save a secret, unless the account was removed meanwhile (the browser may have been open for minutes). */
  const keep = (id, save) => lock(`secrets:${id}`, async () => { if (gone.has(id)) throw new MailError('notfound', 'This account is no longer in the app.'); await save(); });
  /** Forget every secret of an account, then give the access back at the provider where it offers that. */
  async function forget(id) {
    const sets = [];
    await lock(`secrets:${id}`, async () => {
      gone.add(id);
      for (const key of [mainKey(id), moreKey(id)]) sets.push(await tokens.remove(key));
      await host.secrets.remove(passwordKey(id));
    });
    if (host.online()) await Promise.all(sets.filter(Boolean).map((s) => oauth.revoke(s).catch(() => ctx.log('warn', 'accounts: the access could not be given back at the provider'))));
  }

  const accounts = {
    /**
     * What to log in with: { user, pass } or { user, accessToken }.
     * service: 'mail' (same as 'imap') | 'smtp' | 'calendar' | 'contacts'. For iCloud the user name of IMAP and SMTP differs.
     */
    async login(id, service = 'mail') {
      const a = await known(id), p = a.private, user = (service === 'smtp' ? p.smtp?.user : DAV.includes(service) ? p.dav?.user || p.smtp?.user : p.imap?.user) || p.user || a.email;
      if (p.auth === 'oauth') return { user, accessToken: await accounts.token(id, service) };
      let pass;
      try { pass = await host.secrets.get(passwordKey(id)); } catch (e) { throw notNow(e) || authError('signin', 'unreadable', `The saved password of ${a.email} could not be read on this device. Please enter it again.`, { cause: e }); }
      if (!pass) throw authError('signin', 'missing', `The password of ${a.email} is no longer on this device. Please enter it again.`);
      return { user, pass };
    },
    /** A bare access token for web requests. service: 'mail' | 'calendar' | 'contacts' | 'graph' | 'settings'. */
    async token(id, service = 'mail') {
      const a = await known(id);
      if (a.private.auth !== 'oauth') throw new MailError('unsupported', `${a.email} signs in with a password.`);
      const email = a.private.user || a.email, want = service === 'smtp' || service === 'imap' ? 'mail' : service;
      return tokens.access(await keyFor(a, want), { email, service: want });
    },
    /**
     * A server refused the login. True when one more try with a new login() can help.
     * `used`: what login() or token() gave, when the caller still has it. Then the answer is exact.
     */
    async rejected(id, service = 'mail', used = null) {
      const a = await store.account(id);
      if (!a) return false;
      if (a.private.auth === 'oauth') return tokens.refused(await keyFor(a, service), typeof used === 'string' ? used : used?.accessToken);
      return used?.pass ? used.pass !== (await host.secrets.get(passwordKey(id)).catch(() => null)) : Date.now() - (renewedPassword.get(id) || 0) < 30000;
    },
    /** Turn an error of IMAP or SMTP into one fit to show, with the help of this provider. kind: 'imap' | 'smtp'. */
    async explain(id, e, kind = 'imap') {
      if (e instanceof MailError) return e;
      const a = await store.account(id), provider = providerById(a?.provider), why = explain(e, { kind, server: a?.private[kind] || {}, provider, help: settingsFor(provider, a?.email.split('@')[1]).help, oauth: a?.private.auth === 'oauth', online: host.online() });
      return Object.assign(problem({ ...why, where: kind }), { cause: e });
    },
    /** For every service: may the interface offer its sign-in page, a password, or neither (and why)? */
    ways: () => Object.fromEntries(ALL_PROVIDERS.map((p) => [p.id, { ...waysFor(p), listed: p.listed !== false }])),

    async removeAccount(a) { await forget(a.id); renewedPassword.delete(a.id); },
    /** An account that disappears any other way must not leave its password behind either. */
    async onCommit(changes) { for (const { op, before, after } of changes) if (op.c === 'accounts' && before && !after) await forget(before.id); },
    async start() {
      // An account that was being added when the app stopped: its secrets are of no use to anyone.
      const half = await db.meta('adding');
      if (half) { if (!(await store.account(half))) await forget(half); await db.setMeta('adding', null); }
      await oauth.forget({ old: true }).catch(() => {});
    },
    async stop() { stops++; oauth.cancel(); discovery.cancel(); for (const id of [...tickets.keys()]) drop(id); passed.clear(); },

    methods: {
      /** How to connect this address. `provider` when the person picked one from the list. */
      async discover({ email, provider }) {
        const found = await discovery.find(email, { provider });
        return { email: parseAddress(email).address, ...describe(found), others: found.others.map(describe) };
      },
      async cancelDiscover() { discovery.cancel(); return { ok: true }; },
      async providers() { return accounts.ways(); },

      /** Sign in on the provider's page. The tokens stay here under the ticket. */
      async signIn({ provider, email = '' }) {
        const p = providerById(provider), service = serviceOf(p.id), ways = waysFor(p);
        if (!service || !ways.signIn) throw authError('unsupported', 'app', ways.cannot || `${p.name} has no sign-in page for this app. Use ${p.appPassword || p.id === 'gmail' ? `an ${p.help?.password?.name || 'app password'}` : 'the password of the mailbox'} instead.`);
        return signInFor({ for: 'add', provider: p.id, service, wants: ['mail'], email: parseAddress(email)?.address || '' }, { choose: true });
      },
      /**
       * With `url`: the browser came back after Android had stopped the app, so nobody waits for the answer to the sign-in.
       * What comes of it also goes out as an event. The last one is kept for an interface that was not ready: it asks without `url`.
       */
      async signedIn({ url } = {}) {
        const kept = () => (news && news.until > Date.now() ? news.what : null);
        if (url == null) { const what = kept(); news = null; return what; }
        // A forged or repeated address must not push aside an answer that is still to be fetched.
        const tell = (what) => { if (!what.error || !kept() || kept().error) news = { what, until: Date.now() + TICKET_LIFE }; ctx.emit('signedIn', what); };
        try {
          const { job, result } = await goOn(() => oauth.finish(url)), what = { for: job.for, ...(job.for === 'add' ? { provider: job.provider } : { id: job.account }), ...result };
          tell(what);
          return what;
        } catch (e) {
          tell({ error: e instanceof MailError ? { code: e.code, message: e.message, ...(e.reason && { reason: e.reason }), ...(e.help && { help: e.help }) } : { code: 'server', message: 'Something went wrong. Please try again.' } });
          throw e;
        }
      },
      /** The dialog was closed: throw the sign-in away. Without a ticket, stop the one that waits for the browser. */
      async cancelSignIn({ ticket } = {}) { if (ticket) drop(ticket); else { stops++; news = null; oauth.cancel(); await oauth.forget(); } return { ok: true }; },

      /** Really log in. { ok: true } or { ok: false, where, server, code, reason, message, help: { label, url, steps }, moved } */
      async test(params) {
        const r = await verify(params, params.ticket ? ticketFor(params.ticket) : null);
        if (r.ok) return { ok: true, ...(r.imap && { user: r.imap.user, imap: plainServer(r.imap), smtp: plainServer(r.smtp), ...(r.imap.fingerprint && { fingerprint: r.imap.fingerprint }) }) };
        const { plan: _, ...open } = r;
        return open;
      },

      addAccount: (params) => lock('accounts:add', async () => {
        const ticket = params.ticket ? ticketFor(params.ticket) : null, first = plan(params, ticket);
        const twin = await twinOf(first.email, ticket?.sub);
        if (twin) throw new MailError('invalid', `${twin.email} is already in the app${twin.label && twin.label !== twin.email ? ` as ${oneLine(twin.label, 40)}` : ''}.`);
        const r = await verify(params, ticket);
        if (!r.ok) throw problem(r);
        const { provider, email, dav, domain } = r.plan, graph = ticket?.service === 'microsoft', can = ticket?.tokens.can, id = newId('acc');
        const { sync: ask = {} } = params, days = Number.isInteger(ask.days) && ask.days >= 0 ? ask.days : DAYS[ask.range] ?? 90;
        const offers = (k) => graph || !!dav[k], wants = Object.fromEntries(DAV.map((k) => [k, ask[k] !== false && offers(k)]));
        const sync = { days, ...Object.fromEntries(DAV.map((k) => [k, wants[k] && (!can || !!can[k])])) }, range = Object.keys(DAYS).find((k) => DAYS[k] === days) || 'quarter';
        const where = r.imap ? { imap: pinned(r.imap), smtp: pinned(r.smtp) } : { imap: null, smtp: null };
        const item = {
          id, provider: provider.id, label: oneLine(params.label, 40) || (['imap', 'exchange', 'microsoft365'].includes(provider.id) ? domain.split('.')[0] : provider.name), name: oneLine(params.name) || ticket?.name || email.split('@')[0], email,
          color: /^#[0-9a-f]{6}$/i.test(params.color) ? params.color : provider.color, signature: '', folders: [], autoReply: { on: false, start: null, end: null, message: '' }, signIn: ticket ? 'oauth' : 'password',
          sync: { range, calendar: sync.calendar, contacts: sync.contacts }, ...(where.imap && !ticket && { servers: { imap: plainServer(where.imap), smtp: plainServer(where.smtp) } }),
          private: {
            user: ticket ? ticket.login || email : r.imap.user, auth: ticket ? 'oauth' : 'password', ...(ticket && { oauth: ticket.service, sub: ticket.sub }), ...(graph && { api: 'graph' }), ...where,
            dav: { ...dav, user: ticket ? ticket.login || email : r.smtp.user }, sync, savesSent: !!provider.savesSent,
          },
        };
        // Written down first, so that a crash in the middle leaves no password without an account (see start).
        await db.setMeta('adding', id);
        try {
          if (ticket) await tokens.put(mainKey(id), ticket.tokens); else await host.secrets.set(passwordKey(id), cleanPassword(params.password, provider));
          await change([{ kind: 'add', c: 'accounts', item }], { from: 'engine' });
        } catch (e) {
          if (!(await store.account(id))) { for (const key of [mainKey(id), moreKey(id)]) await tokens.remove(key).catch(() => {}); await host.secrets.remove(passwordKey(id)).catch(() => {}); }
          throw e;
        } finally { await db.setMeta('adding', null).catch(() => {}); }
        if (params.ticket) drop(params.ticket);
        syncSoon(id, 'added');
        // Google asks for these separately: the interface goes on with `allow`.
        return { id, needs: ticket ? DAV.filter((k) => wants[k] && !can[k]) : [] };
      }),

      /** Ask for more at the provider: calendar and contacts at Google, automatic replies (settings) at Microsoft. */
      async allow({ id, ...asked }) {
        const job = await wish(await known(id), asked);
        return job.wants.length ? signInFor(job) : { calendar: false, contacts: false };
      },

      /** The login stopped working. For password accounts `password` holds the new one. */
      async signInAgain({ id, password, user, imap, smtp }) {
        const a = await known(id), p = a.private;
        if (p.auth !== 'oauth') {
          if (!password) throw new MailError('invalid', `Enter the new password of ${a.email}.`);
          await changeLogin(a, { password, user, imap, smtp });
          syncSoon(id, 'signed-in');
          return { ok: true, needs: [] };
        }
        const used = await apartFor(a);
        // Mail still works and only the calendar was refused: ask for that.
        if (used.length && (await tokens.access(mainKey(id)).then(() => true, () => false)) && !(await tokens.access(moreKey(id), { service: used[0] }).then(() => true, () => false))) {
          return signInFor({ ...(await wish(a, { calendar: used.includes('calendar'), contacts: used.includes('contacts') })), for: 'again' });
        }
        return signInFor({ for: 'again', account: id, service: p.oauth, wants: (await tokens.can(mainKey(id)))?.settings ? ['mail', 'settings'] : ['mail'], email: p.user || a.email });
      },

      /** Servers, user name and what to sync. Changed servers are tried before they are kept. */
      async updateAccount({ id, imap, smtp, user, password, dav, sync }) {
        const a = await known(id), p = a.private, needs = [], next = {}, byPassword = p.auth !== 'oauth';
        const places = dav && byPassword && a.provider !== 'gmail' ? Object.fromEntries(DAV.filter((k) => k in dav).map((k) => [k, typedAddress(dav[k])])) : {};
        if (sync) {
          if (Number.isInteger(sync.days) && sync.days >= 0) next.days = sync.days; else if (Object.hasOwn(DAYS, sync.range ?? '')) next.days = DAYS[sync.range];
          for (const k of DAV.filter((x) => x in sync)) {
            const there = p.api === 'graph' || !!{ ...p.dav, ...places }[k], can = byPassword || !!(await tokens.can(await keyFor(a, k)))?.[k];
            if (sync[k] && !there) throw new MailError('unsupported', a.provider === 'gmail' ? NO_GOOGLE_DAV : `The app knows no ${k === 'calendar' ? 'calendar' : 'address book'} for ${a.email}.`);
            if (sync[k] && !can) needs.push(k); // the interface goes on with `allow`
            next[k] = !!sync[k] && can;
          }
        }
        if (byPassword && (imap || smtp || user || password)) await changeLogin(a, { imap, smtp, user, password });
        if (Object.keys(places).length) await setPrivate(id, (old) => ({ dav: { ...old.dav, ...places } }));
        if (Object.keys(next).length) await saveSync(id, (old) => ({ ...old, ...next }));
        syncSoon(id, 'changed');
        return { ok: true, needs };
      },
    },
  };
  // --- helpers of the methods ---------------------------------------------------------------------------------------
  const pinned = (s) => ({ ...plainServer(s), user: s.user, ...(s.ca && isLoopback(s.host) && { ca: s.ca }) });
  /** Signing in again must open the same mailbox, or one person's mail would end up in the account of another. */
  function mustBe(a, who) {
    const p = a.private, sameOne = (p.sub && who.sub ? p.sub === who.sub : null) ?? [a.email, p.user].some((x) => [who.email, who.login].some((y) => y && lower(x) === lower(y)));
    if (!sameOne) throw authError('invalid', 'other-account', `You signed in${who.email ? ` as ${who.email}` : ' with another account'}, but this mailbox is ${a.email}. Please sign in with that account.`);
  }
  const setPrivate = (id, make) => lock(`accounts:${id}`, async () => { const a = await known(id); await store.setPrivate(id, make(a.private)); });
  async function saveSync(id, make) {
    let sync;
    await setPrivate(id, (p) => { sync = make(p.sync || {}); return { sync }; });
    const range = Object.keys(DAYS).find((k) => DAYS[k] === sync.days) || 'quarter';
    await change([{ kind: 'set', c: 'accounts', id, patch: { sync: { range, calendar: !!sync.calendar, contacts: !!sync.contacts } } }], { from: 'engine' });
  }
  /** New password, user name or servers for a password account. They are kept only when they work. */
  async function changeLogin(a, { password, user, imap, smtp }) {
    const p = a.private, saved = password ? null : (await accounts.login(a.id)).pass;
    const r = await verify({ email: a.email, provider: a.provider, user: user || (p.user !== a.email ? p.user : ''), imap: imap || plainServer(p.imap), smtp: smtp || plainServer(p.smtp), password: password || saved }, null);
    if (!r.ok) throw problem(r);
    if (password) { await keep(a.id, () => host.secrets.set(passwordKey(a.id), cleanPassword(password, providerById(a.provider)))); renewedPassword.set(a.id, Date.now()); }
    const where = { imap: pinned(r.imap), smtp: pinned(r.smtp) };
    await setPrivate(a.id, (old) => ({ ...where, user: r.imap.user, dav: { ...old.dav, user: r.smtp.user } }));
    await change([{ kind: 'set', c: 'accounts', id: a.id, patch: { servers: { imap: plainServer(where.imap), smtp: plainServer(where.smtp) } } }], { from: 'engine' });
  }
  return accounts;
}

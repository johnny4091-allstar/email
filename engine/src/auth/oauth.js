// Signing in on the provider's own page: authorization code with PKCE and state, in the system browser. The app
// never sees the password. On Android, Google accounts get their tokens from the phone instead (host.googleToken).
//
// host.services holds the client ids (config/services.example.json). Without one, the way in does not exist.
// In tests `services.<name>.endpoints` points to the test provider.
import { MailError } from '../util.js';

const GRAPH = 'https://graph.microsoft.com/';
const SERVICES = {
  google: {
    name: 'Google',
    endpoints: {
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', revoke: 'https://oauth2.googleapis.com/revoke',
      profile: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    },
    // Mail alone: with a single scope Google shows no boxes that a person could leave unticked by accident.
    // Calendar and contacts are asked for later and kept apart, so refusing them never touches the mail.
    ask: { mail: ['https://mail.google.com/'], calendar: ['https://www.googleapis.com/auth/calendar'], contacts: ['https://www.googleapis.com/auth/contacts'] },
    who: ['openid', 'email'], separate: true,
  },
  microsoft: {
    name: 'Microsoft',
    endpoints: { authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', graph: 'https://graph.microsoft.com/v1.0', admin: 'https://login.microsoftonline.com/organizations/v2.0/adminconsent' },
    ask: { mail: ['User.Read', 'Mail.ReadWrite', 'Mail.Send'].map((s) => GRAPH + s), calendar: [`${GRAPH}Calendars.ReadWrite`], contacts: [`${GRAPH}Contacts.ReadWrite`], settings: [`${GRAPH}MailboxSettings.ReadWrite`] },
    always: ['mail', 'calendar', 'contacts'], who: ['openid', 'profile', 'email', 'offline_access'], params: { response_mode: 'query' },
  },
  // Yahoo gives mail access to approved apps only. Until there is a client id, both use app passwords.
  yahoo: {
    name: 'Yahoo', endpoints: { authorize: 'https://api.login.yahoo.com/oauth2/request_auth', token: 'https://api.login.yahoo.com/oauth2/get_token' },
    ask: { mail: ['mail-r', 'mail-w'], calendar: ['ycal-r', 'ycal-w'], contacts: ['sdct-r', 'sdct-w'] }, always: ['mail', 'calendar', 'contacts'], who: ['openid'],
  },
};
SERVICES.aol = { ...SERVICES.yahoo, name: 'AOL' };
const OF_PROVIDER = { gmail: 'google', outlook: 'microsoft', microsoft365: 'microsoft', yahoo: 'yahoo', aol: 'aol' };
/** The sign-in service of a provider: 'google' | 'microsoft' | 'yahoo' | 'aol' | null. */
export const serviceOf = (provider) => OF_PROVIDER[provider] || null;
export const serviceName = (service) => SERVICES[service]?.name || 'the provider';

const LONGEST = 10 * 60 * 1000; // the time a person gets on the provider's page
const NOTE = 'sign-in'; // in host.secrets: the sign-in that waits for the browser. Android may stop the app meanwhile
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
/** Looks at every character, so the time it takes says nothing about where the first difference is. */
function sameText(a, b) {
  let other = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) other |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return !other;
}
/** The claims of an id token. It came straight from the provider over TLS, so its signature needs no second check. */
export function claimsOf(token) {
  try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)))) || {}; } catch { return {}; }
}
/** An error with a reason the interface can act on, and a page that helps. Both are fit to show. */
export const authError = (code, reason, message, { help = null, retry = false, cause } = {}) => Object.assign(new MailError(code, message, { retry, cause }), { reason, help });

/** GET or POST that answers { status, data }. data is null when the answer is not JSON. */
export async function askJson(host, url, { method = 'GET', form, token, timeout = 20000 } = {}) {
  const headers = { accept: 'application/json', ...(form && { 'content-type': 'application/x-www-form-urlencoded' }), ...(token && { authorization: `Bearer ${token}` }) };
  // A redirect would carry the token or the code to another address, so none is followed.
  const r = await host.http(url, { method, headers, ...(form && { body: new URLSearchParams(form).toString() }), timeout, redirect: 'manual' });
  let data = null;
  try { data = JSON.parse(typeof r.body === 'string' ? r.body : new TextDecoder().decode(r.body)); } catch { /* not JSON */ }
  return { status: r.status, data: data && typeof data === 'object' ? data : null };
}

const ADMIN = ['90094', '900941', '65001', '90093', '90095', '90097'], MANAGED = ['50105', '50020', '50158', '53000', '53001', '53002', '53003', '530003'];
/** What went wrong, from the provider's error codes. Its own words are read but never shown. */
export function oauthProblem(service, { error = '', error_description: text = '', error_subcode: sub = '' }, { email = '', adminLink = null, renewing = false } = {}) {
  const name = serviceName(service), aad = /AADSTS(\d+)/.exec(String(text))?.[1] || '', who = email ? ` to ${email}` : '';
  const signin = (reason, message) => authError('signin', reason, message);
  // While renewing, 65001 means that the consent was taken back, and signing in again asks for it.
  if ((ADMIN.includes(aad) && !(renewing && aad === '65001')) || error === 'admin_policy_enforced' || (error === 'consent_required' && !renewing)) {
    return authError('refused', 'organisation', service === 'microsoft'
      ? `Your organisation must approve this app before you can use it. Send this link to its administrator${adminLink ? `: ${adminLink}` : '.'}`
      : 'Your organisation has not allowed this app. Ask its Google administrator to allow it.', { help: adminLink ? { label: 'Link for your administrator', url: adminLink } : null });
  }
  if (MANAGED.includes(aad)) return authError('refused', 'organisation', `Your organisation does not allow this sign-in${aad.startsWith('53') ? ' from this device' : ''}. Ask its administrator for help.`);
  if (!renewing && (['access_denied', 'user_cancelled'].includes(error) || sub === 'cancel' || aad === '65004')) return authError('cancelled', 'denied', `You did not allow access at ${name}. Nothing was changed, and you can try again.`);
  if (['temporarily_unavailable', 'server_error', 'slow_down', 'rate_limit_exceeded'].includes(error)) return authError('busy', 'busy', `${name} cannot sign you in at the moment. Please try again in a few minutes.`, { retry: true });
  if (['invalid_client', 'unauthorized_client', 'redirect_uri_mismatch', 'unsupported_response_type', 'deleted_client', 'invalid_scope', 'disabled_client'].includes(error) || ['700016', '50011', '7000218', '5000225', '70011'].includes(aad)) {
    return authError('unsupported', 'app', `${name} does not accept this version of the app at the moment. Please update the app, or try again later.`);
  }
  if (!renewing) return error === 'invalid_grant' ? authError('timeout', 'late', 'Signing in took too long and the answer is no longer valid. Please try again.') : authError('server', 'answer', `${name} did not complete the sign-in. Please try again.`);
  if (['700082', '700084', '70043', '50089'].includes(aad) || /expired/i.test(text)) return signin('expired', `The sign-in${who} has expired. Please sign in again.`);
  if (['50173', '50133'].includes(aad)) return signin('password-changed', `The password of ${email || 'this account'} was changed. Please sign in again.`);
  if (['invalid_grant', 'interaction_required', 'login_required', 'consent_required'].includes(error)) return signin('revoked', `${name} has ended the access${who}. Please sign in again.`);
  return authError('server', 'answer', `${name} did not answer as expected. It will be tried again.`, { retry: true });
}

export function createOAuth({ host, lock, log }) {
  const running = new Set(); // sign-ins that wait for the person
  let last = Promise.resolve(); // the end of the sign-in before
  const query = (o) => new URLSearchParams(o).toString().replaceAll('+', '%20');

  /** The way in to a service on this device, or null when the app has no client id for it. */
  function client(service) {
    const plan = SERVICES[service], given = host.services?.[service];
    if (!plan || !given) return null;
    const onPhone = host.platform === 'android' && service === 'google', id = service === 'google' ? given[onPhone ? 'android' : 'desktop'] || {} : given;
    if (!id.clientId || (onPhone && typeof host.googleToken !== 'function')) return null;
    // With other endpoints only what they name exists, so a test never reaches the real service.
    return { ...plan, service, onPhone, clientId: id.clientId, clientSecret: id.clientSecret || '', endpoints: given.endpoints || plan.endpoints, test: !!given.endpoints };
  }
  const whoFor = (plan, wants) => (plan.separate && wants.includes('mail') ? [] : plan.who);
  const scopesFor = (plan, wants) => [...new Set([...(plan.always || []), ...wants])].flatMap((w) => plan.ask[w] || []);
  /** What the person really allowed: { mail, calendar, contacts, settings }. */
  function granted(plan, scope, asked) {
    const short = (s) => s.replace(GRAPH, '').toLowerCase(), have = new Set((scope == null || scope === '' ? asked : String(scope).split(/[\s,]+/)).map(short));
    const all = plan.test && have.has('mail'); // the test provider gives one scope for everything
    return Object.fromEntries(Object.entries(plan.ask).map(([k, list]) => [k, all || list.every((s) => have.has(short(s)))]));
  }
  function adminLink(plan, redirect) {
    if (!plan.endpoints.admin) return null;
    // The registered address has no port. The administrator approves in any browser, no app has to answer there.
    const back = redirect.replace(/^(http:\/\/(?:localhost|127\.0\.0\.1)):\d+/, '$1');
    return `${plan.endpoints.admin}?${query({ client_id: plan.clientId, scope: scopesFor(plan, []).join(' '), redirect_uri: back, state: 'approve' })}`;
  }
  /** Keep what a token answer says, in our own words. */
  function tokenSet(plan, data, { asked, before = null, now = Date.now() }) {
    if (typeof data?.access_token !== 'string' || !data.access_token || /[^\x21-\x7e]/.test(data.access_token)) throw authError('server', 'answer', `${plan.name} did not answer as expected. Please try again.`, { retry: true });
    const life = Number(data.expires_in), can = granted(plan, data.scope ?? (before ? before.scope : null), asked);
    return {
      service: plan.service, access: data.access_token, refresh: String(data.refresh_token || before?.refresh || '') || null, got: now, expires: now + (life > 0 ? life : 3600) * 1000,
      scope: data.scope ?? before?.scope ?? asked.join(' '), asked, can,
    };
  }

  const cancelled = () => authError('cancelled', 'cancelled', 'Signing in was stopped.');
  const late = () => authError('timeout', 'late', 'Signing in took too long. Please try again.');
  const unknown = (service) => authError('unsupported', 'app', `This version of the app cannot sign in with ${serviceName(service)}.`);
  const foreign = () => authError('refused', 'state', 'The answer from the browser did not belong to this sign-in, so it was not used. Please try again.');

  // --- the note about the sign-in that waits: with it an app that was started again can go on ---
  const noted = (job) => lock(`secrets:${NOTE}`, job);
  const readNote = async () => { const text = await host.secrets.get(NOTE); try { const n = JSON.parse(text); return n?.state ? n : null; } catch { return null; } };
  const inTime = ({ started }) => { const age = Date.now() - started; return age >= 0 && age < LONGEST; };
  // Without the note signing in still works, as long as the app lives.
  const write = (asked) => noted(() => host.secrets.set(NOTE, JSON.stringify(asked))).catch(() => log('warn', 'sign-in: could not be noted'));
  const forget = () => noted(() => host.secrets.remove(NOTE)).catch(() => log('warn', 'sign-in: the note could not be removed'));
  /** The sign-in an address belongs to. Its note goes before the code is used, so it is used once. Any other address changes nothing. */
  const claim = (back) => noted(async () => {
    const asked = await readNote();
    if (!asked) throw authError('refused', 'state', 'This sign-in has already ended, so the answer from the browser was not used. Please sign in again.');
    const answer = answerTo(asked, back);
    await host.secrets.remove(NOTE);
    if (!inTime(asked)) throw late();
    return { asked, answer };
  });
  /** What the browser brought back, when it is the answer to `asked`. */
  function answerTo({ redirect, state }, back) {
    const bare = (a) => decodeURIComponent(a.split(/[?#]/)[0]).replace(/\/+$/, '').toLowerCase();
    let answer = null;
    try { if (bare(String(back)) === bare(redirect)) answer = new URL(String(back)).searchParams; } catch { /* not an address */ }
    if (!answer || !sameText(answer.get('state') || '', state)) throw foreign();
    return answer;
  }

  /** One sign-in at a time, for there is one browser to come back from. */
  async function alone(work) {
    stopAll();
    const before = last, me = {};
    let finished;
    last = new Promise((done) => { finished = done; });
    const stopped = new Promise((_, reject) => { me.stop = reject; me.timer = setTimeout(() => reject(late()), LONGEST); me.timer.unref?.(); });
    stopped.catch(() => {});
    running.add(me);
    try {
      await Promise.race([before, stopped]);
      return await Promise.race([work(me), stopped]);
    } catch (e) {
      await before;
      try { await host.cancelSignIn?.(); } catch { /* nothing was waiting */ }
      throw e;
    } finally { clearTimeout(me.timer); running.delete(me); await forget(); finished(); }
  }
  function stopAll() { const had = running.size > 0; for (const r of [...running]) r.stop(cancelled()); return had; }

  async function inBrowser(plan, job, { choose }, me) {
    const { wants, email } = job, redirect = String(await host.redirectFor(plan.service)), who = whoFor(plan, wants);
    const asked = { ...job, redirect, state: random(32), nonce: random(16), verifier: random(48), started: Date.now() };
    const url = `${plan.endpoints.authorize}?${query({
      client_id: plan.clientId, redirect_uri: redirect, response_type: 'code', scope: [...who, ...scopesFor(plan, wants)].join(' '), state: asked.state, ...(who.includes('openid') && { nonce: asked.nonce }),
      code_challenge: b64url(await sha256(asked.verifier)), code_challenge_method: 'S256', ...plan.params, ...(choose && { prompt: 'select_account' }), ...(email && { login_hint: email }),
    })}`;
    if (running.has(me)) await write(asked);
    if (!running.has(me)) throw cancelled(); // stopped meanwhile: the browser belongs to someone else now
    let back;
    try { back = await host.signIn(url, redirect); } catch (e) { throw e instanceof MailError ? e : authError('unsupported', 'browser', 'The sign-in page could not be opened in your browser. Please try again.', { cause: e }); }
    if (!back) throw cancelled();
    const answer = answerTo(asked, back);
    await forget();
    return redeem(plan, asked, answer);
  }
  /** Turn the answer of the browser into tokens. */
  async function redeem(plan, { wants, email, redirect, nonce, verifier }, answer) {
    const asked = scopesFor(plan, wants), link = adminLink(plan, redirect);
    if (answer.has('error')) throw oauthProblem(plan.service, Object.fromEntries(answer), { email, adminLink: link });
    if (!answer.get('code')) throw authError('server', 'answer', `${plan.name} did not complete the sign-in. Please try again.`);
    const { status, data } = await askJson(host, plan.endpoints.token, { method: 'POST', form: {
      grant_type: 'authorization_code', code: answer.get('code'), redirect_uri: redirect, client_id: plan.clientId, code_verifier: verifier, ...(plan.clientSecret && { client_secret: plan.clientSecret }),
      ...(plan.service === 'microsoft' && { scope: [...whoFor(plan, wants), ...asked].join(' ') }),
    } });
    if (status !== 200) throw oauthProblem(plan.service, data || { error: status >= 500 || status === 429 ? 'server_error' : '' }, { email, adminLink: link });
    const claims = claimsOf(String(data?.id_token || ''));
    if ((claims.nonce && claims.nonce !== nonce) || (claims.aud && ![claims.aud].flat().includes(plan.clientId))) throw foreign();
    return { tokens: tokenSet(plan, data, { asked }), claims };
  }
  async function onPhone(plan, { wants, email, ask, drop }) {
    const asked = scopesFor(plan, wants);
    let r;
    try { r = await host.googleToken({ email: email || null, scopes: asked, ask, ...(drop && { refused: drop }) }); } catch (e) {
      if (e?.code === 'cancelled') throw cancelled();
      if (['offline', 'timeout', 'busy', 'server'].includes(e?.code)) throw e instanceof MailError ? e : authError(e.code, 'phone', 'This phone could not reach Google. Please try again in a moment.', { retry: true, cause: e });
      if (e?.code === 'unsupported') throw e instanceof MailError ? e : authError('unsupported', 'phone', 'Signing in with Google does not work on this phone. You can connect Gmail with an app password instead.', { cause: e });
      if (ask) throw authError('signin', 'phone', 'This phone could not sign you in to Google. Check that the account is added in the settings of the phone, or use an app password.', { cause: e });
      throw authError('signin', 'revoked', `Google asks you to sign in again${email ? ` to ${email}` : ''}.`, { cause: e });
    }
    if (!r?.accessToken) throw ask ? cancelled() : authError('signin', 'revoked', `Google asks you to sign in again${email ? ` to ${email}` : ''}.`);
    const now = Date.now(), until = Number(r.expires) > now ? Number(r.expires) : now + 50 * 60 * 1000;
    return { tokens: { service: plan.service, access: r.accessToken, refresh: null, phone: true, got: now, expires: until, scope: r.scope || asked.join(' '), asked, can: granted(plan, r.scope, asked) }, claims: { email: r.email || email || '', name: r.name || '' } };
  }

  return {
    client,
    /**
     * Ask the person to sign in. job: { service, wants: ['mail'] | ['calendar', 'contacts'] | ['settings'], email, … },
     * whatever else the caller needs to go on is kept with it and comes back in the result.
     * choose: let the provider ask which account, for a new account.
     * -> { job, tokens, claims }
     */
    async signIn({ wants = ['mail'], email = '', ...rest }, { choose = false } = {}) {
      const job = { ...rest, wants, email }, plan = client(job.service);
      if (!plan) throw unknown(job.service);
      return { job, ...(await alone((me) => (plan.onPhone ? onPhone(plan, { wants, email, ask: true }) : inBrowser(plan, job, { choose }, me)))) };
    },
    /** The browser came back to an app that knows of the sign-in only by its note. -> as `signIn` */
    async finish(back) {
      const { asked, answer } = await claim(back), { state: _s, nonce: _n, verifier: _v, ...job } = asked, plan = client(job.service);
      if (!plan) throw unknown(job.service);
      return { job, ...(await alone(() => redeem(plan, asked, answer))) };
    },
    /** Stop a sign-in that waits for the browser. What comes back later is not used. */
    cancel: stopAll,
    /** The same for one that an earlier start of the app had begun. With `old`, only when its time is over. */
    forget: ({ old = false } = {}) => (old ? noted(async () => { const n = await readNote(); if (!n || !inTime(n)) await host.secrets.remove(NOTE); }) : forget()),
    /** A new access token for a stored token set. Throws 'signin' when only the person can help. */
    async renew(set, email, { drop } = {}) {
      const plan = client(set.service);
      if (!plan) throw unknown(set.service);
      if (set.phone) return (await onPhone(plan, { wants: Object.keys(plan.ask).filter((k) => plan.ask[k].some((s) => set.asked.includes(s))), email, ask: false, drop })).tokens;
      if (!set.refresh) throw oauthProblem(set.service, { error: 'invalid_grant' }, { email, renewing: true });
      const { status, data } = await askJson(host, plan.endpoints.token, { method: 'POST', form: {
        grant_type: 'refresh_token', refresh_token: set.refresh, client_id: plan.clientId, ...(plan.clientSecret && { client_secret: plan.clientSecret }), ...(plan.service === 'microsoft' && { scope: [...plan.who, ...set.asked].join(' ') }),
      } });
      // Codes only: with them a lost sign-in can be explained later.
      if (status !== 200) log('warn', `sign-in: ${set.service} did not renew it (${status} ${String(data?.error || '').replace(/\W/g, '').slice(0, 40)} ${/AADSTS\d+/.exec(String(data?.error_description))?.[0] || ''})`);
      if (status !== 200) throw oauthProblem(set.service, data?.error ? data : { error: 'server_error' }, { email, renewing: true, adminLink: adminLink(plan, plan.service === 'microsoft' && host.platform === 'android' ? String(await host.redirectFor('microsoft')) : 'http://localhost') });
      return tokenSet(plan, data, { asked: set.asked, before: set });
    },
    /** Tell the provider that the app gives its access back. True when it was told. */
    async revoke(set) {
      const url = client(set.service)?.endpoints.revoke, token = set.refresh || set.access;
      if (!url || !token) return false;
      return (await askJson(host, url, { method: 'POST', form: { token }, timeout: 5000 })).status === 200;
    },
    /** Address, name and a lasting id of the person who signed in. */
    async who(service, { tokens, claims }) {
      const { endpoints } = client(service), out = { email: claims.email || claims.preferred_username || '', name: claims.name || '', sub: claims.oid || claims.sub || '' };
      if (service === 'google' && endpoints.profile && !claims.email && tokens.can.mail) {
        const { status, data } = await askJson(host, endpoints.profile, { token: tokens.access });
        if (status === 200 && data?.emailAddress) out.email = data.emailAddress;
        else if (status === 400 && data?.error?.status === 'FAILED_PRECONDITION') throw authError('unsupported', 'no-mailbox', 'This Google account has no Gmail mailbox.');
      }
      if (service === 'microsoft' && endpoints.graph) {
        const { status, data } = await askJson(host, `${endpoints.graph}/me?$select=displayName,mail,userPrincipalName`, { token: tokens.access });
        // The address people write to can differ from the name used to sign in.
        if (status === 200) { out.login = data?.userPrincipalName || out.email; out.email = data?.mail || out.email || data?.userPrincipalName || ''; out.name = data?.displayName || out.name; }
      }
      return out;
    },
  };
}

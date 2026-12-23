// Passwords and tokens. They live in host.secrets, and access tokens also in memory while the app runs.
//   <account>/password      the password or app password
//   <account>/tokens        mail: { service, access, refresh, expires, can, … } (see oauth.js)
//   <account>/tokens-more   Google calendar and contacts, which are allowed separately
import { MailError } from '../util.js';
import { authError, serviceName } from './oauth.js';

/** The password store of the device only had no time. What it holds is still there, so nobody has to sign in again. */
export const notNow = (e) => (e instanceof MailError && e.retry ? new MailError('busy', 'The password store of this device is not ready yet. The app tries again by itself.', { cause: e }) : null);

const EARLY = 3 * 60 * 1000;   // renew this long before a token ends, so it survives the request it is used for
const YOUNG = 60 * 1000;       // a token this new was not refused because of its age
const PATIENCE = 30 * 60 * 1000; // after "sign in again" do not ask the provider again for this long

export function createTokens({ host, lock, log }, oauth) {
  const known = new Map();   // key -> token set
  const running = new Map(); // key -> the renewal in progress, shared by everyone who needs a token
  const refused = new Map(); // key -> { refresh, at, error }: the provider wants the person to sign in again
  const again = new Map();   // key -> how often the current token was reported as refused
  const unsaved = new Set(); // keys whose newest tokens could not be stored yet
  const { secrets } = host;
  const parse = (text) => { try { const x = JSON.parse(text); return x?.service ? x : null; } catch { return null; } };

  /** The new tokens are safe under a second name before the old ones are overwritten, so a crash never loses both. */
  async function save(key, set) {
    const text = JSON.stringify(set);
    await secrets.set(`${key}/new`, text); await secrets.set(key, text); await secrets.remove(`${key}/new`);
    unsaved.delete(key);
  }
  async function load(key, { fresh = false } = {}) {
    if (known.has(key) && (!fresh || unsaved.has(key))) return known.get(key);
    let half, set;
    try { half = parse(await secrets.get(`${key}/new`)); set = half || parse(await secrets.get(key)); } catch (e) {
      throw notNow(e) || authError('signin', 'unreadable', 'The saved sign-in of this account could not be read on this device. Please sign in again.', { cause: e });
    }
    if (half) await save(key, half).catch(() => {});
    if (set) known.set(key, set); else known.delete(key);
    return set;
  }
  const usable = (set, spare = EARLY) => !!set?.access && set.expires - Math.min(spare, (set.expires - set.got) / 5) > Date.now();

  /** Ask the provider for a new access token. Runs under the lock of the key, so nobody replaces or removes the tokens meanwhile. */
  const renew = (key, email, bad) => lock(`tokens:${key}`, async () => {
    // Another process (the background check on Android) may have renewed them already.
    const set = await load(key, { fresh: true });
    if (!set) throw signedOut(email);
    if (usable(set) && set.access !== bad) return set;
    if (set.access === bad) set.bad = bad; // still refused when the renewal does not work out
    const no = refused.get(key);
    if (no && no.refresh === (set.refresh || '') && Date.now() - no.at < PATIENCE) throw no.error;
    let next;
    try { next = await oauth.renew(set, email, { drop: bad }); } catch (e) {
      if (e?.code === 'signin') refused.set(key, { refresh: set.refresh || '', at: Date.now(), error: e });
      else if (set.access !== bad && usable(set, 20000)) return set; // still good for this once
      throw e;
    }
    known.set(key, next); refused.delete(key); again.delete(key);
    try { await save(key, next); } catch (e) { unsaved.add(key); log('error', `tokens: could not be stored (${e?.code || e?.name || 'error'})`); }
    return next;
  });
  const signedOut = (email) => authError('signin', 'missing', `Please sign in${email ? ` to ${email}` : ''} again. The saved sign-in is no longer on this device.`);

  return {
    /** A working access token. `service`: mail | calendar | contacts | settings | graph. */
    async access(key, { email = '', service = 'mail' } = {}) {
      let set = await load(key);
      if (!set) throw signedOut(email);
      if (unsaved.has(key)) await lock(`tokens:${key}`, async () => { if (unsaved.has(key) && known.has(key)) await save(key, known.get(key)); }).catch(() => {});
      const want = service === 'graph' ? 'mail' : service;
      if (want in set.can && !set.can[want]) throw authError('signin', 'scope', `The app may not use the ${want} of ${email || 'this account'} at ${serviceName(set.service)}. Sign in again and allow it.`);
      if (usable(set) && set.access !== set.bad) return set.access;
      if (!running.has(key)) running.set(key, renew(key, email, set.bad).finally(() => running.delete(key)));
      set = await running.get(key);
      return set.access;
    },
    /** What the person allowed, or null without tokens. */
    async can(key) { return (await load(key))?.can || null; },
    get: load,
    /** A server refused the token (`used`, when the caller knows it). True when a new login() is worth one more try. */
    async refused(key, used) {
      const set = await load(key);
      if (!set) return false;
      if (used && used !== set.access) return true; // it was an older one
      if (set.bad === set.access) return true; // already reported, the next login() renews it
      const count = (again.get(key) || 0) + 1;
      again.set(key, count);
      // A brand-new token that is refused will not be cured by another one. Connections that still used the old
      // token may report late, so without `used` a few reports are forgiven.
      // The phone does not say how old its token is, so there the first report always counts.
      if (Date.now() - set.got < YOUNG && !(set.phone && count === 1)) return !used && count <= 4;
      set.bad = set.access; // in memory only
      return true;
    },
    async put(key, set) {
      await lock(`tokens:${key}`, async () => { await save(key, set); known.set(key, set); refused.delete(key); again.delete(key); });
    },
    /** Forget the tokens of an account and hand them back, so the caller can tell the provider. */
    remove: (key) => lock(`tokens:${key}`, async () => {
      const set = await load(key).catch(() => null);
      known.delete(key); refused.delete(key); again.delete(key); unsaved.delete(key);
      await secrets.remove(key); await secrets.remove(`${key}/new`);
      return set;
    }),
  };
}

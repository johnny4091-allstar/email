// Who may come in: passwords, the second step, sessions, links for new people.
import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { refuse } from './http.js';
import { base32, matches, newSecret, otpauth } from './totp.js';
import { meta, note, setMeta } from './db.js';

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const SESSION = { whole: 14 * DAY, idle: 2 * DAY }, DEVICE = 180 * DAY, LINK = 48 * HOUR;
// 64 MB and about a quarter of a second for each try. Stored with the hash, so it can be raised later.
const COST = { N: 65536, r: 8, p: 2 };
// How many tries at one account devices nobody knows have together: many at once, then one every ten seconds. With very many addresses strangers can keep new devices waiting, but not devices known here, and not somebody with a link.
const CROWD = [300, 10000];

export const sha = (text) => createHash('sha256').update(text).digest('base64url');
const token = () => randomBytes(32).toString('base64url');

// Two passwords at a time, so that a crowd of wrong tries cannot take all the memory of a small server.
// People the server knows have a line of their own, which goes first.
let running = 0;
const known = [], strangers = [];
async function derive(password, salt, { N, r, p }, line = known) {
  if (running >= 2) {
    if (line.length >= 30) refuse(503, 'busy', 'The server is busy.', 'Try again in a moment.');
    await new Promise((go) => { line.push(go); });
  } else running++;
  try {
    return await new Promise((ok, fail) => { scrypt(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r }, (e, key) => (e ? fail(e) : ok(key))); });
  } finally {
    const next = known.shift() || strangers.shift();
    if (next) next(); else running--;
  }
}
export async function hashPassword(password, cost = COST) {
  const salt = randomBytes(16);
  return ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64'), (await derive(password, salt, cost)).toString('base64')].join('$');
}
export async function samePassword(password, stored, line) {
  const [, N, r, p, salt, key] = stored.split('$'), want = Buffer.from(key, 'base64');
  return timingSafeEqual(await derive(String(password).slice(0, 300), Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) }, line), want);
}

export const cleanEmail = (text) => {
  const email = String(text || '').trim().toLowerCase();
  if (email.length > 200 || !/^[^\s@<>"',;:]+@[^\s@<>"',;:]+$/.test(email)) refuse(400, 'email', 'That is not an e-mail address.', 'Write it like name@company.example.');
  return email;
};
export const cleanName = (text) => String(text || '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 80) || refuse(400, 'name', 'A name is missing.', 'It is shown in the activity log.');
export function checkPassword(password, email) {
  const p = String(password || '');
  if (p.length < 12) refuse(400, 'weak', 'The password is too short.', 'Use 12 characters or more. Four or five unrelated words work well.');
  if (p.length > 300) refuse(400, 'weak', 'The password is too long.', 'Use at most 300 characters.');
  const own = email.split('@')[0];
  if (new Set(p.toLowerCase()).size < 5 || (own.length > 3 && p.length < 16 && p.toLowerCase().includes(own))) refuse(400, 'weak', 'That password is easy to guess.', 'Leave out your name and avoid repeating the same characters.');
  return p;
}
const plain = (name) => name.normalize('NFKC').toLowerCase();
const OURS = ['the plan', 'the server']; // these two write into the activity log themselves
const code = (n) => base32(randomBytes(16)).slice(0, n);

export function createAuth({ db, now, limit, cost = COST }) {
  const decoy = hashPassword('nobody has this password', cost); // an unknown address takes as long as a known one
  let setup = null;

  const personById = (id) => db.get('SELECT * FROM people WHERE id = ?', id);
  const owners = () => db.get("SELECT count(*) AS n FROM people WHERE role = 'owner'").n;
  const demanded = () => meta(db, 'requireSecond', false);
  const say = (by, what, more = {}) => note(db, { at: now(), by, what, target: more.target ?? by.email, ...more });
  const endSessions = (person, except = '') => db.run('DELETE FROM sessions WHERE person = ? AND hash <> ?', person, except);

  function open(person) {
    const session = token();
    db.run('INSERT INTO sessions (hash, person, created, seen) VALUES (?, ?, ?, ?)', sha(session), person, now(), now());
    db.run('UPDATE people SET seen = ? WHERE id = ?', now(), person);
    return session;
  }
  function remember(person, device) {
    if (device && db.run('UPDATE devices SET seen = ? WHERE hash = ? AND person = ?', now(), sha(device), person).changes) return { device, fresh: false };
    const made = token();
    db.run('INSERT INTO devices (hash, person, seen) VALUES (?, ?, ?)', sha(made), person, now());
    return { device: made, fresh: true };
  }
  /** Counts one try on a key before it is checked. Returns a function that takes it back. */
  function hold(key, free, cap) {
    const wait = limit.wait(key);
    if (wait) refuse(429, 'wait', 'Too many wrong tries.', `Wait ${wait < 60 ? `${wait} seconds` : `${Math.ceil(wait / 60)} minutes`}, then try again.`, { wait });
    return limit.wrong(key, free, cap);
  }
  function bySession(hash) {
    const row = db.get('SELECT * FROM sessions WHERE hash = ?', hash), t = now();
    if (!row || row.created < t - SESSION.whole || row.seen < t - SESSION.idle) return null;
    if (row.seen < t - MIN) { db.maybe('UPDATE sessions SET seen = ? WHERE hash = ?', t, hash); db.maybe('UPDATE people SET seen = ? WHERE id = ?', t, row.person); }
    return { ...personById(row.person), session: hash, since: row.created };
  }
  /** Two people with one name would make the activity log worthless. */
  function ownName(text, id = 0) {
    const name = cleanName(text), same = plain(name);
    if (OURS.includes(same) || db.all('SELECT id, name FROM people').some((p) => p.id !== id && plain(p.name) === same)) refuse(409, 'name', 'This name is already taken here.', 'Add a last name or an initial, so that the activity log says who did what.');
    return name;
  }
  /** Links end with the rights of the person who made them. Returns for whom they were. */
  function dropLinksOf(id) {
    const emails = db.all('SELECT email FROM links WHERE maker = ? ORDER BY created', id).map((l) => l.email);
    db.run('DELETE FROM links WHERE maker = ?', id);
    return emails.join(', ');
  }

  const self = {
    /** True until the first owner exists. Makes the code that lets the first owner in. */
    startSetup() {
      if (db.get('SELECT count(*) AS n FROM people').n) return null;
      const plain = code(12).match(/.{4}/g).join('-');
      setup = sha(plain.replace(/-/g, ''));
      return plain;
    },
    needsSetup: () => !db.get('SELECT 1 AS yes FROM people LIMIT 1'),
    async setup({ code: given, email, name, password }, { ip }) {
      if (!self.needsSetup()) refuse(409, 'done', 'The first owner is already there.', 'Sign in, or ask an owner for an invitation.');
      const back = hold(`ip:${ip}`, 5, 15 * MIN), got = Buffer.from(sha(String(given || '').toUpperCase().replace(/[^A-Z2-7]/g, '')));
      if (!setup || !timingSafeEqual(got, Buffer.from(setup))) refuse(401, 'code', 'That is not the setup code.', 'It is in the output of the server, and it changes each time the server starts.');
      back();
      email = cleanEmail(email); name = ownName(name); checkPassword(password, email);
      const hash = await hashPassword(password, cost);
      return db.tx(() => {
        if (!self.needsSetup()) refuse(409, 'done', 'The first owner is already there.', 'Sign in, or ask an owner for an invitation.');
        const id = Number(db.run("INSERT INTO people (email, name, role, password, created) VALUES (?, ?, 'owner', ?, ?)", email, name, hash, now()).lastInsertRowid);
        say({ id, name, email }, 'setup');
        setup = null;
        return { session: open(id), device: remember(id).device };
      });
    },

    async signIn({ email, password, code: given }, { ip, device }) {
      email = cleanEmail(email); password = String(password || '').slice(0, 300);
      const person = db.get('SELECT * FROM people WHERE email = ?', email);
      // A device that signed in before has a count of its own. So a stranger who keeps trying slows down strangers, not the owner.
      const known = person && device && db.get('SELECT 1 AS yes FROM devices WHERE hash = ? AND person = ? AND seen > ?', sha(device), person.id, now() - DEVICE);
      const mine = known ? `device:${sha(device)}` : `ip:${ip}`, all = `account:${email}`;
      const undo = [hold(mine, 5, 15 * MIN)], back = () => undo.forEach((f) => f());
      if (!known) {
        const wait = limit.drip(all, ...CROWD);
        if (wait) { back(); refuse(429, 'crowd', 'Many wrong passwords are being tried for this address.', 'A device on which you signed in before does not have to wait. On a new one try again every few seconds, or ask another owner for a new link.', { wait }); }
        undo.push(() => limit.give(all, CROWD[1]));
      }
      let same;
      try { same = await samePassword(password, person?.password || await decoy, known ? undefined : strangers); } catch (error) { back(); throw error; } // the server was busy: nobody's fault
      const wrong = () => refuse(401, 'wrong', 'The address or the password is not right.');
      if (!person || !same) wrong();
      let left = null;
      if (person.second) {
        if (!given) { back(); refuse(401, 'second', 'Now the code from your phone.'); }
        if (!known) hold(`second:${person.id}`, 5, HOUR);
        left = self.useCode(person, String(given));
      }
      // Only this try is forgotten. An address that guesses at others does not get rid of that by signing in itself.
      if (known) limit.right(mine); else back();
      limit.right(`second:${person.id}`);
      const cheap = !person.password.startsWith(`scrypt$${cost.N}$${cost.r}$${cost.p}$`), hash = cheap ? await hashPassword(password, cost) : person.password;
      return db.tx(() => {
        const fresh = personById(person.id);
        if (fresh?.password !== person.password || fresh.second !== person.second) wrong(); // changed while this was being checked
        if (cheap) db.run('UPDATE people SET password = ? WHERE id = ?', hash, person.id);
        const box = remember(person.id, device);
        if (left !== null) say(person, 'signin.recovery', { after: { left } });
        else if (box.fresh) say(person, 'signin.device');
        return { session: open(person.id), device: box.device, left };
      });
    },
    /** A code from the phone, or one of the recovery codes, each good once. Returns how many recovery codes are left when one was used. */
    useCode(person, given) {
      const plain = given.toUpperCase().replace(/[\s-]/g, '');
      const step = matches(person.second, plain, now(), person.step);
      if (step && db.run('UPDATE people SET step = ? WHERE id = ? AND step < ?', step, person.id, step).changes) return null;
      const codes = JSON.parse(person.codes), left = codes.filter((c) => c !== sha(plain));
      if (left.length < codes.length && db.run('UPDATE people SET codes = ? WHERE id = ? AND codes = ?', JSON.stringify(left), person.id, person.codes).changes) return left.length;
      return refuse(401, 'code', 'That code is not right.', 'Codes change every 30 seconds. Check that the clock of your phone is set automatically, or use a recovery code.');
    },

    /** The person behind a session cookie, or null. */
    who: (session) => (session ? bySession(sha(session)) : null),
    /** The same person, read again after something was waited for. In between somebody may have been removed, signed out, or lost the role. */
    still(me) {
      const p = bySession(me.session);
      if (p?.password !== me.password) refuse(401, 'signin', 'You are signed out.', 'Sign in again.');
      return p.role === me.role ? p : refuse(403, 'role', 'What you may do here has just changed.', 'Load the page again.');
    },
    /** Sent back with every change. Another site can make a browser send the cookie, but cannot read this. */
    csrf: (session) => createHmac('sha256', session).update('csrf').digest('base64url'),
    signOut: (me) => db.run('DELETE FROM sessions WHERE hash = ?', me.session),
    others: (me) => endSessions(me.id, me.session),
    /** Asks for the password again before the steps that reach many people. Returns the person as they are after that. */
    async confirm(me, password) {
      const key = `confirm:${me.id}:${me.session}`;
      if (!password) refuse(403, 'password', 'This step needs your password.');
      const back = hold(key, 5, 15 * MIN);
      let same;
      try { same = await samePassword(password, me.password); } catch (error) { back(); throw error; }
      if (!same) refuse(403, 'password', 'That is not your password.', 'Nothing was changed.');
      limit.right(key);
      return self.still(me);
    },

    async setPassword(me, { password, next }) {
      me = await self.confirm(me, password);
      const hash = await hashPassword(checkPassword(next, me.email), cost);
      return db.tx(() => {
        self.still(me);
        db.run('UPDATE people SET password = ? WHERE id = ?', hash, me.id);
        endSessions(me.id); db.run('DELETE FROM devices WHERE person = ?', me.id); db.run('DELETE FROM links WHERE person = ?', me.id);
        say(me, 'me.password');
        return { session: open(me.id), device: remember(me.id).device };
      });
    },
    async startSecond(me, { password }) {
      if (me.second || now() - me.since > 15 * MIN) me = await self.confirm(me, password); // with one already: a new phone
      const secret = newSecret();
      db.run('UPDATE people SET pending = ? WHERE id = ?', secret, me.id);
      return { secret, uri: otpauth(secret, me.email) };
    },
    finishSecond(me, { code: given }) {
      hold(`finish:${me.id}`, 10, MIN);
      const step = me.pending && matches(me.pending, String(given || '').replace(/\s/g, ''), now());
      if (!step) refuse(400, 'code', 'That code is not right.', 'Wait for the next one and type it again. Check that the clock of your phone is set automatically.');
      limit.right(`finish:${me.id}`);
      const codes = newCodes();
      db.tx(() => {
        db.run('UPDATE people SET second = pending, pending = NULL, step = ?, codes = ? WHERE id = ?', step, JSON.stringify(codes.map((c) => sha(c.replace('-', '')))), me.id);
        endSessions(me.id, me.session);
        say(me, me.second ? 'me.second.new' : 'me.second.on');
      });
      return { codes };
    },
    async dropSecond(me, { password }) {
      me = await self.confirm(me, password);
      if (demanded()) refuse(409, 'demanded', 'The second step is needed for everybody here.', 'An owner can change that under Settings.');
      db.tx(() => { db.run("UPDATE people SET second = NULL, codes = '[]' WHERE id = ?", me.id); say(me, 'me.second.off'); });
    },
    async moreCodes(me, { password }) {
      me = await self.confirm(me, password);
      if (!me.second) refuse(409, 'none', 'Turn on the second step first.');
      const codes = newCodes();
      db.tx(() => { db.run('UPDATE people SET codes = ? WHERE id = ?', JSON.stringify(codes.map((c) => sha(c.replace('-', '')))), me.id); say(me, 'me.codes'); });
      return { codes };
    },
    rename(me, { name }) {
      name = ownName(name, me.id);
      if (name !== me.name) db.tx(() => { db.run('UPDATE people SET name = ? WHERE id = ?', name, me.id); say(me, 'me.name', { before: { name: me.name }, after: { name } }); });
    },

    // --- people ---
    demanded,
    demand(me, on) {
      if (on && !me.second) refuse(409, 'first', 'Turn on your own second step first.', 'Otherwise you would lock yourself out of this page.');
      if (on !== demanded()) db.tx(() => { setMeta(db, 'requireSecond', on); say(me, 'settings.second', { target: '', before: { on: !on }, after: { on } }); });
    },
    people: () => db.all('SELECT id, email, name, role, created, seen, second IS NOT NULL AS second FROM people ORDER BY role DESC, name COLLATE NOCASE').map((p) => ({ ...p, second: !!p.second })),
    links: () => db.all("SELECT substr(hash, 1, 16) AS id, kind, email, name, role, by, maker, created, until FROM links WHERE until > ? AND kind <> 'reset' ORDER BY created", now()),
    invite(me, { email, role }) {
      email = cleanEmail(email);
      if (!['owner', 'editor'].includes(role)) refuse(400, 'role', 'Choose what this person may do.');
      if (db.get('SELECT 1 AS yes FROM people WHERE email = ?', email)) refuse(409, 'there', `${email} can already sign in.`, 'If the password is lost, make a link for a new one.');
      return db.tx(() => {
        db.run("DELETE FROM links WHERE email = ? AND kind = 'invite'", email);
        say(me, 'person.invite', { target: email, after: { role } });
        return makeLink({ kind: 'invite', email, role, by: me });
      });
    },
    uninvite(me, id) {
      const row = db.get("SELECT * FROM links WHERE substr(hash, 1, 16) = ? AND kind <> 'reset'", id);
      if (row) db.tx(() => { db.run('DELETE FROM links WHERE hash = ?', row.hash); say(me, 'person.uninvite', { target: row.email }); });
    },
    passwordLink(me, id) {
      const person = other(me, id);
      return db.tx(() => {
        db.run("DELETE FROM links WHERE person = ? AND kind = 'password'", person.id);
        say(me, 'person.link', { target: person.email });
        return makeLink({ kind: 'password', email: person.email, name: person.name, person: person.id, by: me });
      });
    },
    setRole(me, id, role) {
      const person = personById(id) || gone();
      if (!['owner', 'editor'].includes(role)) refuse(400, 'role', 'Choose what this person may do.');
      if (person.role === role) return;
      if (person.role === 'owner' && owners() < 2) refuse(409, 'last', 'This is the only owner.', 'Make somebody else an owner first.');
      db.tx(() => {
        const links = role === 'owner' ? '' : dropLinksOf(id);
        db.run('UPDATE people SET role = ? WHERE id = ?', role, id);
        say(me, 'person.role', { target: person.email, before: { role: person.role, ...(links && { links }) }, after: { role } });
      });
    },
    remove(me, id) {
      const person = personById(id) || gone();
      if (person.role === 'owner' && owners() < 2) refuse(409, 'last', 'This is the only owner.', 'Make somebody else an owner first.');
      db.tx(() => {
        const links = dropLinksOf(id);
        db.run('DELETE FROM people WHERE id = ?', id);
        say(me, 'person.remove', { target: person.email, before: { role: person.role, ...(links && { links }) } });
      });
    },
    removeSecond(me, id) {
      const person = other(me, id);
      db.tx(() => {
        db.run("UPDATE people SET second = NULL, codes = '[]' WHERE id = ?", person.id);
        endSessions(person.id);
        say(me, 'person.second.off', { target: person.email });
      });
    },

    // --- links: good once, for two days, those made on the server for an hour ---
    look(text) {
      const row = db.get('SELECT * FROM links WHERE hash = ? AND until > ?', sha(String(text || '')), now());
      return row || refuse(410, 'link', 'This link no longer works.', 'Each one is good once: a link from an owner for two days, one made on the server for an hour. Ask an owner for a new one, or make it again on the server.');
    },
    async join({ link, name, password }) {
      const row = self.look(link);
      checkPassword(password, row.email);
      if (row.kind === 'invite') name = ownName(name);
      const hash = await hashPassword(password, cost);
      return db.tx(() => {
        if (!db.run('DELETE FROM links WHERE hash = ? AND until > ?', row.hash, now()).changes) self.look('');
        let id = row.person;
        if (row.kind === 'invite') {
          ownName(name);
          id = Number(db.run('INSERT INTO people (email, name, role, password, created) VALUES (?, ?, ?, ?, ?)', row.email, name, row.role, hash, now()).lastInsertRowid);
          say({ id, name, email: row.email }, 'person.join', { after: { role: row.role } });
        } else {
          db.run('UPDATE people SET password = ? WHERE id = ?', hash, id);
          if (row.kind === 'reset') db.run("UPDATE people SET second = NULL, codes = '[]' WHERE id = ?", id);
          endSessions(id); db.run('DELETE FROM devices WHERE person = ?', id); db.run('DELETE FROM links WHERE person = ?', id);
          say(personById(id), row.kind === 'reset' ? 'me.reset' : 'me.password');
        }
        // With a second step the person still has to show the code.
        return personById(id).second ? {} : { session: open(id), device: remember(id).device };
      });
    },
    /** For the command on the server itself: the way back in when nobody can sign in. */
    resetLink(email) {
      const person = db.get('SELECT * FROM people WHERE email = ?', cleanEmail(email));
      return person && makeLink({ kind: 'reset', email: person.email, name: person.name, person: person.id, by: { name: 'server' }, ms: HOUR });
    },

    sweep() {
      const t = now();
      db.run('DELETE FROM sessions WHERE created < ? OR seen < ?', t - SESSION.whole, t - SESSION.idle);
      db.run('DELETE FROM devices WHERE seen < ?', t - DEVICE);
      db.run('DELETE FROM links WHERE until < ?', t);
    },
  };
  const gone = () => refuse(404, 'gone', 'This person is no longer here.');
  function other(me, id) {
    const person = personById(id) || gone();
    if (person.id === me.id) refuse(409, 'self', 'For yourself, use Settings.');
    return person;
  }
  function makeLink({ kind, email, name = '', role = null, person = null, by, ms = LINK }) {
    const link = token(), until = now() + ms;
    db.run('INSERT INTO links (hash, kind, email, name, role, person, by, maker, created, until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', sha(link), kind, email, name, role, person, by.name, by.id ?? null, now(), until);
    return { link, until };
  }
  // Ten letters of 32 kinds: nobody guesses one, and they can still be typed.
  const newCodes = () => Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[randomInt(31)]).join('').replace(/^.{5}/, '$&-'));
  return self;
}

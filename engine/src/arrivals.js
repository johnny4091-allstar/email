// What happens around arriving mail: blocked senders, rules, Focused or Other, notifications, the automatic reply, snoozed
// mail that comes back, unsubscribing, and counting who writes to whom.
//
// sort() looks at new mail before it is stored and must be quick. Whatever needs the server (the text of a message for a
// rule, sending a reply) is written on a list first and done afterwards, so an app that is stopped goes on where it was.
import { applyRules, ruleMatches, testCondition } from '../../js/rules.js';
import { ALL_PROVIDERS } from '../../js/data/providers.js';
import { fmtFull } from '../../js/lib/dates.js';
import { chunks, marks } from './db.js';
import { LOCAL } from './store.js';
import { MailError, lower, newId, same } from './util.js';
import { beforeChanges, classify, fold, isRobot, ownDomains, readHeaders, traits, watchChanges } from './classify.js';
import { isAddress, oneLine, owner, short } from './mime/message.js';
import { buildMessage, newMessageId } from './mime/build.js';

const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const FOUR_DAYS = 4 * DAY; // how long one automatic reply counts for a sender
const HOURLY = 50;         // automatic replies per account and hour: whatever goes wrong, it stays small
const SINGLE = 3, BURST = 20000; // notifications of their own within 20 seconds; the rest share one
const MOVABLE = ['inbox', 'archive', 'junk', 'trash']; // a rule never puts mail into the outbox, Drafts or Sent
const PAUSES = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
const GONE = new Set(['junk', 'trash']);
const domainOf = (email) => lower(email).split('@')[1] || '';
const parse = (s, other) => { try { return JSON.parse(s) ?? other; } catch { return other; } };

// --- rules ---------------------------------------------------------------------------------------------------
const aboutText = (c) => c.field === 'body' && !!String(c.value ?? '').trim();
/** Do the other conditions leave it open whether this rule matches? */
function undecided(m, r) {
  const known = (r.when || []).filter((c) => !aboutText(c));
  if (known.length === (r.when || []).length) return false;
  return r.match === 'any' ? !known.some((c) => testCondition(m, c)) : known.every((c) => testCondition(m, c));
}
/** Can the rules only be decided with the text of this message? */
export function needsText(m, rules) {
  for (const r of rules) {
    if (!r.on) continue;
    if (undecided(m, r)) return true;
    if (r.stop && ruleMatches(m, r)) return false;
  }
  return false;
}
/** Rules as they can be carried out now: moving to a folder that is gone, or to one where received mail has no business, does not count. */
function usable(rules, accounts) {
  const home = new Map(accounts.flatMap((a) => (a.folders || []).map((f) => [f.id, a.id])));
  return { rules: rules.filter((r) => r?.on && Array.isArray(r.when)).map((r) => ({ ...r, when: r.when.filter(Boolean), then: (Array.isArray(r.then) ? r.then : []).filter((a) => a && (a.do !== 'move' || MOVABLE.includes(a.value) || home.has(a.value))) })), home: (id) => home.get(id) || null };
}
/** Only what really changes. Without a bucket a message is in Focused. */
const changing = (m, patch) => Object.fromEntries(Object.entries(patch || {}).filter(([k, v]) => !same(m[k] ?? (k === 'bucket' ? 'focused' : ['flagged', 'pinned', 'unread'].includes(k) ? false : undefined), v)));

// --- the automatic reply (RFC 3834) ------------------------------------------------------------------------------
const ANSWERS = /^\W*(auto(mated|matic|matisch)?[ -:]*(reply|response|antwort|answer)|automatische antwort|abwesenheits|abwesend:|out of (the )?office|ooo\b|réponse automatique|(absence|absent)e? du bureau|respuesta automática|risposta automatica|resposta automática|automatisch antwoord|afwezig(heid|:)|undeliver|unzustellbar|delivery (status|failure|report)|returned mail|mail delivery|failure notice|mail system error)/i;
/** One mailbox can have several spellings: capitals, "+tag", and at Gmail dots. */
export function sameMailbox(email) {
  let [local, domain = ''] = lower(email).split('@');
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  return `${domain === 'gmail.com' ? local.replace(/\./g, '') : local}@${domain}`;
}
export const isAway = (account, now = Date.now()) => { const a = account?.autoReply; return !!a?.on && (!a.start || now >= a.start) && (!a.end || now <= a.end); };
/**
 * Whom to answer automatically: { name, email }, or null. Only a person who wrote to this person, never a machine, a list or
 * a sender that may be forged. Without headers there is no telling, so then nobody is answered.
 */
export function answerTo(m, headers, account, mine = new Set()) {
  const h = readHeaders(headers), first = (k) => lower(h.get(k)?.[0]), from = lower(m.from?.email);
  if (!h.size || !isAddress(from) || !/^[\x21-\x7e]+$/.test(from)) return null;
  const own = new Set([account.email, ...(account.aliases || []), ...mine].filter(Boolean).map(sameMailbox)), t = traits(m, h);
  if (own.has(sameMailbox(from)) || isRobot(from) || t.list || t.talk || t.bulk || t.auto || t.unsubscribe) return null;
  if (h.has('precedence') || /\b(all|oof|autoreply)\b/.test(first('x-auto-response-suppress')) || /^yes/.test(first('x-spam-flag'))) return null;
  if (/^multipart\/report|^message\/(delivery|disposition)/.test(first('content-type')) || ANSWERS.test(m.subject || '')) return null;
  if (m.phishing || m.forged || /\bdmarc=fail\b/i.test(h.get('authentication-results')?.[0] || '')) return null;
  // The address errors go to: empty for mail that must not be answered, and a machine's when a machine sent it.
  const path = /<?([^<>\s]*)>?\s*$/.exec(first('return-path') || '')?.[1] ?? '';
  if (h.has('return-path') && (!path || isRobot(path) || /^(srs[01]=)?bounce/.test(path))) return null;
  // Sent through another domain: only when the provider checked the sender, or somebody whose name was misused gets the answer.
  if (path && owner(domainOf(path)) !== owner(domainOf(from)) && !/\bdmarc=pass\b/i.test(h.get('authentication-results')?.[0] || '')) return null;
  const sender = lower(/([^\s<>"]+@[^\s<>"]+)/.exec(first('sender'))?.[1]);
  if (sender && isRobot(sender)) return null;
  // Copies through Bcc and forwarding are not addressed to this person, and answering them says more than it should.
  const me = new Set([account.email, ...(account.aliases || [])].filter(Boolean).map(sameMailbox));
  if (![...(m.to || []), ...(m.cc || [])].some((p) => me.has(sameMailbox(p.email)))) return null;
  return { name: oneLine(m.from.name, 200), email: from };
}

// --- unsubscribing ------------------------------------------------------------------------------------------------
// Whose name the check carries, where that is not the name of the mail server.
const RECEIVERS = { 'gmail.com': ['google.com'], 'me.com': ['icloud.com', 'apple.com'], 'yahoo.com': ['aol.com'], 'aol.com': ['yahoo.com'], 'fastmail.com': ['messagingengine.com'], 'zoho.com': ['zohomail.com'], 'zoho.eu': ['zohomail.eu'] };
/**
 * Did the person's own mail provider check the sender's signature (DKIM) and find it good? The sender can write such a
 * header too, so only one that carries the provider's own name counts.
 */
export function signed(headers, account) {
  const hosts = [account.email?.split('@')[1], account.private?.imap?.host].filter(Boolean).map((d) => owner(d)), known = ALL_PROVIDERS.find((p) => p.id === account.provider);
  const ids = new Set([...hosts, ...hosts.flatMap((d) => RECEIVERS[d] || []), ...(known?.imap?.host ? [owner(known.imap.host), ...(RECEIVERS[owner(known.imap.host)] || [])] : [])]);
  const values = readHeaders(headers).get('authentication-results') || [];
  return values.some((v, i) => {
    const id = lower(/^\s*([^\s;=]+)\s*(?:\d+\s*)?;/.exec(v)?.[1]);
    // Microsoft writes no name, and puts its own result on top.
    return (id ? ids.has(owner(id)) : i === 0 && account.private?.api === 'graph') && /\bdkim=pass\b/i.test(v);
  });
}
/** The address part and the few fields of a mailto link that are safe to use. */
export function readMailto(link) {
  const m = /^mailto:([^?]*)(?:\?(.*))?$/is.exec(String(link ?? ''));
  if (!m) return null;
  const text = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }, fields = {};
  for (const part of (m[2] || '').replace(/&amp;/g, '&').split('&')) { const i = part.indexOf('='); if (i > 0) fields[part.slice(0, i).toLowerCase()] ??= text(part.slice(i + 1)); }
  const to = text(m[1]).split(',')[0].trim();
  return isAddress(to) ? { to, subject: oneLine(fields.subject, 300) || 'unsubscribe', body: String(fields.body || 'unsubscribe').replace(/[^\P{C}\n]/gu, '').slice(0, 1000) } : null;
}
/** A web address strangers may make the app call: public, encrypted, without a login in it. */
function publicUrl(s) {
  let u;
  try { u = new URL(String(s ?? '')); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !/\.[a-z][a-z0-9-]*\.?$/i.test(u.hostname) || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa)\.?$/i.test(u.hostname)) return null;
  return u.href;
}
const escape = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const clean = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim(); // eslint-disable-line no-control-regex
const paragraphs = (s) => s.split('\n').map((l) => `<p>${escape(l) || '<br>'}</p>`).join('');
/** The message below an answer, the way the interface writes it. */
const quote = (m) => `<div data-quote><p>On ${escape(fmtFull(m.date))}, ${escape(m.from?.name ? `${m.from.name} <${m.from.email}>` : m.from?.email)} wrote:</p><blockquote>${m.html ?? `<p>${escape(m.preview)}</p>`}</blockquote></div>`;

export function createArrivals(ctx) {
  const { db, store, host, lock } = ctx;
  const off = [], timers = new Set();
  let started = false, stopped = false;
  const oops = (what) => (e) => { if (!stopped) ctx.log('error', `${what}: ${e?.stack || e}`); };
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); if (!stopped) fn(); }, ms); t.unref?.(); timers.add(t); return t; };
  const atMost = (job, ms) => { let t; return Promise.race([job, new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t)); };
  /** Wake this part at a time, also when the app has been asleep or was stopped. */
  const alarms = new Map();
  function wakeAt(key, at) {
    if (stopped) return Promise.resolve();
    if (host.wakeAt) return Promise.resolve(host.wakeAt(key, at)).catch(oops('alarm'));
    clearTimeout(alarms.get(key)); alarms.delete(key);
    if (at !== null && started) alarms.set(key, later(Math.min(Math.max(at - Date.now(), 0), HOUR), () => woken({ keys: [key] })));
    return Promise.resolve();
  }
  /** Changes made here never cross one the person is making: the interface's changes use the same lock. */
  const exclusive = (job) => lock('commit', job);

  // --- what the person has said and done ----------------------------------------------------------------------------
  const cache = new Map();
  const cached = (key, load) => { if (!cache.has(key)) { const p = load().catch((e) => { cache.delete(key); throw e; }); cache.set(key, p); } return cache.get(key); };
  const choices = () => cached('buckets', async () => new Map((await db.all("SELECT id, json FROM docs WHERE c = 'buckets' AND deleted = 0")).map((r) => [lower(r.id), parse(r.json, {}).bucket]).filter(([, b]) => b === 'focused' || b === 'other')));
  const blocked = () => cached('blocked', async () => new Set((await store.docs('blocked')).map((b) => lower(b.id))));
  const contacts = () => cached('contacts', () => store.docs('contacts'));
  const contactEmails = () => cached('contactEmails', async () => new Set((await contacts()).flatMap((c) => [c.email, ...(c.emails || []).map((e) => e?.value ?? e)]).filter(Boolean).map(lower)));
  const rules = () => cached('rules', () => store.docs('rules'));
  const forget = (c) => { cache.delete(c); if (c === 'contacts') { cache.delete('contactEmails'); suggestions = null; } };

  /** What classify() needs to know about these messages. */
  async function knowledge(list) {
    const accounts = await store.accounts(), senders = [...new Set(list.map((m) => lower(m.from?.email)).filter(Boolean))], talks = [...new Set(list.map((m) => m.thread).filter(Boolean))];
    const written = new Set(), threads = new Set();
    for (const part of chunks(senders)) for (const r of await db.all(`SELECT email FROM people WHERE sent > 0 AND email IN (${marks(part.length)})`, part)) written.add(r.email);
    for (const x of senders) if (tally.get(x)?.sent) written.add(x); // counted, but not written down yet
    for (const part of chunks(talks)) for (const r of await db.all(`SELECT DISTINCT thread FROM messages WHERE folder = 'sent' AND thread IN (${marks(part.length)})`, part)) threads.add(r.thread);
    return { accounts, mine: new Set(accounts.flatMap((a) => [a.email, ...(a.aliases || [])]).filter(Boolean).map(lower)), domains: ownDomains(accounts), contacts: await contactEmails(), choices: await choices(), written, threads };
  }
  /** Focused or Other, the tab, and whether unsubscribing with one click can be offered. */
  function label(m, who, account) {
    if (m.bucket === 'other' && !m.focus) m.focus = 'other'; // the provider's own answer
    Object.assign(m, classify(m, who));
    if (m.unsubscribe?.oneClick) { const good = !!account && signed(m.headers, account); m.unsubscribe = { ...m.unsubscribe, oneClick: good || undefined, ...(good && { signed: true }) }; }
  }
  /** One strange message or a damaged rule must not keep the others from being sorted. */
  const each = (m, job) => { try { return job(); } catch (e) { oops('sorting')(e); return null; } };
  const sorted = new Map(); // ids that went through sort() -> when
  // Older mail comes in without sort(): no rules and no notification for it, but it has to be in the right list as well.
  off.push(beforeChanges(ctx, async (ops, { from }) => {
    if (from !== 'server') return;
    const list = ops.filter((o) => o.kind === 'add' && o.c === 'messages' && o.item && !sorted.delete(o.item.id) && !['sent', 'drafts', ...LOCAL].includes(o.item.folder)).map((o) => o.item);
    if (!list.length) return;
    const who = await knowledge(list), by = new Map(who.accounts.map((a) => [a.id, a]));
    for (const m of list) each(m, () => label(m, who, by.get(m.account)));
  }));

  // --- new mail -----------------------------------------------------------------------------------------------------
  /**
   * New inbox mail, before it is stored. Fills in folder, bucket, tab, categories and marks, and returns the same entries.
   * A rule that needs the text, or moves the message to another account, is carried out by arrived(): the message has to exist for that.
   */
  async function sort(account, entries) {
    const list = (entries || []).filter(Boolean);
    if (!list.length) return entries;
    const who = await knowledge(list), bad = await blocked(), { rules: active, home } = usable(await rules(), who.accounts);
    let open = 0;
    const later = await todo();
    for (const m of list) {
      if (m.id) { sorted.set(m.id, Date.now()); if (sorted.size > 20000) sorted.delete(sorted.keys().next().value); }
      each(m, () => label(m, who, account));
      if (m.folder && m.folder !== 'inbox') continue;
      if (bad.has(lower(m.from?.email))) { m.folder = 'junk'; continue; }
      if (active.length) each(m, () => {
        const wait = m.html == null && needsText(m, active), patch = wait ? null : applyRules(m, active, home);
        if (wait || (patch?.account && patch.account !== account.id)) { if (m.id) { later.set(m.id, { account: account.id, at: Date.now(), rule: true }); open++; } return; }
        Object.assign(m, patch);
        const chosen = who.choices.get(lower(m.from?.email)); // what the person chose for a sender beats a rule
        if (chosen) m.bucket = chosen;
      });
    }
    if (open) await saveTodo();
    return entries;
  }

  /** New inbox mail is stored now. Never throws: the mail is safe, and nothing here may stop the sync. */
  async function arrived(account, entries) {
    try {
      const given = new Map((entries || []).filter(Boolean).map((e) => [e.id, e])), list = [];
      for (const part of chunks([...given.keys()])) list.push(...await store.messages(part));
      if (!list.length) return;
      const jobs = await todo(), own = await store.account(account.id) || account, mine = new Set((await store.accounts()).map((a) => a.email)), away = isAway(own);
      const now = [];
      for (const m of list) {
        const job = jobs.get(m.id), to = away && m.date > Date.now() - FOUR_DAYS && (!own.autoReply.start || m.date >= own.autoReply.start - DAY) ? answerTo(m, given.get(m.id).headers, own, mine) : null;
        const reply = to && { to, msgid: newMessageId(own.email) };
        if (job) Object.assign(job, { notify: true, next: 0, tries: 0, ...(reply && { reply }) });
        else { now.push(m); if (reply && !GONE.has(m.folder)) jobs.set(m.id, { account: own.id, at: Date.now(), reply }); }
      }
      await saveTodo();
      await announce(now);
      await count(true).catch(oops('badge'));
      if (!jobs.size) return;
      // The app goes on meanwhile. A run in the background ends when the sync is done, so there it is part of it.
      const rest = work().catch(oops('arrivals'));
      if (!started) await atMost(rest, 20000);
    } catch (e) { oops('arrived')(e); }
  }

  // --- what is left to do -------------------------------------------------------------------------------------------
  /** id -> { account, at, rule, notify, reply: { to, msgid }, tries, next }. Kept in the database. */
  let jobs = null, saving = Promise.resolve();
  const todo = async () => { jobs ??= db.meta('arrivals.todo').then((o) => new Map(Object.entries(o || {}))); try { return await jobs; } catch (e) { jobs = null; throw e; } };
  const saveTodo = () => (saving = saving.catch(() => {}).then(async () => db.setMeta('arrivals.todo', Object.fromEntries(await todo()))));

  let working = null, again = false;
  /** Do what is due, a few messages at a time. Resolves when nothing can be done any more right now. */
  function work() {
    again = true;
    working ??= (async () => {
      while (again && !stopped) { again = false; await round(); }
    })().finally(() => { working = null; });
    return working;
  }
  async function round() {
    const all = await todo(), due = [...all].filter(([, j]) => !(j.next > Date.now()));
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(3, due.length) }, async () => {
      while (i < due.length && !stopped) {
        const [id, job] = due[i++];
        let done = false;
        try { done = await step(id, job); } catch (e) { oops('arrivals')(e); }
        if (all.get(id) !== job) again = true; else if (done && !job.notify && !job.reply) all.delete(id); else if (job.notify) again = true; /* arrived() has just added to it */ else { job.tries = (job.tries || 0) + 1; job.next = Date.now() + PAUSES[Math.min(job.tries, PAUSES.length) - 1]; }
        await saveTodo();
      }
    }));
    await wakeAt('arrivals', all.size ? Math.min(...[...all.values()].map((j) => j.next || Date.now())) : null);
  }
  /** One message. Returns true when there is nothing left to do for it. */
  async function step(id, job) {
    const m = await store.message(id), account = await store.account(job.account), age = Date.now() - job.at;
    if (!account) return true;
    if (!m) return age > HOUR; // not stored yet; or never, because the app was stopped just then
    if (job.rule && (await settle(m, job) || age > 3 * DAY)) job.rule = false;
    // Without a connection the message stays in the inbox for now, so it is announced there.
    if (job.notify) { job.notify = false; await announce([await store.message(id)].filter(Boolean)); }
    if (job.reply && (!job.rule || job.tries >= 3)) { await answer(id, job, account); job.reply = null; }
    return !job.rule && !job.reply && !job.notify;
  }
  /** Carry out the rules for a message whose text was not known. Returns false when it has to be tried again. */
  async function settle({ id }, job) {
    const m = await store.message(id);
    if (m?.folder !== 'inbox' || m.account !== job.account) return true; // somebody was quicker
    const { rules: active, home } = usable(await rules(), await store.accounts());
    let full = m;
    if (needsText(m, active)) {
      full = await withText(m);
      if (full === null) return false;
      if (full === undefined) return true;
    }
    const chosen = (await choices()).get(lower(m.from?.email));
    await exclusive(async () => {
      const now = await store.message(id);
      if (now?.folder !== 'inbox' || now.account !== job.account) return;
      const patch = applyRules({ ...now, html: full.html, preview: full.preview }, active, home);
      if (chosen && patch) delete patch.bucket;
      const real = changing(now, patch);
      if (Object.keys(real).length) await ctx.change([{ kind: 'set', c: 'messages', id, patch: real }], { from: 'engine' });
    });
    return true;
  }
  /** The message with its text: null when it cannot be had now, undefined when it never can. */
  async function withText(m) {
    let b = await store.body(m.id);
    if (!b || (b.html === null && b.text === null)) {
      try { b = await ctx.parts.content.methods.body({ id: m.id }); } catch (e) {
        if (e instanceof MailError) return e.retry ? null : undefined;
        throw e;
      }
    }
    return b.html ? { ...m, html: b.html } : { ...m, html: undefined, preview: b.text || '' };
  }

  // --- notifications ------------------------------------------------------------------------------------------------
  const ACTIONS = [{ id: 'archive', title: 'Archive' }, { id: 'delete', title: 'Delete' }, { id: 'read', title: 'Mark as read' }];
  let shown = null, recent = [], showing = Promise.resolve();
  const more = 'mail-more', noteId = (id) => `mail-${id}`;
  /** What is on the screen now: { single: [message ids], more: [message ids] }. Kept, so that it can be taken away after a restart. */
  const onScreen = async () => { shown ??= db.meta('arrivals.shown').then((o) => ({ single: new Set(o?.single), more: new Set(o?.more) })); try { return await shown; } catch (e) { shown = null; throw e; } };
  const saveShown = async () => { const s = await onScreen(); await db.setMeta('arrivals.shown', { single: [...s.single].slice(-200), more: [...s.more].slice(-500) }); };
  const wants = (m) => m && m.unread && !GONE.has(m.folder) && !(m.snoozedUntil > Date.now());
  const nameOf = (m) => oneLine(m.from?.name, 80) || oneLine(m.from?.email, 80) || 'Unknown sender';

  /** One that cannot be shown must not hold back the next. */
  const tell = async (note) => { try { await host.notify(note); } catch (e) { oops('notify')(e); } };
  /** Tell the person about these messages. `back`: they were snoozed. */
  const announce = (given, { back = false } = {}) => (showing = showing.catch(() => {}).then(async () => {
    if (!given.length || (await store.settings()).notifications === false) return;
    const list = []; // as they are now: some may have been read while others were being shown
    for (const part of chunks(given.map((m) => m.id))) list.push(...await store.messages(part));
    const quiet = new Set((await store.accounts()).filter((a) => a.muted || a.notifications === false).map((a) => a.id)), s = await onScreen();
    const fresh = list.filter((m) => wants(m) && (back || m.folder === 'inbox') && !quiet.has(m.account) && !s.single.has(m.id) && !s.more.has(m.id)).sort((a, b) => b.date - a.date);
    if (!fresh.length) return;
    recent = recent.filter((t) => Date.now() - t < BURST);
    const own = fresh.slice(0, Math.max(0, SINGLE - recent.length)), rest = fresh.slice(own.length);
    for (const m of own.reverse()) { // the newest last, so it ends up on top
      const subject = oneLine(m.subject, 200) || '(no subject)', text = oneLine(m.preview, 200);
      await tell({ id: noteId(m.id), title: nameOf(m), body: back ? `Back from snooze: ${subject}` : text ? `${subject}\n${text}` : subject, account: m.account, message: m.id, actions: ACTIONS });
      s.single.add(m.id); recent.push(Date.now());
    }
    if (rest.length) { rest.forEach((m) => s.more.add(m.id)); await summary(s, rest[0], false); }
    await saveShown();
  })).catch(oops('notify'));
  /** One notification for the messages that did not get their own. */
  async function summary(s, newest, silent) {
    const names = [...new Set((await store.messages([...s.more].slice(-100))).sort((a, b) => b.date - a.date).map(nameOf))], n = s.more.size;
    await tell({ id: more, title: `${n} more new ${n === 1 ? 'message' : 'messages'}`, body: names.length > 3 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} others` : names.join(', '), account: newest.account, message: newest.id, silent });
  }
  /** Take away the notifications of messages that were read, moved or deleted, here or on another device. */
  const tidy = (ids) => (showing = showing.catch(() => {}).then(async () => {
    const s = await onScreen(), mine = ids ? ids.filter((id) => s.single.has(id) || s.more.has(id)) : [...s.single, ...s.more];
    if (!mine.length) return;
    const still = new Set();
    for (const part of chunks(mine)) for (const m of await store.messages(part)) if (wants(m) && ['inbox', 'sent'].includes(m.folder)) still.add(m.id);
    let less = false;
    for (const id of mine) {
      if (still.has(id)) continue;
      if (s.single.delete(id)) await host.dismiss(noteId(id));
      if (s.more.delete(id)) less = true;
    }
    if (less && !s.more.size) await host.dismiss(more);
    if (less || mine.length !== still.size) await saveShown();
  })).catch(oops('notify'));

  // --- the number on the icon -----------------------------------------------------------------------------------------
  let badge = null, counting = null;
  /** Unread mail in every inbox. For an inbox that is not completely here the server's own number counts when it is higher. */
  async function unread() {
    const now = Date.now(), rows = await db.all("SELECT a.id, (SELECT COUNT(*) FROM messages m WHERE m.account = a.id AND m.folder = 'inbox' AND m.unread = 1 AND m.deleted = 0) AS n, (SELECT COUNT(*) FROM messages m WHERE m.account = a.id AND m.folder = 'inbox' AND m.unread = 1 AND m.deleted = 0 AND m.snoozed > ?) AS asleep, (SELECT MAX(f.unseen) FROM folders f WHERE f.account = a.id AND f.ui = 'inbox' AND f.complete = 0) AS server FROM accounts a", [now]);
    return rows.reduce((sum, r) => sum + Math.max(r.n, r.server || 0) - r.asleep, 0);
  }
  async function count(at) {
    if (!at) { counting ??= later(300, () => { counting = null; count(true).catch(oops('badge')); }); return; }
    const n = await unread();
    if (n !== badge && !stopped) { badge = n; await host.badge(n); }
  }

  // --- snoozed mail ----------------------------------------------------------------------------------------------------
  const nextSnooze = async () => wakeAt('snooze', (await db.get('SELECT MIN(snoozed) AS at FROM messages WHERE snoozed IS NOT NULL AND deleted = 0'))?.at ?? null);
  /** Snoozed mail whose time has come is back at the top of the inbox, unread: the same change as tick() in js/actions.js. */
  async function wake() {
    const back = await exclusive(async () => {
      const now = Date.now(), rows = (await db.all('SELECT json FROM messages WHERE snoozed <= ? AND deleted = 0 ORDER BY snoozed LIMIT 1000', [now])).map((r) => JSON.parse(r.json));
      if (!rows.length) return [];
      const seen = rows.filter((m) => !GONE.has(m.folder));
      expected = new Set(rows.map((m) => m.id));
      try { await ctx.change(rows.map((m) => ({ kind: 'set', c: 'messages', id: m.id, patch: { snoozedUntil: null, ...(!GONE.has(m.folder) && { unread: true, date: now }) } })), { from: 'engine' }); } finally { expected = new Set(); }
      return seen.map((m) => ({ ...m, snoozedUntil: null, unread: true, date: now }));
    });
    if (back.length) await announce(back, { back: true });
    await nextSnooze();
  }
  let expected = new Set();
  /** The interface wakes mail as well while it is open. Then only the notification is left to do. */
  const wokenThere = ({ op, before, after }) => op.kind === 'set' && before?.snoozedUntil && before.snoozedUntil <= Date.now() + 1000 && 'snoozedUntil' in op.patch && !after.snoozedUntil && op.patch.unread === true && !expected.has(after.id);

  // --- who writes to whom ------------------------------------------------------------------------------------------------
  let tally = new Map(), tallying = Promise.resolve(), suggestions = null;
  const add = (p, key, date) => {
    const email = lower(p?.email);
    if (!isAddress(email) || email.length > 254) return;
    const t = tally.get(email) || { name: '', got: 0, sent: 0, last: 0 }, name = oneLine(p.name, 120);
    t[key]++;
    if (name && !name.includes('@') && (date >= t.last || !t.name)) t.name = name;
    t.last = Math.max(t.last, Math.min(date || 0, Date.now()));
    tally.set(email, t);
  };
  const everybody = (m) => [...(m.to || []), ...(m.cc || []), ...(m.bcc || [])];
  /** Count new mail of a server. What is sent from here is counted by the outbox when the server has accepted it. */
  function meet({ op, before, after }, from) {
    if (op.c !== 'messages' || !after) return;
    if (LOCAL.includes(before?.folder) && after.folder === 'sent') { suggestions = null; return; } // the outbox has counted it
    if (before || op.kind !== 'add' || from === 'ui' || GONE.has(after.folder) || after.folder === 'drafts' || LOCAL.includes(after.folder)) return;
    if (after.folder === 'sent') everybody(after).forEach((p) => add(p, 'sent', after.date)); else if (!after.auto) add(after.from, 'got', after.date);
  }
  /** Write down what was counted. */
  const counted = () => (tallying = tallying.catch(() => {}).then(async () => {
    if (!tally.size) return;
    const list = [...tally];
    tally = new Map(); suggestions = null;
    for (const part of chunks(list, 500)) await db.run(...part.map(([email, t]) => ["INSERT INTO people (email, name, got, sent, last) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO UPDATE SET got = got + excluded.got, sent = sent + excluded.sent, name = CASE WHEN excluded.name <> '' AND (COALESCE(name, '') = '' OR excluded.last >= COALESCE(last, 0)) THEN excluded.name ELSE name END, last = MAX(COALESCE(last, 0), excluded.last)", [email, t.name, t.got, t.sent, t.last]]));
  }));
  let tallyTimer = null;

  /** Everybody the person may want to write to: contacts first, then those they wrote to, then those who wrote. */
  async function everyone() {
    await counted();
    return (suggestions ??= (async () => {
      const mine = new Set((await store.accounts()).map((a) => lower(a.email))), by = new Map();
      for (const r of await db.all('SELECT email, name, got, sent, last FROM people ORDER BY sent DESC, last DESC LIMIT 20000')) if (!mine.has(r.email) && (r.sent || !isRobot(r.email))) by.set(r.email, { name: r.name || '', email: r.email, got: r.got, sent: r.sent, last: r.last || 0 });
      for (const c of await contacts()) for (const e of [c.email, ...(c.emails || []).map((x) => x?.value ?? x)].filter(Boolean)) {
        const key = lower(e), old = by.get(key);
        if (isAddress(key)) by.set(key, { got: 0, sent: 0, last: 0, ...old, name: oneLine(c.name, 200) || old?.name || '', email: old?.email || key, contact: c.id });
      }
      return [...by.values()].map((p) => ({ p, words: fold(`${p.name} ${p.email.replace(/[@._+-]/g, ' ')}`).split(/[\s,"'()]+/).filter(Boolean), email: fold(p.email), score: (p.contact ? 20 : 0) + Math.min(p.sent, 50) * 4 + Math.min(p.got, 20) + (p.last > Date.now() - 30 * DAY ? 10 : 0) }))
        .sort((a, b) => b.score - a.score || b.p.last - a.p.last); // a contact's first address stays ahead of the others
    })().catch((e) => { suggestions = null; throw e; }));
  }
  /** people { query, limit } -> [{ name, email, contact, got, sent, last }], the most likely first. */
  async function people({ query = '', limit = 8 } = {}) {
    const want = fold(String(query ?? '').slice(0, 200)).trim(), parts = want.split(/[\s,]+/).filter(Boolean), out = [], most = Math.min(200, Math.max(1, Math.trunc(limit) || 8));
    for (const x of await everyone()) {
      if (parts.every((w) => x.email.startsWith(w) || x.words.some((y) => y.startsWith(w)) || (w.length > 2 && x.email.includes(w)))) out.push(x.p);
      if (out.length >= most) break;
    }
    return out;
  }

  // --- the automatic reply --------------------------------------------------------------------------------------------------
  const replyKey = (account, email = '') => `replied:${account}:${email}`;
  const underKey = (account) => [replyKey(account), `${replyKey(account)}\uffff`];
  /** Take the turn to answer this sender. False when they had an answer in the last four days, whoever else is asking right now. */
  async function claim(account, email) {
    const now = Date.now(), [low, high] = underKey(account), { n } = await db.get('SELECT COUNT(*) AS n FROM meta WHERE k >= ? AND k < ? AND CAST(v AS INTEGER) > ?', [low, high, now - HOUR]);
    if (n >= HOURLY) return false;
    const [r] = await db.run(['INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE CAST(meta.v AS INTEGER) <= ?', [replyKey(account, sameMailbox(email)), String(now), now - FOUR_DAYS]]);
    return r.changes > 0;
  }
  /**
   * Send the answer, if it is still wanted. The turn is taken first: should the app stop in between, there is no answer
   * instead of two. sendRaw() keeps the message until it is out, so it is never handed over a second time.
   */
  async function answer(id, job, account) {
    const m = await store.message(id), { to, msgid } = job.reply;
    if (!m || GONE.has(m.folder) || !isAway(account) || Date.now() - job.at > FOUR_DAYS || (await blocked()).has(to.email) || !(await claim(account.id, to.email))) return;
    const html = account.autoReply.message || '<p>I am away at the moment and will answer your message later.</p>', subject = `Automatic reply: ${oneLine(m.subject, 300) || 'your message'}`, real = m.msgid?.includes('@') ? m.msgid : null;
    try {
      const built = await buildMessage({ from: { name: account.name || '', email: account.email }, to: [to], subject, html, messageId: msgid, ...(real && { inReplyTo: real, references: [...new Set([...(m.references || []).slice(-10), real])] }) });
      await ctx.parts.outbox.sendRaw(account, { envelope: built.envelope, raw: marked(built.raw), about: 'An automatic reply', quiet: true });
    } catch (e) { if (!(e instanceof MailError)) oops('automatic reply')(e); }
  }
  /** Say in the header that a machine wrote this, so that no other machine answers it. */
  function marked(raw) {
    const lines = new TextEncoder().encode('Auto-Submitted: auto-replied\r\nX-Auto-Response-Suppress: All\r\n'), out = new Uint8Array(lines.length + raw.length);
    out.set(lines); out.set(raw, lines.length);
    return out;
  }
  // --- methods ----------------------------------------------------------------------------------------------------------------
  const plainMail = (m) => m && !LOCAL.includes(m.folder) && m.folder !== 'drafts';
  /** A button in a notification. The message may be gone or changed since the notification was shown. */
  async function notificationAction({ message, action, text, key } = {}) {
    if (action === 'reply') return replyTo(message, text, key);
    const what = { archive: 'archive', delete: 'trash', trash: 'trash', read: 'read' }[action];
    if (!what) throw new MailError('unsupported', 'This button is not known to the app.');
    await exclusive(async () => {
      const m = await store.message(message);
      if (!plainMail(m) || (what !== 'read' && (m.folder === what || GONE.has(m.folder)))) return;
      const patch = what === 'read' ? { unread: false } : what === 'archive' ? { folder: 'archive', snoozedUntil: null } : { folder: 'trash', snoozedUntil: null, trashedFrom: m.folder };
      await ctx.change([{ kind: 'set', c: 'messages', id: m.id, patch }], { from: 'engine' });
    });
    await tidy([message]);
    await count(true);
    return { ok: true };
  }

  /** An answer typed in a notification. `key` belongs to one press of the button: however often it arrives, one message is sent. */
  async function replyTo(message, text, key) {
    const id = key ? `m-${short(`reply\n${key}`)}` : newId('m'), words = clean(text), done = () => store.row(id);
    if (key && await done()) return { ok: true };
    if (!words) throw new MailError('invalid', 'There is nothing to send yet. Write a few words and try again.');
    const m = await store.message(message), account = plainMail(m) && await store.account(m.account);
    if (!account) throw new MailError('notfound', 'The message you are answering is no longer there. Your answer was not sent.');
    // What this account sent itself is answered to its recipients.
    const to = (lower(m.from?.email) === lower(account.email) ? m.to || [] : [m.replyAddress || m.from]).filter((p) => isAddress(p?.email));
    if (!to.length) throw new MailError('invalid', 'This message has no address to answer to. Your answer was not sent.');
    // The text is fetched before the lock is taken, because it is saved under the same one. It must not hold up the answer.
    const full = (await atMost(withText(m).catch((e) => { oops('reply')(e); return null; }), 5000)) || m, real = m.msgid?.includes('@') ? m.msgid : null;
    const draft = {
      id, account: account.id, folder: 'outbox', kind: 'reply', replyTo: m.id, thread: m.thread, from: { name: account.name || '', email: account.email }, to, cc: [], bcc: [], attachments: [], categories: [], importance: 'normal',
      subject: `Re: ${String(m.subject ?? '').replace(/^((re|fw|fwd):\s*)+/i, '')}`, html: `${paragraphs(words)}${account.signature ? `<p><br></p><div data-signature>${account.signature}</div>` : ''}${quote(full)}`, unread: false, sendAt: Date.now(), date: Date.now(),
      ...(real && { inReplyTo: real, references: [...new Set([...(m.references || []).slice(-10), real])] }),
    };
    await exclusive(async () => {
      if (await done()) return; // the same press, twice at once
      const now = await store.message(m.id);
      await ctx.change([{ kind: 'add', c: 'messages', item: draft }, ...(now?.unread ? [{ kind: 'set', c: 'messages', id: m.id, patch: { unread: false } }] : [])], { from: 'engine' });
    });
    await tidy([m.id]);
    await count(true);
    return { ok: true };
  }

  /** From now on mail from this sender (or these) goes to Focused or Other, and so does what is in the inbox. null forgets the choice. -> { ops } for Undo */
  async function alwaysTo({ email, emails = [email], bucket = null } = {}) {
    const senders = new Set(emails.map(lower).filter(isAddress)), ops = [];
    if (!senders.size) throw new MailError('invalid', 'This message has no sender to remember.');
    if (![null, 'focused', 'other'].includes(bucket)) throw new MailError('invalid', 'Mail can go to Focused or to Other.');
    await exclusive(async () => {
      const known = new Map((await store.docs('buckets')).map((b) => [b.id, b.bucket ?? null])), list = [];
      for (const id of senders) {
        const was = known.get(id) ?? null;
        if (was === bucket) continue;
        list.push(!bucket ? { kind: 'remove', c: 'buckets', id } : known.has(id) ? { kind: 'set', c: 'buckets', id, patch: { bucket } } : { kind: 'add', c: 'buckets', item: { id, bucket } });
        ops.push({ kind: 'set', c: 'buckets', id, patch: { bucket }, old: { bucket: was } });
      }
      if (list.length) await ctx.change(list, { from: 'engine' });
    });
    if (!bucket) return { ops };
    const found = [];
    for (const some of chunks([...senders], 200)) for (const r of await db.all(`SELECT id, json FROM messages WHERE folder = 'inbox' AND deleted = 0 AND (${some.map(() => 'instr(lower(json), ?) > 0').join(' OR ')}) ORDER BY n`, some)) if (some.includes(lower(parse(r.json, {}).from?.email))) found.push(r.id);
    for (const part of chunks(found, 500)) await exclusive(async () => {
      const list = (await store.messages(part)).filter((m) => m.folder === 'inbox' && (m.bucket || 'focused') !== bucket).map((m) => ({ kind: 'set', c: 'messages', id: m.id, patch: { bucket }, old: { bucket: m.bucket || 'focused' } }));
      if (list.length) await ctx.change(list.map(({ old: _, ...op }) => op), { from: 'engine' });
      ops.push(...list);
    });
    return { ops };
  }

  /**
   * Run one rule over the inbox. It is carried out here, so it also reaches mail the interface has not loaded, and
   * answers { ops: [{ kind: 'set', c, id, patch, old }], matched, unknown } so the interface can record it as one change
   * to undo. `unknown` counts messages whose text could not be read.
   */
  async function runRule({ rule } = {}) {
    if (!rule?.when?.length) throw new MailError('invalid', 'This rule has no condition yet. Add one and try again.');
    const accounts = await store.accounts(), { rules: [r], home } = usable([{ ...rule, on: true }], accounts), hits = [], open = [];
    let matched = 0, unknown = 0, last = 0;
    /** What the rule does to a message that is known to match. */
    const effect = (m) => changing(m, applyRules(m, [{ ...r, match: 'all', when: [{ field: 'account', op: 'is', value: m.account }] }], home));
    const look = (m, full) => { if (ruleMatches(full, r)) { matched++; if (Object.keys(effect(m)).length) hits.push(m.id); } };
    for (;;) {
      const rows = await db.all(`SELECT m.n, m.json, b.html, b.text FROM messages m LEFT JOIN bodies b ON b.message = m.id AND ? WHERE m.folder = 'inbox' AND m.deleted = 0 AND m.n > ? ORDER BY m.n LIMIT 500`, [r.when.some(aboutText) ? 1 : 0, last]);
      if (!rows.length) break;
      last = rows.at(-1).n;
      for (const row of rows) {
        const m = JSON.parse(row.json);
        if (!undecided(m, r)) look(m, m); else if (row.html) look(m, { ...m, html: row.html }); else if (row.text !== null) look(m, { ...m, preview: row.text }); else open.push(m);
      }
    }
    let i = 0;
    const until = Date.now() + 60000;
    await Promise.all(Array.from({ length: Math.min(4, open.length) }, async () => {
      while (i < open.length) { const m = open[i++], full = Date.now() > until || stopped ? null : await withText(m).catch((e) => { oops('rule')(e); return null; }); if (full) look(m, full); else unknown++; }
    }));
    const ops = [];
    for (const part of chunks(hits, 500)) await exclusive(async () => { // in steps, so the interface is not held up by a very large inbox
      const now = new Map((await store.messages(part)).map((m) => [m.id, m])), list = [];
      for (const id of part) {
        const m = now.get(id), patch = m?.folder === 'inbox' ? effect(m) : {};
        if (Object.keys(patch).length) list.push({ kind: 'set', c: 'messages', id, patch, old: Object.fromEntries(Object.keys(patch).map((k) => [k, m[k]])) });
      }
      if (list.length) await ctx.change(list.map(({ old: _, ...op }) => op), { from: 'engine' });
      ops.push(...list);
    });
    return { ops, matched, unknown };
  }

  /**
   * Leave a mailing list. -> { done: true, by: 'web' | 'mail' }, or { done: false, url } when only a web page can do it:
   * the interface opens that after asking.
   */
  async function unsubscribe({ message } = {}) {
    return lock(`unsubscribe:${message}`, async () => {
      const m = await store.message(message), account = m && await store.account(m.account), way = m?.unsubscribe;
      if (!m || !account) throw new MailError('notfound', 'This message is no longer in the mailbox.');
      if (m.unsubscribed) return { done: true, by: 'earlier' };
      if (!way) throw new MailError('unsupported', 'This sender offers no way to unsubscribe. You can block the sender instead.');
      const url = publicUrl(way.url), mail = readMailto(way.mailto);
      let problem = null;
      if (url && way.oneClick && await trusted(m, account)) {
        try {
          // Redirects are not followed: the standard forbids them, and they could lead anywhere.
          const r = await host.http(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click', timeout: 20000, redirect: 'manual', limit: 1e6, publicOnly: true });
          if (r.status >= 200 && r.status < 300) return left(m, 'web');
        } catch (e) { if (!(e instanceof MailError)) oops('unsubscribe')(e); problem = e; }
      }
      if (mail) {
        const built = await buildMessage({ from: { name: account.name || '', email: account.email }, to: [{ name: '', email: mail.to }], subject: mail.subject, html: `<p>${escape(mail.body).replace(/\n/g, '<br>')}</p>`, messageId: newMessageId(account.email) });
        // It throws only when the server refuses the message for good; until then the outbox takes care of it.
        try { await ctx.parts.outbox.sendRaw(account, { envelope: built.envelope, raw: built.raw, about: 'Your request to unsubscribe' }); return left(m, 'mail'); } catch (e) { if (!url || !(e instanceof MailError)) throw e; }
      }
      if (url) return { done: false, url };
      throw problem instanceof MailError ? problem : new MailError('unsupported', 'This sender offers no safe way to unsubscribe. You can block the sender instead.');
    });
  }
  /** One click only for a sender whose signature was checked: anybody else could make this app call any address. */
  async function trusted(m, account) {
    if (m.unsubscribe.signed) return true;
    const saved = parse((await store.body(m.id))?.extra, {}).headers;
    if (saved?.['authentication-results']) return signed(saved, account);
    try { const raw = await ctx.parts.sync.raw(m.id), r = raw && await ctx.parts.content.parse(raw); return !!r && signed(r.headers, account); } catch (e) { if (!(e instanceof MailError)) oops('unsubscribe')(e); return false; }
  }
  /** Mark everything from this sender, so that it is not offered again. */
  async function left(m, by) {
    const from = lower(m.from?.email), rows = from ? await db.all("SELECT id, json FROM messages WHERE account = ? AND deleted = 0 AND instr(json, '\"unsubscribe\":') > 0 AND instr(lower(json), ?) > 0", [m.account, JSON.stringify(from)]) : [];
    const ids = new Set([m.id, ...rows.filter((r) => lower(JSON.parse(r.json).from?.email) === from).map((r) => r.id)]);
    for (const part of chunks([...ids], 500)) await exclusive(() => ctx.change(part.map((id) => ({ kind: 'set', c: 'messages', id, patch: { unsubscribed: true } })), { from: 'engine' }));
    return { done: true, by };
  }

  // --- hearing about changes ------------------------------------------------------------------------------------------------
  const counts = (m) => !!m && m.folder === 'inbox' && !!m.unread && !m.snoozedUntil;
  off.push(watchChanges(ctx, (changes, { from }) => {
    const left = [], back = [];
    let badges = false, naps = false;
    for (const x of changes) {
      const { op, before, after } = x, { c } = op;
      if (c === 'messages') {
        meet(x, from);
        if (counts(before) !== counts(after) || before?.account !== after?.account) badges = true;
        if ((before?.snoozedUntil || null) !== (after?.snoozedUntil || null)) naps = true;
        if (before && (!after || !wants(after) || before.folder !== after.folder)) left.push(before.id);
        if (from === 'ui' && wokenThere(x) && !GONE.has(after.folder)) back.push(after);
      } else {
        forget(c);
        if (c === 'accounts') { suggestions = null; badges = true; if (after && isNewPeriod(before?.autoReply, after.autoReply)) db.run(['DELETE FROM meta WHERE k >= ? AND k < ?', underKey(after.id)]).catch(oops('automatic reply')); }
      }
    }
    if (stopped) return;
    if (left.length) tidy(left);
    if (back.length) announce(back, { back: true });
    if (badges) count();
    if (naps) nextSnooze().catch(oops('snooze'));
    if (tally.size) tallyTimer ??= later(1000, () => { tallyTimer = null; counted().catch(oops('people')); });
  }));
  /** Switched on again, or for other days: everybody may hear about it once more. */
  const isNewPeriod = (a, b) => !!b?.on && (!a?.on || (a.start || null) !== (b.start || null));

  const woken = async ({ keys = [] } = {}) => {
    if (stopped) return;
    if (keys.includes('snooze')) await wake();
    if (keys.includes('arrivals')) await work();
  };
  // Listening starts here and not in start(): a run in the background has no start().
  for (const [event, fn] of [['wake', woken], ['resume', async () => { await wake(); await work(); await count(true); }], ['online', async () => { await retry(); }]]) {
    const end = host.on?.(event, (data) => fn(data).catch(oops(event)));
    if (typeof end === 'function') off.push(end);
  }
  /** The connection is back: what waited for it does not wait any longer. */
  async function retry() { const all = await todo(); if (!all.size) return; for (const j of all.values()) j.next = 0; await work(); }

  return {
    sort, arrived,
    /** Nothing is being worked on any more. For runs in the background and for tests. */
    async idle() { while (working) await working; await showing; await counted(); await saving; },
    methods: { runRule, unsubscribe, notificationAction, alwaysTo, people },
    /** A pass over an account waits here until its rules, notifications and replies are done. */
    async syncAccount(account, { reason } = {}) {
      await wake();
      if ((await todo()).size) await atMost(reason === 'background' ? retry() : work(), 25000);
      await count(true);
    },
    async start() {
      started = true;
      await wake().catch(oops('snooze'));
      await tidy(null);
      count(true).catch(oops('badge'));
      work().catch(oops('arrivals'));
      // The host wakes us on time. This is for a clock that was changed and for hosts whose timers stand still during sleep.
      const again = () => later(MINUTE, () => { wake().catch(oops('snooze')).finally(again); });
      again();
      const old = await db.all("SELECT k FROM meta WHERE k >= 'replied:' AND k < 'replied;' AND CAST(v AS INTEGER) < ?", [Date.now() - FOUR_DAYS]);
      if (old.length) await db.run(...old.map((r) => ['DELETE FROM meta WHERE k = ?', [r.k]]));
    },
    async stop() {
      stopped = true; // no new work; what has begun may end, and what was counted is written down
      for (const end of off.splice(0)) end();
      for (const t of timers) clearTimeout(t);
      timers.clear();
      if (working) await atMost(working.catch(() => {}), 3000);
      await showing.catch(() => {}); await counted().catch(() => {}); await saving.catch(() => {});
    },
    async removeAccount(account) {
      const all = await todo();
      for (const [id, j] of all) if (j.account === account.id) all.delete(id);
      await saveTodo();
      await db.run(['DELETE FROM meta WHERE k >= ? AND k < ?', underKey(account.id)]);
      const s = await onScreen(), gone = [...s.single, ...s.more], owner = new Map((await store.messages(gone)).map((m) => [m.id, m.account]));
      for (const id of gone) if ((owner.get(id) ?? account.id) === account.id) { if (s.single.delete(id)) await host.dismiss(noteId(id)); s.more.delete(id); }
      if (!s.more.size) await host.dismiss(more);
      await saveShown();
    },
  };
}

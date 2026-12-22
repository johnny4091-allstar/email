// Search: first the mail on this device, then the provider. The language is that of js/search.js, and so are the answers:
// SQL narrows the mail down to messages that can match, newest first, and js/search.js has the last word on each of them.
// Upper and lower case and accents make no difference here ("facade" finds "façade").
import { bytesIn, matches, parseQuery, plain as htmlText, sizeOf } from '../../js/search.js';
import { folderName, searchCtx } from '../../js/select.js';
import { chunks, marks } from './db.js';
import { MailError } from './util.js';
import { fold, watchChanges } from './classify.js';

const HIDDEN = ['trash', 'junk', 'outbox']; // only searched when asked for, as in js/select.js
const DAY = 864e5, PAGE = 100, MOST = 500;
const TYPING = 300; // ms to wait before asking the provider, so that a word being typed is one question
/** Scripts written without spaces: the index keeps a whole run as one word, so their words are looked for in the text itself. */
const RUN_ON = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}\\u30fc\\u3005\\u3006';
const ALL_RUN_ON = new RegExp(`^[${RUN_ON}\\p{M}]+$`, 'u');
const RUN_ON_ROOM = 3e6; // letters of such runs to keep in memory; a mailbox in Japanese has more than that
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const quote = (term) => `"${term.replace(/"/g, '""')}"`;
const like = (s) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

// --- the words of the index ------------------------------------------------------------------------------
/**
 * All words of the search index, kept in memory. js/search.js finds "voice" in "invoice", which an index of words cannot;
 * so what was typed is first looked up here, and the index is then asked for the whole words that contain it.
 * One long string: "\n" + one character for how common the word is + the word [+ "\t" + the word as the index spells it].
 */
export function createLexicon({ db, log = () => {} }) {
  const MANY = 5000;
  let texts = ['\n', '\n'], loaded = null, state = 'none', stamp = null, total = 0, checked = 0;
  let touched = new Set(), added = new Set(), busy = Promise.resolve(), runs = 0;
  const mark = (docs) => String.fromCharCode(14 + Math.min(17, 32 - Math.clz32(Math.max(1, docs))));
  const line = (to, term, docs) => {
    if (/^[\x21-\x7e]+$/.test(term)) { to[0] += `${mark(docs)}${term}\n`; return; }
    // The index cuts words after 32,768 bytes, so a run of that length is not all there.
    if (ALL_RUN_ON.test(term) && (runs += term.length > 10000 ? Infinity : term.length) > RUN_ON_ROOM) return;
    to[1] += `${mark(docs)}${fold(term)}\t${term}\n`;
  };
  /** Changes with the content of the index, so a write nobody told us about is noticed. */
  const current = async () => (await db.all('SELECT hex(block) AS b FROM words_data WHERE id IN (1, 10) ORDER BY id')).map((r) => r.b).join('/');
  async function load() {
    const fresh = ['\n', '\n'];
    touched = new Set(); state = 'loading'; runs = 0;
    try {
      stamp = await current();
      total = (await db.get('SELECT COUNT(*) AS n FROM messages')).n;
      let last = '';
      for (;;) { // in small steps, so nothing else has to wait long
        const r = await db.get('SELECT group_concat(term || char(9) || doc, char(10)) AS list, MAX(term) AS last FROM (SELECT term, doc FROM vocab WHERE term > ? ORDER BY term LIMIT 4000)', [last]);
        if (r.last === null) break;
        for (const x of r.list.split('\n')) { const at = x.lastIndexOf('\t'); line(fresh, x.slice(0, at), +x.slice(at + 1)); }
        last = r.last;
      }
      texts = fresh; added = new Set(); state = 'ready'; checked = Date.now();
    } catch (e) { loaded = null; state = 'none'; throw e; }
  }
  /** Learn the words of messages that changed since. */
  async function absorb() {
    if (state !== 'ready' || !touched.size) return;
    if (touched.size > MANY) { await (loaded = load()); return; }
    const ids = [...touched];
    touched = new Set();
    for (const part of chunks(ids, 200)) {
      for (const r of await db.all(`SELECT w.subject, w.people, w.text, w.files FROM messages m JOIN words w ON w.rowid = m.n WHERE m.id IN (${marks(part.length)})`, part)) {
        for (const [word] of `${r.subject} ${r.people} ${r.text} ${r.files}`.toLowerCase().matchAll(/[\p{L}\p{N}\p{M}\p{Co}]+/gu)) if (!added.has(word)) { added.add(word); line(texts, word, 1); }
      }
    }
    total += ids.length;
    stamp = await current();
  }
  const lexicon = {
    /** Ready and up to date. */
    async ready() {
      loaded ??= load();
      await loaded;
      busy = busy.then(absorb, absorb);
      await busy;
      // The index changed without a word to us: use what we know, and read it again soon.
      if (stamp !== await current() && Date.now() - checked > 60000) { checked = Date.now(); loaded = load(); loaded.catch((e) => log('warn', `search words: ${e.message}`)); }
    },
    touch(id) { if (state !== 'none') touched.add(id); },
    get waiting() { return state === 'ready' ? touched.size : 0; },
    /** Are words of scripts without spaces known here too? */
    get runOns() { return runs <= RUN_ON_ROOM; },
    /**
     * The index words that contain `piece`; `left` and `right` say that the word has to start or end there.
     * Returns { terms, common }, or null when asking the index for so many words takes too long.
     * `common`: the newest mail is full of them, so looking through it by date is quicker.
     */
    find(piece, left, right) {
      const terms = new Set();
      let docs = 0;
      for (const [text, end] of [[texts[0], '\n'], [texts[1], '\t']]) {
        for (let at = text.indexOf(piece); at >= 0;) {
          const from = text.lastIndexOf('\n', at), to = text.indexOf('\n', at), tab = end === '\t' ? text.indexOf('\t', from + 1) : to;
          if (at + piece.length > tab) { at = text.indexOf(piece, to); continue; } // in the second spelling
          if ((left && at !== from + 2) || (right && text[at + piece.length] !== end)) { at = text.indexOf(piece, at + 1); continue; }
          terms.add(end === '\t' ? text.slice(tab + 1, to) : text.slice(from + 2, to));
          docs += 0.75 * 2 ** (text.charCodeAt(from + 1) - 14);
          if (docs * (1e-4 + 3.5e-6 * terms.size) > 40) return null; // measured: about that many ms
          at = text.indexOf(piece, to);
        }
      }
      return { terms: [...terms], common: docs > Math.max(3000, total * 0.3) };
    },
    stop() { touched = new Set(); },
  };
  return lexicon;
}

// --- from a query to SQL ---------------------------------------------------------------------------------
/** The runs of letters and digits of a value, and whether each is known to start or end a word there. */
export function pieces(value) {
  const closed = (c) => c !== undefined && /[\x00-\x2f\x3a-\x60\x7b-\x7f]/.test(c); // eslint-disable-line no-control-regex
  return [...value.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ text: m[0], left: closed(value[m.index - 1]), right: closed(value[m.index + m[0].length]), runOn: ALL_RUN_ON.test(m[0]) }));
}
const any = (terms) => `(${terms.map(quote).join(' OR ')})`;
const inside = (columns, expr) => `({${columns.join(' ')}} : ${expr})`;
const NONE = { none: true };

/**
 * What the index can say about text that has to appear in some columns: { match }, NONE when no message has it,
 * or null when the index is no help. Never too narrow: a message left out here is never looked at again.
 */
function indexed(value, columns, lexicon) {
  const all = pieces(value), use = [], wide = columns.includes('text');
  for (const p of all) {
    if (p.runOn && !lexicon.runOns) continue;
    const found = lexicon.find(p.text, p.left, p.right);
    if (found && !found.terms.length) return NONE;
    use.push({ ...p, terms: found?.terms, common: wide && found?.common });
  }
  if (!use.length) return null;
  // Several words in a row: ask for them as a phrase, or a common pair would mean reading most of the mail.
  const first = use[0].terms, last = use.at(-1).terms, words = use.map((p) => [p.text]);
  const phrase = use.length > 1 && use.length === all.length && /^[\x20-\x7e]*$/.test(value) && first && last && first.length * last.length <= 300;
  if (!phrase) { const known = use.filter((p) => p.terms && !p.common); return known.length ? { match: `(${known.map((p) => inside(columns, any(p.terms))).join(' AND ')})` } : null; }
  words[0] = first; words[words.length - 1] = last;
  const rows = (part) => any(part.reduce((left, right) => left.flatMap((a) => right.map((b) => `${a} ${b}`)))), parts = [inside(columns, rows(words))];
  // js/search.js reads subject, people, text and files as one line, so a phrase may begin in one and go on at the start of a later one.
  for (let k = 1; k < words.length; k++) columns.slice(0, -1).forEach((c, i) => parts.push(`(${inside([c], rows(words.slice(0, k)))} AND ${inside(columns.slice(i + 1), `(${words[k].map((w) => `^${quote(w)}`).join(' OR ')})`)})`));
  return { match: `(${parts.join(' OR ')})` };
}
/** Messages that certainly have a word, for leaving them out. Cc and Bcc are in the index too, but a plain word does not look there. */
function certain(t, lexicon) {
  const columns = { null: ['subject', 'text', 'files'], subject: ['subject'], filename: ['files'] }[t.key], [p, more] = pieces(t.value);
  if (!columns || !p || more || p.text !== t.value || (p.runOn && !lexicon.runOns)) return null;
  const terms = lexicon.find(p.text, false, false)?.terms;
  return terms?.length ? { sql: 'm.n NOT IN (SELECT rowid FROM words WHERE words MATCH ?)', params: [inside(columns, any(terms))] } : null;
}

const COLUMNS = { from: ['people'], to: ['people'], cc: ['people'], subject: ['subject'], filename: ['files'] };
const textOf = (t) => (t.key === null || COLUMNS[t.key] ? t.value : `${t.key}:${t.value}`);
const KNOWN = ['from', 'to', 'cc', 'subject', 'in', 'folder', 'label', 'category', 'account', 'filename', 'has', 'is', 'before', 'after', 'since', 'on', 'older_than', 'newer_than', 'larger', 'smaller'];
/** Does this term need the text of the message? */
const needsText = (t) => t.key === null || !KNOWN.includes(t.key) || (t.key === 'has' && t.value === 'link');

/** The start of the day a query names, as js/search.js reads it. */
export function parseDay(v, now) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  if (v === 'today') return d.getTime();
  if (v === 'yesterday') { d.setDate(d.getDate() - 1); return d.getTime(); }
  const m = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/.exec(v);
  return m ? new Date(+m[1], +m[2] - 1, +(m[3] || 1)).getTime() : NaN;
}
const span = (v) => { const m = /^(\d+)([dwmy])$/.exec(v); return m ? m[1] * { d: 1, w: 7, m: 30, y: 365 }[m[2]] * DAY : NaN; };
const inList = (column, ids, not = false) => ({ sql: ids.length ? `${column} ${not ? 'NOT IN' : 'IN'} (${marks(ids.length)})` : not ? '1' : '0', params: ids });

/** A term as a condition on the messages table: { sql, params, exact, quick }, or null when only the message itself can tell. */
function condition(t, raw, env) {
  const v = t.value, exact = (sql, ...params) => ({ sql, params, exact: true }), hint = (sql, ...params) => ({ sql, params });
  const quick = (sql, ...params) => ({ sql, params, quick: true }); // db.js has an index for exactly these words
  switch (t.key) {
    case 'in': case 'folder':
      if (v === 'snoozed') return exact('COALESCE(m.snoozed, 0) > ?', env.now);
      if (v === 'flagged') return exact('m.flagged = 1');
      if (v === 'anywhere') return exact('1');
      return { ...inList('m.folder', env.folders.filter((f) => !(fold(folderName(env.state, f)).includes(v) || f === raw || f === v)), true), exact: true };
    case 'account': return { ...inList('m.account', env.state.accounts.filter((a) => fold(env.ctx.accountName({ account: a.id }) || a.id).includes(v)).map((a) => a.id)), exact: true };
    case 'label': case 'category': {
      const ids = env.state.categories.filter((c) => fold(c.name || c.id).includes(v)).map((c) => c.id);
      return quick(`instr(m.json, '"categories":["') > 0 AND (${[...ids.map(() => 'instr(m.json, ?) > 0'), "m.json LIKE ? ESCAPE '\\'"].join(' OR ')})`, ...ids.map((id) => JSON.stringify(id)), like(/^[\w -]+$/.test(raw) ? raw : ''));
    }
    case 'has':
      if (v.startsWith('attach')) return quick(`instr(m.json, '"attachments":[{') > 0`);
      if (v === 'invite') return hint(`instr(m.json, '"invite":') > 0`);
      return null;
    case 'is':
      if (v === 'snoozed') return exact('COALESCE(m.snoozed, 0) > ?', env.now);
      if (v === 'important') return quick(`instr(m.json, '"importance":"high"') > 0`);
      if (v === 'read') return exact('m.unread = 0');
      return ['unread', 'flagged', 'pinned'].includes(v) ? exact(`m.${v} = 1`) : v === 'starred' ? exact('m.flagged = 1') : null;
    case 'before': { const d = parseDay(v, env.now); return Number.isNaN(d) ? exact('1') : exact('m.date < ?', d); }
    case 'after': case 'since': { const d = parseDay(v, env.now); return Number.isNaN(d) ? exact('1') : exact('m.date >= ?', d); }
    case 'on': { const d = parseDay(v, env.now); if (Number.isNaN(d)) return exact('0'); const e = new Date(d); e.setDate(e.getDate() + 1); return exact('(m.date >= ? AND m.date < ?)', d, e.getTime()); }
    case 'older_than': { const s = span(v); return Number.isNaN(s) ? exact('0') : exact('m.date < ?', env.now - s); }
    case 'newer_than': { const s = span(v); return Number.isNaN(s) ? exact('0') : exact('m.date >= ?', env.now - s); }
    // Mail written here has no size of its own: the exact look adds up its text and files.
    case 'larger': case 'smaller': { const n = bytesIn(v); return Number.isNaN(n) ? exact('0') : hint(`COALESCE(json_extract(m.json, '$.size') ${t.key === 'larger' ? '>' : '<'} ?, 1)`, n); }
    default: return null;
  }
}
const columnsOf = (t) => COLUMNS[t.key] || (t.key === null ? ['subject', 'people', 'text', 'files'] : ['subject', 'text']);
/** For what the index cannot find: look into the stored text itself. Slower, because each message has to be read for it. */
function reading(t, raw, lexicon) {
  const value = textOf({ ...t, value: raw }), found = pieces(value), hard = lexicon.runOns ? [] : found.filter((p) => p.runOn).map((p) => p.text);
  if (!found.length) hard.push(...value.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length).slice(0, 1)); // only signs, such as "$" or a smiley
  if (!hard.length) return null;
  const columns = columnsOf(t), one = `(${columns.map((c) => `w.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
  return { sql: `EXISTS (SELECT 1 FROM words w WHERE w.rowid = m.n AND ${hard.map(() => one).join(' AND ')})`, params: hard.flatMap((h) => columns.map(() => like(h))) };
}
/** A name or subject too common for the index is in the list entry as well. Entries with accents are left for the exact look. */
function inEntry(t) {
  const plain = COLUMNS[t.key] ? pieces(t.value).map((p) => p.text).filter((x) => /^[a-z0-9]+$/.test(x)) : [];
  return plain.length ? { sql: `((${plain.map(() => 'm.json LIKE ?').join(' AND ')}) OR m.json GLOB '*[^ -~]*')`, params: plain.map((x) => `%${x}%`) } : null;
}

/** The whole query: { where: [{ sql, params }], match } or null when no message on this device can match. */
export function plan(groups, raws, env, lexicon) {
  const where = [], match = [];
  for (const [i, group] of groups.entries()) {
    const terms = group.map((t, j) => {
      const c = condition(t, raws[i][j].value, env);
      if (t.neg) { const cond = c ? c.exact && { sql: `NOT (${c.sql})`, params: c.params } : certain(t, lexicon); return cond ? { cond } : null; }
      if (c || t.key === 'has' || t.key === 'is') return c && { cond: c };
      const index = indexed(textOf(t), columnsOf(t), lexicon), read = reading(t, raws[i][j].value, lexicon) || (index ? null : inEntry(t));
      return index || read ? { index, read } : null;
    });
    const live = terms.filter((x) => x?.index !== NONE);
    if (!live.length) return null;
    if (live.some((x) => !x)) continue; // one of the choices cannot be narrowed down, so the group cannot either
    if (live.every((x) => x.index)) {
      match.push(live.map((x) => x.index.match).join(' OR '));
      if (live.length === 1 && live[0].read) where.push(live[0].read);
      continue;
    }
    const sql = live.map((x) => x.cond || (x.index ? { sql: 'm.n IN (SELECT rowid FROM words WHERE words MATCH ?)', params: [x.index.match] } : x.read));
    where.push({ sql: `(${sql.map((x) => x.sql).join(' OR ')})`, params: sql.flatMap((x) => x.params), quick: sql.length === 1 && sql[0].quick });
  }
  return { where, match: match.map((x) => `(${x})`).join(' AND ') };
}

// --- one search -------------------------------------------------------------------------------------------
const person = (p) => p && { name: fold(p.name), email: fold(p.email) };
/** A message in the form it is compared in. `text` is what is stored of its text, `link` whether that has a link, `size` the bytes. */
const comparable = (m, text, link, spaced, size) => ({
  ...m, size, subject: fold(m.subject), from: person(m.from), to: (m.to || []).map(person), cc: (m.cc || []).map(person), bcc: (m.bcc || []).map(person),
  attachments: (m.attachments || []).map((a) => ({ name: fold(a.name) })),
  // Without html js/search.js takes the preview as it is, which saves cleaning a text that is clean already.
  ...(link === undefined ? { html: null, preview: spaced ? fold(text).replace(/\s+/g, ' ').trim() : fold(text) } : { html: (link ? '<a >' : '') + escapeHtml(fold(text)) }),
});

export function createSearch(ctx) {
  const { db, store, host } = ctx;
  const lexicon = createLexicon({ db, log: ctx.log });
  let current = null, timer = null, stopped = false;
  const cancelled = () => new MailError('cancelled', 'This search was replaced by a newer one.');
  const check = (s) => { if (s !== current) throw cancelled(); };

  // The index follows the mail. Learning new words waits for a quiet moment, or for the next search.
  watchChanges(ctx, (changes) => {
    for (const { op, after } of changes) if (op.c === 'messages' && after && (op.kind === 'add' || ['subject', 'from', 'to', 'cc', 'bcc', 'attachments', 'preview', 'html', 'text'].some((k) => k in op.patch))) lexicon.touch(after.id);
    if (lexicon.waiting && !timer && !stopped) timer = setTimeout(() => { timer = null; lexicon.ready().catch((e) => ctx.log('warn', `search words: ${e.message}`)); }, 3000);
  });

  async function open(s, { query, account, folder, after }) {
    const accounts = (await store.accounts()).filter((a) => !account || a.id === account), categories = await store.docs('categories');
    const raws = parseQuery(query), groups = raws.map((g) => g.map((t) => ({ ...t, value: fold(t.value) })));
    const state = { accounts, categories }, names = searchCtx(state), now = Date.now();
    const wide = raws.flat().some((t) => !t.neg && (t.key === 'in' || t.key === 'folder'));
    const context = { now, folderName: (m) => fold(names.folderName(m)), categoryName: (id) => fold(names.categoryName(id)), accountName: (m) => fold(names.accountName(m)) };
    // The app may have been restarted between two pages: go on after the last message it got.
    const last = after ? await db.get('SELECT n, date FROM messages WHERE id = ?', [after]) : null;
    Object.assign(s, { query, account, folder, accounts, state, raws, groups, wide, names, context, now, text: groups.flat().some(needsText), size: groups.flat().some((t) => t.key === 'larger' || t.key === 'smaller'), link: groups.flat().some((t) => t.key === 'has' && t.value === 'link'), spaced: groups.flat().some((t) => /\s/.test(t.value)),
      queue: [], ready: [], at: last || null, dry: false, step: 300, sent: new Set(), extra: new Map(), remote: null, limit: PAGE, remoteMore: false, failed: [] });
  }

  /** The places of the mail this search looks through. */
  async function areas(s) {
    const all = await db.all('SELECT DISTINCT account, folder FROM messages'), mine = new Set(s.accounts.map((a) => a.id));
    s.folders = [...new Set(all.map((x) => x.folder))];
    const special = s.folder === 'flagged' || s.folder === 'snoozed';
    // "in:trash" leaves only those folders to look at. Snoozed and flagged are not folders but kinds of mail.
    const only = s.groups.filter((g) => g.length === 1 && (g[0].key === 'account' || ((g[0].key === 'in' || g[0].key === 'folder') && !['flagged', 'snoozed'].includes(g[0].value))));
    return all.filter((x) => mine.has(x.account) && (s.folder && !special ? x.folder === s.folder : s.wide || !HIDDEN.includes(x.folder)) && matches(x, only, s.context));
  }

  /** The next candidates, newest first. */
  async function refill(s) {
    if (s.plan === undefined) {
      s.areas = await areas(s);
      await lexicon.ready();
      s.plan = plan(s.groups, s.raws, { state: s.state, ctx: s.names, now: s.now, folders: s.folders }, lexicon);
      if (s.plan && s.folder === 'flagged') s.plan.where.push({ sql: 'm.flagged = 1', params: [] });
      if (s.plan && s.folder === 'snoozed') s.plan.where.push({ sql: 'COALESCE(m.snoozed, 0) > ?', params: [s.now] });
    }
    if (!s.plan || !s.areas.length) { s.dry = true; return; }
    const rows = s.plan.match ? await byIndex(s) : await byDate(s);
    for (const r of rows) s.queue.push(r.n);
  }
  const join = (where) => ({ filter: where.map((w) => w.sql).join(' AND ') || '1', params: where.flatMap((w) => w.params) });
  // Written so that the index on the date can be used.
  const past = (at) => ({ sql: '(m.date <= ? AND (m.date < ? OR m.n > ?))', params: [at.date, at.date, at.n] });
  const LIVE = { sql: 'm.deleted = 0', params: [] };
  /** The index knows which messages to look at. */
  async function byIndex(s) {
    const { filter, params } = join([LIVE, ...s.plan.where, { sql: `(m.account || char(10) || m.folder) IN (${marks(s.areas.length)})`, params: s.areas.map((x) => `${x.account}\n${x.folder}`) }, ...(s.at ? [past(s.at)] : [])]);
    const rows = await db.all(`SELECT m.n, m.date FROM messages m WHERE m.n IN (SELECT rowid FROM words WHERE words MATCH ?) AND ${filter} ORDER BY m.date DESC, m.n LIMIT ?`, [s.plan.match, ...params, s.step]);
    if (rows.length < s.step) s.dry = true; else s.at = rows.at(-1);
    s.step = Math.min(s.step * 4, 5000);
    return rows;
  }
  /** Look through the mail by date: a stretch of the newest first, where anything common turns up, then a longer one, then all of it. */
  async function byDate(s) {
    const { where } = s.plan, all = { sql: `(m.account || char(10) || m.folder) IN (${marks(s.areas.length)})`, params: s.areas.map((x) => `${x.account}\n${x.folder}`) };
    if (where.some((w) => w.quick)) return newest(s, 900, [LIVE, ...where]);
    if (where.length && s.step > 6000) {
      const { filter, params } = join([LIVE, all, ...where, ...(s.at ? [past(s.at)] : [])]), size = 5000;
      const rows = await db.all(`SELECT m.n, m.date FROM messages m NOT INDEXED WHERE ${filter} ORDER BY m.date DESC, m.n LIMIT ?`, [...params, size]);
      if (rows.length < size) s.dry = true; else s.at = rows.at(-1);
      return rows;
    }
    const rows = await newest(s, s.step === 300 ? 900 : 6000);
    s.step = s.step === 300 ? 6000 : 10000;
    if (!where.length || !rows.length) return rows;
    const { filter, params } = join([LIVE, ...where]);
    return db.all(`SELECT m.n, m.date FROM messages m WHERE m.n IN (${marks(rows.length)}) AND ${filter} ORDER BY m.date DESC, m.n`, [...rows.map((r) => r.n), ...params]);
  }
  /** The newest messages after `s.at`. No index covers all dates, so every folder gives its newest and those are merged. */
  async function newest(s, size, where = []) {
    const { filter, params } = join([...where, ...(s.at ? [past(s.at)] : [])]), one = `SELECT * FROM (SELECT m.n, m.date FROM messages m WHERE m.account = ? AND m.folder = ? AND ${filter} ORDER BY m.date DESC, m.n LIMIT ?)`;
    const parts = await db.run(...chunks(s.areas, 100).map((list) => [`SELECT * FROM (${list.map(() => one).join(' UNION ALL ')}) ORDER BY date DESC, n LIMIT ?`, [...list.flatMap((x) => [x.account, x.folder, ...params, size]), size]]));
    const rows = parts.flatMap((p) => p.rows);
    if (parts.length > 1) { rows.sort((a, b) => b.date - a.date || a.n - b.n); rows.length = Math.min(rows.length, size); }
    if (rows.length < size) s.dry = true; else s.at = rows.at(-1);
    return rows;
  }

  /** Messages by row, with what is needed to compare them. */
  async function read(s, column, keys) {
    const text = `${s.text ? ', w.text AS text, EXISTS (SELECT 1 FROM bodies b WHERE b.message = m.id AND (b.text IS NOT NULL OR b.html IS NOT NULL)) AS known' : ''}${s.link ? ', (SELECT b.html GLOB ? FROM bodies b WHERE b.message = m.id) AS link' : ''}${s.size ? ", CASE WHEN json_extract(m.json, '$.size') IS NULL THEN (SELECT b.html FROM bodies b WHERE b.message = m.id) END AS html" : ''}`;
    const rows = await db.all(`SELECT m.n, m.id, m.date, m.json${text} FROM messages m ${s.text ? 'LEFT JOIN words w ON w.rowid = m.n' : ''} WHERE m.deleted = 0 AND m.${column} IN (${marks(keys.length)})`, [...(s.link ? ['*<[aA][ \t\r\n\f\v]*'] : []), ...keys]);
    return rows.map((r) => { const m = JSON.parse(r.json); return { n: r.n, id: r.id, date: r.date, m, known: !!r.known, folded: comparable(m, r.text, s.link ? !!r.link : undefined, s.spaced, s.size ? sizeOf({ ...m, html: r.html }) : undefined) }; });
  }
  const inPlace = (s, m) => (s.folder === 'flagged' ? !!m.flagged : s.folder === 'snoozed' ? (m.snoozedUntil || 0) > s.now : !s.folder || m.folder === s.folder) && (s.wide || m.folder === s.folder || !HIDDEN.includes(m.folder));

  /** Fill `ready` with at least `want` matches, if there are that many on the device. */
  async function device(s, want) {
    while (s.ready.length < want && !(s.dry && !s.queue.length)) {
      if (!s.queue.length) { await refill(s); check(s); continue; }
      const part = s.queue.splice(0, Math.max(50, Math.min(200, want - s.ready.length + 10))), rows = new Map((await read(s, 'n', part)).map((r) => [r.n, r]));
      check(s);
      for (const n of part) { const r = rows.get(n); if (r && !s.sent.has(r.id) && matches(r.folded, s.groups, s.context)) s.ready.push(r); }
    }
  }

  // --- the provider -----------------------------------------------------------------------------------------
  /** A hit from the provider counts unless what we have here says otherwise. Text we do not have is the provider's word. */
  const accepts = (s, r) => inPlace(s, r.m) && (r.known || !s.text ? matches(r.folded, s.groups, s.context) : s.groups.every((g) => g.some((t) => needsText(t) || matches(r.folded, [[t]], s.context))));
  async function ask(s) {
    if (host.online && !host.online()) { s.failed = s.accounts.map((a) => ({ account: a.id, message: 'You are offline, so only mail on this device was searched.' })); return; }
    s.failed = []; s.remoteMore = false;
    const limit = s.limit;
    s.limit = Math.min(limit * 3, 2000);
    await Promise.all(s.accounts.map(async (a) => {
      try {
        const r = await ctx.parts.sync.find(a, { query: s.raws, folder: s.folder || undefined, limit, signal: s.abort.signal });
        if (s !== current) return;
        if (r?.more && limit < 2000) s.remoteMore = true;
        const fresh = [];
        for (const part of chunks([...new Set(r?.ids || [])].filter((id) => !s.sent.has(id) && !s.extra.has(id)), 200)) fresh.push(...(await read(s, 'id', part)).filter((x) => accepts(s, x)));
        if (s !== current || !fresh.length) return;
        fresh.forEach((x) => s.extra.set(x.id, x));
        tell(s, fresh, false);
      } catch (e) {
        if (s !== current || e?.code === 'cancelled') return;
        if (!(e instanceof MailError)) ctx.log('error', `search: ${e?.stack || e}`);
        s.failed.push({ account: a.id, message: e instanceof MailError ? e.message : 'This mailbox could not be searched.' });
      }
    }));
  }
  /** Event `search`: more hits for the search that is open. The same hits also come with the next page. */
  const tell = (s, rows, done) => {
    rows.sort((a, b) => b.date - a.date);
    ctx.emit('search', { query: s.query, account: s.account, folder: s.folder, ids: rows.map((r) => r.id), messages: rows.map((r) => r.m), more: s.remoteMore, done, failed: s.failed });
  };
  function askLater(s) {
    s.abort = new AbortController();
    s.remote = (async () => {
      await new Promise((go) => { s.wake = go; s.timer = setTimeout(go, TYPING); });
      if (s !== current) return;
      await ask(s);
      if (s === current) tell(s, [], true);
    })().finally(() => { s.remote = null; });
    s.remote.catch(() => {});
  }
  function drop() {
    const s = current;
    current = null;
    if (!s) return;
    clearTimeout(s.timer); s.wake?.(); s.abort?.abort();
  }

  /** One page. `wait` also waits for the provider when this device has nothing more. */
  async function page(s, size, wait) {
    check(s);
    await device(s, size + 1);
    while (wait && s.ready.length + s.extra.size < size + 1 && (s.remote || s.remoteMore)) {
      if (s.remote) { s.wake?.(); await s.remote; } else await ask(s);
      check(s);
    }
    const all = [...s.ready, ...[...s.extra.values()].filter((x) => !s.ready.some((r) => r.id === x.id))].sort((a, b) => b.date - a.date || a.n - b.n), rows = all.slice(0, size);
    for (const r of rows) { s.sent.add(r.id); s.extra.delete(r.id); }
    s.ready = s.ready.filter((r) => !s.sent.has(r.id));
    return { ids: rows.map((r) => r.id), messages: rows.map((r) => r.m), more: all.length > rows.length || !s.dry || s.queue.length > 0 || !!s.remote || s.remoteMore, ...(s.failed.length && { failed: s.failed }) };
  }

  /**
   * search { query, account, folder, limit, after }
   *   -> { ids, messages, more, searching, failed }, newest first. `messages` are the entries for these ids: the interface holds only part of the mail.
   * The device answers at once. The provider's hits follow with the event `search` and with the next page ({ after: last id }).
   * An empty query, or { stop: true }, ends the search. An answer to a search that was replaced is an error with code `cancelled`.
   */
  async function search({ query = '', account = null, folder = null, after = null, limit = PAGE, stop = false } = {}) {
    const text = String(query ?? '').trim().slice(0, 1000), owner = account && account !== 'all' ? String(account) : null, place = folder && folder !== 'all' ? String(folder) : null;
    if (stop || !text) { drop(); return { ids: [], messages: [], more: false }; }
    const key = JSON.stringify([text, owner, place]), size = Math.min(MOST, Math.max(1, Math.trunc(limit) || PAGE));
    if (after && current && current.key !== key) throw cancelled(); // the next page of a search that is over
    let s = current;
    if (!after || !s) {
      drop();
      s = current = { key, tail: Promise.resolve() }; // holds the place while the search is being prepared
      const mine = s;
      s.tail = open(s, { query: text, account: owner, folder: place, after });
      try { await s.tail; } catch (e) { if (current === mine) current = null; throw e; }
      check(s);
      if (s.groups.length) askLater(s); // a query without any condition yet is not worth a question
    }
    const run = () => page(s, size, !!after), job = s.tail.then(run, run);
    s.tail = job.catch(() => {});
    const out = await job;
    check(s);
    return { ...out, searching: !!s.remote };
  }

  return {
    methods: { search },
    /** Mail written here is saved as HTML only; the index should know its text as well. */
    async onCommit(changes) {
      const ids = changes.filter(({ op, after }) => op.c === 'messages' && after && (op.kind === 'add' || ['html', 'subject', 'from', 'to', 'cc', 'bcc', 'attachments', 'preview'].some((k) => k in op.patch))).map((x) => x.after.id);
      for (const part of chunks([...new Set(ids)], 200)) {
        const rows = await db.all(`SELECT m.n, b.html FROM messages m JOIN bodies b ON b.message = m.id WHERE b.text IS NULL AND b.html IS NOT NULL AND m.deleted = 0 AND m.id IN (${marks(part.length)})`, part);
        if (rows.length) await db.run(...rows.map((r) => ['UPDATE words SET text = ? WHERE rowid = ?', [htmlText(r.html), r.n]]));
      }
    },
    async start() { if (!stopped) timer ??= setTimeout(() => { timer = null; lexicon.ready().catch((e) => ctx.log('warn', `search words: ${e.message}`)); }, 5000); },
    async stop() { stopped = true; clearTimeout(timer); timer = null; drop(); lexicon.stop(); },
  };
}

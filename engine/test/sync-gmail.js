// A small mail server that behaves like Gmail: one message in All Mail, and labels that look like folders.
// Moving, copying, deleting, uploading and searching follow Google's description of IMAP extensions and Gmail's settings
// as they are by default ("Auto-Expunge on", "Archive the message" when it leaves its last folder).
import net from 'node:net';

const CAPS = 'IMAP4rev1 UNSELECT IDLE NAMESPACE QUOTA ID XLIST CHILDREN X-GM-EXT-1 UIDPLUS ENABLE MOVE CONDSTORE ESEARCH UTF8=ACCEPT LIST-EXTENDED LIST-STATUS APPENDLIMIT=35651584 SPECIAL-USE';
const SYSTEM = { '\\Sent': 'Gesendet', '\\Drafts': bytes('Entwürfe'), '\\Starred': 'Markiert', '\\Important': 'Wichtig' }, USE = { '\\Starred': '\\Flagged' };
/** Text as it goes over the line: Gmail speaks UTF-8 once it is asked to. */
function bytes(s) { return Buffer.from(s, 'utf8').toString('latin1'); }
const quote = (s) => (s == null ? 'NIL' : `"${String(s).replace(/[\\"]/g, '\\$&')}"`);
const label = (s) => (s.startsWith('\\') ? `"\\${s}"` : quote(s));

/** Words of a command line: atoms, strings and nested lists. */
function parse(text) {
  let i = 0;
  const list = (end) => {
    const out = [];
    while (i < text.length && text[i] !== end) {
      if (text[i] === ' ') { i++; continue; }
      if (text[i] === '(') { i++; out.push(list(')')); i++; continue; }
      if (text[i] === '"') { let s = ''; i++; while (text[i] !== '"') { if (text[i] === '\\') i++; s += text[i++]; } i++; out.push(s); continue; }
      if (text[i] === '\u0001') { const e = text.indexOf('\u0002', i); out.push(text.slice(i + 1, e)); i = e + 1; continue; }
      let s = '', depth = 0;
      while (i < text.length && (depth || (text[i] !== ' ' && text[i] !== end && text[i] !== '('))) { if (text[i] === '[') depth++; if (text[i] === ']') depth--; s += text[i++]; }
      out.push(s);
    }
    return out;
  };
  return list('');
}
const inSet = (set, uid, last) => set.split(',').some((r) => { let [a, b = a] = r.split(':').map((x) => (x === '*' ? last : Number(x))); if (a > b) [a, b] = [b, a]; return uid >= a && uid <= b; });

export async function fakeGmail({ user = 'me@gmail.test', pass = 'app-password-1' } = {}) {
  const g = { messages: [], labels: [], boxes: new Map(), sessions: new Set(), log: [], modseq: 1, nextId: 1799000000000000001n, uploads: 0, rules: [], hidden: new Set() };
  const box = (path, has, flags) => g.boxes.set(path, { path, has, flags, uidvalidity: g.boxes.size + 1, uidnext: 1, list: [] });
  const all = (m) => m.at === 'all';
  box('INBOX', (m) => all(m) && m.labels.has('\\Inbox'), '\\HasNoChildren');
  box('[Gmail]', null, '\\HasChildren \\Noselect');
  g.all = '[Gmail]/Alle Nachrichten'; g.trash = '[Gmail]/Papierkorb'; g.spam = '[Gmail]/Spam';
  box(g.all, all, '\\All \\HasNoChildren');
  for (const [l, name] of Object.entries(SYSTEM)) box(`[Gmail]/${name}`, (m) => all(m) && m.labels.has(l), `\\HasNoChildren ${USE[l] || l}`);
  box(g.spam, (m) => m.at === 'spam', '\\HasNoChildren \\Junk'); box(g.trash, (m) => m.at === 'trash', '\\HasNoChildren \\Trash');
  const own = (path) => (path === 'INBOX' ? '\\Inbox' : Object.entries(SYSTEM).find(([, n]) => path === `[Gmail]/${n}`)?.[0] || (g.labels.includes(path) ? path : null));
  /** Every folder shows what belongs to it now. */
  g.settle = () => {
    for (const b of g.boxes.values()) if (b.has) {
      b.list = b.list.filter((x) => g.messages.includes(x.m) && b.has(x.m));
      for (const m of g.messages) if (b.has(m) && !b.list.some((x) => x.m === m)) b.list.push({ uid: b.uidnext++, m });
    }
    g.sessions.forEach((s) => s.idle && s.news());
  };
  const touch = (m) => { m.modseq = ++g.modseq; };
  g.label = (given) => {
    const path = /[\u0100-\uffff]|[\u0080-\u00ff](?![\u0080-\u00bf])/.test(given) ? bytes(given) : given; if (!g.labels.includes(path)) { g.labels.push(path); box(path, (m) => all(m) && m.labels.has(path), '\\HasNoChildren'); } g.settle(); };
  g.add = (raw, { labels = ['\\Inbox'], date = Date.now(), flags = [], thread, at = 'all' } = {}) => {
    const id = String(g.nextId++), m = { id, thread: thread || id, raw, date, flags: new Set(flags), labels: new Set(labels), at };
    labels.filter((l) => !l.startsWith('\\')).forEach(g.label);
    touch(m); g.messages.push(m); g.settle();
    return m;
  };
  g.subject = (m) => /^Subject: (.*)$/m.exec(m.raw)[1].trim();
  g.find = (subject) => g.messages.filter((m) => g.subject(m) === subject);
  g.change = (m, fn) => { fn(m); touch(m); g.settle(); };
  /** The person renames (or, without `to`, deletes) a label at Gmail. The messages themselves are not marked as changed. */
  g.relabel = (from, to) => { for (const m of g.messages) if (m.labels.delete(from) && to) m.labels.add(to); g.labels = g.labels.filter((l) => l !== from); g.boxes.delete(from); if (to) g.label(to); g.settle(); };
  g.place = (m, path, from) => { // what moving or copying into `path` means
    if (path === g.trash) { m.at = 'trash'; m.labels.delete('\\Inbox'); } else if (path === g.spam) { m.at = 'spam'; m.labels.delete('\\Inbox'); } else { m.at = 'all'; const l = own(path); if (l) m.labels.add(l); if (from && own(from) && own(from) !== l) m.labels.delete(own(from)); }
    touch(m);
  };

  const head = (m, name) => (m.raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ').match(new RegExp(`^${name}: *(.*)$`, 'im')) || [])[1];
  const people = (v) => (v ? `(${v.split(',').map((p) => { const x = /^\s*(?:"?([^"<]*?)"?\s*)?<?([^<>@\s]+)@([^<>\s]+)>?\s*$/.exec(p); return x ? `(${quote(x[1] || null)} NIL ${quote(x[2])} ${quote(x[3])})` : ''; }).join('')})` : 'NIL');
  const envelope = (m) => { const f = people(head(m, 'From')); return `(${[quote(head(m, 'Date')), quote(head(m, 'Subject')), f, f, f, people(head(m, 'To')), people(head(m, 'Cc')), 'NIL', quote(head(m, 'In-Reply-To')), quote(head(m, 'Message-ID'))].join(' ')})`; };
  const text = (m) => m.raw.slice(m.raw.indexOf('\r\n\r\n') + 4);
  const date = (d) => { const x = new Date(d), p = (n) => String(n).padStart(2, '0'); return `"${p(x.getUTCDate())}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.getUTCMonth()]}-${x.getUTCFullYear()} ${p(x.getUTCHours())}:${p(x.getUTCMinutes())}:${p(x.getUTCSeconds())} +0000"`; };
  const literal = (s) => `{${Buffer.byteLength(s, 'latin1')}}\r\n${s}`;

  /** Gmail's own search words, as far as the app uses them. */
  const words = (m, q) => (q.match(/-?(?:[a-z]+:)?"[^"]*"|\S+/g) || []).every((w) => {
    const no = w[0] === '-', x = no ? w.slice(1) : w;
    const yes = x === 'in:inbox' ? m.labels.has('\\Inbox') : x === 'in:sent' ? m.labels.has('\\Sent') : x === 'in:drafts' ? m.labels.has('\\Drafts') : x.startsWith('label:') ? m.labels.has(x.slice(6).replace(/"/g, '')) : x === 'has:nouserlabels' ? ![...m.labels].some((l) => !l.startsWith('\\')) : m.raw.toLowerCase().includes(x.replace(/"/g, '').toLowerCase());
    return no ? !yes : yes;
  });
  function matches(args, x, last) {
    let i = 0;
    const one = () => {
      const a = args[i++], k = String(a).toUpperCase(), { m, uid } = x;
      if (Array.isArray(a)) return matches(a, x, last);
      if (k === 'NOT') return !one();
      if (k === 'OR') { const p = one(), q = one(); return p || q; }
      if (k === 'UID') return inSet(args[i++], uid, last);
      if (k === 'ALL' || k === 'UNDELETED') return true;
      if (k === 'DELETED') return false;
      if (k === 'SEEN' || k === 'UNSEEN') return m.flags.has('\\Seen') === (k === 'SEEN');
      if (k === 'FLAGGED') return m.labels.has('\\Starred');
      if (k === 'SINCE' || k === 'YOUNGER') { const v = args[i++]; return m.date >= (k === 'SINCE' ? +new Date(`${v} UTC`) : Date.now() - v * 1000); }
      if (k === 'BEFORE') return m.date < +new Date(`${args[i++]} UTC`);
      if (k === 'SUBJECT' || k === 'FROM' || k === 'TO' || k === 'CC' || k === 'BCC') return (head(m, k) || '').toLowerCase().includes(args[i++].toLowerCase());
      if (k === 'HEADER') { const n = args[i++], v = args[i++]; return (head(m, n) || '').includes(v); }
      if (k === 'X-GM-RAW') return words(m, args[i++]);
      if (k === 'X-GM-MSGID') return m.id === args[i++];
      if (k === 'X-GM-LABELS') { const v = args[i++]; return m.labels.has(Array.isArray(v) ? v[0] : v); }
      if (/^[\d:*,]+$/.test(k)) return true;
      throw new Error(`The fake Gmail does not know SEARCH ${k}`);
    };
    while (i < args.length) if (!one()) return false;
    return true;
  }

  const server = net.createServer((socket) => {
    const s = { box: null, list: [], idle: null };
    let buffer = '', signedIn = false, waiting = null;
    g.sessions.add(s);
    const say = (x) => { if (!socket.destroyed) socket.write(Buffer.from(`${x}\r\n`, 'latin1')); };
    s.cut = () => socket.destroy();
    s.news = () => {
      if (!s.box) return;
      for (let i = 0; i < s.list.length;) if (!s.box.list.includes(s.list[i])) { s.list.splice(i, 1); say(`* ${i + 1} EXPUNGE`); } else i++;
      if (s.box.list.length !== s.list.length) { s.list = [...s.box.list]; say(`* ${s.list.length} EXISTS`); }
    };
    const status = (b, items) => `* STATUS ${quote(b.path)} (${items.map((k) => { const n = k.toUpperCase(); return `${n} ${{ MESSAGES: b.list.length, UIDNEXT: b.uidnext, UIDVALIDITY: b.uidvalidity, UNSEEN: b.list.filter((x) => !x.m.flags.has('\\Seen')).length, HIGHESTMODSEQ: g.modseq }[n] ?? 0}`; }).join(' ')})`;
    const pick = (set) => { const last = s.list.at(-1)?.uid || 0; return s.list.filter((x) => inSet(set, x.uid, last)); };
    const shown = (m) => [...m.labels].filter((l) => l !== own(s.box.path)); // a label's own folder leaves that label out
    const flags = (m) => `(${[...m.flags, ...(m.labels.has('\\Starred') ? ['\\Flagged'] : []), ...(m.labels.has('\\Drafts') ? ['\\Draft'] : [])].join(' ')})`;
    const item = (x, want) => {
      const { m } = x, out = [], names = want.map((k) => String(k).toUpperCase());
      for (let i = 0; i < names.length; i++) {
        const k = names[i], part = /^BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/.exec(k);
        if (k === 'UID') out.push(`UID ${x.uid}`); else if (k === 'FLAGS') out.push(`FLAGS ${flags(m)}`); else if (k === 'ENVELOPE') out.push(`ENVELOPE ${envelope(m)}`);
        else if (k === 'INTERNALDATE') out.push(`INTERNALDATE ${date(m.date)}`); else if (k === 'RFC822.SIZE') out.push(`RFC822.SIZE ${m.raw.length}`); else if (k === 'MODSEQ') out.push(`MODSEQ (${m.modseq})`);
        else if (k === 'X-GM-MSGID') out.push(`X-GM-MSGID ${m.id}`); else if (k === 'X-GM-THRID') out.push(`X-GM-THRID ${m.thread}`); else if (k === 'X-GM-LABELS') out.push(`X-GM-LABELS (${shown(m).map(label).join(' ')})`);
        else if (k === 'BODYSTRUCTURE') out.push(`BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" ${text(m).length} 1 NIL NIL NIL)`);
        else if (part) { let v = part[1] === '' ? m.raw : part[1].startsWith('HEADER') ? `${m.raw.split('\r\n\r\n')[0]}\r\n\r\n` : text(m); if (part[2]) v = v.slice(+part[2], +part[2] + +part[3]); out.push(`BODY[${part[1]}]${part[2] ? `<${part[2]}>` : ''} ${literal(v)}`); } else throw new Error(`The fake Gmail does not know FETCH ${k}`);
      }
      return `* ${s.list.indexOf(x) + 1} FETCH (${out.join(' ')})`;
    };
    const uidMap = (moved, to) => (moved.length ? `COPYUID ${to.uidvalidity} ${moved.map(([a]) => a).join(',')} ${moved.map(([, b]) => b).join(',')}` : '');

    async function command(tag, name, args, line) {
      const ok = (code) => say(`${tag} OK ${code ? `[${code}] ` : ''}Success`), no = (code, why = 'refused') => say(`${tag} NO [${code}] ${why}`);
      const other = g.boxes.get(args[0]);
      if (name === 'CAPABILITY') { say(`* CAPABILITY ${CAPS}`); return ok(); }
      if (name === 'ID') { say('* ID ("name" "GImap" "vendor" "Google, Inc.")'); return ok(); }
      if (name === 'LOGIN' || name === 'AUTHENTICATE') {
        let given = args;
        if (name === 'AUTHENTICATE') { const code = args[1] || await new Promise((r) => { waiting = r; say('+ '); }); given = Buffer.from(code, 'base64').toString().split('\0').slice(1); }
        signedIn = given[0] === user && given[1] === pass;
        return signedIn ? (say(`* CAPABILITY ${CAPS}`), ok()) : no('AUTHENTICATIONFAILED', 'Invalid credentials');
      }
      if (name === 'LOGOUT') { say('* BYE'); ok(); return socket.end(); }
      if (!signedIn) return say(`${tag} BAD not now`);
      if (name === 'NAMESPACE') { say('* NAMESPACE (("" "/")) NIL NIL'); return ok(); }
      if (name === 'ENABLE') { say('* ENABLED CONDSTORE UTF8=ACCEPT'); return ok(); }
      if (name === 'LIST' || name === 'LSUB') {
        const ret = /STATUS \(([^)]*)\)/.exec(line)?.[1].split(' '), want = args.filter((a) => typeof a === 'string')[1];
        if (want === '') { say('* LIST (\\Noselect) "/" "/"'); return ok(); }
        for (const b of g.boxes.values()) if (!g.hidden.has(b.path) && (want === '*' || want === b.path)) { say(`* ${name} (${b.flags}) "/" ${quote(b.path)}`); if (ret && b.has) say(status(b, ret)); }
        return ok();
      }
      if (name === 'STATUS') { if (!other?.has) return no('NONEXISTENT'); say(status(other, args[1])); return ok(); }
      if (name === 'SELECT' || name === 'EXAMINE') {
        s.box = null; s.list = [];
        if (!other?.has) return no('NONEXISTENT');
        s.box = other; s.list = [...other.list]; s.readOnly = name === 'EXAMINE';
        say('* FLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen)'); say('* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen \\*)] ok'); say(`* OK [UIDVALIDITY ${other.uidvalidity}] ok`); say(`* ${s.list.length} EXISTS`); say('* 0 RECENT'); say(`* OK [UIDNEXT ${other.uidnext}] ok`); say(`* OK [HIGHESTMODSEQ ${g.modseq}] ok`);
        return ok(s.readOnly ? 'READ-ONLY' : 'READ-WRITE');
      }
      if (name === 'NOOP') { s.news(); return ok(); }
      if (name === 'IDLE') { say('+ idling'); s.idle = () => { s.idle = null; ok(); }; s.news(); return; }
      if (['CREATE', 'DELETE', 'RENAME', 'SUBSCRIBE', 'UNSUBSCRIBE'].includes(name)) {
        if (name === 'CREATE') { if (other) return no('ALREADYEXISTS'); g.label(args[0]); } else if (name === 'DELETE') { if (!g.labels.includes(args[0])) return no('CANNOT'); g.messages.forEach((m) => { if (m.labels.delete(args[0])) touch(m); }); g.labels = g.labels.filter((l) => l !== args[0]); g.boxes.delete(args[0]); }
        else if (name === 'RENAME') { if (!g.labels.includes(args[0])) return no('CANNOT'); const [a, b] = args, o = g.boxes.get(a); g.labels = g.labels.map((l) => (l === a ? b : l)); g.boxes.delete(a); g.messages.forEach((m) => { if (m.labels.delete(a)) { m.labels.add(b); touch(m); } }); g.boxes.set(b, { ...o, path: b, has: (m) => all(m) && m.labels.has(b) }); }
        g.settle(); return ok();
      }
      if (name === 'APPEND') {
        if (!other?.has) return no('TRYCREATE');
        const raw = args.at(-1), given = args.find(Array.isArray) || [], when = args.slice(1, -1).find((a) => typeof a === 'string' && /^\s?\d+-\w+-\d+ /.test(a)), id = /^Message-ID: *(.*)$/im.exec(raw)?.[1];
        g.uploads++;
        let m = g.messages.find((x) => x.raw === raw && head(x, 'Message-ID') === id); // Gmail knows a message it already has
        if (!m) { m = { id: String(g.nextId++), raw, date: when ? +new Date(when.replace(/-/g, ' ')) : Date.now(), flags: new Set(given.filter((f) => ['\\Seen', '\\Answered'].includes(f))), labels: new Set(given.includes('\\Flagged') ? ['\\Starred'] : []), at: 'all' }; m.thread = m.id; g.messages.push(m); }
        g.place(m, args[0]); g.settle(); s.news();
        return ok(`APPENDUID ${other.uidvalidity} ${other.list.find((x) => x.m === m).uid}`);
      }
      if (!s.box) return say(`${tag} BAD nothing selected`);
      if (name === 'CLOSE' || name === 'UNSELECT') { s.box = null; return ok(); }
      if (name === 'EXPUNGE' || name === 'UID EXPUNGE') return ok(); // everything marked as deleted is gone already
      if (name === 'UID SEARCH') {
        const q = args[0] === 'RETURN' ? args.slice(2) : args, last = s.list.at(-1)?.uid || 0, hits = s.list.filter((x) => matches(q, x, last)).map((x) => x.uid);
        say(args[0] === 'RETURN' ? `* ESEARCH (TAG "${tag}") UID${hits.length ? ` ALL ${hits.join(',')}` : ''}` : `* SEARCH ${hits.join(' ')}`); s.news(); return ok();
      }
      if (name === 'UID FETCH') { const since = /CHANGEDSINCE (\d+)/.exec(line)?.[1]; for (const x of pick(args[0])) if (!since || x.m.modseq > Number(since)) say(item(x, [].concat(args[1]))); s.news(); return ok(); }
      if (name === 'UID STORE') {
        if (s.readOnly) return no('READ-ONLY');
        const plus = args[1][0] === '+', what = args[1].toUpperCase(), values = [].concat(args[2]);
        for (const x of pick(args[0])) for (const v of values) {
          const set = /LABELS/.test(what) || v === '\\Flagged' ? x.m.labels : x.m.flags, val = v === '\\Flagged' ? '\\Starred' : v;
          if (/LABELS/.test(what) && !v.startsWith('\\') && !g.labels.includes(v)) g.label(v);
          if (v === '\\Deleted') { if (!plus) continue; if (x.m.at !== 'all') g.messages.splice(g.messages.indexOf(x.m), 1); else if (own(s.box.path)) x.m.labels.delete(own(s.box.path)); } else if (plus) set.add(val); else set.delete(val);
          touch(x.m);
        }
        if (!/SILENT/.test(what)) for (const x of pick(args[0])) say(item(x, ['UID', /LABELS/.test(what) ? 'X-GM-LABELS' : 'FLAGS']));
        g.settle(); s.news(); return ok();
      }
      if (name === 'UID MOVE' || name === 'UID COPY') {
        const to = g.boxes.get(args[1]);
        if (!to?.has) return no('TRYCREATE');
        const list = pick(args[0]), from = s.box.path;
        list.forEach((x) => g.place(x.m, to.path, name === 'UID MOVE' ? from : null)); g.settle();
        const map = uidMap(list.map((x) => [x.uid, to.list.find((y) => y.m === x.m)?.uid]).filter(([, b]) => b), to);
        if (name === 'UID MOVE') { if (map) say(`* OK [${map}] moved`); s.news(); return ok(); }
        s.news(); return ok(map);
      }
      say(`${tag} BAD unknown command`);
      throw new Error(`The fake Gmail does not know ${name}`);
    }
    let queue = Promise.resolve(), pending = '';
    socket.on('data', (d) => {
      buffer += d.toString('latin1');
      for (;;) {
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end), lit = /\{(\d+)\+?\}$/.exec(line);
        if (lit) {
          if (!pending.endsWith(line) && !s.asked) { s.asked = true; say('+ go on'); }
          if (buffer.length < end + 2 + Number(lit[1])) return;
          s.asked = false;
          pending += `${line.slice(0, lit.index)}\u0001${buffer.slice(end + 2, end + 2 + Number(lit[1]))}\u0002`; buffer = buffer.slice(end + 2 + Number(lit[1])); continue;
        }
        buffer = buffer.slice(end + 2);
        const full = pending + line; pending = '';
        if (waiting) { const go = waiting; waiting = null; go(line); continue; }
        if (line === 'DONE') { s.idle?.(); continue; }
        const [, tag, rest] = /^(\S+) (.*)$/s.exec(full) || [], uid = /^UID /i.test(rest || ''), at = rest?.split(' ') || [], name = (uid ? `UID ${at[1]}` : at[0] || '').toUpperCase(), args = parse((rest || '').slice(name.length + 1));
        g.log.push((rest || '').replace(/\u0001[\s\S]*\u0002/, '{…}').slice(0, 300));
        const rule = g.rules.find((r) => r.times > 0 && r.on.test(rest || ''));
        if (rule) { rule.times--; rule.hit = true; if (rule.do === 'cut-before') { socket.destroy(); return; } if (rule.do !== 'cut-after') { say(`${tag} ${rule.do}`); continue; } }
        queue = queue.then(() => { if (rule) socket.write = () => true; return command(tag, name, args, rest || ''); }).then(() => { if (rule) socket.destroy(); }).catch((e) => { g.problem = e; say(`${tag} BAD ${e.message}`); });
      }
    });
    socket.on('error', () => {}); socket.on('close', () => g.sessions.delete(s));
    say(`* OK Gimap ready`);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  Object.assign(g, { port: server.address().port, user, pass, cut: () => [...g.sessions].forEach((s) => s.cut()), close: () => { g.cut(); server.close(); }, rule: (on, act, times = 1) => { const r = { on, do: act, times }; g.rules.push(r); return r; } });
  return g;
}

// Search: Gmail and Outlook style operators over plain message objects. No DOM, so it can be unit tested.
// from: to: cc: subject: in: label: (or category:) account: has:attachment|link|invite filename:
// is:unread|read|flagged|starred|pinned|important|snoozed  before: after: on: (YYYY-MM-DD, today, yesterday)
// older_than:7d newer_than:2w  larger:5mb smaller:500k (the whole message with its files)  "exact phrase"  -exclude  a OR b
const DAY = 864e5;
export const plain = (html = '') => String(html)
  .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

const textCache = new WeakMap();
/** The words of a message, or its first lines while the rest has not arrived. */
export const bodyOf = (m) => { let t = textCache.get(m); if (t === undefined) textCache.set(m, t = m.html == null ? m.preview || '' : plain(m.html)); return t; };

const KEYS = 'from|to|cc|subject|in|folder|label|category|account|filename|has|is|before|after|since|on|older_than|newer_than|larger|smaller';
const BARE = new RegExp(`^(?:${KEYS}):$`, 'i');

export function parseQuery(q) {
  const tokens = [];
  // A known operator may have a space before its value ("from: priya"); one still without a value is ignored.
  const re = new RegExp(`(-?)(?:(${KEYS}):\\s*(?!(?:${KEYS}):)|([a-z_]+):)?(?:"([^"]*)"?|(\\S+))`, 'gi');
  for (const [, neg, known, other, quoted, word] of String(q).matchAll(re)) {
    const key = known || other, value = quoted ?? word ?? '';
    if (!key && BARE.test(value) && quoted === undefined) continue;
    if (!key && !neg && word === 'OR') { tokens.push({ or: true }); continue; }
    if (!value) continue;
    tokens.push({ neg: !!neg, key: key?.toLowerCase() || null, value: value.toLowerCase(), phrase: quoted !== undefined });
  }
  // OR joins its two neighbours; everything else must match.
  const groups = [];
  let join = false;
  for (const t of tokens) {
    if (t.or) { join = groups.length > 0; continue; }
    if (join) groups.at(-1).push(t); else groups.push([t]);
    join = false;
  }
  return groups;
}

const people = (list = []) => list.map((p) => `${p.name || ''} ${p.email || ''}`).join(' ').toLowerCase();
const parseDay = (v, now) => {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  if (v === 'today') return d.getTime();
  if (v === 'yesterday') { d.setDate(d.getDate() - 1); return d.getTime(); }
  const m = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/.exec(v);
  return m ? new Date(+m[1], +m[2] - 1, +(m[3] || 1)).getTime() : NaN;
};
const span = (v) => { const m = /^(\d+)([dwmy])$/.exec(v); return m ? m[1] * { d: 1, w: 7, m: 30, y: 365 }[m[2]] * DAY : NaN; };
/** "5mb", "1.5 m", "500k" or plain bytes as a number, with the same units as the sizes on the screen. NaN for anything else. */
export const bytesIn = (v) => { const m = /^(\d+(?:[.,]\d+)?)\s*([kmg]?)b?$/i.exec(v); return m ? +m[1].replace(',', '.') * 1024 ** ' kmg'.indexOf(m[2].toLowerCase() || ' ') : NaN; };
/** Size in bytes. Mail from a server says how large it is; for mail written here its text and files count. */
export const sizeOf = (m) => m.size ?? (m.html?.length || 0) + (m.attachments || []).reduce((n, a) => n + (a.size || 0), 0);
const nextDay = (t) => { const d = new Date(t); d.setDate(d.getDate() + 1); return d.getTime(); };

function test(m, t, ctx) {
  const v = t.value, now = ctx.now ?? Date.now();
  switch (t.key) {
    case 'from': return people([m.from]).includes(v);
    case 'to': return people([...(m.to || []), ...(m.cc || []), ...(m.bcc || [])]).includes(v);
    case 'cc': return people(m.cc).includes(v);
    case 'subject': return (m.subject || '').toLowerCase().includes(v);
    case 'in': case 'folder':
      if (v === 'snoozed') return (m.snoozedUntil || 0) > now;
      if (v === 'flagged') return !!m.flagged;
      return v === 'anywhere' || (ctx.folderName?.(m) || m.folder).toLowerCase().includes(v) || m.folder === v;
    case 'label': case 'category': return (m.categories || []).some((c) => (ctx.categoryName?.(c) || c).toLowerCase().includes(v));
    case 'account': return (ctx.accountName?.(m) || m.account).toLowerCase().includes(v);
    case 'filename': return (m.attachments || []).some((a) => a.name.toLowerCase().includes(v));
    case 'has':
      if (v.startsWith('attach')) return !!m.attachments?.length;
      if (v === 'link') return /<a\s/i.test(m.html || '');
      if (v === 'invite') return !!m.invite;
      return false;
    case 'is':
      return { unread: m.unread, read: !m.unread, flagged: m.flagged, starred: m.flagged, pinned: m.pinned, important: m.importance === 'high', snoozed: (m.snoozedUntil || 0) > now }[v] ?? false;
    case 'before': { const d = parseDay(v, now); return !(m.date >= d); }
    case 'after': case 'since': { const d = parseDay(v, now); return !(m.date < d); }
    case 'on': { const d = parseDay(v, now); return m.date >= d && m.date < nextDay(d); }
    case 'older_than': return m.date < now - span(v);
    case 'newer_than': return m.date >= now - span(v);
    case 'larger': return sizeOf(m) > bytesIn(v);
    case 'smaller': return sizeOf(m) < bytesIn(v);
    case null: return `${m.subject} ${people([m.from, ...(m.to || [])])} ${bodyOf(m)} ${(m.attachments || []).map((a) => a.name).join(' ')}`.toLowerCase().includes(v);
    default: return `${m.subject} ${bodyOf(m)}`.toLowerCase().includes(`${t.key}:${v}`); // e.g. a pasted "re:something"
  }
}

/** ctx may give folderName(m), categoryName(id), accountName(m) and now. */
export function matches(m, query, ctx = {}) {
  const groups = Array.isArray(query) ? query : parseQuery(query);
  return groups.every((g) => g.some((t) => !!test(m, t, ctx) !== t.neg));
}
/** Free words of a query, for highlighting. */
export const words = (query) => parseQuery(query).flat().filter((t) => !t.neg && (!t.key || t.key === 'subject' || t.key === 'from')).map((t) => t.value);

export const OPERATORS = [
  { op: 'from:', help: 'Sender', eg: 'from:priya' },
  { op: 'to:', help: 'Recipient', eg: 'to:finance' },
  { op: 'subject:', help: 'Words in the subject', eg: 'subject:invoice' },
  { op: 'has:attachment', help: 'With files' },
  { op: 'is:unread', help: 'Not read yet' },
  { op: 'is:flagged', help: 'Flagged' },
  { op: 'in:', help: 'One folder', eg: 'in:archive' },
  { op: 'label:', help: 'One category', eg: 'label:travel' },
  { op: 'filename:', help: 'Attachment name', eg: 'filename:pdf' },
  { op: 'after:', help: 'Since a date', eg: 'after:2026-01-15' },
  { op: 'before:', help: 'Until a date', eg: 'before:2026-02-01' },
  { op: 'newer_than:', help: 'Last days or weeks', eg: 'newer_than:7d' },
  { op: 'larger:', help: 'More than this size', eg: 'larger:5mb' },
  { op: 'smaller:', help: 'Less than this size', eg: 'smaller:500k' },
];

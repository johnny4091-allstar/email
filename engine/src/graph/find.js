// Search at Microsoft. The parsed query of js/search.js becomes a KQL text for $search. What KQL cannot say is left out:
// Graph then finds too much, never too little, and the search part looks at every hit again.
import { MailError } from '../util.js';
import { LOCAL } from '../store.js';
import { EXPAND, SELECT, query } from './entry.js';
import { folderUrl } from './folders.js';
import { known } from './places.js';

const DAY = 864e5, MOST = 1000; // Graph gives no more than that for one search
const day = (v, now) => {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  if (v === 'today') return +d;
  if (v === 'yesterday') return +d - DAY;
  const m = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/.exec(v);
  return m ? +new Date(+m[1], +m[2] - 1, +(m[3] || 1)) : NaN;
};
const span = (v) => { const m = /^(\d+)([dwmy])$/.exec(v); return m ? m[1] * { d: 1, w: 7, m: 30, y: 365 }[m[2]] * DAY : NaN; };
const date = (ms) => (Number.isFinite(ms) && Math.abs(ms) < 8e15 ? new Date(ms).toISOString().slice(0, 10) : null);

/** A value as KQL text: no sign of its own keeps a meaning. Several words stay together. */
function text(value) {
  const s = String(value ?? '').replace(/[\u0000-\u001f"\\()<>=:*{}[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return !s ? null : /^[\p{L}\p{N}@._+-]+$/u.test(s) && !/^(and|or|not|near|onear|words|xrank)$/i.test(s) && !s.startsWith('-') ? s : `"${s}"`;
}
function condition({ key, value, neg }, now) {
  const v = text(value), raw = String(value ?? ''), only = (d) => (neg || !d ? null : d); // whole days in the server's time zone, so one day more is asked for
  const say = {
    from: () => v && `from:${v}`, to: () => v && `recipients:${v}`, cc: () => v && `cc:${v}`, subject: () => v && `subject:${v}`, filename: () => v && `attachment:${v}`,
    has: () => (/^attach|^file/.test(raw) ? 'hasAttachments:true' : null),
    before: () => only(date(day(raw, now) + DAY)) && `received<${date(day(raw, now) + DAY)}`, older_than: () => only(date(now - span(raw) + DAY)) && `received<${date(now - span(raw) + DAY)}`,
    after: () => only(date(day(raw, now) - DAY)) && `received>=${date(day(raw, now) - DAY)}`, newer_than: () => only(date(now - span(raw) - DAY)) && `received>=${date(now - span(raw) - DAY)}`,
    on: () => only(date(day(raw, now))) && `(received>=${date(day(raw, now) - DAY)} AND received<=${date(day(raw, now) + DAY)})`,
  };
  say.since = say.after;
  const made = key ? (Object.hasOwn(say, key) ? say[key]() : null) : v;
  return made && (neg ? `NOT ${made}` : made);
}
/** The whole query, or '' when nothing of it can be asked. */
export function toKql(groups, now = Date.now()) {
  const all = [];
  for (const group of groups || []) { const list = group.map((t) => condition(t, now)); if (list.length && list.every(Boolean)) all.push(list.length > 1 ? `(${list.join(' OR ')})` : list[0]); }
  // A search of nothing but "not this" would give the whole mailbox.
  return all.every((x) => x.startsWith('NOT ')) ? '' : all.sort((a, b) => a.startsWith('NOT ') - b.startsWith('NOT ')).join(' AND ');
}
/** Conditions a filter knows and a search does not. Used when they are all there is. */
function toFilter(groups) {
  const one = { unread: 'isRead eq false', read: 'isRead eq true', flagged: "flag/flagStatus eq 'flagged'", starred: "flag/flagStatus eq 'flagged'" };
  return (groups || []).filter((g) => g.length === 1 && g[0].key === 'is' && !g[0].neg && one[g[0].value]).map((g) => one[g[0].value]).join(' and ');
}

export function createFind(ctx, { graph, folders, pull }) {
  /** Returns { ids, more }: messages of this account, those the device did not have are stored. */
  return async function find(account, { query: groups, folder, limit = 100, signal } = {}) {
    const nothing = { ids: [], more: false };
    if (folder === 'snoozed' || LOCAL.includes(folder)) return nothing;
    const asked = [...(groups || []), ...(folder === 'flagged' ? [[{ key: 'is', value: 'flagged' }]] : [])], kql = toKql(asked), filter = kql ? '' : toFilter(asked);
    const row = folder && folder !== 'flagged' ? await folders.byUi(account.id, folder) : null;
    if ((!kql && !filter) || (folder && folder !== 'flagged' && !row)) return nothing;
    const g = graph(account.id), at = row ? folderUrl(row) : '/me', ids = new Set();
    const address = (extra) => `${at}/messages?${query({ ...(kql ? { $search: `"${kql.replace(/"/g, '\\"')}"` } : { $filter: filter }), $select: SELECT, ...extra, $top: Math.min(Math.max(limit, 10), 100) })}`;
    let url = address({ $expand: EXPAND });
    for (let seen = 0, n = 0; url && ids.size < limit && seen < MOST && n < 40; n++) {
      if (signal?.aborted) throw new MailError('cancelled', 'The search was stopped.');
      const found = await pull.alone(account.id, async () => {
        let page;
        try { page = await g.get(url, { urgent: true }); } catch (e) { if (n || e.detail?.status !== 400) throw e; page = await g.get(address({}), { urgent: true }); }
        const list = (page?.value || []).filter((m) => m?.id), rows = new Map();
        for (const m of list) { const r = await folders.byPath(account.id, m.parentFolderId); if (r) { if (!rows.has(r)) rows.set(r, []); rows.get(r).push(m); } } // mail in hidden folders stays hidden
        for (const [r, part] of rows) await pull.absorb(account, r, part);
        const have = await known(ctx.db, account.id, list.map((m) => m.id));
        for (const m of list) { const r = have.get(m.id); if (r && !r.deleted && r.account === account.id) ids.add(r.id); }
        return { count: list.length, next: page?.['@odata.nextLink'] };
      });
      seen += found.count; url = found.next;
      if (!found.count) break;
    }
    return { ids: [...ids], more: !!url };
  };
}

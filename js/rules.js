// Rules for arriving mail: { id, name, on, match: 'all'|'any', stop, when: [{ field, op, value }], then: [{ do, value }] }
// No DOM and no store, so it can be unit tested.
import { plain } from './search.js';

export const FIELDS = [
  { id: 'from', label: 'Sender', ops: ['contains', 'is', 'excludes'] },
  { id: 'to', label: 'To or Cc', ops: ['contains', 'is', 'excludes'] },
  { id: 'subject', label: 'Subject', ops: ['contains', 'is', 'starts', 'excludes'] },
  { id: 'body', label: 'Message text', ops: ['contains', 'excludes'] },
  { id: 'attachment', label: 'Attachment', ops: ['present', 'absent'] },
  { id: 'account', label: 'Account', ops: ['is'] },
];
export const OPS = { contains: 'contains', is: 'is exactly', starts: 'starts with', excludes: 'does not contain', present: 'is present', absent: 'is absent' };
export const ACTIONS = [
  { id: 'move', label: 'Move to folder', value: 'folder' },
  { id: 'category', label: 'Add category', value: 'category' },
  { id: 'flag', label: 'Flag it' },
  { id: 'pin', label: 'Pin to top' },
  { id: 'read', label: 'Mark as read' },
  { id: 'archive', label: 'Archive' },
  { id: 'trash', label: 'Delete' },
  { id: 'other', label: 'Send to Other' },
];

const person = (p) => [p?.name, p?.email].filter(Boolean).map((x) => x.toLowerCase());
function values(m, field) {
  if (field === 'from') return person(m.from);
  if (field === 'to') return [...(m.to || []), ...(m.cc || [])].flatMap(person);
  if (field === 'subject') return [(m.subject || '').toLowerCase()];
  if (field === 'body') return [plain(m.html).toLowerCase()];
  if (field === 'account') return [m.account];
  return [];
}
export function testCondition(m, { field, op, value }) {
  if (field === 'attachment') return !!m.attachments?.length === (op === 'present');
  const want = String(value ?? '').trim().toLowerCase(), have = values(m, field);
  if (!want) return false; // an unfinished condition never matches
  if (op === 'is') return have.some((v) => v === want);
  if (op === 'starts') return have.some((v) => v.startsWith(want));
  if (op === 'excludes') return !have.some((v) => v.includes(want));
  return have.some((v) => v.includes(want));
}
export const ruleMatches = (m, r) => !!r.when?.length && (r.match === 'any' ? r.when.some((c) => testCondition(m, c)) : r.when.every((c) => testCondition(m, c)));

/** The changes the switched-on rules make to one message, or null. `folderAccount(id)` tells which account owns a custom folder. */
export function applyRules(m, rules, folderAccount = () => null) {
  let patch = null;
  const now = () => ({ ...m, ...patch });
  for (const r of rules) {
    if (!r.on || !ruleMatches(m, r)) continue;
    patch ??= {};
    for (const a of r.then || []) {
      if (a.do === 'move' && a.value) { patch.folder = a.value; const acc = folderAccount(a.value); if (acc) patch.account = acc; }
      if (a.do === 'category' && a.value && !(now().categories || []).includes(a.value)) patch.categories = [...(now().categories || []), a.value];
      if (a.do === 'flag') patch.flagged = true;
      if (a.do === 'pin') patch.pinned = true;
      if (a.do === 'read') patch.unread = false;
      if (a.do === 'archive' || a.do === 'trash') { patch.folder = a.do; delete patch.account; }
      if (a.do === 'other') patch.bucket = 'other';
    }
    if (r.stop) break;
  }
  return patch;
}

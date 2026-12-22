// Contact cards: vCard 3.0 (RFC 2426, what most address books store) and 4.0 (RFC 6350) to the interface's contact and back.
// What the interface has no place for (more addresses, web pages, custom fields) stays in the card.
import { parse, textOf, write, escape, unescape, splitValue, prop, block, first, every, param, paramList, withParams, put, text, copy } from './lines.js';
import { timeStamp } from './rules.js';
import { lower } from '../util.js';
import { cleanAddress } from './ical.js';

export const cardOf = (raw) => parse(textOf(raw)).blocks.find((b) => b.name === 'VCARD') || null;
export const writeCard = (card) => write(card);
const isV4 = (card) => /^4/.test(text(card, 'VERSION'));
const types = (p) => paramList(p, 'TYPE').flatMap((t) => t.split(',')).map((t) => t.trim().toLowerCase());

/** Apple keeps free labels beside the property: item1.EMAIL and item1.X-ABLabel:_$!<Work>!$_ */
function labelOf(card, p, kind) {
  const own = p.group && card.props.find((x) => x.group === p.group && x.name === 'X-ABLABEL');
  if (own) return unwrap(unescape(own.value));
  const t = types(p), cap = (s) => s[0].toUpperCase() + s.slice(1);
  if (kind === 'phone') { if (t.includes('fax')) return t.includes('home') ? 'Home fax' : t.includes('work') ? 'Work fax' : 'Fax'; if (t.includes('cell') || t.includes('iphone')) return 'Mobile'; if (t.includes('main')) return 'Main'; if (t.includes('pager')) return 'Pager'; }
  const known = ['work', 'home', 'other'].find((x) => t.includes(x));
  return known ? cap(known) : kind === 'phone' ? 'Phone' : 'Email';
}
const unwrap = (s) => { const m = /^_\$!<(.*)>!\$_$/.exec(s.trim()); return m ? m[1] : s.trim(); };
const TYPE = { mobile: 'CELL', work: 'WORK', home: 'HOME', main: 'MAIN', fax: 'FAX', 'home fax': 'HOME,FAX', 'work fax': 'WORK,FAX', pager: 'PAGER' };

/** Birthdays as MM-DD or YYYY-MM-DD. Apple marks an unknown year with 1604. */
export function birthdayOf(value, omit) {
  const v = String(value || '').trim(), m = /^(\d{4})-?(\d\d)-?(\d\d)(?:T.*)?$/.exec(v) || /^(--)(\d\d)-?(\d\d)(?:T.*)?$/.exec(v);
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return '';
  return m[1] === '--' || m[1] === '1604' || (omit && m[1] === omit) ? `${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
}
const best = (list) => list.find((p) => types(p).includes('pref') || param(p, 'PREF') === '1') || list[0];

export const uidOfCard = (card) => text(card, 'UID').trim().replace(/^urn:uuid:/i, '');
export const isGroup = (card) => lower(text(card, 'KIND') || text(card, 'X-ADDRESSBOOKSERVER-KIND')) === 'group';
export const membersOf = (card) => card.props.filter((p) => p.name === 'MEMBER' || p.name === 'X-ADDRESSBOOKSERVER-MEMBER').map((p) => p.value.trim().replace(/^urn:uuid:/i, ''));
export const groupName = (card) => text(card, 'FN').trim() || splitValue(first(card, 'N')?.value || '')[0].trim();

/** A short sign that changes with the picture. The picture itself is fetched when it is shown. */
export function photoSign(card) { const p = first(card, 'PHOTO'); if (!p?.value) return null; let h = 5381; for (let i = 0; i < p.value.length; i += Math.max(1, Math.floor(p.value.length / 4000))) h = (h * 33 + p.value.charCodeAt(i)) >>> 0; return `${p.value.length.toString(36)}${h.toString(36)}`; }
/** The picture of a card: { type, data (base64) } or { url } */
export function photoOf(card) {
  const p = first(card, 'PHOTO');
  if (!p?.value) return null;
  const v = p.value.trim(), inline = /^data:(image\/[\w.+-]+);base64,([\s\S]*)$/i.exec(unescapeUri(v));
  if (inline) return { type: inline[1].toLowerCase(), data: inline[2].replace(/\s+/g, '') };
  if (/^https:\/\//i.test(v)) return { url: v };
  const t = lower(param(p, 'TYPE') || param(p, 'MEDIATYPE') || 'jpeg').replace(/^image\//, '');
  return /^[A-Za-z0-9+/=\s]+$/.test(v) ? { type: `image/${t === 'jpg' ? 'jpeg' : t.replace(/[^\w.+-]/g, '') || 'jpeg'}`, data: v.replace(/\s+/g, '') } : null;
}
const unescapeUri = (v) => v.replace(/\\([,;:])/g, '$1');

function addressText(p) {
  const label = param(p, 'LABEL');
  if (label) return label.replace(/\\n/gi, '\n').trim();
  const [box = '', extra = '', street = '', city = '', region = '', zip = '', country = ''] = splitValue(p.value).map((x) => x.trim());
  return [box, extra, street, [zip, city].filter(Boolean).join(' '), region, country].filter(Boolean).join('\n');
}
/** One card to the interface's contact. `groups` names the group cards it is a member of. */
export function readCard(card, groups = []) {
  const n = splitValue(first(card, 'N')?.value || '').map((x) => x.trim()), org = splitValue(best(every(card, 'ORG'))?.value || '').map((x) => x.trim()).filter(Boolean);
  const list = (name, kind) => every(card, name).map((p) => ({ label: labelOf(card, p, kind), value: unescape(p.value).replace(/^(tel|mailto):/i, '').trim() })).filter((x) => x.value);
  const emails = list('EMAIL', 'email'), phones = list('TEL', 'phone'), bday = first(card, 'BDAY'), adr = best(every(card, 'ADR'));
  const name = text(card, 'FN').trim() || [n[3], n[1], n[2], n[0], n[4]].filter(Boolean).join(' ') || text(card, 'NICKNAME').trim() || org[0] || emails[0]?.value || '';
  const photo = photoSign(card);
  return {
    name, email: emails[0]?.value || '', emails, phones, company: org.join(', '), title: text(card, 'TITLE').trim(), birthday: bday ? birthdayOf(bday.value, param(bday, 'X-APPLE-OMIT-YEAR')) : '',
    address: adr ? addressText(adr) : '', notes: every(card, 'NOTE').map((p) => unescape(p.value).trim()).filter(Boolean).join('\n'),
    groups: [...new Set([...every(card, 'CATEGORIES').flatMap((p) => splitValue(p.value, ',')).map((x) => x.trim()).filter((x) => x && !/^(mycontacts|starred in android)$/i.test(x)), ...groups])], ...(photo && { photo }),
  };
}

// --- writing ---------------------------------------------------------------------------------------
/** "Maria van der Berg" -> family Berg. Only used when the name was changed here; a card keeps its own split. */
export function splitName(name) {
  const w = name.trim().split(/\s+/);
  if (w.length < 2) return { given: name.trim(), family: '' };
  let i = w.length - 1;
  while (i > 1 && /^(van|von|der|den|de|del|della|di|da|dos|du|la|le|ten|ter|zu|bin|al|af|av)$/.test(w[i - 1])) i--;
  return { given: w.slice(0, i).join(' '), family: w.slice(i).join(' ') };
}
/** Change a list of addresses or numbers. Entries that stay keep their own parameters. */
function setRows(card, name, kind, base, want) {
  const old = every(card, name), valueOf = (p) => unescape(p.value).replace(/^(tel|mailto):/i, '').trim(), used = new Set();
  const rows = want.map((x) => {
    const p = old.find((o) => !used.has(o) && valueOf(o) === x.value), was = base.find((b) => b.value === x.value);
    if (p) used.add(p);
    if (p && was?.label === x.label) return [p];
    // A changed value in an entry with the same label is the same entry: a corrected number, not a new one.
    const twin = !p && old.find((o) => !used.has(o) && labelOf(card, o, kind) === x.label && !want.some((w) => w.value === valueOf(o)));
    if (twin) { used.add(twin); return [{ ...withParams(twin, {}), value: escape(x.value) }]; }
    const type = TYPE[lower(x.label)], free = !type && x.label && !['email', 'phone', 'other'].includes(lower(x.label)), g = free ? `item${1 + Math.max(0, ...card.props.map((y) => +(/^item(\d+)$/i.exec(y.group)?.[1] || 0)))}` : '';
    const made = prop(name, escape(kind === 'email' ? cleanAddress(x.value) : x.value), { TYPE: [...(kind === 'email' && !isV4(card) ? ['INTERNET'] : []), ...(type ? type.split(',') : lower(x.label) === 'other' ? ['OTHER'] : [])].filter(Boolean) }, g);
    if (!made.params[0]?.[1].length) made.params = [];
    if (free) card.props.push(prop('X-ABLABEL', escape(x.label), {}, g));
    return [made];
  }).flat();
  const gone = old.filter((p) => !used.has(p) && p.group).map((p) => p.group);
  put(card, name, ...rows);
  card.props = card.props.filter((p) => !(p.name === 'X-ABLABEL' && gone.includes(p.group) && !card.props.some((x) => x.group === p.group && x.name !== 'X-ABLABEL')));
}

/** Write changed fields into a card. `base` is the contact as it was read from it. */
export function editCard(original, wanted, base = {}, now = Date.now()) {
  const set = Object.fromEntries(Object.entries(wanted).filter(([k, v]) => !(k in base) || JSON.stringify(v) !== JSON.stringify(base[k]))); // what did not change stays as it is written
  const card = copy(original), v4 = isV4(card), one = (name, value, params) => put(card, name, ...(value ? [prop(name, value, params)] : []));
  if ('name' in set) {
    const { given, family } = splitName(set.name || ''), old = splitValue(first(card, 'N')?.value || '');
    put(card, 'FN', prop('FN', escape(set.name || ''))); // a card must have one
    put(card, 'N', prop('N', [family, given, '', old[3] && (set.name || '').startsWith(old[3]) ? old[3] : '', ''].map(escape).join(';')));
  }
  if ('company' in set) { const was = splitValue(first(card, 'ORG')?.value || ''); one('ORG', set.company ? (was.filter(Boolean).join(', ') === set.company ? first(card, 'ORG').value : escape(set.company)) : ''); }
  if ('title' in set) one('TITLE', escape(set.title || ''));
  if ('notes' in set) one('NOTE', escape(set.notes || ''));
  if ('birthday' in set) {
    const m = /^(?:(\d{4})-)?(\d\d)-(\d\d)$/.exec(set.birthday || '');
    put(card, 'BDAY', ...(!m ? [] : m[1] ? [prop('BDAY', v4 ? m[1] + m[2] + m[3] : `${m[1]}-${m[2]}-${m[3]}`, v4 ? {} : { VALUE: 'date' })] : v4 ? [prop('BDAY', `--${m[2]}${m[3]}`)] : [prop('BDAY', `1604-${m[2]}-${m[3]}`, { 'X-APPLE-OMIT-YEAR': '1604', VALUE: 'date' })]));
  }
  if ('address' in set) {
    const old = every(card, 'ADR'), p = best(old), value = ['', '', set.address, '', '', '', ''].map(escape).join(';'), made = p ? { ...withParams(p, { LABEL: null }), value } : prop('ADR', value, { TYPE: 'HOME' });
    put(card, 'ADR', ...(set.address ? (p ? old.map((x) => (x === p ? made : x)) : [made]) : old.filter((x) => x !== p)));
  }
  if ('emails' in set) setRows(card, 'EMAIL', 'email', base.emails || [], set.emails || []);
  if ('phones' in set) setRows(card, 'TEL', 'phone', base.phones || [], set.phones || []);
  if ('groups' in set) one('CATEGORIES', (set.groups || []).map(escape).join(','));
  put(card, 'REV', prop('REV', `${timeStamp(now)}Z`));
  return card;
}
export function newCard(json, uid, now = Date.now()) {
  const card = block('VCARD', [prop('VERSION', '3.0'), prop('PRODID', '-//Aerogram//Mail//EN'), prop('UID', uid)]);
  return editCard(card, { name: json.name || '', ...Object.fromEntries(['company', 'title', 'notes', 'birthday', 'address', 'emails', 'phones', 'groups'].filter((k) => json[k]?.length).map((k) => [k, json[k]])) }, {}, now);
}
/** Group cards, as iCloud and Fastmail keep them. */
export function newGroup(name, uid, members) { return block('VCARD', [prop('VERSION', '3.0'), prop('PRODID', '-//Aerogram//Mail//EN'), prop('UID', uid), prop('FN', escape(name)), prop('N', `${escape(name)};;;;`), prop('X-ADDRESSBOOKSERVER-KIND', 'group'), ...members.map((m) => prop('X-ADDRESSBOOKSERVER-MEMBER', `urn:uuid:${m}`))]); }
export function editMembers(original, uid, inside) {
  const card = copy(original), name = isV4(card) ? 'MEMBER' : 'X-ADDRESSBOOKSERVER-MEMBER', is = (p) => (p.name === 'MEMBER' || p.name === 'X-ADDRESSBOOKSERVER-MEMBER') && p.value.trim().replace(/^urn:uuid:/i, '') === uid;
  if (!inside) card.props = card.props.filter((p) => !is(p)); else if (!card.props.some(is)) card.props.push(prop(name, `urn:uuid:${uid}`));
  return card;
}

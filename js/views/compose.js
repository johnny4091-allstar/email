// Writing mail: the docked compose windows and the editor they share with inline replies.
import { useReducer } from '../../vendor/preact-htm.js';
import { html, cx, useState, useEffect, useLayoutEffect, useRef, useMemo, useMedia, PHONE, Icon, IconBtn, Btn, Avatar, ProviderMark, Field, DialogHead, openMenu, openPopover, openDialog, confirmDialog, promptDialog, toast, fmtSize, fileIcon } from '../lib/ui.js';
import { state, ui, setUI, useApp, transact, uid, byId, accountOf, isSaved } from '../store.js';
import { backend, platform } from '../backend.js';
import { ask, delivered, hurry, reasonOf } from '../live.js';
import { patchComposer, saveDraft, closeCompose, sendCompose, sendNow, takeBack, settleSend, writeAgain, editDraft, signatureHtml, quoteHtml, replyPeople, untouched } from '../actions.js';
import { knownPeople } from '../select.js';
import { cleanHtml, holdRemote } from '../lib/mailbody.js';
import { pictureUrl } from '../data/pictures.js';
import { laterPresets, fmtWhen, toDateInput, toTimeInput, fromInputs, at as dayAt } from '../lib/dates.js';
import { openSettings } from './settings.js';

const FIELDS = ['to', 'cc', 'bcc'], KEEP_PICTURE = 300 * 1024, HIGHLIGHT = '#ffe58a', HIGHLIGHT_RGB = 'rgb(255, 229, 138)';
const NO_INK = '#010203'; // stands for "Automatic": the browser has no command that takes a colour away
const INKS = [['red', 'Red', '#c8202f'], ['orange', 'Orange', '#b45309'], ['green', 'Green', '#17693a'], ['blue', 'Blue', '#1a43a8'], ['purple', 'Purple', '#7c3aad'], ['grey', 'Grey', '#6b7280']];
const SIZES = [['2', 'Small'], ['3', 'Normal'], ['4', 'Large'], ['5', 'Very large']];
const KINDS = { reply: ['Reply', 'reply'], replyAll: ['Reply all', 'reply-all'], forward: ['Forward', 'forward'] };
const SHOWS = /^image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml)$/; // pictures every browser can draw
const MAILS = /^image\/(png|jpeg|gif)$/; // pictures every mail program can show
const MENTIONS_FILE = /(?<!\p{L})(attached|attachments?|enclosed|angehängt\p{L}*|anhang|anhänge|beigefügt\p{L}*|anbei|ci-jointe?s?|pièces? jointes?|adjunt[oa]s?|allegat[oi]|em anexo|bijlagen?|bijgevoegd)(?!\p{L})/iu;
const valid = (email) => /^[^\s@<>(),;:"[\]\\]+@[^\s@.,;:<>()[\]\\]+(\.[^\s@.,;:<>()[\]\\]+)+$/.test(email);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// --- the draft being edited ---------------------------------------------------------------------
// Every edit is written into ui.composers at once, so closing or sending never misses the last
// letters. The rest of the app only redraws when the draft is saved, after a short pause.
const waiting = new Map(), editors = new Set();
const going = new Map(); // composers whose latest words are on their way to the engine
const redrawAll = () => editors.forEach((redraw) => redraw());
const find = (id) => ui.composers.find((c) => c.id === id);
function put(id, patch, own) {
  if (!find(id)) return;
  ui.composers = ui.composers.map((c) => (c.id === id ? { ...c, ...own, draft: { ...c.draft, ...patch } } : c));
  clearTimeout(waiting.get(id));
  waiting.set(id, setTimeout(save, 800, id));
  redrawAll();
}
function save(id) {
  clearTimeout(waiting.get(id));
  waiting.delete(id);
  const c = find(id);
  if (!c) return;
  if (untouched(c) && !byId('messages', c.draft.id)) return redrawAll();
  const turn = {};
  if (backend) going.set(id, turn);
  saveDraft(id, c.draft);
  if (backend) delivered().then(() => { if (going.get(id) === turn) { going.delete(id); redrawAll(); } });
}
// No word may be lost when the page closes, or goes out of sight and is stopped there. Runs before the store writes itself out.
const typing = new Set(); // recipient fields: an address that is still being typed
const keepAll = () => { [...waiting.keys()].forEach(save); if (backend) hurry(); };
addEventListener('pagehide', () => { typing.forEach((commit) => commit()); keepAll(); }, true);
globalThis.document?.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') keepAll(); });
function useComposer(id) {
  useApp();
  const [, redraw] = useReducer((n) => n + 1, 0);
  useEffect(() => { editors.add(redraw); return () => editors.delete(redraw); }, []);
  return find(id);
}

// --- message HTML in and out of the editor ------------------------------------------------------
const parse = (source) => { const t = document.createElement('template'); t.innerHTML = source; return t; };
const TAG_FOR = [['b', (s) => s.fontWeight === 'bold' || +s.fontWeight >= 600], ['i', (s) => s.fontStyle === 'italic'], ['u', (s) => /underline/.test(s.textDecoration)], ['s', (s) => /line-through/.test(s.textDecoration)]];
/** Clean HTML for the editor: the app's own colours, highlights the browser can toggle, nothing fetched. `own`: pictures of this message, by Content-ID. Returns a template. */
function toEditor(source, { pasted = false, own } = {}) {
  const t = parse(cleanHtml(source)), box = t.content, mine = new Map([...box.querySelectorAll('img[data-held^="cid:"]')].map((x) => [x, x.dataset.held]));
  for (const el of [...box.querySelectorAll('[style]')]) {
    const s = el.style, weight = s.fontWeight;
    if (/^(SPAN|P|DIV|LI|FONT|TD)$/.test(el.nodeName)) for (const [tag, on] of TAG_FOR) if (on(s) && !el.closest(tag)) { const w = document.createElement(tag); w.append(...el.childNodes); el.append(w); }
    if (/^(B|STRONG)$/.test(el.nodeName) && (weight === 'normal' || +weight === 400)) el.replaceWith(...el.childNodes);
    el.removeAttribute('style');
  }
  for (const el of box.querySelectorAll('*')) for (const { name } of [...el.attributes]) {
    if (name === 'face' || (name === 'color' && !el.dataset.ink) || (pasted && !/^(href|src|alt|title|colspan|rowspan)$/.test(name))) el.removeAttribute(name);
  }
  for (const img of box.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '', held = mine.get(img), shown = own?.get(held?.slice(4));
    if (pasted && shown) { img.dataset.held = held; img.src = shown; continue; } // moved within the text
    if (pasted && backend && /^(https?:|data:image)/i.test(src)) { img.dataset.wait = src; img.removeAttribute('src'); continue; } // see adopt()
    if (/^(data|blob):/i.test(src)) continue;
    if (pasted) { img.remove(); continue; }
    img.dataset.held = src;
    const local = pictureUrl(src.startsWith('cid:') ? src.slice(4) : img.dataset.remote);
    if (src.startsWith('cid:') && local) img.src = local; else img.removeAttribute('src');
  }
  holdRemote(box); // the other ways to fetch something
  for (const m of box.querySelectorAll('mark')) { const s = document.createElement('span'); s.style.backgroundColor = HIGHLIGHT; s.append(...m.childNodes); m.replaceWith(s); }
  for (const s of box.querySelectorAll('span')) if (!s.attributes.length) s.replaceWith(...s.childNodes);
  return t;
}
/** The editor's content as message HTML. */
function toMessage(el) {
  const raw = el.innerHTML;
  if (!/data-(held|wait)| style=|<p[^>]*><([uo]l|blockquote)/.test(raw)) return raw;
  const t = parse(raw);
  for (const img of t.content.querySelectorAll('[data-wait]:not([data-held])')) img.remove(); // not here yet
  for (const img of t.content.querySelectorAll('[data-held]')) { if (img.dataset.held) img.setAttribute('src', img.dataset.held); else img.removeAttribute('src'); for (const k of ['data-held', 'data-wait', 'data-lost']) img.removeAttribute(k); }
  // The browser writes a highlight as a style, on a span of its own or on an element already there.
  for (const s of t.content.querySelectorAll('[style*="background-color"]')) if (s.style.backgroundColor === HIGHLIGHT_RGB) { const m = document.createElement('mark'); m.append(...s.childNodes); if (s.nodeName === 'SPAN') s.replaceWith(m); else { s.append(m); s.removeAttribute('style'); } }
  // Any other style was written by the browser when lines were joined: colours of the app, which must not get into the mail.
  for (const s of t.content.querySelectorAll('[style]')) s.removeAttribute('style');
  // The browser puts lists inside a paragraph, which leaves empty paragraphs around them when read back.
  for (const p of t.content.querySelectorAll('p:empty')) p.remove();
  return t.innerHTML;
}
/** Separate the earlier message at the end from the new text: [text, quote]. */
function splitQuote(source) {
  const i = source.search(/<(div|blockquote)\b[^>]*\sdata-quote[\s>=]/); // other mail programs name it in a class, and the engine marks it
  if (i < 0) return [source, ''];
  const nodes = [...parse(source.slice(i)).content.childNodes].filter((n) => n.nodeType === 1 || n.textContent.trim());
  return nodes.length === 1 ? [source.slice(0, i), source.slice(i)] : [source, ''];
}
const plain = (source) => source.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').trim();

// --- the signature in the text ------------------------------------------------------------------
const signaturesIn = (el) => [...el.querySelectorAll('[data-signature]')].filter((x) => !x.closest('[data-quote]'));
/** The signatures the app puts in, as plain text, longest first. `also` is one whose account may be gone by now. */
const ownSignatures = (also) => [also, ...state.accounts.map(signatureHtml)].filter(Boolean).map((x) => toEditor(x).content.textContent).sort((a, b) => b.length - a.length);
/** The place in an element after so many letters. With `next` it is the start of what follows, not the end of what came before. */
function pointAt(el, letters, next = false) {
  const walk = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let left = letters, last = null;
  while (walk.nextNode()) { last = walk.currentNode; if (next ? left < last.length : left <= last.length) return [last, left]; left -= last.length; }
  return last ? [last, last.length] : [el, 0];
}
/**
 * Typing can land inside the signature. This puts such words before or after it, so the signature can be changed without them.
 * Returns the signature, or null when there is none or the writer has reworded it: then it is their text.
 */
function freeSignature(el, own) {
  const [sign, ...more] = signaturesIn(el);
  more.forEach((x) => x.removeAttribute('data-signature')); // Enter at the end of a signature can start a second one
  if (!sign || own.includes(sign.textContent)) return sign || null;
  const text = sign.textContent, mine = own.find((x) => x && text.includes(x));
  if (!mine) return null;
  const at = text.indexOf(mine), end = at + mine.length;
  const cut = (range) => {
    const bit = range.extractContents();
    for (const x of [...bit.querySelectorAll('*')].reverse()) if (!/^(BR|IMG|HR)$/.test(x.nodeName) && !x.textContent && !x.querySelector('br, img, hr')) x.remove();
    if (!bit.textContent && !bit.firstElementChild) return '';
    if ([...bit.childNodes].every((x) => /^(P|DIV|UL|OL|BLOCKQUOTE|H[1-6])$/.test(x.nodeName) || !x.textContent)) return bit;
    const line = el.ownerDocument.createElement('p'); line.append(bit); return line;
  };
  if (end < text.length) { const r = el.ownerDocument.createRange(); r.setStart(...pointAt(sign, end)); r.setEnd(sign, sign.childNodes.length); sign.after(cut(r)); }
  if (at) { const r = el.ownerDocument.createRange(); r.setStart(sign, 0); r.setEnd(...pointAt(sign, at, true)); sign.before(cut(r)); }
  return sign;
}

// --- replies: who, what subject, which quote ----------------------------------------------------
const bareSubject = (s) => String(s || '').replace(/^((re|fw|fwd):\s*)+/i, '');
/** Another reply type for a draft: { to, cc, subject }. People the writer added and a subject they typed stay. */
export function changeKind(d, source, kind) {
  const was = replyPeople(source, d.kind), next = replyPeople(source, kind), has = (list, p) => (list || []).some((x) => x.email.toLowerCase() === p.email.toLowerCase());
  const own = (f) => (d[f] || []).filter((p) => !has([...was.to, ...was.cc, ...next.to, ...next.cc], p));
  const people = (f) => [...next[f].filter((p) => !has(d.bcc, p)), ...own(f)], subject = (k) => `${k === 'forward' ? 'Fwd' : 'Re'}: ${bareSubject(source.subject)}`;
  return { to: people('to'), cc: people('cc'), subject: d.subject === subject(d.kind) ? subject(kind) : d.subject };
}

// --- recipients ---------------------------------------------------------------------------------
let known = {};
/** Everyone worth suggesting, also by address and by name. Senders seen only in Junk are left out. */
function people() {
  if (known.c !== state.contacts || known.m !== state.messages) {
    const list = knownPeople({ ...state, messages: state.messages.filter((m) => m.folder !== 'junk') }), first = (key) => new Map(list.filter(key).map((p) => [key(p).toLowerCase(), p]).reverse());
    known = { c: state.contacts, m: state.messages, list, byEmail: first((p) => p.email), byName: first((p) => p.name) };
  }
  return known;
}
const groups = () => {
  const out = new Map();
  for (const c of state.contacts) if (c.email) for (const g of c.groups || []) out.set(g, [...(out.get(g) || []), { name: c.name, email: c.email }]);
  return [...out].map(([group, members]) => ({ group, members }));
};
const fold = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Does somebody the engine found for an earlier letter still fit? The same rule as the engine's own. */
function fits(p, text) {
  const words = fold(`${p.name} ${p.email.replace(/[@._+-]/g, ' ')}`).split(/[\s,"'()]+/), email = fold(p.email);
  return fold(text).split(/[\s,]+/).filter(Boolean).every((w) => email.startsWith(w) || words.some((x) => x.startsWith(w)) || (w.length > 2 && email.includes(w)));
}
const names = new Map(); // what the engine calls people, by address
/** Best matches for what is being typed: groups and people, names before addresses. `known`: people from the engine, the likeliest first. */
export function suggest(text, taken, known = null) {
  const w = text.trim().toLowerCase();
  if (!w) return [];
  if (known) return [...groups().filter((g) => fold(g.group).split(/[\s-]+/).some((x) => x.startsWith(fold(w))) || fold(g.group).startsWith(fold(w))), ...[...known, ...state.accounts].filter((p, i, all) => all.findIndex((x) => x.email.toLowerCase() === p.email.toLowerCase()) === i && !taken.has(p.email.toLowerCase()) && fits(p, w)).map((p) => ({ person: { name: p.name || '', email: p.email } }))].slice(0, 6);
  const rank = (name, email = '') => (name.startsWith(w) ? 0 : name.split(/[\s-]+/).some((x) => x.startsWith(w)) ? 1 : email.startsWith(w) ? 2 : name.includes(w) || email.includes(w) ? 3 : 9);
  const found = [
    ...groups().map((g) => ({ ...g, rank: rank(g.group.toLowerCase()) })).filter((g) => g.rank < 2),
    ...people().list.filter((p) => !taken.has(p.email.toLowerCase())).map((p) => ({ person: { name: p.name || '', email: p.email }, rank: rank((p.name || '').toLowerCase(), p.email.toLowerCase()) })).filter((p) => p.rank < 9),
  ];
  return found.sort((a, b) => a.rank - b.rank).slice(0, 6);
}
/** Turn typed text into people. Unknown words come back as an address that is marked wrong. */
function resolve(text) {
  const raw = text.trim().replace(/^mailto:/i, ''), angled = raw.match(/^"?([^"<]*)"?\s*<([^<>]+)>$/), email = (angled ? angled[2] : raw).trim();
  if (!raw) return [];
  if (valid(email)) return [{ name: angled?.[1].trim() || people().byEmail.get(email.toLowerCase())?.name || names.get(email.toLowerCase()) || (backend && state.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase())?.name) || '', email }];
  const low = raw.toLowerCase(), group = groups().find((g) => g.group.toLowerCase() === low), person = people().byName.get(low);
  return group ? group.members : [person ? { name: person.name, email: person.email } : { name: '', email: raw }];
}
/** Several people pasted at once: separated by semicolons, lines or commas, or by spaces between addresses. */
export function addressesIn(text) {
  const out = [];
  for (const row of text.replace(/>\s*(?=[^\s,;>])/g, '>;').split(/[;\r\n]+/)) {
    // A name and an address in two cells of a table are one person.
    const cells = row.split('\t').map((x) => x.trim()).filter(Boolean), mail = cells.filter((x) => x.includes('@'));
    if (cells.length > 1 && mail.length === 1 && valid(mail[0])) { out.push(cells[0] === mail[0] ? mail[0] : `"${cells[0].replace(/"/g, '')}" <${mail[0]}>`); continue; }
    for (const cell of cells) {
      const bits = (cell.match(/(?:"[^"]*"|[^",])+/g) || []).map((x) => x.trim()).filter(Boolean);
      for (let i = 0; i < bits.length; i++) {
        const bit = bits[i], next = bits[i + 1] || '', named = (x) => people().byName.has(x.toLowerCase()) || groups().some((g) => g.group.toLowerCase() === x.toLowerCase());
        // In "Nair, Priya <address>" the comma belongs to the name.
        if (!/[@<]/.test(bit) && !named(bit) && (/<[^<>]+@[^<>]+>$/.test(next) || named(`${next} ${bit}`))) { out.push(next.includes('<') ? `${bit}, ${next}` : `${next} ${bit}`); i++; }
        else out.push(...(!bit.includes('<') && bit.split('@').length > 2 ? bit.split(/\s+/) : [bit]));
      }
    }
  }
  return out.flatMap(resolve);
}

function Recipients({ id, field, label, draft, api, error, refused, onEdit, autofocus, children }) {
  const row = useRef(), input = useRef(), [text, setText] = useState(''), [active, setActive] = useState(0), [open, setOpen] = useState(false);
  const typed = useRef(''), list = draft[field] || [], listId = `${id}-${field}-list`;
  // In the apps the engine knows everybody the person has written with. Until it answers, those it found for the letters before stay.
  const [found, setFound] = useState(backend ? [] : null), asking = useRef(null);
  const look = (query) => {
    const mine = asking.current = query ? backend.call('people', { query, limit: 20 }).catch(() => null).then((list) => {
      if (asking.current !== mine) return;
      asking.current = null;
      if (list) { list.forEach((p) => names.set(p.email.toLowerCase(), p.name || '')); setFound(list); }
      return list;
    }) : null;
  };
  const type = (v) => { typed.current = v; setText(v); setActive(0); setOpen(!!v.trim()); if (backend) look(v.trim()); };
  const taken = useMemo(() => new Set(FIELDS.flatMap((f) => draft[f] || []).map((p) => p.email.toLowerCase())), [draft.to, draft.cc, draft.bcc]);
  const options = useMemo(() => suggest(text, taken, found), [text, taken, found, state.contacts, !backend && state.messages]);
  // A complete address is taken as typed, unless it is somebody in the list.
  const pick = valid(text.trim()) && options[active]?.person?.email.toLowerCase() !== text.trim().toLowerCase() ? -1 : Math.min(active, options.length - 1);
  const showing = open && options.length > 0;
  const add = (who) => {
    const now = find(id)?.draft[field] || [], seen = new Set(now.map((p) => p.email.toLowerCase()));
    const next = who.filter((p) => !seen.has(p.email.toLowerCase()) && seen.add(p.email.toLowerCase()));
    if (next.length) onEdit({ [field]: [...now, ...next] });
    type('');
  };
  const take = (o) => add(o.group ? o.members : [o.person]);
  const commit = () => { if (typed.current.trim()) add(resolve(typed.current)); };
  const drop = (i) => { onEdit({ [field]: list.filter((_, j) => j !== i) }); input.current.focus(); };
  api.current[field] = { commit, focus: () => input.current?.focus() };
  useEffect(() => { if (autofocus) input.current.focus(); const last = () => api.current[field]?.commit(); typing.add(last); return () => { typing.delete(last); delete api.current[field]; }; }, []);
  const chips = () => [...row.current.querySelectorAll('.cz-who')];

  const onInput = (e) => {
    const v = e.target.value;
    if (!/[,;\n]/.test(v)) return type(v);
    const parts = v.split(/[,;\n]+/), rest = parts.pop();
    if (parts.length === 1 && parts[0] === typed.current && showing && pick >= 0) take(options[pick]); else add(parts.flatMap(resolve));
    type(rest.trimStart());
    e.target.value = rest.trimStart();
  };
  // One word goes into the field as usual, so it can be completed from the list. Several, or an address, become people at once.
  const onPaste = (e) => {
    const flat = e.clipboardData.getData('text/plain').trim(), el = e.target;
    if (!/[,;\r\n\t]/.test(flat) && !addressesIn(flat).some((p) => valid(p.email))) return;
    e.preventDefault();
    add(addressesIn(`${el.value.slice(0, el.selectionStart)}${flat}${el.value.slice(el.selectionEnd)}`));
  };
  const onKeyDown = (e) => {
    if (e.isComposing) return;
    if (showing && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setActive((pick + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length); }
    else if (showing && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    else if ((e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) && !e.ctrlKey && !e.metaKey && typed.current.trim()) {
      e.preventDefault();
      const words = typed.current;
      if (asking.current && !active && !valid(words.trim())) asking.current.then((list) => { if (typed.current !== words) return; const [first] = suggest(words, taken, list || found); first ? take(first) : commit(); }); // faster than the engine
      else showing && pick >= 0 ? take(options[pick]) : commit();
    }
    else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) e.preventDefault();
    else if (!text && e.key === 'Backspace' && list.length) { e.preventDefault(); onEdit({ [field]: list.slice(0, -1) }); }
    else if (!text && e.key === 'ArrowLeft' && list.length) { e.preventDefault(); chips().at(-1).focus(); }
  };
  const chipKeys = (e, i) => {
    const go = { ArrowLeft: i - 1, ArrowRight: i + 1 }[e.key];
    if (go !== undefined) { e.preventDefault(); (go < 0 ? chips()[0] : chips()[go] || input.current).focus(); }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); drop(i); }
  };
  const edit = (i) => { const p = list[i]; onEdit({ [field]: list.filter((_, j) => j !== i) }); type(p.name ? `${p.name} <${p.email}>` : p.email); setOpen(false); input.current.focus(); };
  const chipMenu = (e, p, i) => openMenu(e, [
    { heading: p.email },
    { label: 'Edit address', icon: 'pencil', onClick: () => edit(i) },
    { label: 'Copy address', icon: 'copy', onClick: () => { navigator.clipboard?.writeText(p.email).then(() => toast('Address copied', { ms: 2500 }), () => toast('Copying is not allowed here')); } },
    ...FIELDS.filter((f) => f !== field).map((f) => ({ id: f, label: `Move to ${f === 'to' ? 'To' : f === 'cc' ? 'Cc' : 'Bcc'}`, icon: 'arrow-right', onClick: () => onEdit({ [field]: list.filter((_, j) => j !== i), [f]: [...(draft[f] || []), p] }) })),
    '-',
    { label: 'Remove', icon: 'x', onClick: () => drop(i) },
  ], { label: p.name || p.email });

  return html`<div class="cz-row cz-people" ref=${row} onClick=${(e) => { if (e.target.matches('.cz-row, .cz-chips')) input.current.focus(); }}>
      <label class="cz-label" for=${`${id}-${field}`}>${label}</label>
      <div class="cz-chips">
        ${list.map((p, i) => html`<span key=${p.email} class=${cx('cz-chip', (!valid(p.email) || refused?.has(p.email.toLowerCase())) && 'bad')}>
          <button type="button" class="cz-who" tabindex="-1" title=${valid(p.email) ? p.email : `${p.email} is not a complete address`} onKeyDown=${(e) => chipKeys(e, i)} onClick=${(e) => (valid(p.email) ? chipMenu(e, p, i) : edit(i))}>${valid(p.email) ? html`<${Avatar} person=${p} size=${20} />` : html`<${Icon} n="triangle-alert" size=${15} />`}<span class="clip">${p.name || p.email}</span></button>
          <button type="button" class="cz-x" tabindex="-1" aria-label=${`Remove ${p.name || p.email}`} onClick=${() => drop(i)}><${Icon} n="x" size=${14} /></button></span>`)}
        <input ref=${input} id=${`${id}-${field}`} type="text" inputmode="email" autocomplete="off" autocapitalize="off" spellcheck=${false} role="combobox" aria-autocomplete="list" aria-expanded=${String(showing)} aria-controls=${listId} aria-activedescendant=${showing && pick >= 0 ? `${listId}-${pick}` : undefined} aria-invalid=${error ? 'true' : undefined} aria-describedby=${error ? `${id}-${field}-error` : undefined}
          value=${text} onInput=${onInput} onKeyDown=${onKeyDown} onFocus=${() => setOpen(!!typed.current.trim())}
          onPaste=${onPaste}
          onBlur=${(e) => { if (document.activeElement === e.target) return; /* only the window lost focus */ setOpen(false); commit(); }} />
      </div>
      ${children}
      ${showing && html`<div class="cz-list" id=${listId} role="listbox" aria-label="Suggestions" onMouseDown=${(e) => e.preventDefault()}>
        ${options.map((o, i) => html`<button type="button" tabindex="-1" role="option" key=${o.group || o.person.email} id=${`${listId}-${i}`} aria-selected=${String(i === pick)} class=${i === pick ? 'on' : ''} onMouseMove=${() => i !== active && setActive(i)} onClick=${() => { take(o); input.current.focus(); }}>
          ${o.group ? html`<span class="cz-group"><${Icon} n="users" size=${16} /></span>` : html`<${Avatar} person=${o.person} size=${28} />`}
          <span><b class="clip">${o.group || o.person.name || o.person.email}</b><small class="clip">${o.group ? `Group, ${o.members.length === 1 ? 'one person' : `${o.members.length} people`}` : o.person.email}</small></span></button>`)}</div>`}
    </div>
    ${error && html`<p class="cz-error" id=${`${id}-${field}-error`} role="alert"><${Icon} n="triangle-alert" size=${15} /><span>${error}</span></p>`}`;
}

// --- dialogs and popovers -----------------------------------------------------------------------
function LaterDialog({ close, onPick }) {
  const [date, setDate] = useState(() => toDateInput(dayAt(1, 8))), [time, setTime] = useState(() => toTimeInput(dayAt(1, 8))), [bad, setBad] = useState(false);
  const submit = (e) => {
    e.preventDefault();
    const when = date && time ? fromInputs(date, time) : 0;
    if (when < Date.now() + 60e3) return setBad(true);
    close(); onPick(when);
  };
  return html`<${DialogHead} title="Send later" onClose=${close} />
    <form class="cz-later" novalidate onSubmit=${submit}><div class="dbody">
      <div class="cz-when"><${Field} label="Date" for="cz-date"><input id="cz-date" type="date" data-autofocus required min=${toDateInput(Date.now())} value=${date} onInput=${(e) => { setDate(e.target.value); setBad(false); }} /><//>
      <${Field} label="Time" for="cz-time"><input id="cz-time" type="time" required value=${time} onInput=${(e) => { setTime(e.target.value); setBad(false); }} /><//></div>
      ${bad && html`<p class="cz-error" role="alert"><${Icon} n="triangle-alert" size=${15} /><span>That time has already passed. Choose a later one.</span></p>`}
      ${platform === 'windows' && html`<p class="cz-note">This computer sends it. If it is switched off or offline at that time, the message goes out as soon as Aerogram runs again.</p>`}
    </div><footer class="dfoot"><${Btn} onClick=${() => close()}>Cancel<//><${Btn} kind="solid" icon="calendar-clock" type="submit">Schedule<//></footer></form>`;
}
/** "example.com" becomes a web address, "a@b.example" a mail link. Returns null for anything else. */
function linkFrom(text) {
  const s = text.trim();
  if (valid(s.replace(/^mailto:/i, ''))) return `mailto:${s.replace(/^mailto:/i, '')}`;
  const url = /^(https?|tel):/i.test(s) ? s : `https://${s}`;
  return /^tel:[\d+ ()-]+$/i.test(url) || /^https?:\/\/[^\s/.]+(\.[^\s/.]+)+(\/\S*)?$/i.test(url) || /^https?:\/\/localhost/i.test(url) ? url : null;
}
function LinkForm({ text: text0, href: href0, onSave, onRemove }) {
  const [text, setText] = useState(text0), [href, setHref] = useState(href0), [bad, setBad] = useState(false);
  const submit = (e) => { e.preventDefault(); const url = linkFrom(href.trim() || text); if (url) onSave(url, text.trim() || href.trim()); else setBad(true); };
  return html`<form class="cz-link" onSubmit=${submit}>
    <${Field} label="Text" for="cz-link-text"><input id="cz-link-text" type="text" autocomplete="off" value=${text} data-autofocus=${text0 ? undefined : true} onInput=${(e) => setText(e.target.value)} /><//>
    <${Field} label="Address" for="cz-link-href"><input id="cz-link-href" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck=${false} placeholder="example.com" value=${href} data-autofocus=${text0 ? true : undefined} aria-invalid=${bad ? 'true' : undefined} onInput=${(e) => { setHref(e.target.value); setBad(false); }} /><//>
    ${bad && html`<p class="cz-error" role="alert"><${Icon} n="triangle-alert" size=${15} /><span>Type a web or email address</span></p>`}
    <div class="cz-link-foot">${onRemove && html`<${Btn} small kind="quiet" onClick=${onRemove}>Remove link<//>`}<${Btn} small kind="solid" type="submit">${onRemove ? 'Save' : 'Add link'}<//></div></form>`;
}

// --- pictures and files -------------------------------------------------------------------------
const readUrl = (file) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(null); r.readAsDataURL(file); });
/** A picture small enough to keep in the message, scaled down when needed: an address with its content, in the apps a Blob. Null when it cannot be shown. */
async function pictureFor(file) {
  const src = backend ? URL.createObjectURL(file) : await readUrl(file), img = new Image(), keep = backend ? 1.5e6 : KEEP_PICTURE;
  if (!src) return null;
  try {
    img.src = src;
    try { await img.decode(); } catch { return null; }
    if (file.size <= keep && (!backend || MAILS.test(file.type))) return backend ? file : src;
    if (backend && file.type === 'image/gif') return null; // drawn again it would stand still
    for (const [side, quality] of backend ? [[1920, 0.88], [1280, 0.8]] : [[1280, 0.85], [1000, 0.75], [720, 0.7]]) {
      const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
      const out = backend ? await new Promise((r) => { c.toBlob(r, 'image/jpeg', quality); }) : c.toDataURL('image/jpeg', quality);
      if (out && (backend ? out.size : out.length * 0.75) <= keep) return out;
    }
    return null;
  } finally { if (backend) URL.revokeObjectURL(src); }
}
// In the apps the engine keeps the files, and a draft only names them. The screen holds copies of pictures as long as it shows them.
const LIMIT = 25 * 1048576; // what most mail providers take, counted as they and fmtSize count it
const MOST = 4 * LIMIT; // more than this is never worth trying
const toBlob = ({ data, type }) => new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type });
/** A file of a draft, or of the message it answers. ref: its id or Content-ID. */
async function fileOf(draft, ref) {
  let why;
  for (const message of [draft.id, draft.replyTo].filter(Boolean)) try { return toBlob(await backend.call('fileData', { message, attachment: ref })); } catch (e) { why ??= e; }
  throw why;
}
/** Hand a file over to the engine: { id, name, type, size }. */
async function give(file, name = file.name) {
  const bytes = await readUrl(file);
  if (!bytes) throw Object.assign(new Error('It could not be read. A folder has to be packed into one file first.'), { code: 'invalid' });
  return (await backend.call('attachData', { name, type: file.type, bytes }))[0];
}
const coming = new Map(); // composer id -> files on their way to the engine: { key, name, size, type, done, slow, off }
/** Work through files one after the other. Each is shown as coming when that takes a moment, and can be called off. */
function bring(id, files, job) {
  const list = () => coming.get(id) || [], bad = [], all = files.map((f) => ({ key: uid('a'), name: f.name, size: f.size, type: f.type }));
  coming.set(id, [...list(), ...all]);
  const show = () => { all.forEach((x) => { x.slow = true; }); redrawAll(); }, large = files.some((f) => f.size > 4e6), timer = setTimeout(show, large ? 0 : 300);
  const work = (async () => {
    if (large) await new Promise((r) => { setTimeout(r, 60); }); // handing it over keeps the page busy, so it is drawn before that
    for (const [i, x] of all.entries()) {
      try { if (!x.off) await job(files[i], x); } catch (e) { bad.push([x.name, e]); }
      coming.set(id, list().filter((y) => y !== x)); redrawAll();
    }
    clearTimeout(timer);
    if (bad.length) toast(`${bad.length > 1 ? `${bad.length} files` : `“${bad[0][0]}”`} could not be added. ${reasonOf(bad[0][1])}`, { icon: 'triangle-alert', ms: 9000 });
  })();
  all.forEach((x) => { x.done = work; });
  return work;
}
/** Name files in a draft, also when its window was closed while they were on their way. */
function attachTo(id, draft, files) {
  const now = find(id), m = now || byId('messages', draft.id);
  if (now) put(id, { attachments: [...now.draft.attachments, ...files] });
  else if (m?.folder === 'drafts') transact(null, (t) => t.set('messages', m.id, { attachments: [...(m.attachments || []), ...files] }));
}
/** How large a message is with its files and the pictures in its text. */
export const weightOf = (d) => [...(d.attachments || []), ...(d.inline || []).filter((f) => f.cid && d.html?.includes(f.cid))].reduce((n, a) => n + (a.size || 0), d.html?.length || 0);
const TOO_MUCH = 'Many mail providers take no more than 25 MB';
/** The picture of an attached picture, else a symbol for the kind of file. */
function Thumb({ a, draft }) {
  const [url, setUrl] = useState(null), known = a.dataUrl || (a.picture && pictureUrl(a.picture));
  useEffect(() => {
    if (!backend || known || !SHOWS.test(a.type) || a.size > 5e6) return;
    let made = null, gone = false;
    fileOf(draft, a.id).then((b) => { if (!gone) setUrl(made = URL.createObjectURL(b)); }, () => {}); // the symbol stays
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
  }, [a.id]);
  const src = known || url;
  return src ? html`<img src=${src} alt="" />` : html`<span class="cz-fi"><${Icon} n=${fileIcon(a.name, a.type)} size=${19} /></span>`;
}

// --- formatting toolbar -------------------------------------------------------------------------
const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
const on = (cmd) => { try { return document.queryCommandState(cmd); } catch { return false; } };
/** What the caret sits in, for the pressed state of the buttons. */
function marksAt(el) {
  const n = getSelection().focusNode, from = n?.nodeType === 1 ? n : n?.parentElement;
  const near = (sel) => { const x = from?.closest(sel); return x && x !== el && el.contains(x) ? x : null; };
  // A colour chosen at the caret has no element until the first letter is typed. The browser already reports it.
  const next = (cmd) => { try { return document.queryCommandValue(cmd); } catch { return ''; } };
  const back = next('backColor'), ink = INKS.find((x) => rgb(x[2]) === next('foreColor'))?.[0] || (next('foreColor') === rgb(NO_INK) && 'none');
  return { bold: on('bold') && !near('a, h1, h2, h3'), italic: on('italic'), underline: on('underline') && !near('a'), strike: on('strikeThrough'), ul: on('insertUnorderedList'), ol: on('insertOrderedList'), quote: !!near('blockquote'), link: !!near('a[href]'), mark: back === HIGHLIGHT_RGB || (back !== 'initial' && near('[style*="background-color"]')?.style.backgroundColor === HIGHLIGHT_RGB), ink: ink || near('[data-ink]')?.dataset.ink || '', size: near('font[size]')?.getAttribute('size') || '3' };
}
function Toolbar({ text, exec: run, onLink, onColour }) {
  const [m, setM] = useState({}), [stop, setStop] = useState(0), last = useRef('');
  const look = () => {
    const el = text.current, s = getSelection();
    if (!el || !s.anchorNode || !el.contains(s.anchorNode)) return;
    const next = marksAt(el), key = JSON.stringify(next);
    if (key !== last.current) { last.current = key; setM(next); }
  };
  const exec = (...a) => { run(...a); look(); };
  useEffect(() => {
    document.addEventListener('selectionchange', look);
    const el = text.current;
    el.addEventListener('input', look);
    return () => { document.removeEventListener('selectionchange', look); el.removeEventListener('input', look); };
  }, []);
  const inQuote = () => {
    const n = getSelection().focusNode, q = (n?.nodeType === 1 ? n : n?.parentElement)?.closest('blockquote');
    if (m.quote && q?.querySelector('ul, ol')) { const s = getSelection(), at = [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset]; q.replaceWith(...q.childNodes); s.setBaseAndExtent(...at); exec('styleWithCSS', false); } // outdent would undo the list instead
    else exec(...(!m.quote ? ['formatBlock', 'blockquote'] : q?.querySelector('p, div') ? ['outdent'] : ['formatBlock', 'p']));
  };
  const size = (e) => openMenu(e, SIZES.map(([v, label]) => ({ label, checked: m.size === v, onClick: () => exec('fontSize', v) })), { label: 'Text size' });
  const colour = (e) => openMenu(e, [{ label: 'Automatic', icon: 'type', checked: !m.ink || m.ink === 'none', onClick: () => { onColour('none'); look(); } }, ...INKS.map(([k, label, hex]) => ({ label, dot: hex, checked: m.ink === k, onClick: () => { onColour(k); look(); } }))], { label: 'Text colour' });
  const tools = [
    { n: 'type', label: 'Text size', on: m.size !== '3' && !!m.size, onClick: size, menu: true }, null,
    { n: 'bold', label: 'Bold', kbd: 'Ctrl B', on: m.bold, onClick: () => exec('bold') },
    { n: 'italic', label: 'Italic', kbd: 'Ctrl I', on: m.italic, onClick: () => exec('italic') },
    { n: 'underline', label: 'Underline', kbd: 'Ctrl U', on: m.underline, onClick: () => exec('underline') },
    { n: 'strikethrough', label: 'Strikethrough', on: m.strike, onClick: () => exec('strikeThrough') },
    { n: 'palette', label: 'Text colour', on: !!m.ink && m.ink !== 'none', onClick: colour, menu: true, ink: m.ink },
    { n: 'highlighter', label: 'Highlight', on: m.mark, onClick: () => exec('hiliteColor', m.mark ? 'initial' : HIGHLIGHT) }, null,
    { n: 'list', label: 'Bulleted list', on: m.ul, onClick: () => exec('insertUnorderedList') },
    { n: 'list-ordered', label: 'Numbered list', on: m.ol, onClick: () => exec('insertOrderedList') },
    { n: 'quote', label: 'Quote', on: m.quote, onClick: inQuote },
    { n: 'link', label: 'Link', kbd: 'Ctrl K', on: m.link, onClick: (e) => onLink(e.currentTarget) }, null,
    { n: 'remove-formatting', label: 'Clear formatting', onClick: () => exec('removeFormat') },
  ];
  const move = (e) => {
    const all = [...e.currentTarget.querySelectorAll('button')], i = all.indexOf(e.target.closest('button'));
    const go = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: all.length - 1 }[e.key];
    if (go !== undefined) { e.preventDefault(); all.at(go % all.length).focus(); }
  };
  let k = -1;
  return html`<div class="cz-tools" role="toolbar" aria-label="Formatting" onKeyDown=${move} onMouseDown=${(e) => e.preventDefault()}>
    ${tools.map((t, i) => { if (!t) return html`<i key=${i}></i>`; const j = ++k; return html`<${IconBtn} key=${i} n=${t.n} label=${t.label} kbd=${t.kbd} on=${t.menu ? undefined : !!t.on} cls=${cx(t.menu && t.on && 'on', t.ink && `ink-${t.ink}`)} aria-haspopup=${t.menu ? 'menu' : undefined} tabindex=${j === stop ? 0 : -1} onFocus=${() => setStop(j)} onClick=${t.onClick} />`; })}</div>`;
}

// --- the editor ---------------------------------------------------------------------------------
const carets = new Map(); // where typing was when an editor moved to another place on the page
let wanted = null;        // the composer that should take the focus when it next shows
const begun = new Set();  // replies that have been on screen before
function Editor({ id, active = true, hidden }) {
  const c = useComposer(id);
  const root = useRef(), text = useRef(), subject = useRef(), files = useRef(), picture = useRef(), api = useRef({});
  const folded = useRef(''), same = useRef({}), range = useRef(null), asked = useRef(false), busy = useRef(false), seen = useRef({});
  const [quoted, setQuoted] = useState('none'), [error, setError] = useState(null), [dropping, setDropping] = useState(false);
  const [extra, setExtra] = useState({}), [subjectOpen, setSubjectOpen] = useState(false), [hold, setHold] = useState('');
  const tail = useRef(null), pictures = useRef(new Map()); // the earlier text while it is shown; Content-ID -> address of the copy on the screen
  const sender = useRef(c?.draft.account), signature = useRef(c && signatureHtml(accountOf(c.draft.account))); // what the app put in, also when that account is gone

  // The text lives in the page while it is being written: filled once here, read back on every change.
  // Earlier text that is only shown keeps the look it came with, which the editor cannot show.
  const read = () => { const now = toMessage(text.current), end = tail.current; return (now === same.current.now ? same.current.source : end && now.endsWith(end.now) ? now.slice(0, -end.now.length) + end.source : now) + folded.current; };
  const settle = (source) => { same.current = { now: toMessage(text.current), source }; };
  useLayoutEffect(() => {
    const [source, quote] = splitQuote(find(id).draft.html || '');
    folded.current = quote;
    text.current.replaceChildren(toEditor(source).content);
    if (!text.current.firstElementChild) text.current.append(parse('<p><br></p>').content);
    settle(source);
    setQuoted(quote ? 'folded' : 'none');
    document.execCommand('defaultParagraphSeparator', false, 'p');
    showPictures();
    return () => { pictures.current.forEach((url) => URL.revokeObjectURL(url)); pictures.current.clear(); };
  }, []);
  /** The selection in the text, or where it was before the focus went elsewhere. */
  const here = () => {
    const el = text.current, s = getSelection();
    if (!el) return null;
    if (s.rangeCount && el.contains(s.anchorNode)) range.current = s.getRangeAt(0).cloneRange();
    return range.current && el.contains(range.current.commonAncestorContainer) ? range.current : null;
  };
  useEffect(() => {
    document.addEventListener('selectionchange', here);
    return () => document.removeEventListener('selectionchange', here);
  }, []);

  const select = (r) => { const s = getSelection(); s.removeAllRanges(); s.addRange(r); };
  /** Put the caret back where it was, or select `at`. A live caret is left alone. */
  const focusText = (at) => {
    const el = text.current, r = at || here();
    if (document.activeElement === el && !at && el.contains(getSelection().anchorNode)) return;
    if (document.activeElement !== el) el.focus({ preventScroll: true });
    if (r) select(r);
  };
  /** Remember the caret while a layer with its own fields is open. Call the result to go back to it. */
  const stay = () => { const r = document.activeElement === text.current && here()?.cloneRange(); return () => { if (r && text.current) focusText(r); }; };
  const placeAt = (offset) => { const el = text.current, r = document.createRange(); r.setStart(...(offset > 0 ? pointAt(el, offset) : [el.firstElementChild || el, 0])); return r; };
  const caretTo = (offset) => focusText(placeAt(offset));
  /** The caret at the end of the writer's own words: above the signature and the earlier message, and above the empty line that keeps the signature apart. */
  const endOfText = () => {
    const el = text.current, r = document.createRange(), up = (x) => x?.previousElementSibling, blank = (x) => !x.textContent.trim() && !x.querySelector('img, hr, table, li');
    let last = el.lastElementChild;
    while (last?.matches('[data-quote]') && up(last)) last = up(last);
    if (last?.matches('[data-signature]') && up(last)) { last = up(last); if (blank(last) && up(last)) last = up(last); }
    r.selectNodeContents(last || el); r.collapse(false); focusText(r);
  };
  const caretOffset = (r = getSelection().getRangeAt(0)) => { const w = document.createRange(); w.setStart(text.current, 0); w.setEnd(r.startContainer, r.startOffset); return w.toString().length; };
  const focusFirst = () => {
    const { draft } = find(id);
    if (carets.has(id)) { caretTo(carets.get(id)); carets.delete(id); }
    else if (!draft.to.length && (draft.kind === 'new' || draft.kind === 'forward' || !draft.kind)) api.current.to?.focus();
    else if (draft.kind === 'new' && !draft.subject.trim() && subject.current) subject.current.focus();
    else caretTo(0);
  };
  // Before the window is drawn: whoever types at once must not lose the first letters.
  useLayoutEffect(() => {
    if (!active) return;
    const inline = find(id).mode === 'inline', again = inline && begun.has(id);
    if (inline) begun.add(id);
    // A reply that comes back with its conversation leaves the focus where it is, often in the list. Only its caret is kept ready.
    if (!again) focusFirst(); else if (carets.has(id)) range.current = placeAt(carets.get(id));
    if (inline) root.current.scrollIntoView({ block: 'nearest' });
    return () => { if (inline && find(id)?.mode === 'inline' && range.current) carets.set(id, caretOffset(range.current)); };
  }, []);
  useEffect(() => { if (wanted === id && active) { wanted = null; range.current ? focusText() : focusFirst(); } });

  // When its account is removed the letter moves to another one, and the signature goes with it.
  useLayoutEffect(() => { if (c && state.accounts.length && sender.current !== c.draft.account) setAccount(accountOf(c.draft.account)); });

  // A reply can start before the message has all its text. The quote is completed when it comes.
  const original = c?.draft.replyTo && byId('messages', c.draft.replyTo)?.html;
  useLayoutEffect(() => { if (original) rework(() => requote(c.draft.kind, [quoteHtml(early(), c.draft.kind === 'forward')])); }, [original]);

  /** Apps: fetch the pictures the text names. Those of other people stay as blocked as they are in the message itself. */
  function showPictures() {
    if (!backend) return;
    const { draft } = find(id);
    for (const img of text.current.querySelectorAll('img[data-held]:not([src]):not([data-wait])')) {
      const at = img.dataset.held || img.dataset.remote || '', cid = /^cid:/i.test(at) && at.slice(4);
      if (cid && pictures.current.has(cid)) { img.src = pictures.current.get(cid); continue; }
      if (!cid && (!/^https?:/i.test(at) || img.closest('[data-quote]'))) continue;
      img.dataset.wait = '';
      (cid ? fileOf(draft, draft.inline?.find((f) => f.cid === cid)?.id || cid).catch(() => fileOf(draft, cid)) : backend.call('remotePicture', { url: at }).then(toBlob)).then((blob) => {
        if (!text.current) return;
        const url = pictures.current.get(at.replace(/^cid:/i, '')) || URL.createObjectURL(blob);
        pictures.current.set(at.replace(/^cid:/i, ''), url);
        delete img.dataset.wait; img.src = url;
      }, () => { delete img.dataset.wait; img.dataset.lost = ''; });
    }
  }

  if (!c) return null;
  const d = c.draft, inline = c.mode === 'inline', acc = accountOf(d.account), source = d.replyTo && byId('messages', d.replyTo);
  const edit = (patch) => { put(id, patch); if (error && FIELDS.some((f) => f in patch)) setError(null); };
  /** Which colour looks like this in the window at the moment? The browser sometimes writes down what it shows, not what was chosen. */
  const inkLike = (hex) => [...INKS, ['none']].find(([k]) => {
    const probe = root.current.appendChild(document.createElement('i')); probe.dataset.ink = k;
    const now = getComputedStyle(probe).color; probe.remove();
    return now === rgb(hex);
  });
  const changed = () => {
    // The name travels with a colour, so it can follow the light or dark theme. The browser may have copied another name along.
    for (const f of text.current.querySelectorAll('font[color], font[face]')) {
      if (f.closest('[data-quote]')) continue;
      const key = f.color === NO_INK ? 'none' : (INKS.find((x) => x[2] === f.color) || (f.color && !f.dataset.ink && inkLike(f.color)))?.[0];
      if (key) f.dataset.ink = key;
      if (key === 'none') f.removeAttribute('color'); else if (key) f.setAttribute('color', INKS.find(([k]) => k === key)[2]);
      f.removeAttribute('face');
    }
    // Joining lines makes the browser write down how they looked, in the colours of this window.
    for (const x of text.current.querySelectorAll('[style]')) if (x.style.backgroundColor !== HIGHLIGHT_RGB) x.removeAttribute('style'); else if (x.style.length > 1) x.setAttribute('style', `background-color: ${HIGHLIGHT_RGB}`);
    const now = read();
    if (now !== find(id)?.draft.html) put(id, { html: now });
  };
  /** Change the text for the writer. A message nobody has typed in still counts as untouched. */
  const rework = (fn, patch = {}) => {
    const before = find(id), fresh = before.mode === 'inline' ? untouched(before) : before.draft.html === before.initial;
    fn();
    const now = { ...patch, html: read() };
    if (Object.entries(now).some(([k, v]) => before.draft[k] !== v)) put(id, now, fresh ? { initial: now.html, start: { ...before.draft, ...now } } : {});
  };
  const exec = (cmd, value) => {
    focusText();
    const s = getSelection(), before = s.isCollapsed && /List$/.test(cmd) && caretOffset();
    document.execCommand('styleWithCSS', false, false);
    document.execCommand(cmd, false, value);
    // With nothing marked it is about what is typed next, which this command leaves as it is.
    if (cmd === 'removeFormat' && s.isCollapsed) {
      const m = marksAt(text.current);
      for (const [k, c] of [['bold', 'bold'], ['italic', 'italic'], ['underline', 'underline'], ['strike', 'strikeThrough']]) if (m[k]) document.execCommand(c);
      if (m.ink && m.ink !== 'none') document.execCommand('foreColor', false, NO_INK);
      if (m.mark) document.execCommand('hiliteColor', false, 'initial');
    }
    // Chrome can move the caret to the start of the line when it makes a list. Counting letters cannot tell the end of
    // one line from the empty line after it, so a caret that stayed where it was is left alone.
    if (before && caretOffset() !== before) caretTo(before);
    changed();
  };
  const insert = (t) => exec('insertHTML', t.innerHTML);
  const colour = (key) => exec('foreColor', INKS.find(([k]) => k === key)?.[2] || NO_INK);
  const onInput = () => {
    const el = text.current;
    if (!el.firstElementChild || (el.children.length === 1 && el.firstElementChild.nodeName === 'BR')) document.execCommand('formatBlock', false, 'p');
    changed();
  };

  const onClick = (e) => {
    const el = text.current, end = el.lastElementChild;
    if (e.target.closest('a')) e.preventDefault();
    // In the empty space below the signature the browser would go on writing inside the signature.
    if (e.target === el && end?.matches('[data-signature]') && e.clientY > end.getBoundingClientRect().bottom && getSelection().isCollapsed) endOfText();
  };
  const link = (anchor) => {
    const r = (here() || (caretTo(0), here())).cloneRange();
    const n = r.startContainer, old = (n.nodeType === 1 ? n : n.parentElement).closest('a[href]'), was = old ? old.textContent : r.toString();
    const box = r.getBoundingClientRect(), whole = () => { const w = document.createRange(); w.selectNode(old); return w; };
    openPopover(anchor || (box.top || box.left ? r : root.current.querySelector('.cz-tools')), (close) => html`<${LinkForm} text=${was} href=${old ? old.getAttribute('href').replace(/^mailto:/i, '') : /^(https?:|www\.)\S+$/i.test(was) ? was : ''}
      onRemove=${old && (() => { close(); focusText(whole()); exec('unlink'); })}
      onSave=${(href, label) => { close(); focusText(old ? whole() : r); label === was && !r.collapsed && !old ? exec('createLink', href) : insert(parse(`<a href="${esc(href)}">${esc(label)}</a>`)); }} />`, { label: 'Link', width: 300, cls: 'cz-pop', onClose: () => { if (text.current) focusText(r); } });
  };

  /** Take a picture into the message: { cid, url, alt }. Null when it cannot be shown in a text. */
  const takeIn = async (blob, name) => {
    const small = await pictureFor(blob);
    if (!small) return null;
    const a = await give(small, small === blob ? name : name.replace(/(\.\w{1,5})?$/, '.jpg')), cid = `${a.id}@${acc.email.split('@')[1] || 'mail'}`, now = find(id);
    if (!now || !text.current) { attachTo(id, d, [a]); return {}; } // the window was closed meanwhile
    const url = URL.createObjectURL(small);
    pictures.current.set(cid, url);
    put(id, { inline: [...(now.draft.inline || []), { ...a, cid }] });
    return { cid, url };
  };
  /** Pictures pasted along with a text come from a web page or another program. */
  const adopt = () => {
    const all = [...text.current.querySelectorAll('img[data-wait]:not([data-held])')].filter((x) => x.dataset.wait);
    if (all.length) bring(id, all.map((x) => ({ img: x, name: x.alt || 'Picture', type: 'image/png' })), async ({ img }) => {
      const from = img.dataset.wait;
      let made = null;
      try {
        const [, type, data] = /^data:([^;,]+);base64,(.+)$/is.exec(from) || [];
        made = await takeIn(toBlob(data ? { type, data } : await backend.call('remotePicture', { url: from })), 'picture.png');
      } finally { if (!made?.cid) img.remove(); }
      if (made?.cid) { img.src = made.url; img.dataset.held = `cid:${made.cid}`; delete img.dataset.wait; }
      if (text.current) changed();
    });
  };
  const addFiles = async (picked) => {
    if (backend) {
      const fine = [...picked].filter((f) => f.size <= MOST), big = [...picked].find((f) => f.size > MOST);
      if (big) toast(`“${big.name}” is too large to send by mail. Share it another way, for example with a link.`, { icon: 'triangle-alert', ms: 9000 });
      return bring(id, fine, async (f, x) => { const a = await give(f, f.name || 'Pasted file'); if (!x.off) attachTo(id, d, [a]); });
    }
    const list = await Promise.all([...picked].map(async (f) => ({ id: uid('a'), name: f.name || 'Pasted picture.png', size: f.size, type: f.type, ...(SHOWS.test(f.type) && f.size < KEEP_PICTURE && { dataUrl: await readUrl(f) }) })));
    const now = find(id);
    if (now && list.length) put(id, { attachments: [...now.draft.attachments, ...list] });
  };
  const addPicture = async (picked) => {
    if (backend) return bring(id, [...picked], async (f, x) => {
      const made = await takeIn(f.id ? await fileOf(d, f.id) : f, f.name || 'picture.png');
      if (made?.cid) { if (!x.off) insert(parse(`<img src="${made.url}" data-held="cid:${esc(made.cid)}" alt="${esc((f.name || '').replace(/\.\w+$/, ''))}">`)); }
      else if (!made) { attachTo(id, d, [f.id ? f : await give(f)]); toast(`${f.name} cannot be shown in the text, so it is attached`); }
    });
    for (const f of [...picked]) {
      const src = await pictureFor(f);
      if (!find(id)) return;
      if (src) insert(parse(`<img src="${src}" alt="${esc(f.name.replace(/\.\w+$/, ''))}">`));
      else { await addFiles([f]); toast(`${f.name} cannot be shown in the text, so it is attached`); }
    }
  };
  /** Apps: the system's own dialog. It copies the files, which takes a moment once it is closed. */
  const choose = async (images) => {
    const slow = () => setTimeout(() => setHold('Adding files'), 300);
    let timer = 0;
    const back = () => { timer ||= slow(); };
    addEventListener('focus', back);
    const list = await ask('attach', { multiple: true, images });
    removeEventListener('focus', back); clearTimeout(timer); setHold('');
    if (!list?.length) return;
    const shown = images ? list.filter((f) => SHOWS.test(f.type) && f.size < 60e6) : [], rest = list.filter((f) => !shown.includes(f));
    if (rest.length) attachTo(id, d, rest);
    if (shown.length) addPicture(shown);
  };
  const onPaste = (e) => {
    const from = e.clipboardData, rich = from.getData('text/html'), flat = from.getData('text/plain');
    e.preventDefault();
    if (from.files.length && !flat) {
      const shown = backend ? [...from.files].filter((f) => SHOWS.test(f.type)) : [], rest = [...from.files].filter((f) => !shown.includes(f));
      if (shown.length) addPicture(shown);
      if (rest.length) addFiles(rest);
    } else if (rich) { insert(toEditor(rich, { pasted: true, own: pictures.current })); if (backend) adopt(); }
    else exec('insertText', flat);
  };
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const drag = {
    onDragOver: (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!dropping) setDropping(true); } },
    onDragLeave: (e) => { if (!root.current.contains(e.relatedTarget)) setDropping(false); },
    onDrop: (e) => { if (hasFiles(e)) { e.preventDefault(); setDropping(false); addFiles(e.dataTransfer.files); } },
  };

  // --- account, reply type, earlier text ---
  const setAccount = (next) => rework(() => {
    const el = text.current, r = here(), caret = r ? caretOffset(r) : null, had = signature.current, any = signaturesIn(el).length > 0;
    const old = freeSignature(el, ownSignatures(had)), sign = toEditor(signatureHtml(next)).content;
    sender.current = next.id; signature.current = signatureHtml(next);
    if (old) {
      const top = document.createRange(), size = old.textContent.length;
      top.setStart(el, 0); top.setEndBefore(old);
      const above = top.toString().length, more = sign.textContent.length - size;
      if (sign.firstChild) old.replaceWith(sign); else old.remove();
      if (caret !== null) range.current = placeAt(caret >= above + size && caret > above ? caret + more : Math.min(caret, above));
    } else if (sign.firstChild && !had && !any) { const q = el.querySelector(':scope > [data-quote]'), add = parse('<p><br></p>').content; add.append(sign); q ? q.before(add) : el.append(add); }
  }, { account: next.id });
  const accountMenu = (e) => openMenu(e, state.accounts.map((a) => ({ id: a.id, label: html`<span class="cz-acc"><${ProviderMark} account=${a} size=${22} /><span><b class="clip">${a.label}</b><small class="clip">${a.email}</small></span></span>`, checked: a.id === acc.id, onClick: () => { setAccount(a); focusText(range.current); } })), { label: 'Send from', cls: 'cz-menu' });
  const showQuote = (show) => {
    const el = text.current, whole = read();
    if (show) { const source = folded.current; el.append(toEditor(source).content); folded.current = ''; keepTail(source); settle(whole); showPictures(); }
    else {
      const [own, quote] = splitQuote(whole);
      if (!quote) return;
      el.querySelector(':scope > [data-quote]').remove(); folded.current = quote; tail.current = null; settle(own);
    }
    setQuoted(show ? 'shown' : 'folded');
  };
  /** Remember what the earlier text on the screen was made from. */
  const keepTail = (source) => { const box = document.createElement('div'), node = text.current.querySelector(':scope > [data-quote]'); if (node) box.append(node.cloneNode(true)); tail.current = node && node === text.current.lastElementChild ? { now: toMessage(box), source } : null; };
  const early = () => ({ ...source, html: undefined }); // the message as it was before its text had come
  /** Put the quote for this kind of reply in the place of one the app made before. One the writer has edited stays. */
  const requote = (kind, olds = [...[source, early()].flatMap((m) => [quoteHtml(m), quoteHtml(m, true)]), splitQuote(find(id).initial || '')[1]]) => {
    const next = quoteHtml(source, kind === 'forward');
    if (folded.current) { if (olds.includes(folded.current)) folded.current = next; return; }
    const node = text.current.querySelector(':scope > [data-quote]');
    if (node && olds.some((x) => x && node.isEqualNode(toEditor(x).content.firstElementChild))) { node.replaceWith(toEditor(next).content); keepTail(next); showPictures(); }
  };
  const setKind = (kind) => {
    if (kind === d.kind) return;
    const now = find(id).draft, files = new Set((source.attachments || []).map((a) => a.id)), mine = now.attachments.filter((a) => !files.has(a.id));
    rework(() => requote(kind), { kind, ...changeKind(now, source, kind), attachments: kind === 'forward' ? [...(source.attachments || []), ...mine] : mine });
    setError(null); setExtra({}); seen.current = {};
    kind === 'forward' ? api.current.to.focus() : focusText();
  };
  const kindMenu = (e) => openMenu(e, [
    ...Object.entries(KINDS).map(([k, [label, icon]]) => ({ label, icon, checked: d.kind === k, disabled: !source, onClick: () => setKind(k) })), '-',
    { label: 'Edit subject', icon: 'pencil', onClick: () => { setSubjectOpen(true); setTimeout(() => subject.current?.focus()); } },
    { label: 'Open in a window', icon: 'maximize-2', onClick: popOut },
  ], { label: 'Reply type' });
  const popOut = () => {
    const r = here();
    if (r) carets.set(id, caretOffset(r));
    patchComposer(id, { mode: 'open' });
  };

  // --- templates, options ---
  /** What the writer wrote, without the signature and the earlier message. */
  const ownText = () => { const t = parse(toMessage(text.current)), sign = freeSignature(t.content, ownSignatures(signature.current)); sign?.remove(); t.content.querySelectorAll('[data-quote]').forEach((x) => x.remove()); return t.innerHTML; };
  const useTemplate = (t) => {
    if (!plain(ownText()) && !here()) caretTo(0);
    insert(toEditor(t.html)); showPictures();
    if (t.subject && !find(id).draft.subject.trim()) put(id, { subject: t.subject });
  };
  /** A template outlives this message, so it takes its pictures along. */
  const selfContained = async (source) => {
    const t = parse(source);
    if (backend) for (const img of t.content.querySelectorAll('img[src^="cid:"]')) { const src = await fileOf(d, img.getAttribute('src').slice(4)).then(readUrl).catch(() => null); if (src) img.setAttribute('src', src); else img.remove(); }
    return t.innerHTML;
  };
  const saveTemplate = async () => {
    const back = stay(), body = await selfContained(ownText().replace(/(<p><br><\/p>\s*)+$/, '')), name = await promptDialog({ title: 'Save as template', label: 'Template name', value: bareSubject(find(id)?.draft.subject) });
    back();
    if (name) transact(`Template "${name}" saved`, (t) => t.add('templates', { id: uid('tp'), name, subject: bareSubject(find(id)?.draft.subject), html: body }));
  };
  const templateItems = () => [
    ...(state.templates.length ? [{ heading: 'Insert template' }, ...state.templates.map((t) => ({ id: t.id, label: t.name, icon: 'file-text', onClick: () => useTemplate(t) })), '-'] : []),
    { label: 'Save this message as a template', icon: 'plus', disabled: !plain(ownText()), onClick: saveTemplate },
    { label: 'Manage templates', icon: 'settings-2', onClick: () => openSettings('templates') },
  ];
  const more = (e) => openMenu(e, [
    ...(root.current.offsetWidth < 440 ? [{ label: 'Insert picture', icon: 'image', onClick: () => (backend ? choose(true) : picture.current.click()) }, { label: 'Templates', icon: 'file-text', items: templateItems() }, '-'] : []),
    { heading: 'Importance' },
    { label: 'High', icon: 'triangle-alert', checked: d.importance === 'high', onClick: () => edit({ importance: 'high' }) },
    { label: 'Normal', icon: 'minus', checked: !['high', 'low'].includes(d.importance), onClick: () => edit({ importance: 'normal' }) },
    { label: 'Low', icon: 'arrow-down', checked: d.importance === 'low', onClick: () => edit({ importance: 'low' }) }, '-',
    { label: 'Ask for a read receipt', icon: 'mail-check', checked: !!d.readReceipt, onClick: () => edit({ readReceipt: !d.readReceipt }) },
  ], { label: 'Message options', alignEnd: true });
  const discard = () => { if (waiting.has(id)) save(id); closeCompose(id, { discard: true }); };

  // --- sending ---
  const ready = async () => {
    FIELDS.forEach((f) => api.current[f]?.commit());
    if (coming.get(id)?.length) { setHold('Waiting for files'); while (coming.get(id)?.length) await coming.get(id)[0].done; setHold(''); if (!find(id)) return false; }
    const now = find(id).draft, weight = weightOf(now), fail = (field, message) => { setError({ field, message }); api.current[field]?.focus(); return false; };
    if (!FIELDS.some((f) => now[f].length)) return fail('to', 'Add at least one recipient');
    const wrong = FIELDS.find((f) => now[f].some((p) => !valid(p.email)));
    if (wrong) return fail(wrong, `${now[wrong].find((p) => !valid(p.email)).email} is not a complete address`);
    if (!now.subject.trim() && !asked.current) {
      asked.current = true;
      if (!(await confirmDialog({ title: 'Send without a subject?', text: 'The subject line is empty.', ok: 'Send' }))) { setSubjectOpen(true); setTimeout(() => subject.current?.focus()); return false; }
    }
    if (state.settings.attachmentCheck && !now.attachments.length && !/<img/.test(ownText()) && MENTIONS_FILE.test(plain(ownText()))
      && !(await confirmDialog({ title: 'Send without an attachment?', text: 'Your message mentions an attachment, but no file is attached.', ok: 'Send' }))) { focusText(); return false; }
    if (backend && weight > LIMIT && !(await confirmDialog({ title: 'Send such a large message?', text: `It has ${fmtSize(weight)}. ${TOO_MUCH}, so it may come back.`, ok: 'Send anyway' }))) return false;
    return true;
  };
  const send = async (when) => {
    if (busy.current) return;
    busy.current = true;
    const ok = await ready();
    busy.current = false;
    if (ok && find(id)) sendCompose(id, when ? { at: when } : {});
  };
  const laterMenu = (e) => openMenu(e, [
    { heading: 'Send later' },
    ...laterPresets().map((p) => ({ id: p.id, label: p.label, hint: fmtWhen(p.at), icon: p.icon, onClick: () => send(p.at) })), '-',
    { label: 'Choose date and time', icon: 'calendar-clock', onClick: () => openDialog((close) => html`<${LaterDialog} close=${close} onPick=${send} />`, { label: 'Send later', width: 400, cls: 'cz-dialog', onClose: stay() }) },
  ], { label: 'Send later' });

  const onKeyDown = (e) => {
    const inText = text.current.contains(e.target), ctrl = (e.ctrlKey || e.metaKey) && !e.altKey, key = e.key.toLowerCase();
    if (ctrl && key === 'enter') { e.preventDefault(); send(); }
    else if (ctrl && !e.shiftKey && inText && 'biuk'.includes(key) && key.length === 1) { e.preventDefault(); e.stopPropagation(); key === 'k' ? link() : exec({ b: 'bold', i: 'italic', u: 'underline' }[key]); }
    else if (ctrl && key === 's') { e.preventDefault(); save(id); }
    else if (e.key === 'Tab' && inText && (on('insertUnorderedList') || on('insertOrderedList'))) { e.preventDefault(); e.stopPropagation(); exec(e.shiftKey ? 'outdent' : 'indent'); }
    // Letters typed here must not reach the app's shortcuts. Ctrl K outside the text still opens the commands.
    if (inline && !(ctrl && key === 'k')) e.stopPropagation();
  };

  const who = (field) => ({ id, field, draft: d, api, refused, error: error?.field === field && error.message, onEdit: edit });
  // Cc and Bcc stay once they have been shown, so removing the last name does not take the field away.
  const shown = seen.current, cc = (shown.cc ||= d.cc.length > 0 || !!extra.cc), bcc = (shown.bcc ||= d.bcc.length > 0 || !!extra.bcc);
  // Why it came back, until the address that was refused is gone from it.
  const failed = backend && byId('messages', d.id)?.sendStatus, refused = new Set(failed?.state === 'failed' ? failed.refused?.map((r) => r.address.toLowerCase()) : []);
  const why = failed?.state === 'failed' && (!refused.size || FIELDS.some((f) => d[f]?.some((x) => refused.has(x.email.toLowerCase())))) && failed.text;
  const saved = !waiting.has(id) && !going.has(id) && isSaved() && byId('messages', d.id)?.folder === 'drafts', late = (coming.get(id) || []).filter((x) => x.slow && !x.off);
  const from = html`<button type="button" class="cz-from" aria-label=${`Send from ${acc.email}`} aria-haspopup="menu" title="Send from" onClick=${accountMenu}><${ProviderMark} account=${acc} size=${20} /><span class="clip">${acc.email}</span><${Icon} n="chevron-down" size=${15} /></button>`;
  const [kindLabel, kindIcon] = KINDS[d.kind] || KINDS.reply;

  return html`<div ref=${root} class=${cx('compose', inline ? 'inline' : 'docked')} hidden=${hidden} role=${inline ? 'group' : undefined} aria-label=${inline ? kindLabel : undefined} onKeyDown=${onKeyDown} ...${drag}>
    <div class="cz-main"><div class="cz-top">
      ${inline ? html`<div class="cz-head"><button type="button" class="cz-kind" aria-haspopup="menu" title="Reply type" onClick=${kindMenu}><${Icon} n=${kindIcon} size=${17} /><span>${kindLabel}</span><${Icon} n="chevron-down" size=${15} /></button>${from}<${IconBtn} n="maximize-2" size=${16} label="Open in a window" onClick=${popOut} /></div>`
        : html`<div class="cz-row"><span class="cz-label" aria-hidden="true">From</span>${from}</div>`}
      ${why && html`<p class="cz-error" role="status"><${Icon} n="triangle-alert" size=${15} /><span>Not sent. ${why}</span></p>`}
      <${Recipients} label="To" ...${who('to')}>${(!cc || !bcc) && html`<div class="cz-add">${!cc && html`<button type="button" onClick=${() => setExtra({ ...extra, cc: true })}>Cc</button>`}${!bcc && html`<button type="button" onClick=${() => setExtra({ ...extra, bcc: true })}>Bcc</button>`}</div>`}<//>
      ${cc && html`<${Recipients} key="cc" label="Cc" autofocus=${extra.cc && !d.cc.length} ...${who('cc')} />`}
      ${bcc && html`<${Recipients} key="bcc" label="Bcc" autofocus=${extra.bcc && !d.bcc.length} ...${who('bcc')} />`}
      ${(!inline || subjectOpen) && html`<div class="cz-row"><label class="cz-label" for=${`${id}-subject`}>Subject</label><input ref=${subject} id=${`${id}-subject`} class="cz-subject" type="text" autocomplete="off" spellcheck=${true} autocapitalize="sentences" lang=${navigator.language} value=${d.subject} onInput=${(e) => edit({ subject: e.target.value })} onKeyDown=${(e) => { if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.isComposing) { e.preventDefault(); caretTo(0); } }} /></div>`}
      ${(d.importance === 'high' || d.importance === 'low' || d.readReceipt) && html`<div class="cz-flags">
        ${d.importance === 'high' && html`<span class="cz-flag high"><${Icon} n="triangle-alert" size=${15} />High importance<button type="button" aria-label="Remove high importance" onClick=${() => edit({ importance: 'normal' })}><${Icon} n="x" size=${14} /></button></span>`}
        ${d.importance === 'low' && html`<span class="cz-flag"><${Icon} n="arrow-down" size=${15} />Low importance<button type="button" aria-label="Remove low importance" onClick=${() => edit({ importance: 'normal' })}><${Icon} n="x" size=${14} /></button></span>`}
        ${d.readReceipt && html`<span class="cz-flag"><${Icon} n="mail-check" size=${15} />Read receipt<button type="button" aria-label="Remove read receipt" onClick=${() => edit({ readReceipt: false })}><${Icon} n="x" size=${14} /></button></span>`}</div>`}
    </div>
    <div class="cz-body" onMouseDown=${(e) => { if (e.target === e.currentTarget) { e.preventDefault(); endOfText(); } }}>
      <div ref=${text} class="cz-text" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Message" spellcheck=${true} autocapitalize="sentences" lang=${navigator.language} onInput=${onInput} onPaste=${onPaste} onClick=${onClick}></div>
      ${quoted !== 'none' && html`<button type="button" class="cz-earlier" aria-expanded=${String(quoted === 'shown')} onMouseDown=${(e) => e.preventDefault()} onClick=${() => showQuote(quoted === 'folded')}><${Icon} n="ellipsis" size=${16} />${quoted === 'shown' ? 'Fold earlier text' : 'Show earlier text'}</button>`}
    </div>
    ${(d.attachments.length > 0 || late.length > 0) && html`<ul class="cz-files scroll-y" aria-label="Attachments">${d.attachments.map((a) => html`<li key=${a.id}><${Thumb} a=${a} draft=${d} /><span><b class="clip" title=${a.name}>${a.name}</b><small class="num">${fmtSize(a.size)}</small></span><button type="button" class="cz-x" aria-label=${`Remove ${a.name}`} onClick=${() => edit({ attachments: find(id).draft.attachments.filter((x) => x.id !== a.id) })}><${Icon} n="x" size=${15} /></button></li>`)}
      ${late.map((x) => html`<li key=${x.key} class="cz-coming" role="status"><span class="cz-fi"><${Icon} n=${fileIcon(x.name, x.type)} size=${19} /></span><span><b class="clip" title=${x.name}>${x.name}</b><small>Adding</small></span><button type="button" class="cz-x" aria-label=${`Do not add ${x.name}`} onClick=${() => { x.off = true; redrawAll(); }}><${Icon} n="x" size=${15} /></button></li>`)}</ul>`}
    ${backend && weightOf(d) > LIMIT && html`<p class="cz-size" role="status"><${Icon} n="triangle-alert" size=${15} /><span>This message has ${fmtSize(weightOf(d))}. ${TOO_MUCH}.</span></p>`}</div>
    <div class="cz-foot">
      <${Toolbar} text=${text} exec=${exec} onLink=${link} onColour=${colour} />
      <div class="cz-send" onMouseDown=${(e) => e.preventDefault()}>
        <div class="cz-split"><${Btn} kind="send" icon="send" title="Send (Ctrl Enter)" onClick=${() => send()}>Send<//><button type="button" class="btn send" aria-label="Send later" aria-haspopup="menu" title="Send later" onClick=${laterMenu}><${Icon} n="chevron-down" size=${16} /></button></div>
        <${IconBtn} n="paperclip" label="Attach files" onClick=${() => (backend ? choose(false) : files.current.click())} />
        <${IconBtn} n="image" label="Insert picture" cls="cz-wide" onClick=${() => (backend ? choose(true) : picture.current.click())} />
        <${IconBtn} n="file-text" label="Templates" cls="cz-wide" aria-haspopup="menu" onClick=${(e) => openMenu(e, templateItems(), { label: 'Templates' })} />
        <${IconBtn} n="ellipsis" label="Message options" aria-haspopup="menu" onClick=${more} />
        <span class="cz-saved" role="status">${hold || (saved ? 'Saved' : backend && !isSaved() ? 'Not saved yet' : '')}</span>
        <${IconBtn} n="trash-2" label="Discard" onClick=${discard} />
      </div>
    </div>
    <input ref=${files} type="file" multiple hidden aria-label="Attach files" onChange=${(e) => { addFiles(e.target.files); e.target.value = ''; }} />
    <input ref=${picture} type="file" accept="image/*" multiple hidden aria-label="Insert picture" onChange=${async (e) => { const picked = [...e.target.files]; e.target.value = ''; await addPicture(picked); }} />
    ${dropping && html`<div class="cz-drop"><${Icon} n="paperclip" size=${22} />Drop files to attach them</div>`}
  </div>`;
}
/** The editor for one composer. The mail view shows it under a conversation when the mode is 'inline'. */
export const Composer = ({ id, ...rest }) => (find(id) ? html`<${Editor} key=${id} id=${id} ...${rest} />` : null);

// --- after sending ------------------------------------------------------------------------------
/** What happened to a message that did not simply go out, and the way on from there. For the place above its text. */
export function SendState({ message: m }) {
  const s = m.sendStatus, [busy, setBusy] = useState(false);
  if (!backend || (!s && m.folder !== 'outbox')) return null;
  const run = (job) => async () => { setBusy(true); try { await job(); } finally { setBusy(false); } };
  const btn = (label, job) => html`<${Btn} key=${label} small disabled=${busy} onClick=${run(job)}>${label}<//>`;
  const line = (icon, words, ...ways) => html`<p class="ban" role="status"><${Icon} n=${icon} /><span>${words}</span>${ways.some(Boolean) && html`<span class="cz-ways">${ways}</span>`}</p>`;
  const again = btn('Try again', () => settleSend(m, 'again')), edit = btn('Edit', () => takeBack(m)), done = btn('OK', () => transact(null, (t) => t.set('messages', m.id, { sendStatus: null })));
  if (!s) return m.sendAt > Date.now() ? line('send', 'Goes out in a moment.', btn('Undo', () => takeBack(m))) : line('send', 'Going out now.');
  if (s.state === 'waiting') return line('clock', s.text, again, edit);
  if (s.state === 'checking') return line('refresh-cw', s.text);
  if (s.state === 'unsure') return line('circle-help', s.text, btn('It was sent', () => settleSend(m, 'sent')), btn('Send again', () => settleSend(m, 'again')), btn('Edit', () => settleSend(m, 'edit')));
  if (s.state === 'failed') return line('triangle-alert', `Not sent. ${s.text}`, btn('Edit', () => editDraft(m)), btn('Try again', () => sendNow(m)));
  if (s.state === 'partial') return line('triangle-alert', s.text, s.refused?.length > 0 && btn('Correct the address', () => writeAgain(m, s.refused.map((r) => ({ name: '', email: r.address })))), done);
  return line('info', s.text, done);
}

// --- docked windows -----------------------------------------------------------------------------
const FULL = 540, BAR = 220, MORE = 64, GAP = 12;
const used = new Map(); // when each window was last worked in; the latest ones get the room
let clock = 0;
const lastUsed = (c) => { if (!used.has(c.id)) used.set(c.id, ++clock); return used.get(c.id); };
const titleOf = (c) => c.draft.subject.trim() || 'New message';
function restore(id) {
  used.set(id, ++clock);
  wanted = id;
  patchComposer(id, { mode: find(id).mode === 'max' ? 'max' : 'open' });
}
const setMax = (id, on) => { used.set(id, ++clock); wanted = id; setUI({ composers: ui.composers.map((c) => (c.id === id ? { ...c, mode: on ? 'max' : 'open' } : c.mode === 'max' ? { ...c, mode: 'open' } : c)) }); };

/** Share the width out: the most recent open window first, then title bars, then a button for the rest. */
function arrange(list, room, phone) {
  const show = new Map(), rows = list.filter((c) => phone || c.mode !== 'max').sort((a, b) => lastUsed(b) - lastUsed(a));
  list.forEach((c) => show.set(c.id, 'max'));
  const width = phone ? room : Math.min(FULL, room - (rows.length > 1 ? MORE + GAP : 0)), rest = [];
  let left = room, full = 0;
  for (const c of rows) {
    const others = rows.length - full - 1, need = width + (full ? GAP : 0);
    if (c.mode !== 'min' && (phone ? !full : left - need >= (others ? MORE + GAP : 0))) { show.set(c.id, 'open'); left -= need; full++; } else rest.push(c);
  }
  if (phone) rest.forEach((c) => show.set(c.id, !full && rest.length === 1 ? 'bar' : 'none'));
  else {
    const gap = full ? GAP : 0, all = rest.length * (BAR + GAP) - (full ? 0 : GAP) <= left, fit = all ? rest.length : Math.max(0, Math.floor((left - gap - MORE) / (BAR + GAP)));
    rest.forEach((c, i) => show.set(c.id, i < fit ? 'bar' : 'none'));
  }
  return { show, width, more: phone && full ? [] : rest.filter((c) => show.get(c.id) === 'none') };
}

function Window({ id, show, width, phone }) {
  const c = useComposer(id), ref = useRef(), opener = useRef(document.activeElement), up = show === 'open' || show === 'max';
  // When the window goes, the focus returns to where it was opened from.
  useEffect(() => () => setTimeout(() => { if (document.activeElement === document.body && opener.current?.isConnected) opener.current.focus({ preventScroll: true }); }), []);
  // On a phone the window follows the space above the on-screen keyboard.
  useEffect(() => {
    const v = window.visualViewport, el = ref.current;
    if (!phone || !up || !v) return;
    const fit = () => { el.style.setProperty('--vh', `${v.height}px`); el.style.setProperty('--vt', `${v.offsetTop}px`); };
    fit(); v.addEventListener('resize', fit); v.addEventListener('scroll', fit);
    return () => { v.removeEventListener('resize', fit); v.removeEventListener('scroll', fit); };
  }, [phone, up]);
  if (!c) return null;
  const minimise = () => { patchComposer(id, { mode: 'min' }); setTimeout(() => ref.current?.querySelector('.cz-title').focus()); };
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && up) { e.preventDefault(); show === 'max' && !phone ? setMax(id, false) : minimise(); }
    if (e.key === 'Tab' && !e.defaultPrevented && (show === 'max' || phone)) {
      const all = [...ref.current.querySelectorAll('button:not([disabled]):not([tabindex="-1"]), input:not([hidden]), [contenteditable]')].filter((x) => x.offsetParent), end = e.shiftKey ? all[0] : all.at(-1);
      if (document.activeElement === end) { e.preventDefault(); (e.shiftKey ? all.at(-1) : all[0]).focus(); }
    }
    if (!((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) e.stopPropagation();
  };
  return html`<section ref=${ref} class=${cx('cwin', `is-${show}`, phone && 'phone')} hidden=${show === 'none'} role="dialog" aria-label=${titleOf(c)} aria-modal=${show === 'max' || (phone && up) ? 'true' : undefined} style=${{ '--w': `${width}px` }} onfocusin=${() => used.set(id, ++clock)} onKeyDown=${onKeyDown} onDragOver=${(e) => e.preventDefault()} onDrop=${(e) => { if (!e.target.closest('.compose')) e.preventDefault(); }}>
    <header class="cz-bar">
      <button type="button" class="cz-title" aria-expanded=${String(up)} title=${up ? 'Minimise' : 'Open'} onClick=${() => (up ? minimise() : restore(id))}><span class="clip">${titleOf(c)}</span></button>
      ${up && html`<${IconBtn} n="minus" label="Minimise" kbd="Esc" onClick=${minimise} />`}
      ${up && !phone && html`<${IconBtn} n=${show === 'max' ? 'minimize-2' : 'maximize-2'} size=${16} label=${show === 'max' ? 'Back to a small window' : 'Full size'} onClick=${() => setMax(id, show !== 'max')} />`}
      <${IconBtn} n="x" label="Close" onClick=${() => closeCompose(id)} />
    </header>
    <${Composer} id=${id} active=${up} hidden=${!up} />
  </section>`;
}
/** All floating compose windows, drawn once by the shell. */
export function ComposeDock() {
  const { ui } = useApp(), phone = useMedia(PHONE), [, resized] = useReducer((n) => n + 1, 0);
  useEffect(() => { addEventListener('resize', resized); return () => removeEventListener('resize', resized); }, []);
  const list = ui.composers.filter((c) => c.mode !== 'inline'), { show, width, more } = arrange(list, innerWidth - (phone ? 16 : 88), phone);
  // A window that had to make room stays minimised, so closing or minimising the newest one shows the mail again.
  const squeezed = list.filter((c) => c.mode !== 'min' && /bar|none/.test(show.get(c.id))).map((c) => c.id);
  useEffect(() => { if (squeezed.length) setUI({ composers: ui.composers.map((c) => (squeezed.includes(c.id) ? { ...c, mode: 'min' } : c)) }); }, [squeezed.join()]);
  if (!list.length) return null;
  const max = !phone && list.find((c) => c.mode === 'max');
  return html`<div class=${cx('cdock', phone && 'phone')}>
    ${max && html`<div key="scrim" class="cz-scrim" onMouseDown=${(e) => { e.preventDefault(); setMax(max.id, false); }}></div>`}
    ${more.length > 0 && html`<button key="more" type="button" class="cz-more" aria-haspopup="menu" aria-label=${`${more.length} more ${more.length === 1 ? 'message' : 'messages'} being written`} title="More messages being written" onClick=${(e) => openMenu(e, more.map((c) => ({ id: c.id, label: titleOf(c), icon: 'file-pen', onClick: () => restore(c.id) })), { label: 'Messages being written' })}><${Icon} n="file-pen" size=${17} /><span class="num">${more.length}</span></button>`}
    ${list.map((c) => html`<${Window} key=${c.id} id=${c.id} show=${show.get(c.id)} width=${width} phone=${phone} />`)}
  </div>`;
}

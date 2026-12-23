// Plain text: as HTML, and the one line that stands for a message in the list.
import { escape, toText } from './html.js';

const TRAIL = new Set('.,;:!?\'"*_~');
/** Web and mail addresses in a text become links. Input is plain, output is escaped. */
export function linkify(text) {
  const re = /\b(?:https?:\/\/|www\.)[^\s<>"\u00a0]{1,2000}|\b[\w.+%-]{1,64}@[\p{L}\p{N}](?:[\p{L}\p{N}.-]{0,250}[\p{L}\p{N}])?\.[\p{L}]{2,24}\b/giu;
  let out = '', at = 0;
  for (const m of text.matchAll(re)) {
    let hit = m[0];
    while (hit && (TRAIL.has(hit.at(-1)) || (hit.endsWith(')') && !hit.includes('(')) || (hit.endsWith(']') && !hit.includes('[')))) hit = hit.slice(0, -1);
    if (!hit) continue;
    const web = /^(https?:|www\.)/i.test(hit), href = web ? (/^www/i.test(hit) ? `https://${hit}` : hit) : `mailto:${hit}`;
    out += `${escape(text.slice(at, m.index))}<a href="${escape(href)}">${escape(hit)}</a>`;
    at = m.index + hit.length;
  }
  return out + escape(text.slice(at));
}
const spaces = (s) => s.replace(/^ +| {2,}/g, (x) => '\u00a0'.repeat(x.length - 1) + ' ');
const WROTE = /^(on|am|le|el|il|op|den|em|w dniu|dne)\b.{4,300}(wrote|schrieb|écrit|a écrit|escribió|ha scritto|schreef|skrev|escreveu|napisał\(?a?\)?|napsal\(?a?\)?)\s*:?\s*$/i;
const depthOf = (l) => { let n = 0, i = 0; while (l[i] === '>') { n++; i++; if (l[i] === ' ' && l[i + 1] === '>') i++; } return n; };

/** A plain letter as HTML: paragraphs, links, quotes. The earlier message at the end is marked, so the app can fold it. */
export function fromText(text, { fold = true } = {}) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').split('\n');
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  let quote = lines.length;
  if (fold) { // the quoted lines at the very end, with "… wrote:" above them
    let i = lines.length;
    while (i > 0 && (lines[i - 1][0] === '>' || !lines[i - 1].trim())) i--;
    while (i < lines.length && !lines[i].trim()) i++;
    let from = i;
    for (let up = i - 1, seen = ''; up >= 0 && up > i - 5; up--) { seen = `${lines[up].trim()} ${seen}`.trim(); if (seen.length < 1000 && WROTE.test(seen)) { from = up; break; } }
    if (i < lines.length && lines.slice(0, from).some((l) => l.trim())) quote = from;
  }
  const own = render(lines.slice(0, quote)), rest = quote < lines.length ? `<div data-quote>${render(lines.slice(quote))}</div>` : '';
  return own + rest;
}
function render(lines) {
  let out = '', depth = 0, para = [];
  const flush = () => { if (para.length) out += `<p>${para.join('<br>')}</p>`; para = []; };
  for (const line of lines) {
    const d = Math.min(depthOf(line), 12), rest = d ? line.replace(/^(> ?){1,12}/, '') : line;
    if (d !== depth) { flush(); out += d > depth ? '<blockquote>'.repeat(d - depth) : '</blockquote>'.repeat(depth - d); depth = d; }
    if (rest.trim()) para.push(spaces(linkify(rest.trimEnd()))); else flush();
  }
  flush();
  return out + '</blockquote>'.repeat(depth);
}

// --- the preview line ---------------------------------------------------------------------------
const PADDING = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufffc]+/g;
const ORIGINAL = /^[-_=*\s]*(original message|forwarded message|begin forwarded message|ursprüngliche nachricht|weitergeleitete nachricht|message d'origine|message transféré|mensaje original|mensaje reenviado|messaggio originale|messaggio inoltrato|oorspronkelijk bericht|doorgestuurd bericht|mensagem original|mensagem encaminhada)[-_=*:\s]*$/i;
const HEADER = /^\*?(from|sent|date|to|cc|subject|von|gesendet|datum|an|betreff|de|envoyé|à|objet|para|asunto|enviado|da|inviato|a|oggetto|van|verzonden|aan|onderwerp|reply-to)\s*:\*?\s/i;
const CHROME = /(view|read|open|see|show)\b.{0,30}\b(in|on|online).{0,20}(browser|web|online)|\b(im|in) browser (anzeigen|öffnen|ansehen)|(voir|afficher|consulter).{0,30}(navigateur|en ligne)|(ver|abrir).{0,30}navegador|online.{0,10}bekijken|nel browser|having trouble (viewing|reading)|^\s*(unsubscribe|abmelden)\s*$/i;

/** One line of at most `max` letters that says what the message says: no quotes, addresses, padding or decoration. */
export function previewOf(text, max = 220) {
  const lines = String(text ?? '').slice(0, 20000).replace(PADDING, '').replace(/\r\n?/g, '\n').split('\n');
  const own = [], later = [];
  let into = own, headers = 0;
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i].trim();
    if (!l || l[0] === '>') continue;
    if (/^--$/.test(l) && own.length) break; // the signature
    if (ORIGINAL.test(l) || /^_{20,}$/.test(l)) { into = later; headers = 8; continue; }
    if (WROTE.test(l) || (/^(on|am|le|el|il|op|den)\b/i.test(l) && l.length > 20 && WROTE.test(`${l} ${(lines[i + 1] || '').trim()}`))) { if (!WROTE.test(l)) i++; into = later; headers = 0; continue; }
    if (HEADER.test(l) && (headers > 0 || (HEADER.test((lines[i + 1] || '').trim()) && HEADER.test((lines[i + 2] || '').trim())))) { into = later; headers = 8; continue; }
    headers--;
    l = l.replace(/[<([]?\bhttps?:\/\/[^\s>)\]]{1,2000}[>)\]]?/gi, ' ').replace(/\[(cid|image|bild|photo):[^\]]{0,300}\]/gi, ' ').replace(/<mailto:[^>]{0,300}>/gi, ' ').replace(/[*_=~#|•·–—-]{3,}/g, ' ').replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?![\p{L}\p{N}])/gu, '$1').replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(l) || (l.length < 120 && CHROME.test(l))) continue;
    into.push(l);
    if (into === own && own.reduce((n, x) => n + x.length, 0) > max) break;
  }
  return shorten((own.length ? own : later).join(' '), max);
}
export function shorten(s, max) {
  const text = s.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max).replace(/[\ud800-\udbff]$/, ''), space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:–-]{1,5}$/, '')}…`;
}
/** The preview of an HTML text, also when only its beginning is there. */
export const previewOfHtml = (html, max) => previewOf(toText(html, { hidden: true, limit: 20000 }).replace(/\n{2,}/g, '\n'), max);

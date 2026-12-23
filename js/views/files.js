// The files of a message: the tiles below its text, what can be done with them, and the window that shows them.
import { html, Icon, IconBtn, Btn, Empty, DialogHead, openMenu, openDialog, fmtSize, fileIcon, useState, useEffect } from '../lib/ui.js';
import { MailBody, fileOf, addressOf, bytesOf } from '../lib/mailbody.js';
import { fmtFull } from '../lib/dates.js';
import { pictureUrl } from '../data/pictures.js';
import { backend, platform } from '../backend.js';
import { reasonOf } from '../live.js';
import * as act from '../actions.js';

const typeOf = (a) => String(a.type || '').toLowerCase(), named = (a, re) => re.test(a.name || '');
/** What the app shows by itself: 'picture', 'text' or 'mail'. Everything else opens in the program for it. */
export const shownAs = (a) => (/^image\/(png|jpe?g|gif|webp|bmp|avif|x-icon)$/.test(typeOf(a)) || (/^(|image\/.*|application\/octet-stream)$/.test(typeOf(a)) && named(a, /\.(png|jpe?g|gif|webp|bmp|avif)$/i)) ? 'picture'
  : typeOf(a) === 'message/rfc822' ? 'mail'
  : (typeOf(a) === 'text/plain' && !named(a, /\.(csv|tsv|ics|vcf|html?)$/i)) || named(a, /\.(txt|md|log|json|xml|ini|ya?ml)$/i) ? 'text' : null);
/** Bytes as text: with a mark at the start as it says, else UTF-8, else the old Western letters. */
export function textOf(bytes) {
  const mark = { 'ff,fe': 'utf-16le', 'fe,ff': 'utf-16be' }[[...bytes.slice(0, 2)].map((x) => x.toString(16)).join()];
  if (mark) return new TextDecoder(mark).decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}
/** Write to an address that was clicked in a message. */
export const writeTo = (account) => ({ to, cc, bcc = [], subject, body }) => { const people = (l) => l.map((email) => ({ name: '', email })); act.openCompose({ to: people(to), cc: people(cc), bcc: people(bcc), subject, account, ...(body && { body: act.textHtml(body) }) }); };

// --- what is going on with a file -----------------------------------------------------------------------
const work = new Map(), heard = new Set(); // 'message/file' -> { word, since, done, total, error, again }
const keyOf = (m, a) => `${m.id}/${a.id}`;
const tell = (key, patch) => { if (patch) work.set(key, { ...work.get(key), ...patch }); else work.delete(key); heard.forEach((f) => f()); };
backend?.on('file', ({ message, attachment, done, total }) => { const key = `${message}/${attachment}`; if (work.get(key)?.word) tell(key, { done, total }); });
function useWork() {
  const [, set] = useState(0);
  useEffect(() => { const f = () => set((n) => n + 1); heard.add(f); return () => heard.delete(f); }, []);
  return work;
}
const amount = (w) => (w.total > 0 && w.done < w.total ? `${fmtSize(w.done)} of ${fmtSize(w.total)}` : '');
/** Do something with a file and tell about it beside the file. Resolves undefined when it did not work. */
async function run(m, a, again, word, job) {
  const key = keyOf(m, a);
  if (work.get(key)?.word) return undefined;
  tell(key, { word, again, error: null, done: 0, total: 0 });
  const slow = setTimeout(() => tell(key, { slow: true }), 300);
  try { const r = await job(); tell(key, null); return r; } catch (e) { tell(key, e.code === 'cancelled' ? null : { word: null, slow: false, error: reasonOf(e), refused: e.code === 'refused' }); return undefined; } finally { clearTimeout(slow); }
}
const engine = (method, m, a) => backend.call(method, { message: m.id, attachment: a.id });
const WAYS = {
  open: (m, a) => run(m, a, 'open', 'Opening', () => engine('openFile', m, a)),
  save: (m, a) => run(m, a, 'save', 'Saving', () => engine('saveFile', m, a)),
  share: (m, a) => run(m, a, 'share', 'Getting it ready', () => engine('shareFile', m, a)),
};
/** One after the other, because each of them asks where to put it. Stops when one is not saved. */
async function saveAll(m, files) { for (const a of files) { const r = await WAYS.save(m, a); if (!r || r.saved === false) return; } }

// --- the window ------------------------------------------------------------------------------------------
const LONG = 200000; // letters of a text file that are shown
/** An attached message, read only. Its own files are named: they are in the file that can be saved. */
function Letter({ mail, account, close }) {
  const [images, setImages] = useState(false), list = (l) => (l || []).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email)).join(', ');
  const line = (k, v) => v && html`<tr><th scope="row">${k}</th><td>${v}</td></tr>`;
  return html`<div class="page letter"><h3>${mail.subject || '(no subject)'}</h3>
    <table class="kv"><tbody>${line('From', list(mail.from ? [mail.from] : []))}${line('To', list(mail.to))}${line('Cc', list(mail.cc))}${line('Date', mail.date && fmtFull(mail.date))}${line('Files', mail.files?.length > 0 && mail.files.map((f) => `${f.name}, ${fmtSize(f.size || 0)}`).join('; '))}</tbody></table>
    ${!images && /data-remote=/.test(mail.html || '') && html`<p class="ban rest"><span>Pictures are blocked so the sender cannot see that you opened this.</span><${Btn} small onClick=${() => setImages(true)}>Show pictures<//></p>`}
    <${MailBody} html=${mail.html || ''} designed=${!!mail.designed} images=${images} onMailto=${(x) => { close(); writeTo(account)(x); }} /></div>`;
}
/** The file on the screen: fetched when it is looked at. */
function Shown({ m, a, close }) {
  const [got, setGot] = useState(null), [error, setError] = useState(null), [turn, setTurn] = useState(0), busy = useWork().get(`show ${keyOf(m, a)}`), what = shownAs(a);
  useEffect(() => {
    let live = true, url = null;
    const key = `show ${keyOf(m, a)}`, off = backend.on('file', (x) => { if (live && x.message === m.id && x.attachment === a.id) tell(key, { done: x.done, total: x.total }); }), slow = setTimeout(() => tell(key, { slow: true }), 300);
    setGot(null); setError(null);
    fileOf(m.id, a.id, () => live).then((r) => {
      if (!live) return;
      if (what === 'picture') { if (!/^image\/(?!svg)/.test(r.type)) throw Object.assign(new Error('This picture is damaged, or of a kind that cannot be shown here.'), { code: 'type' }); url = addressOf(r); setGot({ url }); } else if (what === 'mail' && r.mail) setGot({ mail: r.mail });
      else { const text = textOf(bytesOf(r.data)); setGot({ text: text.slice(0, LONG), more: text.length > LONG }); }
    }).catch((e) => { if (live) setError({ text: reasonOf(e), again: !['type', 'toobig', 'notfound'].includes(e.code) }); }).finally(() => { clearTimeout(slow); tell(key, null); });
    return () => { live = false; off(); clearTimeout(slow); tell(key, null); if (url) URL.revokeObjectURL(url); };
  }, [a.id, turn]);
  if (error) return html`<${Empty} title="This file cannot be shown" text=${error.text}>${error.again ? html`<${Btn} onClick=${() => setTurn(turn + 1)}>Try again<//>` : html`<${Btn} icon="download" onClick=${() => WAYS.save(m, a)}>Save<//>`}<//>`;
  if (!got) return html`<p class="loading" role="status">${busy?.slow && `Loading ${amount(busy) || a.name}`}</p>`;
  if (got.url) return html`<img src=${got.url} alt=${a.name} onError=${() => setError({ text: 'This picture is damaged, or of a kind that cannot be shown here.' })} />`;
  if (got.mail) return html`<${Letter} mail=${got.mail} account=${m.account} close=${close} />`;
  return html`<div class="page"><pre class="plain">${got.text || 'This file is empty.'}</pre>${got.more && html`<p class="ban rest"><span>This file is long. You see its beginning. Save it or open it to read all of it.</span></p>`}</div>`;
}
const ELSEWHERE = `Open in another ${platform === 'android' ? 'app' : 'program'}`;
function AttachmentView({ m, files, start, close }) {
  const [i, setI] = useState(start), a = files[i], w = useWork().get(keyOf(m, a));
  const src = a.dataUrl || (a.picture && pictureUrl(a.picture));
  const key = (e) => { if (e.key === 'ArrowRight' && i < files.length - 1) setI(i + 1); if (e.key === 'ArrowLeft' && i) setI(i - 1); };
  return html`<div class="viewer" onKeyDown=${key}><${DialogHead} title=${a.name} onClose=${close}><small class="num">${fmtSize(a.size)}</small>${files.length > 1 && html`<${IconBtn} n="chevron-left" label="Previous file" disabled=${!i} onClick=${() => setI(i - 1)} /><span class="num">${i + 1} of ${files.length}</span><${IconBtn} n="chevron-right" label="Next file" disabled=${i === files.length - 1} onClick=${() => setI(i + 1)} />`}
    ${backend && html`<${IconBtn} n="external-link" label=${ELSEWHERE} onClick=${() => WAYS.open(m, a)} /><${IconBtn} n="download" label="Save" onClick=${() => WAYS.save(m, a)} />${platform === 'android' && html`<${IconBtn} n="send-horizontal" label="Share" onClick=${() => WAYS.share(m, a)} />`}`}<//>
    ${(w?.error || w?.slow) && html`<p class="ban rest vnote" role="status"><span>${w.error || `${w.word} ${amount(w)}`}</span></p>`}
    <div class="vbody" tabindex="-1" data-autofocus>${backend ? html`<${Shown} key=${a.id} m=${m} a=${a} close=${close} />` : src ? html`<img src=${src} alt=${a.name} />` : a.preview ? html`<div class="page" key=${a.id}><${MailBody} html=${a.preview} designed images /></div>` : html`<${Empty} title="No preview for this file" text=${`${a.name}, ${fmtSize(a.size)}`} />`}</div></div>`;
}
const viewFile = (m, files, a) => openDialog((close) => html`<${AttachmentView} m=${m} files=${files} start=${files.indexOf(a)} close=${close} />`, { label: a.name, width: 900, cls: 'wideview' });

// --- the tiles -------------------------------------------------------------------------------------------
const TINY = 1.5e6; // pictures up to this size show themselves on their tile
function Face({ m, a }) {
  const [url, setUrl] = useState(null), own = a.dataUrl || (a.picture && pictureUrl(a.picture)), small = !!backend && !own && shownAs(a) === 'picture' && a.size > 0 && a.size <= TINY;
  useEffect(() => {
    if (!small) return undefined;
    let live = true, made = null;
    fileOf(m.id, a.id, () => live).then((r) => { if (live && /^image\/(?!svg)/.test(r.type)) setUrl(made = addressOf(r)); }, () => {}); // without it there is the symbol
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [m.id, a.id, small]);
  const src = own || url;
  return src ? html`<img src=${src} alt="" onError=${() => setUrl(null)} />` : html`<span class="fi"><${Icon} n=${shownAs(a) === 'mail' ? 'mail' : fileIcon(a.name, a.type)} size=${22} /></span>`;
}
function Tile({ m, a, files }) {
  const w = useWork().get(keyOf(m, a)), shown = files.filter((x) => shownAs(x)), can = shownAs(a);
  const open = () => (can ? viewFile(m, shown, a) : WAYS.open(m, a)), way = (id) => () => WAYS[id](m, a);
  const menu = (e) => openMenu(e, [
    can && { label: 'Show', icon: 'eye', onClick: open }, { label: ELSEWHERE, icon: 'external-link', onClick: way('open') }, { label: 'Save', icon: 'download', onClick: way('save') },
    platform === 'android' && { label: 'Share', icon: 'send-horizontal', onClick: way('share') },
  ].filter(Boolean), { label: a.name, alignEnd: true });
  return html`<li class="file"><div class="tile"><button type="button" onClick=${open} title=${a.name}><${Face} m=${m} a=${a} /><span><b class="clip">${a.name}</b><small class="num" role="status">${w?.slow && w.word ? `${w.word} ${amount(w)}` : fmtSize(a.size || 0)}</small></span></button>
    <${IconBtn} n="ellipsis-vertical" size=${17} label=${`More for ${a.name}`} aria-haspopup="menu" onClick=${menu} /></div>
    ${w?.error && html`<p class="ferr" role="alert"><span>${w.error}</span><button type="button" onClick=${way(w.refused ? 'save' : w.again)}>${w.refused ? 'Save' : 'Try again'}</button><button type="button" onClick=${() => tell(keyOf(m, a), null)}>Close</button></p>`}</li>`;
}
export function Attachments({ m, files }) {
  if (!backend) return html`<ul class="files" aria-label="Attachments">${files.map((a) => html`<li key=${a.id}><button type="button" onClick=${() => viewFile(m, files, a)}><${Face} m=${m} a=${a} /><span><b class="clip">${a.name}</b><small class="num">${fmtSize(a.size)}</small></span></button></li>`)}</ul>`;
  return html`<ul class="files" aria-label="Attachments">${files.map((a) => html`<${Tile} key=${a.id} m=${m} a=${a} files=${files} />`)}</ul>
    ${files.length > 1 && html`<p class="fall"><${Btn} small icon="download" onClick=${() => saveAll(m, files)}>Save all ${files.length} files<//></p>`}`;
}

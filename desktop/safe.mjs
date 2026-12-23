// The checks that keep files and links from outside harmless. No Electron in here, so they can be tested.
import { basename } from 'node:path';

// Types that can run something, or make Windows fetch something. They can be saved, never opened from the app.
const RUNS = /\.(accd[aer]|ade|adp|appinstaller|application|appref-ms|appx|appxbundle|bat|cab|chm|cmd|com|cpl|diagcab|dll|exe|gadget|hlp|hta|img|inf|ins|iso|isp|jar|jnlp|js|jse|library-ms|lnk|mad|maf|mda|mdb|mde|mdt|mdw|mdz|msc|msh\d?|mshxml|msi|msix|msixbundle|msp|mst|ops|pif|pl|ppam?|ppkg|ps\d?(xml)?|psc\d|psd1|psm1|py[co]?|pyzw?|pyw|rbw?|ahk|rdp|reg|scf|scr|sct|search-ms|searchconnector-ms|settingcontent-ms|shb|shs|svg|sys|theme|themepack|udl|url|vb|vbe|vbs|vhdx?|vsto|vxd|wcx|website|wll|ws|wsb|wsc|wsf|wsh|xbap|xlam?|xll|xnk)$/i;
export const canRun = (name) => RUNS.test(name) || !/\.[a-z0-9]{1,12}$/i.test(name);

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³])(\..*)?$/i;
/** A name from a message, made fit for this computer: no folders, no hidden or direction changing characters, no device names. */
export function safeName(name) {
  let n = basename(String(name || '').replace(/[\\/]/g, '_'))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb<>:"|?*]/g, '_').replace(/\s{4,}/g, ' ').replace(/^[\s.]+(?=\S)/, '').replace(/[. ]+$/, '').trim();
  if (n.length > 150) { const end = /\.[^.]{1,12}$/.exec(n)?.[0] || ''; n = n.slice(0, 150 - end.length) + end; }
  if (!n) n = 'file';
  return RESERVED.test(n) ? `_${n}` : n;
}

export const isWeb = (url) => { try { const u = new URL(url); return ['https:', 'http:'].includes(u.protocol) ? !!u.hostname : u.protocol === 'mailto:'; } catch { return false; } };

/** What a mailto: link asks for. Attachments named in a link are ignored: a web page must not be able to add files. */
export function readMailto(text) {
  let url; try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'mailto:') return null;
  const plain = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  // Not URLSearchParams: in a mail address "+" is a plus, not a space.
  const q = {};
  for (const part of url.search.slice(1).split('&')) { const i = part.indexOf('='), k = plain(i < 0 ? part : part.slice(0, i)).toLowerCase(); if (['to', 'cc', 'bcc', 'subject', 'body'].includes(k)) q[k] = (q[k] ? `${q[k]}${k === 'body' ? '\n' : ','}` : '') + plain(i < 0 ? '' : part.slice(i + 1)); }
  const list = (s) => String(s || '').split(',').map((x) => x.replace(/[\r\n\0]/g, '').trim()).filter(Boolean).slice(0, 200);
  return { to: [...url.pathname.split(',').map(plain).flatMap(list), ...list(q.to)], cc: list(q.cc), bcc: list(q.bcc), subject: (q.subject || '').replace(/[\r\n\0]+/g, ' ').slice(0, 1000), body: (q.body || '').replace(/\r\n?/g, '\n').slice(0, 100000) };
}

// --- the size of everything in the window, as in a browser ----------------------------------------------
const SIZES = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
/** The next size: way 1 larger, -1 smaller, 0 back to normal. */
export function zoomStep(now, way) {
  if (!way) return 1;
  const at = SIZES.reduce((best, z, i) => (Math.abs(z - now) < Math.abs(SIZES[best] - now) ? i : best), SIZES.indexOf(1));
  return SIZES[Math.max(0, Math.min(SIZES.length - 1, at + way))];
}
/** What a key press asks for: 1, -1, 0, or null when it is about something else. `input` is Electron's before-input-event. */
export function zoomKey(input) {
  if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return null;
  return { '+': 1, '=': 1, '-': -1, _: -1, 0: 0 }[input.key] ?? null;
}

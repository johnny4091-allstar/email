// File names and types that come with mail. A name is only ever shown and suggested, never used as a path here.
import { latin1 } from './bytes.js';

const TYPES = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic',
  txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', html: 'text/html', htm: 'text/html', ics: 'text/calendar', vcf: 'text/vcard', xml: 'application/xml', json: 'application/json', eml: 'message/rfc822',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation', rtf: 'application/rtf',
  zip: 'application/zip', '7z': 'application/x-7z-compressed', gz: 'application/gzip', rar: 'application/vnd.rar', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
};
const EXT = { ...Object.fromEntries(Object.entries(TYPES).reverse().map(([e, t]) => [t, e])), 'application/ms-tnef': 'dat', 'application/ics': 'ics', 'image/jpg': 'jpg', 'message/delivery-status': 'txt', 'text/rfc822-headers': 'txt', 'application/x-zip-compressed': 'zip' };

/** Files that run as a program, or make another program do something, when they are opened. */
const RUNS = new Set(('accda accde accdr ade adp ahk apk app appinstaller application appref-ms appx appxbundle bas bat cab chm cmd com command cpl crx csh deb desktop diagcab dll dmg elf exe fxp gadget grp hlp hta htc img inf ins iso isp its jar jnlp job js jse ksh lib lnk mad maf mag mam maq mar mas mat mau mav maw mcf mda mdb mde mdt mdw mdz msc msh msh1 msh2 mshxml msh1xml msh2xml '
  + 'msi msix msixbundle msp mst msu ops osd out paf pcd pif pkg pl plg prf prg ps1 ps1xml ps2 ps2xml psc1 psc2 psm1 ppa ppam pst py pyc pyo pyw pyz pyzw rb rbw rdp reg rpm run scf scr sct search-ms settingcontent-ms sh shb shs slk sys theme tmp url vb vbe vbp vbs vhd vhdx vsmacros vsto vsw vxd webpnp website wim wll ws wsc wsf wsh xbap xla xlam xll xnk xpi library-ms').split(' '));
const RUN_TYPES = /^application\/(x-(ms(dos-program|download|i)|dosexec|executable|sh|bat|java-archive|java-jnlp-file|ms-shortcut|apple-diskimage|iso9660-image)|java-archive|vnd\.android\.package-archive|vnd\.microsoft\.portable-executable|hta|javascript|ecmascript)$|^text\/(javascript|vbscript|x-sh)$/i;

export const extension = (name) => (/\.([\p{L}\p{N}_-]{1,16})$/u.exec(String(name || ''))?.[1] || '').toLowerCase();
export const cleanType = (type) => (/^\s*([\w!#$&^.+-]{1,80}\/[\w!#$&^.+-]{1,80})/.exec(String(type || ''))?.[1] || 'application/octet-stream').toLowerCase();
/** The type to work with: senders often say only "octet-stream". */
export function typeFor(name, type) {
  const t = cleanType(type);
  return /^application\/(octet-stream|binary|x-binary|force-download|x-download|download|unknown)$/.test(t) || !type ? TYPES[extension(name)] || t : t;
}
export const runs = (name, type) => RUNS.has(extension(name)) || RUN_TYPES.test(cleanType(type));

// Characters that hide or reorder text, control characters, and what file systems refuse.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\uffff]/g;
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i;
const short = (s, max) => { const c = [...s]; return c.length > max ? c.slice(0, max).join('') : s; };

/** A name that is safe to show and to suggest for saving: no folders, no tricks, always with its real ending in sight. */
export function safeName(name, type, fallback = 'Attachment') {
  let s = String(name ?? '');
  if (s.length > 1000) s = s.slice(0, 500) + s.slice(-500); // both ends count; the patterns below are slow on endless names
  s = s.normalize('NFC').replace(HIDDEN, '').replace(/[\ud800-\udfff]/gu, '');
  s = s.split(/[\\/]/).filter((x) => x.trim() && !/^\.+$/.test(x.trim())).pop() || '';
  s = s.replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  if (!s) s = fallback;
  if (DEVICE.test(s)) s = `_${s}`;
  const ext = extension(s);
  if (!ext) { const e = EXT[cleanType(type)]; s = short(s, 120); return e ? `${s}.${e}` : s; }
  // A long name is cut in the middle, so "report.pdf<100 letters>.exe" still shows what it is.
  const base = s.slice(0, -(ext.length + 1)).replace(/[. ]+$/, '');
  return `${short(base, 120 - ext.length) || fallback}${s.slice(-(ext.length + 1))}`;
}

const starts = (b, sig, at = 0) => sig.every((x, i) => b[at + i] === x);
/** What the first bytes say a picture or document is, or null. */
export function sniff(b) {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts(b, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts(b, [0x52, 0x49, 0x46, 0x46]) && starts(b, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (starts(b, [0x42, 0x4d]) && b.length > 26) return 'image/bmp';
  if (starts(b, [0x66, 0x74, 0x79, 0x70], 4) && /^avi[fs]/.test(latin1(b, 8, 12))) return 'image/avif';
  if (starts(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--(?:(?!-->)[\s\S]){0,2000}-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(latin1(b, 0, Math.min(b.length, 4096)))) return 'image/svg+xml';
  return null;
}
/** A drawing can carry scripts. Such a file is never handed over as a picture. */
export const activeSvg = (b) => /<\s*(script|foreignObject|iframe|embed|object|handler|set|animate)\b|\son[a-z]+\s*=|javascript\s*:|<!ENTITY|(href|src)\s*=\s*["']?\s*(https?:|\/\/|data:text)/i.test(latin1(b));

// node:path for file names that come out of messages: only the name and its ending matter.
export const sep = '/', delimiter = ':';
export function parse(file) {
  const text = String(file), at = text.lastIndexOf('/'), base = text.slice(at + 1), dot = base.lastIndexOf('.');
  const ext = dot > 0 && base !== '..' ? base.slice(dot) : '';
  return { root: text.startsWith('/') ? '/' : '', dir: at > 0 ? text.slice(0, at) : at === 0 ? '/' : '', base, ext, name: ext ? base.slice(0, dot) : base };
}
export const basename = (file, ext = '') => { const { base } = parse(file); return ext && base !== ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base; };
export const extname = (file) => parse(file).ext;
export const dirname = (file) => parse(file).dir || '.';
export const isAbsolute = (file) => String(file).startsWith('/');
export const normalize = (file) => { const out = []; for (const p of String(file).split('/')) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); } return (isAbsolute(file) ? '/' : '') + out.join('/') || '.'; };
export const join = (...parts) => normalize(parts.filter(Boolean).join('/')), resolve = (...parts) => normalize(`/${parts.join('/')}`);
const path = { sep, delimiter, parse, basename, extname, dirname, isAbsolute, normalize, join, resolve };
export const posix = path;
export default { ...path, posix: path };

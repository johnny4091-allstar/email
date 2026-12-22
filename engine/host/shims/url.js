// node:url on top of the browser's URL. The old url.parse() only ever sees input that URL refuses, so refusing it is right.
import { toUnicode } from 'nodemailer/lib/punycode';

export const { URL, URLSearchParams } = globalThis;
const invalid = (input) => Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input });
export const parse = (input) => { throw invalid(input); };
export const resolve = (from, to) => new URL(to, from).href;
export const format = (u) => String(u?.href ?? u);
/** '' for anything that is not a plain host name, as in Node. Nothing that ends the host part of an address may get through. */
export function domainToASCII(domain) {
  if (/[\x00-\x20#%/:<>?@[\\\]^|\x7f]/.test(domain)) return '';
  try { return new URL(`ws://${domain}`).hostname; } catch { return ''; }
}
export function domainToUnicode(domain) { const ascii = domainToASCII(domain); try { return toUnicode(ascii); } catch { return ascii; } }
export const pathToFileURL = (p) => new URL(`file://${p}`), fileURLToPath = (u) => new URL(u).pathname;
export default { URL, URLSearchParams, parse, resolve, format, domainToASCII, domainToUnicode, pathToFileURL, fileURLToPath };

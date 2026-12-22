// node:querystring on top of URLSearchParams.
export const escape = encodeURIComponent, unescape = decodeURIComponent;
export function parse(text) { const out = {}; for (const [k, v] of new URLSearchParams(text)) out[k] = k in out ? [].concat(out[k], v) : v; return out; }
export const stringify = (o) => Object.entries(o || {}).flatMap(([k, v]) => [].concat(v).map((x) => `${escape(k)}=${escape(x ?? '')}`)).join('&');
export const encode = stringify, decode = parse;
export default { escape, unescape, parse, stringify, encode, decode };

// node:util: what loggers and old-style classes need.
const show = (v) => { if (typeof v === 'string') return v; try { return v instanceof Error ? v.stack || String(v) : typeof v === 'object' && v ? JSON.stringify(v) : String(v); } catch { return String(v); } };
export function format(first, ...rest) {
  if (typeof first !== 'string') return [first, ...rest].map(show).join(' ');
  const text = first.replace(/%[sdifjoOc%]/g, (m) => {
    if (m === '%%') return '%';
    if (!rest.length) return m;
    const v = rest.shift();
    return m === '%c' ? '' : m === '%d' ? String(Number(v)) : m === '%i' ? String(parseInt(v, 10)) : m === '%f' ? String(parseFloat(v)) : show(v);
  });
  return [text, ...rest.map(show)].join(' ');
}
export const inspect = Object.assign(show, { custom: Symbol.for('nodejs.util.inspect.custom') });
export function inherits(child, parent) { Object.defineProperty(child, 'super_', { value: parent, writable: true, configurable: true }); Object.setPrototypeOf(child.prototype, parent.prototype); }
export const promisify = (fn) => (...args) => new Promise((resolve, reject) => { fn(...args, (e, value) => (e ? reject(e) : resolve(value))); });
export const callbackify = (fn) => (...args) => { const done = args.pop(); fn(...args).then((v) => done(null, v), done); };
export const deprecate = (fn) => fn, debuglog = () => () => {};
export const isDeepStrictEqual = (a, b) => show(a) === show(b);
export const types = { isUint8Array: (v) => v instanceof Uint8Array, isDate: (v) => v instanceof Date, isRegExp: (v) => v instanceof RegExp, isPromise: (v) => v instanceof Promise, isAnyArrayBuffer: (v) => v instanceof ArrayBuffer };
export const TextEncoder = globalThis.TextEncoder, TextDecoder = globalThis.TextDecoder;
export default { format, inspect, inherits, promisify, callbackify, deprecate, debuglog, isDeepStrictEqual, types, TextEncoder, TextDecoder };

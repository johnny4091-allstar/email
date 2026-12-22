// Small helpers with no platform access.
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
/** A short unique id: `newId('m')` -> "m-…". */
export function newId(prefix = 'x') {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `${prefix}-${Date.now().toString(36)}${[...bytes].map((b) => ALPHABET[b % 36]).join('')}`;
}
export const lower = (s) => String(s ?? '').trim().toLowerCase();
export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
export const same = (a, b) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

/**
 * An error whose text can be shown to the person.
 * code: offline | timeout | tls | auth | signin | refused | notfound | toobig | quota | unsupported | invalid | busy | server | cancelled
 * `retry` says whether trying the same thing again later can work.
 */
export class MailError extends Error {
  constructor(code, message, { retry = ['offline', 'timeout', 'busy', 'server'].includes(code), cause, detail } = {}) {
    super(message, { cause });
    this.name = 'MailError'; this.code = code; this.retry = retry; this.detail = detail;
  }
}

/** Run jobs one after another per key, so two changes to the same account never overlap. */
export function keyedLock() {
  const tails = new Map();
  return (key, job) => {
    const run = (tails.get(key) || Promise.resolve()).then(job, job);
    const tail = run.catch(() => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

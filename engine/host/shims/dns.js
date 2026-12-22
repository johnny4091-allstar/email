// node:dns. Kotlin looks up names itself when it connects (and tries all addresses), so a lookup here answers
// "no addresses" and the libraries go on with the name.
export const NODATA = 'ENODATA', NOTFOUND = 'ENOTFOUND', NOTIMP = 'ENOTIMP', SERVFAIL = 'ESERVFAIL', CONNREFUSED = 'ECONNREFUSED', REFUSED = 'EREFUSED', TIMEOUT = 'ETIMEOUT', FORMERR = 'EFORMERR', CANCELLED = 'ECANCELLED';
const none = (name, ...rest) => { const done = rest.pop(); queueMicrotask(() => done(Object.assign(new Error(`queryA ENODATA ${name}`), { code: NODATA, hostname: name }))); };
export const resolve = none, resolve4 = none, resolve6 = none, resolveMx = none, resolveSrv = none, resolveTxt = none, reverse = none;
export function lookup(name, options, done) {
  if (typeof options === 'function') [options, done] = [{}, options];
  queueMicrotask(() => (options?.all ? done(null, []) : done(null, name, 4)));
}
export class Resolver { resolve4 = none; resolve6 = none; resolve = none; resolveMx = none; resolveSrv = none; resolveTxt = none; cancel() {} setServers() {} getServers() { return []; } }
export const setServers = () => {}, getServers = () => [];
const refuse = async (name) => { throw Object.assign(new Error(`queryA ENODATA ${name}`), { code: NODATA }); };
export const promises = { lookup: async (name, options) => (options?.all ? [] : { address: name, family: 4 }), resolve: refuse, resolve4: refuse, resolve6: refuse, resolveMx: refuse, resolveSrv: refuse, resolveTxt: refuse, Resolver };
export default { NODATA, NOTFOUND, NOTIMP, SERVFAIL, CONNREFUSED, REFUSED, TIMEOUT, FORMERR, CANCELLED, resolve, resolve4, resolve6, resolveMx, resolveSrv, resolveTxt, reverse, lookup, Resolver, setServers, getServers, promises };

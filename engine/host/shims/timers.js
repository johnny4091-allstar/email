// node:timers. setImmediate goes through a message channel, because a zero timer waits 4 ms once timers are nested.
const jobs = new Map(), channel = new MessageChannel();
let next = 1;
channel.port1.onmessage = ({ data }) => { const job = jobs.get(data); if (job) { jobs.delete(data); job.fn(...job.args); } };
export function setImmediate(fn, ...args) { const id = next++; jobs.set(id, { fn, args }); channel.port2.postMessage(id); return id; }
export function clearImmediate(id) { jobs.delete(id); }
export const setTimeout = (...a) => globalThis.setTimeout(...a), clearTimeout = (id) => globalThis.clearTimeout(id);
export const setInterval = (...a) => globalThis.setInterval(...a), clearInterval = (id) => globalThis.clearInterval(id);
export const promises = { setTimeout: (ms, value) => new Promise((r) => { globalThis.setTimeout(r, ms, value); }), setImmediate: (value) => new Promise((r) => { setImmediate(r, value); }) };
export default { setImmediate, clearImmediate, setTimeout, clearTimeout, setInterval, clearInterval, promises };

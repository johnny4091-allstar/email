// The parts of `process` the libraries look at. nextTick runs before the next message from Kotlin is handled.
export const nextTick = (fn, ...args) => queueMicrotask(() => fn(...args));
const nothing = () => process;
const process = {
  title: 'aerogram', browser: true, env: {}, argv: [], execArgv: [], pid: 1, platform: 'android', arch: '', version: '', versions: {}, release: {}, features: {}, exitCode: 0,
  nextTick, cwd: () => '/', umask: () => 0, uptime: () => performance.now() / 1000, emitWarning() {}, binding() { throw new Error('process.binding is not available'); },
  hrtime: Object.assign((from) => { const t = performance.now(), s = Math.floor(t / 1000), n = Math.floor((t % 1000) * 1e6); return from ? [s - from[0] - (n < from[1] ? 1 : 0), (n - from[1] + 1e9) % 1e9] : [s, n]; }, { bigint: () => BigInt(Math.round(performance.now() * 1e6)) }),
  on: nothing, once: nothing, off: nothing, addListener: nothing, removeListener: nothing, removeAllListeners: nothing, emit: () => false, listeners: () => [],
};
export default process;

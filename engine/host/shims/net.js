// node:net for the WebView: connecting out, and telling addresses from names.
import { Socket } from './socket.js';

const V4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?!$)|$)){4}$/, ZERO = /(^|\.)0\d/;
export const isIPv4 = (a) => V4.test(a) && !ZERO.test(a);
export const isIPv6 = (a) => { const s = String(a).replace(/%[\w.~-]+$/, ''); if (!/^[\da-f:.]+$/i.test(s) || !s.includes(':')) return false; try { return !!new URL(`http://[${s}]`); } catch { return false; } };
export const isIP = (a) => (isIPv4(a) ? 4 : isIPv6(a) ? 6 : 0);
export const connect = (...args) => new Socket().connect(...args), createConnection = connect;
export const createServer = () => { throw new Error('A server is not available on Android'); };
export const setDefaultAutoSelectFamily = () => {}, getDefaultAutoSelectFamily = () => true;
export { Socket, Socket as Stream };
export default { Socket, Stream: Socket, connect, createConnection, createServer, isIP, isIPv4, isIPv6, setDefaultAutoSelectFamily, getDefaultAutoSelectFamily };

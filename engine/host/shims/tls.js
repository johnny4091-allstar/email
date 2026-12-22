// node:tls for the WebView. Kotlin checks every certificate against the phone's own list; options that would weaken this are ignored.
import { TLSSocket, connectArgs } from './socket.js';

export function connect(...args) {
  const [options, done] = connectArgs(args), socket = new TLSSocket();
  if (!options.socket) return socket.connect(options, done);
  if (done) socket.once('secureConnect', done);
  return socket.upgrade(options.socket, options);
}
export const createSecureContext = () => ({}), checkServerIdentity = () => undefined, rootCertificates = [], getCACertificates = () => [];
export const DEFAULT_MIN_VERSION = 'TLSv1.2', DEFAULT_MAX_VERSION = 'TLSv1.3';
export { TLSSocket };
export default { connect, TLSSocket, createSecureContext, checkServerIdentity, rootCertificates, getCACertificates, DEFAULT_MIN_VERSION, DEFAULT_MAX_VERSION };

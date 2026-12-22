// Node's Socket and TLSSocket for the WebView. The connection itself is Kotlin's; this gives it the shape and the habits
// ImapFlow and Nodemailer know: streams with back pressure, timeouts, half close, upgrade to TLS, Node's error codes.
import { Duplex } from 'readable-stream';
import { Buffer } from './buffer.js';

let net = null;
/** Where connections come from: `host.net`. Called once, before the first connection. */
export const useNet = (hostNet) => { net = hostNet; };

const TEXT = {
  ENOTFOUND: (h) => `getaddrinfo ENOTFOUND ${h}`, ECONNREFUSED: (h, p) => `connect ECONNREFUSED ${h}:${p}`, ETIMEDOUT: (h, p) => `connect ETIMEDOUT ${h}:${p}`, ENETUNREACH: (h, p) => `connect ENETUNREACH ${h}:${p}`,
  ERR_TLS_CERT_ALTNAME_INVALID: (h) => `Hostname/IP does not match certificate's altnames: Host: ${h}`, CERT_HAS_EXPIRED: () => 'certificate has expired', UNABLE_TO_VERIFY_LEAF_SIGNATURE: () => 'unable to verify the first certificate',
};
// Should Kotlin answer with one of the engine's own codes, the libraries still get one they know.
const SAME = { offline: 'ENETUNREACH', timeout: 'ETIMEDOUT', notfound: 'ENOTFOUND', refused: 'ECONNREFUSED', tls: 'ERR_SSL_PROTOCOL_ERROR', server: 'ECONNRESET' };
/** An error as Node makes it. What Kotlin wrote is not used as text, so that both platforms say the same. */
export function socketError(e, host, port, doing = 'read') {
  const code = SAME[e?.code] || e?.code || 'ECONNRESET', connecting = doing === 'connect';
  const text = connecting || /CERT|SIGNATURE|ENOTFOUND/.test(code) ? TEXT[code]?.(host, port) : null;
  return Object.assign(new Error(text || (connecting && code === 'ECONNRESET' ? 'Client network socket disconnected before secure TLS connection was established' : `${doing} ${code}`)), { code, syscall: code === 'ENOTFOUND' ? 'getaddrinfo' : doing, ...(connecting ? { host, port } : {}) });
}
const oldError = (code, message) => Object.assign(new Error(message), { code });

/** (options, done) | (port, host, done) | (port, host, options, done) -> [options, done] */
export function connectArgs(args) {
  const done = typeof args.at(-1) === 'function' ? args.pop() : null;
  if (typeof args[0] === 'object') return [{ ...args[0], ...(typeof args[1] === 'object' ? args[1] : {}) }, done];
  const [port, host] = args, options = args.find((a) => a && typeof a === 'object');
  return [{ port, ...(typeof host === 'string' ? { host } : {}), ...options }, done];
}

export class Socket extends Duplex {
  #wire = null; #open = false; #unseen = 0; #timer = null; #plain = null; #upper = null; #opening = null;
  constructor(options = {}) {
    super({ allowHalfOpen: !!options?.allowHalfOpen, readableHighWaterMark: 65536, writableHighWaterMark: 65536 });
    this.connecting = false; this.timeout = 0; this.bytesRead = 0; this.bytesWritten = 0; this.encrypted = false; this.authorized = false;
  }
  get pending() { return !this.#open; }
  get readyState() { return this.connecting ? 'opening' : this.readable && this.writable ? 'open' : this.readable ? 'readOnly' : this.writable ? 'writeOnly' : 'closed'; }

  connect(...args) {
    const [options, done] = connectArgs(args), { host = 'localhost', port } = options, secure = this.encrypted;
    if (done) this.once(secure ? 'secureConnect' : 'connect', done);
    if (!(port > 0 && port < 65536)) throw new RangeError(`Port should be > 0 and < 65536. Received ${port}.`);
    this.connecting = true; this.remoteAddress = host; this.remotePort = Number(port);
    this.#listen(net.connect({ host, port: Number(port), tls: secure, servername: secure ? options.servername || host : null }, this.#handlers()), host, port);
    return this;
  }

  /** Take over the connection of a plain socket and start TLS on it. */
  upgrade(plain, { servername, host }) {
    this.connecting = false; this.remoteAddress = plain.remoteAddress; this.remotePort = plain.remotePort;
    const name = servername || host || 'localhost';
    this.#plain = plain;
    this.once('close', () => plain.destroy());
    const wire = plain.#handOver(this);
    // Anything the server said after its OK and before the handshake was not protected: somebody may have put it there.
    if (!wire || plain.readableLength) { this.#wire = wire; queueMicrotask(() => this.destroy(wire ? oldError('ERR_SSL_WRONG_VERSION_NUMBER', 'Data arrived in plain text before the TLS handshake') : socketError({ code: 'ECONNRESET' }, name, 0, 'connect'))); return this; }
    this.#wire = wire;
    wire.listen(this.#handlers());
    wire.startTls(name).then((info) => this.#opened(info), (e) => this.destroy(socketError(e, name, plain.remotePort, 'connect')));
    return this;
  }
  #handOver(upper) { this._read(); const wire = this.#wire; this.#wire = null; this.#upper = upper; clearTimeout(this.#timer); return this.destroyed ? null : wire; }

  #listen(wire, host, port) {
    this.#wire = wire;
    wire.opened.then((info) => this.#opened(info), (e) => this.destroy(socketError(e, host, port, 'connect')));
  }
  #handlers() {
    return {
      data: (bytes) => this.#data(bytes),
      end: () => { if (this.#open) this.push(null); else this.destroy(socketError({ code: 'ECONNRESET' }, this.remoteAddress, this.remotePort, 'connect')); },
      error: (e) => this.destroy(socketError(e, this.remoteAddress, this.remotePort, this.#open ? 'read' : 'connect')),
      sent: () => this.#touch(),
    };
  }
  #opened(info) {
    if (this.destroyed) return;
    this.#open = true; this.connecting = false; this.info = info || {};
    if (this.info.address) this.remoteAddress = this.info.address;
    this.#touch();
    if (!this.#plain) this.emit('connect');
    if (this.encrypted) { this.authorized = true; this.emit('secureConnect'); }
    if (!this.#plain) this.emit('ready');
    this.#opening?.();
  }
  #data(bytes) {
    if (this.destroyed) return;
    if (!this.#open) { this.destroy(oldError('ERR_SSL_WRONG_VERSION_NUMBER', 'Data arrived in plain text before the TLS handshake')); return; }
    this.#touch();
    this.bytesRead += bytes.length;
    // Kotlin may send more once these bytes have been taken out of our buffer.
    // Whoever reads them may close the socket or start TLS on it before push() returns.
    const wire = this.#wire;
    if (this.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) || !this.#wire) wire.seen(bytes.length); else this.#unseen += bytes.length;
  }
  _read() { if (this.#unseen && this.#wire) { this.#wire.seen(this.#unseen); this.#unseen = 0; } }

  #whenOpen(job, done) { if (this.#open) job(); else this.#opening = () => { this.#opening = null; if (this.destroyed) done(oldError('ERR_STREAM_DESTROYED', 'The socket is closed')); else job(); }; }
  _write(chunk, encoding, done) { this._writev([{ chunk }], done); }
  _writev(chunks, done) {
    this.#whenOpen(() => {
      const bytes = chunks.length === 1 ? chunks[0].chunk : Buffer.concat(chunks.map((c) => c.chunk));
      this.#touch();
      if (!this.#wire) return done(oldError('EPIPE', 'write EPIPE'));
      this.bytesWritten += bytes.length;
      this.#wire.write(bytes).then(() => done(), (e) => done(socketError(e, this.remoteAddress, this.remotePort, 'write')));
    }, done);
  }
  _final(done) { this.#whenOpen(() => { if (!this.#wire) return done(); this.#wire.end().then(() => done(), () => done()); }, done); }
  _destroy(error, done) {
    clearTimeout(this.#timer);
    const wire = this.#wire;
    this.#wire = null; this.connecting = false; this.#unseen = 0;
    wire?.destroy();
    this.#upper?.destroy();
    done(error);
    this.#opening?.();
  }
  destroySoon() { if (this.writable) this.end(); if (this.writableFinished) this.destroy(); else this.once('finish', () => this.destroy()); }
  resetAndDestroy() { return this.destroy(); }

  // Quiet for so long: 'timeout' once, until something moves again. The socket stays open, as in Node.
  #touch() { clearTimeout(this.#timer); if (this.timeout && !this.destroyed) this.#timer = setTimeout(() => this.emit('timeout'), Math.min(this.timeout, 2 ** 31 - 1)); }
  setTimeout(ms, fn) {
    this.timeout = Number(ms) > 0 ? Number(ms) : 0;
    if (fn) { if (this.timeout) this.once('timeout', fn); else this.removeListener('timeout', fn); }
    this.#touch();
    return this;
  }
  // Kotlin sets keep-alive and no-delay on every connection.
  setKeepAlive() { return this; }
  setNoDelay() { return this; }
  ref() { return this; }
  unref() { return this; }
  address() { return this.info?.local || {}; }
}

export class TLSSocket extends Socket {
  constructor(options) { super(options); this.encrypted = true; this.authorizationError = null; this.alpnProtocol = false; }
  getProtocol() { return this.info?.protocol || null; }
  getCipher() { const name = this.info?.cipher || 'TLS'; return { name, standardName: name, version: this.info?.protocol || 'TLS' }; }
  getPeerCertificate() { return {}; }
  isSessionReused() { return false; }
}

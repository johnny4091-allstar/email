// The same steps with ImapFlow and Nodemailer, run once in Node and once in the WebView bundle. The test compares what they answer.
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { createHash, createHmac } from 'node:crypto';

const PASS = 'app-password-1', ALICE = 'alice@aurora.test', BOB = 'bob@aurora.test';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** What a caller sees of a failure. Texts differ in places where Node names an address, so only the codes count. */
const told = (e) => ({ failed: true, code: e.code ?? null, original: e.originalCode ?? null, tls: !!e.tlsFailed, auth: !!e.authenticationFailed, response: e.responseCode ?? null });
const attempt = async (job) => { try { return await job(); } catch (e) { return told(e); } };
const imap = (port, extra = {}) => { const c = new ImapFlow({ host: 'localhost', port, secure: true, auth: { user: ALICE, pass: PASS }, logger: false, ...extra }); c.on('error', () => {}); return c; };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
export const noise = (size) => { const out = new Uint8Array(size); let x = 12345; for (let i = 0; i < size; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = x >> 16; } return out; };
const compose = (options) => new MailComposer(options).compile().build();
const letter = (size, subject) => ({ from: { name: 'Älice Example', address: ALICE }, to: BOB, subject, date: new Date(1766400000000), messageId: `<${size}.${subject.length}@aurora.test>`, text: 'Zażółć gęślą jaźń — 日本語 🌌', html: '<p>Zażółć <b>gęślą</b> 日本語 🌌</p>', attachments: [{ filename: 'żółw 日本.bin', content: Buffer.from(noise(size).buffer) }] });

export const steps = {
  /** Standing in for Node must not change what the libraries compute. */
  async values() {
    const text = 'Zażółć 日本語 🌌\u{FEFF} \uD800 end', bad = Buffer.from([0x41, 0xff, 0xc3, 0x28, 0xe2, 0x82, 0x42, 0xf0, 0x9f, 0x98]);
    const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    return {
      utf8: Buffer.from(text).toString('hex'), bad: bad.toString(), latin1: all.toString('latin1').length, binary: Buffer.from('é\u0141', 'latin1').toString('hex'), hex: Buffer.from('zz12', 'hex').length,
      b64: [all.toString('base64'), all.toString('base64url'), Buffer.from('_-8=\r\n YQ', 'base64').toString('hex'), Buffer.from('YWJj\r\nZGVm', 'base64').toString(), Buffer.from('YQ==YQ==', 'base64').toString()], part: all.toString('base64', 3, 9), cut: Buffer.from('abcdef').toString('utf8', 1, 3),
      long: digest(Buffer.from(Buffer.from(noise(200000).buffer).toString('base64'), 'base64')), wrapped: digest(Buffer.from(Buffer.from(noise(3000).buffer).toString('base64').replace(/(.{76})/g, '$1\r\n'), 'base64')),
      hashes: ['md5', 'sha1', 'sha256', 'sha512'].map((h) => createHash(h).update('a').update(Buffer.from('ż')).digest('base64')), hmac: createHmac('md5', 'key').update('text').digest('hex'),
      size: [Buffer.byteLength('ż🌌'), Buffer.byteLength('YWJj', 'base64'), Buffer.byteLength('YWJj', 'base64url')], order: await new Promise((r) => { const seen = []; setImmediate(() => { seen.push('immediate'); r(seen); }); process.nextTick(() => seen.push('soon')); Promise.resolve().then(() => seen.push('soon')); seen.push('now'); }),
    };
  },
  /** The whole message as the libraries write it, byte for byte. */
  async compose() {
    const raw = await compose({ ...letter(100000, 'Grüße 日本 '.repeat(20)), baseBoundary: 'fixed' });
    return { size: raw.length, hash: digest(raw) };
  },
  async idna() {
    const envelopes = [];
    for (const to of ['user@straße.de', 'a@compa\u00ADny.com', 'b@bücher.example', 'c@good.com\uFF20evil.com', 'd@xn--bcher-kva.example', 'e@[127.0.0.1]', 'f@日本.jp']) envelopes.push(new MailComposer({ from: ALICE, to, text: 'x' }).compile().getEnvelope().to);
    return envelopes;
  },
  async receive({ ports, size = 3000000 }) {
    const c = imap(ports.imaps), out = {};
    await c.connect();
    out.secure = c.secureConnection;
    out.folders = (await c.list()).map((f) => `${f.path} ${f.specialUse || ''}`).sort();
    const raw = await compose({ ...letter(size, 'Big one'), baseBoundary: 'big' });
    await c.mailboxCreate(`Steps${size}`);
    const put = await c.append(`Steps${size}`, raw, ['\\Seen'], new Date(1766400000000));
    out.uid = put.uid;
    const lock = await c.getMailboxLock(`Steps${size}`);
    try {
      const m = await c.fetchOne('*', { uid: true, flags: true, envelope: true, bodyStructure: true, source: true, headers: ['subject'] });
      out.message = { uid: m.uid, id: m.id?.length, flags: [...m.flags], subject: m.envelope.subject, from: m.envelope.from, size: m.source.length, same: digest(m.source) === digest(raw), headers: m.headers.toString(), file: m.bodyStructure.childNodes?.at(-1)?.dispositionParameters?.filename };
      const { meta, content } = await c.download('*', '2');
      const parts = [];
      for await (const p of content) parts.push(p);
      out.part = { type: meta.contentType, name: meta.filename, hash: digest(Buffer.concat(parts)) === digest(noise(size)) };
      out.found = await c.search({ subject: 'Big one' }, { uid: true });
      out.flag = await c.messageFlagsAdd('1', ['\\Flagged']);
      out.unseen = (await c.status(`Steps${size}`, { messages: true, unseen: true })).messages;
      out.moved = !!(await c.messageMove('1', 'Trash'));
      out.left = (await c.search({ all: true })).length;
    } finally { lock.release(); }
    await c.mailboxDelete(`Steps${size}`);
    await c.logout();
    out.closed = !c.usable;
    return out;
  },
  async startTls({ ports }) {
    const c = imap(ports.imap, { secure: false, doSTARTTLS: true });
    await c.connect();
    const out = { secure: c.secureConnection, authorized: c.tls?.authorized, inbox: (await c.status('INBOX', { uidNext: true })).uidNext > 0 };
    await c.logout();
    return out;
  },
  /** A message that arrives while the connection waits with IDLE. */
  async idle({ ports }) {
    const c = imap(ports.imaps, { auth: { user: BOB, pass: PASS } });
    await c.connect();
    await c.mailboxOpen('INBOX');
    const before = c.mailbox.exists, heard = new Promise((r) => { c.once('exists', (e) => r(e.count - before)); }), idling = c.idle();
    await wait(300);
    const sent = await steps.send({ ports, size: 1000 });
    const out = { news: await Promise.race([heard, wait(8000).then(() => 'nothing')]), sent: sent.accepted };
    const noop = await c.noop().then(() => true);
    await idling;
    await c.logout();
    return { ...out, noop };
  },
  async send({ ports, size = 5000000, secure = true, to = BOB, pass = PASS, port, more = {} }) {
    const t = nodemailer.createTransport({ host: 'localhost', port: port || (secure ? ports.smtps : ports.smtp), secure, requireTLS: !secure, auth: { user: ALICE, pass }, disableFileAccess: true, disableUrlAccess: true, ...more });
    try {
      const raw = await compose({ ...letter(size, `Sent ${secure ? 'over TLS' : 'after STARTTLS'}`), baseBoundary: 'sent' });
      const r = await t.sendMail({ raw, envelope: { from: ALICE, to: [].concat(to) } });
      return { accepted: r.accepted, response: r.response.replace(/^(\d+).*/s, '$1') };
    } finally { t.close(); }
  },
  sendStartTls: (o) => steps.send({ ...o, secure: false, size: 300000 }),
  wrongPassword: async (o) => ({ smtp: await attempt(() => steps.send({ ...o, pass: 'wrong', size: 10 })), imap: await attempt(async () => { const c = imap(o.ports.imaps, { auth: { user: ALICE, pass: 'wrong' } }); await c.connect(); await c.logout(); }) }),
  refusedRecipient: (o) => attempt(() => steps.send({ ...o, to: 'nobody@aurora.test', size: 10 })),
  /** Certificates: of another host, from an unknown issuer, expired. With TLS from the start and with STARTTLS. */
  async certificates({ bad }) {
    const out = {};
    for (const [name, port] of Object.entries(bad)) {
      out[name] = {
        imap: await attempt(async () => { const c = imap(port, {}); await c.connect(); await c.logout(); return 'connected'; }),
        smtp: await attempt(() => steps.send({ port, size: 10 })),
      };
    }
    return out;
  },
  async startTlsCertificate({ badStart }) {
    return {
      imap: await attempt(async () => { const c = imap(badStart.imap, { secure: false, doSTARTTLS: true }); await c.connect(); return 'connected'; }),
      smtp: await attempt(() => steps.send({ port: badStart.smtp, secure: false, size: 10 })),
      injected: await attempt(async () => { const c = imap(badStart.injected, { secure: false, doSTARTTLS: true }); await c.connect(); return 'connected'; }),
    };
  },
  async unreachable({ closedPort, silent }) {
    const short = { connectionTimeout: 1500, greetingTimeout: 700 };
    return {
      imap: await attempt(async () => { await imap(closedPort).connect(); }), smtp: await attempt(() => steps.send({ port: closedPort, size: 10 })),
      silentImap: await attempt(async () => { await imap(silent, { secure: false, doSTARTTLS: false, ...short }).connect(); }), silentTls: await attempt(async () => { await imap(silent, short).connect(); }),
      silentSmtp: await attempt(() => steps.send({ port: silent, secure: false, size: 10, more: short })), silentSmtps: await attempt(() => steps.send({ port: silent, size: 10, more: short })),
    };
  },
  unknownHost: () => attempt(async () => { await new ImapFlow({ host: 'no-such-host.invalid', port: 993, secure: true, auth: { user: ALICE, pass: PASS }, logger: false }).connect(); }),
  /** The line is cut in the middle: while a big message comes in, and while one goes out. */
  async cut({ ports, cutIn, cutOut, cutClean }) {
    const c0 = imap(ports.imaps);
    await c0.connect();
    const raw = await compose({ ...letter(2000000, 'Cut'), baseBoundary: 'cut' }), whole = raw.length;
    await c0.append('Archive', raw);
    await c0.logout();
    const incoming = async (port) => attempt(async () => {
      const c = imap(port), seen = [];
      c.on('close', () => seen.push('close'));
      await c.connect();
      await c.mailboxOpen('Archive');
      const r = await attempt(async () => { const m = await c.fetchOne('*', { source: true }); return { got: !!m?.source, whole: m?.source?.length === whole }; });
      await wait(50);
      return { ...r, usable: c.usable, seen };
    });
    return { reset: await incoming(cutIn), ended: await incoming(cutClean), out: await attempt(() => steps.send({ port: cutOut, size: 2000000 })) };
  },
  /** Quiet for too long while an answer is due. */
  async quiet({ quietPort }) {
    const c = imap(quietPort, { secure: false, doSTARTTLS: false, socketTimeout: 600 }), seen = [];
    c.removeAllListeners('error');
    c.on('error', (e) => seen.push(e.code)); c.on('close', () => seen.push('close'));
    await c.connect();
    const r = await attempt(async () => { await c.status('INBOX', { messages: true }); return 'answered'; });
    await wait(50);
    return { r, seen };
  },
};
/** Run a step; the answer can travel as JSON. */
export const step = async (name, options) => JSON.parse(JSON.stringify(await attempt(() => steps[name](options)), (k, v) => (typeof v === 'bigint' ? String(v) : v === undefined ? null : v)));

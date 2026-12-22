// Servers for the tests of the Android engine: the test provider of tools/testserver, and small ones that misbehave.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SMTPServer } from 'smtp-server';

const freeBase = async () => { // room for all the ports the provider adds to it
  for (;;) {
    const base = 20000 + Math.floor(Math.random() * 28000);
    const taken = await Promise.all([143, 465, 587, 993, 5232, 8080].map((p) => new Promise((r) => { const s = net.createServer().once('error', () => r(true)).listen(base + p, '127.0.0.1', () => s.close(() => r(false))); })));
    if (!taken.includes(true)) return base;
  }
};
export const canRun = () => ['/usr/sbin/dovecot', '/usr/bin/dovecot'].some((p) => existsSync(p));

/** Starts the provider, or uses the one in AEROGRAM_TEST_DIR. -> { ports, ca, dir, stop } */
export async function provider(name = 'webview') {
  const dir = `/var/lib/aerogram-test-${name}-${process.pid}`;
  const p = spawn(process.execPath, [fileURLToPath(new URL('../../tools/testserver/server.mjs', import.meta.url)), '--fresh', '--dir', dir, '--base', String(await freeBase())], { stdio: ['ignore', 'pipe', 'pipe'] });
  const info = await new Promise((resolve, reject) => {
    let out = '', err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.stdout.on('data', (d) => { out += d; const line = out.split('\n').find((l) => l.includes('"ready"')); if (line) resolve(JSON.parse(line)); });
    p.on('exit', (c) => reject(new Error(`The test provider stopped (${c}): ${err.slice(-500)}`)));
  });
  return { ...info, ca: readFileSync(info.ca, 'utf8'), web: `http://127.0.0.1:${info.ports.web}`, stop: () => new Promise((r) => { p.once('exit', () => { rmSync(dir, { recursive: true, force: true }); r(); }); p.kill(); }) };
}

/** Servers that go wrong in every way the libraries must notice. */
export async function trouble({ dir, ports }) {
  const servers = [], home = mkdtempSync(join(tmpdir(), 'aerogram-certs-')), sockets = new Set();
  const listen = (server) => new Promise((r) => { servers.push(server); server.on('error', () => {}); server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); }); server.listen(0, '127.0.0.1', () => r(server.address().port)); });
  const ssl = (...a) => execFileSync('openssl', a, { stdio: 'pipe', cwd: home });
  const cert = (name, host, sign) => {
    ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${host}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
    writeFileSync(join(home, `${name}.cnf`), `subjectAltName=DNS:${host}\n`);
    if (sign) ssl('x509', '-req', '-in', `${name}.csr`, '-extfile', `${name}.cnf`, '-out', `${name}.pem`, ...sign(name));
    else { // already over: only `openssl ca` takes any dates
      writeFileSync(join(home, 'index.txt'), '');
      writeFileSync(join(home, 'ca.cnf'), `[ca]\ndefault_ca=x\n[x]\ndatabase=index.txt\nnew_certs_dir=.\nrand_serial=yes\ndefault_md=sha256\npolicy=p\ncertificate=${dir}/ca.pem\nprivate_key=${dir}/ca.key\n[p]\ncommonName=supplied\n`);
      ssl('ca', '-batch', '-config', 'ca.cnf', '-in', `${name}.csr`, '-extfile', `${name}.cnf`, '-out', `${name}.pem`, '-notext', '-startdate', '20250101000000Z', '-enddate', '20250201000000Z');
    }
    return { key: readFileSync(join(home, `${name}.key`)), cert: readFileSync(join(home, `${name}.pem`)) };
  };
  const signed = (...days) => () => ['-CA', `${dir}/ca.pem`, '-CAkey', `${dir}/ca.key`, '-CAcreateserial', '-CAserial', join(home, 'serial'), ...days];
  const otherHost = cert('other', 'mail.other.test', signed('-days', '30')), unknown = cert('unknown', 'localhost', (n) => ['-signkey', `${n}.key`, '-days', '30']), expired = cert('expired', 'localhost');
  const imapTls = (c) => listen(tls.createServer(c, (s) => { s.on('error', () => {}); s.write('* OK ready\r\n'); }).on('tlsClientError', () => {}));

  /** Speaks enough IMAP to get in. `answer(tag, command, socket)` may take over. */
  const fakeImap = (answer) => listen(net.createServer((s) => {
    let text = '';
    s.write('* OK [CAPABILITY IMAP4rev1 STARTTLS] ready\r\n');
    s.on('data', (d) => {
      text += d;
      for (let at; (at = text.indexOf('\r\n')) >= 0;) {
        const [tag, command = ''] = text.slice(0, at).split(' ');
        text = text.slice(at + 2);
        if (answer(tag, command.toUpperCase(), s)) continue;
        if (command.toUpperCase() === 'CAPABILITY') s.write('* CAPABILITY IMAP4rev1 STARTTLS\r\n');
        s.write(`${tag} OK done\r\n`);
      }
    });
  }));
  /** Passes bytes on and cuts the line after so many in one direction. */
  const cut = (to, { down = Infinity, up = Infinity, how }) => listen(net.createServer((a) => {
    const b = net.connect(to, '127.0.0.1');
    let seen = { down: 0, up: 0 }, over = false;
    const end = () => { if (over) return; over = true; if (how === 'fin') a.end(); else a.resetAndDestroy(); b.destroy(); };
    b.on('error', () => a.destroy()); a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); b.on('close', () => { if (!over) a.end(); });
    b.on('data', (d) => {
      if (over) return;
      const room = down - seen.down;
      seen.down += d.length;
      a.write(d.subarray(0, room));
      if (seen.down > down) { over = true; b.destroy(); setTimeout(() => { if (how === 'fin') a.end(); else a.resetAndDestroy(); }, 50); }
    });
    a.on('data', (d) => { if (over) return; seen.up += d.length; b.write(d); if (seen.up > up) end(); });
  }));
  const smtp = new SMTPServer({ secure: false, ...otherHost, logger: false });
  smtp.on('error', () => {});
  const closedPort = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
  return {
    bad: { otherHost: await imapTls(otherHost), unknownIssuer: await imapTls(unknown), expired: await imapTls(expired) },
    badStart: {
      imap: await fakeImap((tag, command, s) => { if (command !== 'STARTTLS') return false; s.removeAllListeners('data'); s.write(`${tag} OK go\r\n`); new tls.TLSSocket(s, { isServer: true, ...otherHost }).on('error', () => {}); return true; }),
      injected: await fakeImap((tag, command, s) => { if (command !== 'STARTTLS') return false; s.write(`${tag} OK go\r\n* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n`); return true; }),
      smtp: await listen(smtp.server),
    },
    closedPort, silent: await listen(net.createServer(() => {})), quietPort: await fakeImap((tag, command) => command === 'STATUS'),
    cutIn: await cut(ports.imaps, { down: 300000 }), cutClean: await cut(ports.imaps, { down: 300000, how: 'fin' }), cutOut: await cut(ports.smtps, { up: 500000 }),
    stop() { for (const s of servers) s.close(); for (const s of sockets) s.destroy(); rmSync(home, { recursive: true, force: true }); },
  };
}

/** A way to a server that can be cut like a phone's line. */
export async function line(port) {
  const pairs = new Set(), server = net.createServer((c) => {
    const s = net.connect(port, '127.0.0.1'), pair = [c, s];
    pairs.add(pair);
    for (const [a, b] of [[c, s], [s, c]]) { a.on('error', () => {}); a.on('close', () => { b.destroy(); pairs.delete(pair); }); a.pipe(b); }
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const cut = () => { const n = pairs.size; for (const pair of pairs) pair.forEach((x) => x.resetAndDestroy()); return n; };
  return { port: server.address().port, cut, get open() { return pairs.size; }, stop: () => { server.close(); cut(); } };
}

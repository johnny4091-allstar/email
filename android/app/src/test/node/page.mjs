// Plays the engine's WebView for EngineTest: runs the real engine.js and passes its messages through stdin and stdout.
// One message is: 1 byte kind (0 text, 1 bytes), 4 bytes length (little endian), content.
import { readFileSync, writeSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import process from 'node:process';
import { Buffer } from 'node:buffer';

const link = globalThis.AerogramHost = {
  onmessage: null,
  postMessage(m) {
    const body = typeof m === 'string' ? Buffer.from(m) : Buffer.from(m), head = Buffer.alloc(5);
    head[0] = typeof m === 'string' ? 0 : 1; head.writeUInt32LE(body.length, 1);
    const all = Buffer.concat([head, body]);
    for (let at = 0; at < all.length;) { try { at += writeSync(1, all, at); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }
  },
};
const code = readFileSync(process.argv[2], 'utf8');
let had = Buffer.alloc(0);
process.stdin.on('data', (d) => {
  had = Buffer.concat([had, d]);
  while (had.length >= 5 && had.length >= 5 + had.readUInt32LE(1)) {
    const end = 5 + had.readUInt32LE(1), body = had.subarray(5, end), text = had[0] === 0;
    had = had.subarray(end);
    setImmediate(() => link.onmessage?.({ data: text ? body.toString() : new Uint8Array(body).buffer })); // each in a turn of its own, as in a browser
  }
});
process.on('uncaughtException', (e) => { console.error(e?.stack || e); process.exit(1); });
process.stdin.on('end', () => process.exit(0));
delete globalThis.process; // a WebView has none
runInThisContext(code, { filename: 'engine.js' });

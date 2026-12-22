// The app as a process of its own that keeps changing mail until it is killed (see sync-trouble.test.js).
// node sync-child.js <dir> <user> <port> <seed>
import { tuning } from '../src/sync/line.js';
import { app, sleep, useServer } from './sync-kit.js';

const [dir, user, port, seed] = process.argv.slice(2);
Object.assign(tuning, { pauses: [60, 100] });
useServer(Number(port));
let n = Number(seed);
const random = (max) => { n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff; return (n >> 8) % max; };
const x = await app(user, { dir });
process.send('started');
for (;;) {
  const all = (await x.all()).filter((m) => m.folder !== 'trash');
  if (!all.length) { await sleep(20); continue; } // the first reading has just begun
  const ops = Array.from({ length: 1 + random(4) }, () => all[random(all.length)]).map((m) => ({ id: m.id, patch: [{ folder: ['inbox', 'archive', 'trash', 'junk'][random(4)] }, { unread: !m.unread }, { flagged: !m.flagged }][random(3)] }));
  await x.commit(...ops);
  process.send(ops.length);
  await sleep(random(120));
}

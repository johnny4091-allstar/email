// A message must not be able to stop the app, whatever is in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { FIELDS } from './hostile/worker.mjs';

const SIZE = Number(process.env.HOSTILE_SIZE || 150000), SLOW = Number(process.env.HOSTILE_SLOW || 2500), DEAD = 8000, GROUPS = 4;
/** Runs the fields one by one; a worker that hangs is stopped and the search goes on behind that field. */
async function measure(fields) {
  const slow = [], broken = [];
  while (fields.length) {
    const stuck = await new Promise((done, fail) => {
      let at = '', timer = null;
      const w = new Worker(new URL('./hostile/worker.mjs', import.meta.url), { workerData: { fields, size: SIZE } });
      const over = (x) => { clearTimeout(timer); w.terminate(); done(x); };
      w.on('error', fail);
      w.on('message', (m) => {
        clearTimeout(timer);
        if (m.done) return over(null);
        if (m.at) { at = m.at; timer = setTimeout(() => { slow.push(`${at}: no end`); over(at.split(' filled with ')[0]); }, DEAD); return; }
        if (m.ms > SLOW) slow.push(`${at}: ${Math.round(m.ms)} ms`);
        if (m.error) broken.push(`${at}: ${m.error}`);
      });
    });
    if (stuck === null) break;
    fields = fields.slice(fields.indexOf(stuck) + 1);
  }
  return { slow, broken };
}
test('no field of a message can keep the engine busy', { timeout: 300000 }, async () => {
  const all = Object.keys(FIELDS), found = await Promise.all(Array.from({ length: GROUPS }, (_, g) => measure(all.filter((_, i) => i % GROUPS === g))));
  if (process.env.HOSTILE_SHOW) console.log([...new Set(found.flatMap((f) => f.broken))].join('\n'));
  assert.deepEqual([...new Set(found.flatMap((f) => f.slow))], []);
});

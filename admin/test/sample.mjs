// A server with invented releases, people and counts, to look at the page: node admin/test/sample.mjs [port] [full|empty|fresh] [plain]
// empty: one owner, no version. fresh: the very first start. plain: without the second step.
// Sign in with mara@aurora.example and the password "seven quiet lanterns".
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { dayOf } from '../src/counts.js';
import { browser, codeNow, makeRelease, newKey, OWNER } from './help.js';

const port = Number(process.argv[2] || 4650), DAY = 864e5, folder = mkdtempSync(join(tmpdir(), 'aerogram-sample-')), password = OWNER.password;
const clock = { ago: process.argv[3] === 'fresh' ? 0 : 36 * DAY }, now = () => Date.now() - clock.ago;
const app = createApp({ folder, url: `http://localhost:${port}`, now, cost: { N: 1024, r: 8, p: 1 }, spare: 0 });
const server = http.createServer(app.handle);
await new Promise((go) => { server.listen(port, '127.0.0.1', go); });
const s = { url: `http://localhost:${port}`, at: `http://127.0.0.1:${port}`, clock: { get t() { return now(); } } }, mara = browser(s), tom = browser(s), key = newKey(), secrets = {};
// Goes to a day in the past and signs both in again, sessions do not last that long.
const at = async (days, hours = 0) => { clock.ago = days * DAY - hours * 3.6e6; await signIn(mara, OWNER.email, password, secrets.mara); if (secrets.tom) await signIn(tom, 'tom@aurora.example', secrets.tom); };
const must = (r) => { if (r.status >= 300) throw new Error(JSON.stringify(r.body)); return r.body; };
const signIn = async (b, email, pass, secret) => must(await b.post('/signin', { email, password: pass, ...(secret && { code: codeNow(s, secret) }) }));

if (process.argv[3] === 'fresh') console.log(`Setup code: ${app.setupCode}`);
else {
  must(await mara.post('/setup', { code: app.setupCode, ...OWNER }));
  const { secret } = must(await mara.post('/me/second/start'));
  secrets.mara = secret;
  must(await mara.post('/me/second/finish', { code: codeNow(s, secret) }));
  if (process.argv[3] !== 'empty') {
    must(await mara.post('/settings/keys', { key: key.raw, name: 'Main key', password }));
    const join1 = async (b, email, name, role) => must(await b.post('/join', { link: must(await mara.post('/people/invite', { email, role, password })).link.split('#join=')[1], name, password: `${name} likes boats 42` }));
    await join1(tom, 'tom@aurora.example', 'Tom Berg', 'editor');
    secrets.tom = 'Tom Berg likes boats 42';
    await join1(browser(s), 'ines@aurora.example', 'Ines Duarte', 'editor');
    const bring = async (who, release, change) => { const { release: id } = must(await who.upload(makeRelease(key, { bytes: 90000 + Math.round(Math.random() * 3e4), patch: { date: new Date(now()).toISOString() }, ...release }), { piece: 1e6 })); must(await who.post(`/releases/${id}/publish`, { channel: 'stable', password: who === tom ? secrets.tom : password, ...change })); return id; };
    const change = async (who, id, step, body) => must(await who.post(`/releases/${id}/${step}`, { password: who === tom ? secrets.tom : password, ...body }));
    await bring(mara, { version: '0.1.0', notes: 'The first version.' }, { percent: 100, password });
    await at(35); await bring(mara, { version: '0.1.0', platform: 'android', notes: 'The first version.' }, { percent: 100, password });
    await at(24);
    const w2 = await bring(mara, { version: '0.2.0', notes: 'Search finds mail while you type.\nThe calendar shows several days side by side.\nSending large files is quicker.' }, { percent: 20 });
    await at(22); await change(mara, w2, 'change', { percent: 50 });
    await at(20); await change(mara, w2, 'change', { percent: 100, password });
    await at(19); await bring(mara, { version: '0.2.0', platform: 'android', notes: 'Search finds mail while you type.\nReplies can be sent from the notification.' }, { percent: 100, password });
    await at(11);
    const w3 = await bring(tom, { version: '0.2.1', notes: 'Signing in to Yahoo works again.' }, { percent: 50 });
    await at(10, 2); await change(tom, w3, 'pause');
    await at(10, 5); await change(tom, w3, 'withdraw');
    await at(3);
    const w4 = await bring(tom, { version: '0.3.0', notes: 'Folders can be sorted by hand.\nMail with many pictures opens faster.\nAn invitation shows whether you are free at that time.' }, { percent: 5 });
    await at(2, 1); await change(mara, w4, 'change', { percent: 20, plan: 20, password });
    await bring(tom, { version: '0.3.0', platform: 'android', notes: 'Folders can be sorted by hand.\nThe list scrolls smoothly on older phones.' }, { percent: 50 });
    await at(1.9); await bring(tom, { version: '0.4.0', notes: 'First look at tasks beside the inbox.' }, { percent: 50, channel: 'beta' });
    await at(1);
    const last = app.db.get("SELECT id FROM releases WHERE version = '0.4.0'").id;
    await change(mara, last, 'pause');
    must(await mara.upload(makeRelease(key, { version: '0.4.0', platform: 'android', bytes: 88000, notes: 'First look at tasks beside the inbox.' }), { piece: 1e6 }));
    must(await mara.post('/people/invite', { email: 'olu@aurora.example', role: 'owner', password }));
    app.db.run("UPDATE releases SET next = ? WHERE plan > 0", Date.now() + 0.6 * DAY);
    // Real packages are larger than these stand-ins.
    app.db.run("UPDATE releases SET size = CASE platform WHEN 'windows' THEN 118400000 + id * 310000 ELSE 24100000 + id * 90000 END");
    // Each version rises along a curve after it came out; weekends are quieter.
    const out = { windows: [['0.1.0', 40, 1], ['0.2.0', 24, .97], ['0.2.1', 11, .04], ['0.3.0', 3, .6], ['0.4.0', 1.9, .03]], android: [['0.1.0', 40, 1], ['0.2.0', 19, .95], ['0.3.0', 2, .7]] };
    clock.ago = 0;
    for (const [platform, versions] of Object.entries(out)) for (let ago = 34; ago >= 0; ago--) {
      const t = Date.now() - ago * DAY, weekend = [0, 6].includes(new Date(t).getUTCDay()), all = Math.round((platform === 'windows' ? 620 : 410) * (1 + (34 - ago) / 38) * (weekend ? .7 : 1) * (ago ? 1 : .35));
      let left = 1;
      for (const [version, since, top] of [...versions].reverse()) {
        const age = since - ago, share = version === '0.1.0' ? left : version === '0.2.1' && ago < 9 ? left * .015 : age <= 0 ? 0 : left * top * (1 - Math.exp(-age / 3.2)), n = Math.round(all * share);
        left -= share;
        if (n > 0) app.db.run('INSERT INTO counts VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = excluded.n', dayOf(t), platform, version === '0.4.0' ? 'beta' : 'stable', version, n);
      }
    }
  }
  clock.ago = 0;
  app.db.run('UPDATE people SET second = NULL WHERE id = 1 AND ?', process.argv[4] === 'plain' ? 1 : 0);
  console.log(`${s.url}/admin/  ${OWNER.email}  ${password}  second step: ${secret}`);
}
process.on('SIGTERM', () => { server.closeAllConnections(); app.close(); rmSync(folder, { recursive: true, force: true }); process.exit(0); });

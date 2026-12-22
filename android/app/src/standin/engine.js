// Takes the place of the mail engine in a debug build made with -PstandIn: tries every part of the bridge on a real phone
// and writes what it finds to the log. `adb logcat -s Aerogram` shows it. With { "check": { host, port, ... } } in
// files/services.json it also opens real connections, for example to tools/testserver at 10.0.2.2.
const link = globalThis.AerogramHost, waiting = new Map(), events = new Map(), frames = new Map();
let next = 1, page = 0;
const tell = (name, ...args) => link.postMessage(JSON.stringify({ name, args }));
const ask = (name, ...args) => new Promise((ok, no) => { const id = next++; waiting.set(id, [ok, no]); link.postMessage(JSON.stringify({ id, name, args })); });
const say = (text) => tell('log', 'info', `stand-in: ${text}`);
const on = (name, fn) => events.set(name, fn);
const once = (name) => new Promise((ok) => on(name, ok));
link.onmessage = ({ data }) => {
  if (typeof data !== 'string') { const n = new DataView(data).getUint32(0, true); frames.get(n)?.(new Uint8Array(data, 4, 1)[0], new Uint8Array(data, 5)); return; }
  const m = JSON.parse(data);
  if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); if (m.error) no(Object.assign(new Error(m.error.message), { code: m.error.code })); else ok(m.result); } else events.get(m.event)?.(m.data);
};
function frame(n, kind, bytes) { const b = new Uint8Array(5 + bytes.length); new DataView(b.buffer).setUint32(0, n, true); b[4] = kind; b.set(bytes, 5); link.postMessage(b.buffer); }
const check = async (name, fn) => { const start = performance.now(); try { say(`${name}: ${await fn()} (${Math.round(performance.now() - start)} ms)`); } catch (e) { say(`${name} FAILED: ${e.code || ''} ${e.message}`); } };

on('ui-open', (d) => { page = d.page; say(`interface ${page}`); });
on('ui', (text) => { const { id, method } = JSON.parse(text); say(`interface asks ${method}`); tell('ui', JSON.stringify({ id, error: { code: 'unsupported', message: 'This build has no mail engine.' } }), page); });
on('run', (d) => { say(`run: ${d.reason}`); tell('done'); });
on('stop', () => tell('done'));
for (const name of ['resume', 'online', 'offline', 'open', 'compose', 'notification', 'signed-in']) on(name, (d) => { say(name === 'signed-in' ? name : `${name} ${JSON.stringify(d)}`); if (['open', 'compose'].includes(name)) tell('ui', JSON.stringify({ event: name, data: d }), page); });

(async () => {
  const hello = await ask('hello');
  say(`hello ${JSON.stringify({ ...hello, services: Object.keys(hello.services) })}, hidden ${globalThis.document?.hidden}`);
  if (hello.background) return;
  await check('timers', async () => { const t = performance.now(); for (let i = 0; i < 20; i++) await new Promise((r) => { setTimeout(r, 10); }); return `20 x 10 ms took ${Math.round(performance.now() - t)}`; });
  await check('database', async () => {
    const [, , , , found] = await ask('db', [
      { sql: 'CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, b BLOB)', params: [] }, { sql: 'CREATE VIRTUAL TABLE IF NOT EXISTS probe_text USING fts5(t, tokenize = "unicode61 remove_diacritics 2")', params: [] },
      { sql: 'INSERT INTO probe (b) VALUES (?)', params: [{ $b: 'AAEC/w==' }] }, { sql: 'INSERT INTO probe_text (t) VALUES (?)', params: ['Grüße aus Zürich'] },
      { sql: "SELECT count(*) AS n, sqlite_version() AS v FROM probe_text WHERE probe_text MATCH 'zur*'", params: [] },
    ]);
    return JSON.stringify(found.rows[0]);
  });
  await check('secrets', async () => { const before = await ask('secret-get', 'probe'); await ask('secret-set', 'probe', 'p\u00e4ss'); return `${(await ask('secret-get', 'probe')) === 'p\u00e4ss' ? 'kept' : 'WRONG'}, ${before === null ? 'first start' : 'found from last time'}`; });
  await check('files', async () => {
    const all = new Uint8Array(3_000_000).map((_, i) => (i * 31) & 255), { transfer } = await ask('file-stream', 'probe', 'write'), done = once('file-done');
    for (let i = 0; i < all.length; i += 65536) frame(transfer, i + 65536 < all.length ? 1 : 2, all.subarray(i, i + 65536));
    const end = await done;
    if (end.error) throw new Error(end.error.message);
    const back = await ask('file-stream', 'probe', 'read'), got = await new Promise((ok) => { const parts = []; frames.set(back.transfer, (kind, b) => { parts.push(...b); tell('seen', back.transfer, b.length); if (kind === 2) ok(parts); }); });
    await ask('file-remove', 'probe');
    return got.length === all.length && got.every((x, i) => x === all[i]) ? '3 MB there and back' : `WRONG, ${got.length} bytes`;
  });
  if (globalThis.document) for (const [what, url] of [['web', 'https://example.com/'], ['another page', 'https://ui.aerogram.localhost/index.html']]) await check(`page reaches ${what}`, async () => fetch(url).then(() => 'YES, THIS IS WRONG', () => 'no, as it should be'));
  const c = hello.services.check;
  if (c) {
    await check('certificate', async () => { const { socket } = await ask('connect', { host: c.host, port: c.port, tls: true }); const text = await new Promise((ok) => { frames.set(socket, (kind, b) => ok(new TextDecoder().decode(b))); }); tell('destroy', socket); return text.slice(0, 40).trim(); });
    await check('wrong name', async () => ask('connect', { host: c.host, port: c.port, tls: true, servername: 'other.example' }).then(() => 'CONNECTED, THIS IS WRONG', (e) => `refused, ${e.code}`));
  }
  await check('mail server names', async () => JSON.stringify(await ask('resolve', 'example.com', 'MX')));
  say('checks finished');
})().catch((e) => say(`FAILED: ${e.message}`));

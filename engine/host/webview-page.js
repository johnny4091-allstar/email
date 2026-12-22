// What runs in the hidden WebView: starts the engine, links it to the interface, and does background runs.
// webview-build.mjs bundles this file; Kotlin's side of every message is in docs/ANDROID-BRIDGE.md.
import { openBridge, webviewHost } from './webview.js';
import { useNet } from './shims/socket.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

export async function runEngine({ link, services = {}, updates = null, createEngine, patience = 3500 }) {
  const bridge = openBridge(link), { tell } = bridge;
  let page = null; // the interface's page, while there is one
  let host = null, foreground = false, stopping = false, runs = 0, taps = Promise.resolve();
  const queued = []; // events for an interface that is not there yet: a tapped notification, a mailto link, a share

  const fail = (what, e) => host?.log('error', `${what}: ${e?.stack || e}`);
  globalThis.addEventListener?.('error', (e) => fail('page', e.error || e.message));
  globalThis.addEventListener?.('unhandledrejection', (e) => { e.preventDefault(); fail('promise', e.reason); });

  let ready, setReady;
  ready = new Promise((resolve, reject) => { setReady = { resolve, reject }; });
  ready.catch(() => {});

  const toPage = (event, data) => { if (page !== null) tell('ui', JSON.stringify({ event, data }), page); else if (event === 'open' || event === 'compose') queued.push([event, data]); };
  /** With an interface: lasting connections, and everything the parts do while the app is in use. */
  async function toFront() {
    if (foreground) return;
    foreground = true;
    try { await (await ready).start(); } catch (e) { fail('start', e); }
  }
  /** One pass over everything without lasting connections. Kotlin hears `done` when nothing is left to do, whatever happened. */
  async function run() {
    runs++;
    try {
      const engine = await ready;
      await taps; // what the person tapped goes first, so that this pass carries it to the server
      await host.wakeDue();
      await engine.start({ background: true });
      // What a part began without waiting for it (notifications, automatic replies) ends before Android takes the page away.
      await Promise.race([Promise.all(Object.values(engine.ctx.parts || {}).map((p) => p.idle?.())), sleep(30000)]);
    } catch (e) { fail('run', e); }
    await taps;
    await bridge.quiet();
    if (!--runs && !stopping) tell('done');
  }

  bridge.on('ui-open', (d) => { page = d?.page ?? (page ?? 0) + 1; toFront(); queued.splice(0).forEach(([e, data]) => toPage(e, data)); });
  bridge.on('ui-closed', () => { page = null; });
  bridge.on('ui', async (text) => {
    const from = page, { id, method, params } = JSON.parse(text);
    let answer;
    try { answer = await (await ready).call(method, params); } catch { answer = { error: { code: 'server', message: 'The mailbox on this device could not be opened. Please restart the app.' } }; }
    // Another page counts its requests from 1 again, so an answer must not reach it.
    if (from === page && page !== null) tell('ui', JSON.stringify({ id, ...answer }), page);
  });
  bridge.on('open', (d) => toPage('open', d));
  // Files another app shares arrive as the host's own files: the engine has to know them before they can be sent.
  bridge.on('compose', async ({ files, ...d } = {}) => {
    if (!files?.length) { toPage('compose', d); return; }
    try {
      const { chosen } = (await ready).ctx.parts.content.files;
      const attachments = await Promise.all(files.map((f) => chosen({ file: f.id, name: f.name, type: f.type, size: f.size })));
      toPage('compose', { ...d, attachments });
    } catch (e) { fail('share', e); toPage('compose', d); }
  });
  bridge.on('run', run);
  // A button on a notification; Kotlin sends `run` after it when the app is closed. After a crash it comes again with the
  // same key: what was done is not done twice. The part gets the key too, as the crash can come between its work and our note.
  bridge.on('notification', (d) => {
    if (!d.action) { toPage('open', d); return; }
    taps = taps.then(async () => {
      const engine = await ready, { db } = engine.ctx, done = d.key ? (await db.meta('taps')) || [] : [];
      if (done.includes(d.key)) return;
      await engine.call('notificationAction', d);
      if (d.key) await db.setMeta('taps', [...done, d.key].slice(-200));
    }).catch((e) => fail('notification', e));
  });
  bridge.on('signed-in', (d) => ready.then((e) => e.call('signedIn', d)).catch(() => {})); // Android had stopped the app while the person was in the browser
  bridge.on('stop', async () => {
    stopping = true;
    host?.close();
    await Promise.race([ready.then((e) => e.stop()).catch(() => {}), sleep(patience)]);
    await bridge.quiet(800);
    tell('done');
  });

  const hello = await bridge.ask('hello');
  host = webviewHost(bridge, hello, services, updates);
  useNet(host.net);
  try {
    const engine = await createEngine(host);
    engine.on(toPage);
    setReady.resolve(engine);
    if (hello.background) return { engine, host, bridge }; // `run` comes next
    toFront();
    host.wakeDue().catch((e) => fail('wake', e));
    return { engine, host, bridge };
  } catch (e) {
    fail('engine', e);
    setReady.reject(e);
    throw e;
  }
}

// Runs the finished bundle in Chromium as Android's WebView would: same address, same content policy, same message object.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { kotlin } from './webview-kotlin.mjs';
import { canRun, provider } from './webview-servers.mjs';

export const ADDRESS = 'https://engine.aerogram.localhost/engine.html';
/** Playwright is not among this project's packages; the test uses the one of the computer and is skipped without it. */
export function findPlaywright() {
  const places = [import.meta.url, ...(process.env.NODE_PATH || '').split(':').filter(Boolean).map((p) => join(p, 'x.js')), join(process.execPath, '../../lib/node_modules/x.js')];
  try { places.push(join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'x.js')); } catch { /* no npm */ }
  for (const p of places) for (const name of ['playwright', 'playwright-core']) try { const { chromium } = createRequire(p)(name); if (existsSync(chromium.executablePath())) return chromium; } catch { /* next */ }
  return null;
}

// Every message is a task of its own, as in a WebView.
function pageSide() {
  const channel = new MessageChannel(), text = (b) => { let s = ''; for (let i = 0; i < b.length; i += 24576) s += String.fromCharCode.apply(null, b.subarray(i, i + 24576)); return btoa(s); };
  globalThis.AerogramHost = { onmessage: null, postMessage(m) { globalThis.toKotlin(typeof m === 'string' ? `t${m}` : `b${text(new Uint8Array(m))}`); } };
  channel.port1.onmessage = ({ data }) => globalThis.AerogramHost.onmessage?.({ data });
  globalThis.fromKotlin = (list) => { for (const m of list) channel.port2.postMessage(m[0] === 't' ? m.slice(1) : Uint8Array.from(atob(m.slice(1)), (c) => c.charCodeAt(0)).buffer); };
}

/** A page with the bundle in `out`. Give it Kotlin's half with `attach` before `open`. */
export async function engineView(browser, out) {
  const context = await browser.newContext(), page = await context.newPage(), cdp = await context.newCDPSession(page), errors = [], outside = [];
  let half = null, batch = null, dead = false;
  page.on('pageerror', (e) => errors.push(e.stack || e.message));
  await context.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== 'https://engine.aerogram.localhost') { outside.push(u.href); return route.abort(); }
    const type = u.pathname.endsWith('.js') ? 'text/javascript' : 'text/html';
    try { await route.fulfill({ status: 200, contentType: type, body: await readFile(join(out, u.pathname)) }); } catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Runtime.addBinding', { name: 'toKotlin' });
  cdp.on('Runtime.bindingCalled', ({ name, payload }) => { if (name === 'toKotlin' && !dead) half?.receive(payload[0] === 't' ? payload.slice(1) : Buffer.from(payload.slice(1), 'base64')); });
  await page.addInitScript(pageSide);
  return {
    page, errors, outside,
    attach(kotlinHalf) { half = kotlinHalf; },
    post(message) {
      if (dead) return;
      const m = typeof message === 'string' ? `t${message}` : `b${message.toString('base64')}`;
      if (batch) { batch.push(m); return; }
      batch = [m];
      setImmediate(() => { const list = batch; batch = null; cdp.send('Runtime.evaluate', { expression: `fromKotlin(${JSON.stringify(list)})` }).catch(() => {}); });
    },
    open: () => page.goto(ADDRESS),
    /** Android ends the WebView without a word. */
    async kill() { dead = true; await context.close(); },
  };
}

/** What the tests with a browser share: the browser, a mail provider that Node trusts too, and a folder. `skip` says why there is none. */
export function stage(name) {
  const chromium = canRun() && findPlaywright(), skip = !canRun() ? 'dovecot is not installed' : !chromium ? 'Playwright with Chromium is not installed' : !tls.setDefaultCACertificates ? 'needs Node 22.19 or newer' : false;
  const it = {
    skip, mail: null, home: '',
    async open() {
      it.home = mkdtempSync(join(tmpdir(), 'aerogram-browser-'));
      it.mail = await provider(name);
      tls.setDefaultCACertificates([...tls.getCACertificates('bundled'), it.mail.ca]);
      it.browser = await chromium.launch();
    },
    async close() { await it.browser?.close(); await it.mail?.stop(); if (it.home) rmSync(it.home, { recursive: true, force: true }); },
    /** A WebView with the bundle in `out`, and Kotlin's half with its files in `dir`. */
    async view(out, options = {}) {
      const v = await engineView(it.browser, out), half = kotlin({ dir: options.dir || mkdtempSync(join(it.home, 'phone-')), post: v.post, ca: it.mail.ca, ...options });
      v.attach(half);
      await v.open();
      return { ...v, half, async stop() { await v.kill(); half.kill(); } };
    },
  };
  return it;
}

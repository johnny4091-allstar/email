// The mail libraries in the finished Android bundle, in Chromium and with real mail servers: they must do what they do in Node.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { bundleEngine } from '../host/webview-build.mjs';
import { stage } from './webview-chromium.mjs';
import { trouble } from './webview-servers.mjs';
import { step, steps } from './webview-steps.js';

const on = stage('webview-libs'), { skip } = on;
let bad;
before(async () => { if (skip) return; await on.open(); bad = await trouble(on.mail); });
after(async () => { bad?.stop(); await on.close(); });

test('the mail libraries do the same in the WebView as in Node', { skip, timeout: 60000 }, async (t) => {
  await bundleEngine({ out: join(on.home, 'libs'), entry: fileURLToPath(new URL('./webview-libs.js', import.meta.url)) });
  const v = await on.view(join(on.home, 'libs')), { stop: _, ...ports } = bad, options = { ...ports, ports: on.mail.ports };
  await v.page.evaluate(() => globalThis.libs.then(() => true));
  // Kotlin has one code for every issuer that is not trusted.
  const same = (r) => JSON.parse(JSON.stringify(r).replace(/DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY/g, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'));
  for (const name of Object.keys(steps)) {
    await t.test(name, async () => {
      const inPage = () => v.page.evaluate(async ([n, o]) => (await globalThis.libs).step(n, o), [name, options]);
      // Those that look at a mailbox the other one changes take turns.
      const [node, web] = ['receive', 'idle'].includes(name) ? [await step(name, options), await inPage()] : await Promise.all([step(name, options), inPage()]);
      assert.deepEqual(same(web), same(node));
    });
  }
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.outside, [], 'the page itself never uses the network');
  assert.ok(v.half.count.mostWaiting <= 1024 * 1024 + 65536);
  await v.stop();
});

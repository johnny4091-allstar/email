// Bundles the engine for the hidden WebView of the Android app: engine.html and engine.js, which need nothing else.
// The mail libraries are written for Node; where they ask for a module of Node they get a stand-in from shims/.
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url)), root = fileURLToPath(new URL('../..', import.meta.url));
const shim = (name) => `${here}shims/${name}.js`;
const absent = ['fs', 'fs/promises', 'http', 'https', 'child_process', 'zlib', 'worker_threads'];
const STAND_INS = {
  ...Object.fromEntries(['buffer', 'crypto', 'dns', 'net', 'os', 'path', 'process', 'querystring', 'timers', 'tls', 'url', 'util'].map((n) => [n, shim(n)])),
  ...Object.fromEntries(absent.map((n) => [n, shim('absent')])),
  stream: 'readable-stream', events: 'events/events.js', string_decoder: 'string_decoder/lib/string_decoder.js', // small npm packages with Node's own code
};
const builtin = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

const standIns = {
  name: 'stand-ins',
  setup(b) {
    // `buffer/` and `process/` are how packages name the npm copies of these modules.
    b.onResolve({ filter: /^(node:)?[a-z_]+(\/promises)?\/?$/ }, async ({ path, kind, importer, resolveDir, pluginData }) => {
      if (pluginData === 'again') return;
      const name = path.replace(/^node:/, '').replace(/\/$/, '');
      if (name === 'pino') return { path: shim('silent-log') };
      if (name === 'socks') return { path: shim('absent') };
      if (!builtin.has(name)) return;
      const to = STAND_INS[name];
      if (!to) return { errors: [{ text: `There is no stand-in for Node's "${name}" on Android (engine/host/shims), wanted by ${importer}` }] };
      return to.startsWith('/') || /^[A-Z]:/i.test(to) ? { path: to } : b.resolve(to, { kind, importer, resolveDir: root, pluginData: 'again' });
    });
  },
};

/** The licences of what went into the bundle. Their terms ask that the text comes with the copy. */
async function licences(inputs) {
  const names = [...new Set(Object.keys(inputs).map((f) => f.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[0]).filter(Boolean))].sort(), out = [];
  for (const dir of names) {
    const pkg = JSON.parse(await readFile(`${root}/${dir}/package.json`, 'utf8')), file = (await readdir(`${root}/${dir}`)).find((f) => /^(licen[cs]e|copying)/i.test(f));
    out.push(`${pkg.name} ${pkg.version} (${pkg.license})\n\n${file ? (await readFile(`${root}/${dir}/${file}`, 'utf8')).trim() : 'No licence file in the package.'}\n`);
  }
  return out.join(`\n${'-'.repeat(80)}\n\n`);
}

/** Only what belongs on a phone: the client for Windows stays out of the package, together with its secret. */
export function forPhone({ google, ...services } = {}) {
  const android = google?.android || (google?.clientId ? { clientId: google.clientId } : null);
  return { ...services, ...(android && { google: { android, ...(google.endpoints && { endpoints: google.endpoints, servers: google.servers }) } }) };
}

/** Writes engine.html, engine.js and licences.txt to `out`. `entry` is for tests that bring their own page code. */
export async function bundleEngine({ out, services = {}, updates = null, entry, minify = true }) {
  await mkdir(out, { recursive: true });
  const main = "import { runEngine } from './webview-page.js'; import { createEngine } from '../src/index.js'; runEngine({ link: globalThis.AerogramHost, services: SERVICES, updates: UPDATES, createEngine }).catch(() => {});";
  const { metafile } = await build({
    ...(entry ? { entryPoints: [entry] } : { stdin: { contents: main, resolveDir: here, sourcefile: 'engine-page.js' } }),
    bundle: true, platform: 'browser', target: 'chrome120', format: 'iife', charset: 'utf8', minify, legalComments: 'none', logLevel: 'warning', metafile: true, absWorkingDir: root.replace(/\/$/, ''),
    outfile: `${out}/engine.js`, plugins: [standIns], inject: [shim('globals')], define: { global: 'globalThis', SERVICES: JSON.stringify(forPhone(services)), UPDATES: JSON.stringify(updates) },
    drop: ['debugger', 'console'], // the phone's system log must not get to see what libraries have to say about mail
  });
  await copyFile(`${here}engine.html`, `${out}/engine.html`);
  await writeFile(`${out}/licences.txt`, await licences(metafile.inputs));
  return metafile;
}

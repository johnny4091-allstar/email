// Puts the apps together. `node tools/build.mjs [desktop] [android]` (both when nothing is named).
//   build/ui        the interface, with its fonts and a strict content policy, ready for any shell
//   build/desktop   the Electron app: shell, engine for Node, interface
//   build/android   what the Android project packs as assets: interface and engine for its hidden WebView
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)), want = process.argv.slice(2), all = !want.length;
const pkg = JSON.parse(await readFile(`${root}/package.json`, 'utf8'));
const servicesFile = `${root}/config/services.json`;
const services = existsSync(servicesFile) ? JSON.parse(await readFile(servicesFile, 'utf8')) : {};
const updatesFile = `${root}/config/updates.json`;
const updates = existsSync(updatesFile) ? JSON.parse(await readFile(updatesFile, 'utf8')) : null;

// Nothing in the interface may load from or talk to the network: pictures from the web arrive through the engine.
export const POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src blob: data:; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'";

/** The page as the apps show it: own fonts, nothing from the web, the policy above. */
export function appPage(page, policy = POLICY) {
  page = page.replace(/<link rel="preconnect"[^>]*>\n?/g, '').replace(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis[^>]*>/, '<link rel="stylesheet" href="vendor/fonts/fonts.css">').replace(/<meta name="claude:search"[^>]*>\n?/, '');
  if (/https?:\/\//.test(page)) throw new Error('index.html still loads something from the web');
  return page.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${policy}">`);
}

// The preview's mailbox stays out of the apps. Its pictures are drawn for the names its messages use ('cabin-hero'); a real message
// with such a name would get one of them, so the apps have none.
const LEFT_OUT = ['js/data/sample.js', 'js/data/pictures.js'];
const NO_PICTURES = '// The apps have no sample pictures.\nexport const pictureUrl = () => null;\n';

export async function buildUi(out) {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const skip = new Set(LEFT_OUT.map((f) => join(root, f)));
  for (const d of ['js', 'css', 'vendor']) await cp(join(root, d), `${out}/${d}`, { recursive: true, filter: (from) => !skip.has(from) });
  await writeFile(`${out}/js/data/pictures.js`, NO_PICTURES);
  const page = appPage(await readFile(`${root}/index.html`, 'utf8'));
  await writeFile(`${out}/index.html`, page);
}

async function desktop() {
  const out = `${root}/build/desktop`;
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await buildUi(`${out}/ui`);
  const node = { bundle: true, platform: 'node', target: 'node24', format: 'esm', external: ['electron'], logLevel: 'warning', legalComments: 'none', banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } };
  await build({ ...node, entryPoints: { engine: `${root}/desktop/engine.mjs` }, outdir: out, outExtension: { '.js': '.mjs' }, define: { UPDATES: JSON.stringify(updates), SERVICES: JSON.stringify({ ...services, google: services.google && { desktop: services.google.desktop } }) } });
  await build({ ...node, entryPoints: { main: `${root}/desktop/main.mjs` }, outdir: out, outExtension: { '.js': '.mjs' }, define: { UPDATES: JSON.stringify(updates) } });
  await build({ entryPoints: [`${root}/desktop/preload.cjs`], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: `${out}/preload.cjs` });
  await cp(`${root}/desktop/icons`, `${out}/icons`, { recursive: true });
  await writeFile(`${out}/package.json`, JSON.stringify({ name: 'aerogram-mail', productName: 'Aerogram', version: pkg.version, description: 'Mail, calendar and contacts for all your accounts', author: pkg.author || 'Aerogram', main: 'main.mjs', type: 'module' }, null, 2));
}

async function android() {
  const out = `${root}/build/android`, make = `${root}/engine/host/webview-build.mjs`;
  await rm(out, { recursive: true, force: true });
  await buildUi(`${out}/ui`);
  if (!existsSync(make)) return console.warn('The Android engine bundle is not there yet');
  const { bundleEngine } = await import(make);
  await bundleEngine({ out: `${out}/engine`, services, updates });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(servicesFile)) console.warn('config/services.json is missing: signing in with Google and Microsoft stays switched off. See docs/SETUP.md.');
  if (!updates) console.warn('config/updates.json is missing: these apps cannot be updated. See docs/SETUP.md.');
  if (all || want.includes('desktop')) await desktop();
  if (all || want.includes('android')) await android();
  console.log('Built', all ? 'desktop and android' : want.join(' and '));
}

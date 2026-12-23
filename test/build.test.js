// What the app packages contain: the interface without the preview's mailbox, and nothing that loads from the web.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const build = await import('../tools/build.mjs');

test('the page of the apps', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'aerogram-build-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  await build.buildUi(`${out}/ui`);
  const page = await readFile(`${out}/ui/index.html`, 'utf8');
  assert.doesNotMatch(page, /https?:\/\//);
  assert.match(page, /vendor\/fonts\/fonts\.css/);
  assert.match(page, /Content-Security-Policy/);
  assert.ok(page.indexOf('js/early.js') < page.indexOf('css/base.css'), 'the last look is known before anything is drawn');
  assert.ok(page.indexOf('js/lib/splash.js') < page.indexOf('js/main.js'), 'the lights are up while the mailboxes open');
  assert.ok(!existsSync(`${out}/ui/js/data/sample.js`));
  assert.equal((await import(`${out}/ui/js/data/pictures.js`)).pictureUrl('cabin-hero'), null);
  for (const m of page.matchAll(/(?:src|href)="([^"#]+)"/g)) assert.ok(existsSync(`${out}/ui/${m[1]}`), m[1]);
  // every module that is loaded at the start is there; the sample mail is only asked for when there is no engine
  const files = (await readdir(`${out}/ui/js`, { recursive: true })).filter((f) => f.endsWith('.js'));
  for (const f of files) for (const m of (await readFile(`${out}/ui/js/${f}`, 'utf8')).matchAll(/^(?:import|export)\b[^'"\n]*?(?:from )?'(\.[^']+)'/gm)) assert.ok(existsSync(join(out, 'ui/js', f, '..', m[1])), `${f} needs ${m[1]}`);
});

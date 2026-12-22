// Bringing the file to the server in pieces. Goes on after a broken connection, and while the person looks at another section.
import { app, changed, del, get, post, Problem } from './api.js';

const PIECE = 8e6;
export const upload = { state: 'none', got: 0, size: 0, name: '', error: null };
let turn = 0;
const set = (patch) => { Object.assign(upload, patch); changed(); };
const sleep = (ms) => new Promise((go) => { setTimeout(go, ms); });

/** The releases in what was chosen: every release.json with the file it was signed for beside it. files: [{ path, file }] */
export async function findReleases(files) {
  const found = [];
  for (const { path, file } of files.filter((f) => /(^|\/)[^/]*release\.json$/i.test(f.path) && f.file.size < 200000)) {
    let release, manifest;
    try { release = JSON.parse(await file.text()); manifest = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(release.manifest), (c) => c.charCodeAt(0)))); } catch { continue; }
    const folder = path.slice(0, path.lastIndexOf('/') + 1), name = manifest?.file?.name;
    found.push({ release, name, version: manifest.version, platform: manifest.platform, file: files.find((f) => f.path === folder + name)?.file || files.find((f) => f.path.split('/').at(-1) === name)?.file });
  }
  if (!found.length) throw new Problem({ code: 'folder', message: 'There is no release.json in what you chose.', help: 'Choose the whole folder tools/release.mjs made. It holds the program and release.json.' });
  return found;
}

/** Sends one piece. -> { status, body } */
const put = (id, at, blob, tell) => new Promise((ok, fail) => {
  const x = new XMLHttpRequest();
  x.open('PUT', `/admin/api/uploads/${id}?at=${at}`);
  x.setRequestHeader('x-csrf', app.state.csrf);
  x.upload.onprogress = (e) => tell(at + e.loaded);
  x.onload = () => { let body = null; try { body = JSON.parse(x.responseText); } catch { /* a proxy answered */ } ok({ status: x.status, body }); };
  x.onerror = x.ontimeout = () => fail(new Error('lost'));
  x.timeout = 300000;
  upload.stop = () => x.abort();
  x.onabort = () => fail(new Error('stopped'));
  x.send(blob);
});

/** Runs until the server has checked the file; then upload.release is the number of the draft. */
export async function start(found) {
  const me = ++turn, over = () => me !== turn;
  if (!found.file) { set({ state: 'failed', error: new Problem({ message: `The folder does not hold ${found.name}.`, help: 'Choose the folder exactly as tools/release.mjs made it, with the program and release.json together.' }) }); return; }
  set({ state: 'sending', name: found.name, version: found.version, platform: found.platform, size: found.file.size, got: 0, error: null, release: null, id: null, waiting: false, again: () => start(found) });
  let lost = 0;
  const patient = async (work) => { // a connection that breaks is normal: wait and go on
    for (;;) {
      try { const r = await work(); if (over()) return null; lost = 0; if (upload.waiting) set({ waiting: false }); return r; } catch (error) {
        if (over()) return null;
        if (error instanceof Problem && error.code !== 'offline') throw error;
        if (++lost > 12) throw new Problem({ message: 'The connection keeps breaking off.', help: 'What has arrived is kept for two days. Go on when the connection is better.' });
        set({ waiting: true });
        await sleep(Math.min(30000, 1000 * 2 ** lost));
        if (over()) return null;
      }
    }
  };
  try {
    const begun = await patient(() => post('/uploads', { release: found.release, name: found.file.name, size: found.file.size }));
    if (!begun) return;
    set({ id: begun.id, got: begun.got });
    let at = begun.got;
    while (at < found.file.size) {
      const r = await patient(async () => {
        const res = await put(begun.id, at, found.file.slice(at, at + PIECE), (n) => { if (!over()) set({ got: n, waiting: false }); });
        if (!res.body || (res.status >= 500 && res.body.error?.code !== 'full')) throw new Error('lost'); // a full disk does not get better by trying again
        return res;
      });
      if (!r) return;
      if (r.status === 200) at = r.body.got;
      else if (r.body.error.got !== undefined) at = r.body.error.got; // a piece arrived although its answer did not
      else if (r.body.error.code === 'busy') { await sleep(1000); at = (await patient(() => get(`/uploads/${begun.id}`)))?.got ?? at; } else throw new Problem(r.body.error);
      set({ got: at });
    }
    set({ state: 'checking' });
    const done = await patient(() => post(`/uploads/${begun.id}/finish`));
    if (done) set({ state: 'done', release: done.release });
  } catch (error) { if (!over()) set({ state: 'failed', error }); }
}

/** The file lies elsewhere: the server reads it once from there. */
export async function startElsewhere(found, url, password) {
  const me = ++turn;
  set({ state: 'reading', name: found.name, version: found.version, platform: found.platform, size: 0, got: 0, error: null, release: null, again: null, url });
  try {
    const begun = await post('/uploads/elsewhere', { release: found.release, url, password });
    set({ id: begun.id, size: begun.size });
    while (me === turn) {
      await sleep(700);
      const r = await get(`/uploads/${begun.id}`);
      if (me !== turn) return;
      if (r.release) { set({ state: 'done', got: r.size, release: r.release }); return; }
      set({ got: r.got });
    }
  } catch (error) { if (me === turn) set({ state: 'failed', error }); }
}

export function cancel() {
  turn++;
  upload.stop?.();
  if (upload.id && upload.state !== 'done') { const { id } = upload; setTimeout(() => del(`/uploads/${id}`).catch(() => {}), 300); }
  set({ state: 'none', id: null, error: null, stop: null });
}
export const running = () => ['sending', 'checking', 'reading'].includes(upload.state);
addEventListener('beforeunload', (e) => { if (upload.state === 'sending') e.preventDefault(); });

// Requests to the server, and what every part of the page knows: who is signed in and where we are.
import { useEffect, useLayoutEffect, useReducer, useState } from '../vendor/preact-htm.js';

export const app = { state: null, route: [], params: null };
const heard = new Set();
export const changed = () => heard.forEach((f) => f());
export function useApp() {
  const [, tick] = useReducer((n) => n + 1, 0);
  useLayoutEffect(() => { heard.add(tick); return () => { heard.delete(tick); }; }, []); // at once: the first answer may come before the first paint
  return app;
}

export class Problem extends Error {
  constructor({ code, message, help, ...more }) { super(message); Object.assign(this, { code, help, more }); }
}
const LOST = { code: 'offline', message: 'The server does not answer.', help: 'Check your connection, then try again.' };

export async function call(method, path, body) {
  let res;
  try {
    res = await fetch(`/admin/api${path}`, { method, headers: { ...(method === 'POST' && { 'content-type': 'application/json' }), ...(app.state?.csrf && { 'x-csrf': app.state.csrf }) }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
  } catch { throw new Problem(LOST); }
  const value = await res.json().catch(() => null);
  if (res.ok) { if (value && 'csrf' in value) { app.state = value; changed(); } return value; }
  const problem = new Problem(value?.error || LOST);
  // Signed out in the meantime, or an owner now wants the second step: the page shows what comes first.
  if ((problem.code === 'signin' || problem.code === 'needs-second') && path !== '/state') await call('GET', '/state').catch(() => {});
  throw problem;
}
export const get = (path) => call('GET', path), post = (path, body) => call('POST', path, body), del = (path) => call('DELETE', path);

/** Loads a path and keeps what it had while it loads again. */
export function useLoad(path) {
  const [box, set] = useState({}), [n, again] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    let on = true;
    get(path).then((data) => on && set({ data, path }), (error) => on && set((old) => ({ ...old, error })));
    return () => { on = false; };
  }, [path, n]);
  return { data: box.data, error: box.error, reload: again, stale: box.path !== path };
}

export const go = (to) => { location.hash = `#/${to}`; };
export function readRoute() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  app.route = path.split('/'); app.params = new URLSearchParams(query);
}

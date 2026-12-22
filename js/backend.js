// The interface's link to the mail engine. In the web preview there is no shell and `backend` is null:
// the app then runs on sample mail. Inside the Windows and Android apps the shell provides window.aerogram
// = { post(text), listen(fn) }, which carries JSON to the engine and back.
function androidLink(link) { // the object Android gives to this page: see docs/ANDROID-BRIDGE.md
  return { platform: 'android', post: (text) => link.postMessage(text), listen: (fn) => { link.onmessage = (e) => fn(e.data); } };
}
export const shell = globalThis.aerogram?.post ? globalThis.aerogram : globalThis.AerogramLink?.postMessage ? androidLink(globalThis.AerogramLink) : null;
export const platform = shell?.platform || 'web';

export class BackendError extends Error { constructor({ code, message, reason, help, where }) { super(message); Object.assign(this, { code, reason, help, where }); } }

/** What can be asked twice without doing anything twice. */
const TWICE = new Set(['init', 'commit', 'body', 'messages', 'older', 'search', 'people', 'fileData', 'remotePicture', 'providers', 'sync', 'update', 'calendarTrouble', 'contactPhoto']);
/**
 * call(method, params), on(event, fn). Besides the engine's own events there is `engine`: 'gone' when its process ended,
 * 'back' when it runs again. What was asked and not answered is then asked again, or ends with a sentence when that could do it twice.
 */
export function connect(link) {
  const waiting = new Map(), listeners = new Map();
  let next = 1;
  const send = (id) => { const { method, params } = waiting.get(id); link.post(JSON.stringify({ id, method, params })); };
  const again = () => {
    for (const [id, w] of [...waiting]) {
      if (TWICE.has(w.method)) send(id);
      else { waiting.delete(id); w.reject(new BackendError({ code: 'restarted', message: 'Aerogram had to start again in the background. Please try that once more.' })); }
    }
  };
  link.listen((text) => {
    const m = JSON.parse(text);
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) { if (m.error) w.reject(new BackendError(m.error)); else w.resolve(m.result); }
      return;
    }
    if (m.event === 'engine' && m.data === 'back') again();
    if (m.event) listeners.get(m.event)?.forEach((fn) => fn(m.data));
  });
  return {
    call: (method, params = {}) => new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject, method, params });
      send(id);
    }),
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); return () => listeners.get(event).delete(fn); },
  };
}
export const backend = shell && connect(shell);

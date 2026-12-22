// The interface's link to the mail engine. In the web preview there is no shell and `backend` is null:
// the app then runs on sample mail. Inside the Windows and Android apps the shell provides window.aerogram
// = { post(text), listen(fn) }, which carries JSON to the engine and back.
function androidLink(link) { // the object Android gives to this page: see docs/ANDROID-BRIDGE.md
  return { platform: 'android', post: (text) => link.postMessage(text), listen: (fn) => { link.onmessage = (e) => fn(e.data); } };
}
export const shell = globalThis.aerogram?.post ? globalThis.aerogram : globalThis.AerogramLink?.postMessage ? androidLink(globalThis.AerogramLink) : null;
export const platform = shell?.platform || 'web';

export class BackendError extends Error { constructor({ code, message, reason, help }) { super(message); Object.assign(this, { code, reason, help }); } }

function connect(link) {
  const waiting = new Map(), listeners = new Map();
  let next = 1;
  link.listen((text) => {
    const m = JSON.parse(text);
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) { if (m.error) w.reject(new BackendError(m.error)); else w.resolve(m.result); }
    } else if (m.event) listeners.get(m.event)?.forEach((fn) => fn(m.data));
  });
  return {
    call: (method, params = {}) => new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      link.post(JSON.stringify({ id, method, params }));
    }),
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); return () => listeners.get(event).delete(fn); },
  };
}
export const backend = shell && connect(shell);

// Runs in the interface before its own scripts: gives it the same `window.aerogram` as the Windows app. See docs/ANDROID-BRIDGE.md.
(() => {
  const link = globalThis.AerogramLink, shell = globalThis.AerogramShell;
  if (!link || !shell || globalThis !== globalThis.top) return;
  const waiting = new Map(), heard = new Map(), early = [];
  let next = 1, listener = null, back = null;
  const send = (m) => shell.postMessage(JSON.stringify(m));
  const ask = (name, ...args) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); send({ id, name, args }); });
  const tell = (name, ...args) => send({ name, args });
  link.onmessage = (e) => { if (listener) listener(e.data); else early.push(e.data); };
  shell.onmessage = async (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { waiting.get(m.id)?.(m.result ?? null); waiting.delete(m.id); return; }
    if (m.event === 'back') {
      let handled = false;
      try { handled = back ? (await back()) === true : false; } catch (x) { console.error(x); }
      return send({ answer: m.ask, handled });
    }
    heard.set(m.event, m.data); // whoever listens later still gets the newest distances
    listeners.get(m.event)?.forEach((fn) => fn(m.data));
  };
  const listeners = new Map();
  const on = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    if (event === 'insets' && heard.has(event)) fn(heard.get(event));
    if (event === 'search' && heard.has(event)) { heard.delete(event); fn(null); }
    return () => listeners.get(event).delete(fn);
  };
  Object.defineProperty(globalThis, 'aerogram', { value: Object.freeze({
    platform: 'android',
    post: (text) => link.postMessage(String(text)),
    listen: (fn) => { listener = fn; early.splice(0).forEach((t) => fn(t)); },
    shell: Object.freeze({
      look: (look) => tell('look', String(look)),
      get: () => ask('get'),
      set: async (patch) => { if (patch?.look) tell('look', String(patch.look)); return ask('get'); },
      print: (html, title) => ask('print', String(html), String(title)),
      onBack: (fn) => { back = fn; },
      canGoBack: (yes) => tell('can-go-back', !!yes),
      on,
      behindBars: () => tell('behind-bars'),
      bars: (top, bottom = top) => tell('bars', String(top), String(bottom)),
      keep: (text) => tell('keep', String(text)),
      kept: () => ask('kept'),
      askNotifications: () => ask('ask-notifications'),
      openPage: (name) => tell('open-page', String(name)),
    }),
  }) });
})();

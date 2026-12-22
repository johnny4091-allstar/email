// The only bridge between the interface and the rest: a text channel to the engine, and a few window functions.
const { contextBridge, ipcRenderer } = require('electron');

let port = null, listener = null, first = true;
const early = [], unread = [], heard = new Map();
const hear = (text) => { if (listener) listener(text); else unread.push(text); };
const engine = (data) => hear(JSON.stringify({ event: 'engine', data }));
// A second line means that the engine was started again. The page then asks once more for what was not answered, so nothing is kept here meanwhile.
ipcRenderer.on('engine-port', (event) => {
  port = event.ports[0];
  port.onmessage = (m) => hear(m.data);
  if (first) early.splice(0).forEach((t) => port.postMessage(t)); else engine('back');
  first = false;
});
ipcRenderer.on('engine-gone', () => { port = null; if (!first) engine('gone'); });
ipcRenderer.on('shell', (_, name, data) => heard.get(name)?.forEach((fn) => fn(data)));
contextBridge.exposeInMainWorld('aerogram', {
  platform: 'windows',
  post: (text) => { if (port) port.postMessage(String(text)); else if (first) early.push(String(text)); },
  listen: (fn) => { listener = fn; unread.splice(0).forEach((t) => fn(t)); },
  shell: {
    look: (look) => ipcRenderer.send('look', String(look)),
    get: () => ipcRenderer.invoke('shell-settings'),
    set: (patch) => ipcRenderer.invoke('shell-settings', { ...patch }),
    print: (html, title) => ipcRenderer.invoke('print', String(html), String(title)),
    keep: (text) => ipcRenderer.send('keep', String(text)),
    kept: () => ipcRenderer.invoke('kept'),
    left: () => ipcRenderer.send('left'),
    close: () => ipcRenderer.send('close'),
    on: (name, fn) => { if (!heard.has(name)) heard.set(name, new Set()); heard.get(name).add(fn); },
  },
});
ipcRenderer.send('interface-ready');

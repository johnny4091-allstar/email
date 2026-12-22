// The only bridge between the interface and the rest: a text channel to the engine, and a few window functions.
const { contextBridge, ipcRenderer } = require('electron');

let port = null, listener = null;
const early = [], unread = [];
ipcRenderer.on('engine-port', (event) => {
  port = event.ports[0];
  port.onmessage = (m) => { if (listener) listener(m.data); else unread.push(m.data); };
  early.splice(0).forEach((t) => port.postMessage(t));
});
contextBridge.exposeInMainWorld('aerogram', {
  platform: 'windows',
  post: (text) => { if (port) port.postMessage(String(text)); else early.push(String(text)); },
  listen: (fn) => { listener = fn; unread.splice(0).forEach((t) => fn(t)); },
  shell: {
    look: (look) => ipcRenderer.send('look', String(look)),
    get: () => ipcRenderer.invoke('shell-settings'),
    set: (patch) => ipcRenderer.invoke('shell-settings', { ...patch }),
    print: (html, title) => ipcRenderer.invoke('print', String(html), String(title)),
  },
});
ipcRenderer.send('interface-ready');

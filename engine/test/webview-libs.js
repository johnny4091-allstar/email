// A page for the test of the libraries: the bridge and the stand-ins without the engine.
import { openBridge, webviewHost } from '../host/webview.js';
import { useNet } from '../host/shims/socket.js';
import { step } from './webview-steps.js';

const bridge = openBridge(globalThis.AerogramHost);
globalThis.libs = bridge.ask('hello').then((hello) => { const host = webviewHost(bridge, hello, {}); useNet(host.net); return { host, step, bridge }; });

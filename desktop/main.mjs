// The Windows shell: one window, the tray, notifications, files and encrypted secrets. Mail itself lives in engine.mjs.
import { app, BrowserWindow, Menu, MessageChannelMain, Notification, Tray, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, powerMonitor, protocol, safeStorage, screen, session, shell, utilityProcess } from 'electron';
import { appendFile, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, normalize, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { release } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canRun, isWeb, readMailto, safeName, zoomKey, zoomStep } from './safe.mjs';
import { folderFor, installedFor, updater, wayOf } from './updates.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), UI = join(HERE, 'ui'), ORIGIN = 'app://aerogram';
const WINDOWS = process.platform === 'win32';
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);
app.setName('Aerogram');
if (WINDOWS) app.setAppUserModelId('app.aerogram.mail');
if (process.env.AEROGRAM_DATA) app.setPath('userData', process.env.AEROGRAM_DATA);
if (!app.requestSingleInstanceLock()) app.exit(0);

const DATA = app.getPath('userData'), MAIL = join(DATA, 'mail');
mkdirSync(join(MAIL, 'files'), { recursive: true });

// --- settings of the shell itself -----------------------------------------------------------------------
const settingsFile = join(DATA, 'shell.json');
const settings = { tray: true, startWithWindows: false, bounds: null, maximized: false, look: 'dark', zoom: 1, ...(() => { try { return JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { return {}; } })() };
settings.zoom = Number.isFinite(settings.zoom) ? Math.max(0.67, Math.min(2, settings.zoom)) : 1;
const saveSettings = () => { try { writeFileSync(settingsFile, JSON.stringify(settings)); } catch (e) { log('error', `settings: ${e.message}`); } };

// --- log: technical lines only, kept small ---------------------------------------------------------------
const logFile = join(DATA, 'log.txt');
async function log(level, text) {
  try {
    if ((await stat(logFile).catch(() => ({ size: 0 }))).size > 1e6) await rename(logFile, `${logFile}.old`);
    await appendFile(logFile, `${new Date().toISOString()} ${level} ${String(text).slice(0, 2000)}\n`);
  } catch { /* nothing to be done */ }
}
process.on('uncaughtException', (e) => log('error', `main: ${e.stack}`));
process.on('unhandledRejection', (e) => log('error', `main: ${e?.stack || e}`));

// --- new versions: see updates.mjs. The engine loads and checks them, the installer starts from here when the engine has ended ----------------
const update = { folder: folderFor({ data: DATA }), how: wayOf({ packaged: app.isPackaged }), mode: installedFor(), system: release() };
const updates = updater({ ...update, version: app.getVersion(), config: UPDATES, get: (url, o) => net.fetch(url, o), log }); // eslint-disable-line no-undef -- filled in by tools/build.mjs
let leaving = null; // the installer that starts once everything is closed

// --- secrets: encrypted by Windows for this person, one small file -----------------------------------------
const secretsFile = join(DATA, 'secrets.json');
let secrets = null, writing = Promise.resolve();
const loadSecrets = async () => {
  if (secrets) return secrets;
  const text = await readFile(secretsFile, 'utf8').catch((e) => { if (e.code === 'ENOENT') return '{}'; throw e; });
  let read;
  try { read = JSON.parse(text); } catch { log('error', 'secrets.json was damaged; passwords have to be entered again'); await rename(secretsFile, `${secretsFile}.damaged`).catch(() => {}); }
  return (secrets ??= read && typeof read === 'object' ? read : {});
};
const storeSecrets = () => (writing = writing.catch(() => {}).then(async () => { await writeFile(`${secretsFile}.new`, JSON.stringify(secrets), { flush: true }); await rename(`${secretsFile}.new`, secretsFile); }));

// --- files -----------------------------------------------------------------------------------------------
const stored = (id) => { if (!/^[\w-]{1,120}$/.test(id)) throw new Error('Bad file id'); return join(MAIL, 'files', id); };
/** Tell Windows the file came from the internet, so Office opens it in Protected View and SmartScreen looks at it. */
const markOfTheWeb = (path) => (WINDOWS ? writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => {}) : null);
const opened = join(app.getPath('temp'), 'Aerogram');

// --- what the engine may ask for ----------------------------------------------------------------------------
const notes = new Map();
const browse = (url) => {
  if (/^mailto:/i.test(url)) return mailto(url); // this is the mail program
  if (isWeb(url)) return shell.openExternal(url);
  log('warn', 'refused to open an address');
};
/** Right after Windows has started its key store may need a moment. That is no reason to ask for a password again. */
async function unlock(bytes) {
  for (const wait of [300, 1000, 3000, 0]) {
    try { return await safeStorage.decryptStringAsync(bytes); } catch (e) {
      if (!wait) throw (await safeStorage.isAsyncEncryptionAvailable().catch(() => false)) ? e : Object.assign(e, { code: 'busy' });
      await new Promise((r) => { setTimeout(r, wait); });
    }
  }
}
const ANSWERS = {
  async 'secret-get'(k) { const v = (await loadSecrets())[k]; if (!v) return null; const { result, shouldReEncrypt } = await unlock(Buffer.from(v, 'base64')); if (shouldReEncrypt) await ANSWERS['secret-set'](k, result); return result; },
  async 'secret-set'(k, v) {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Windows cannot store passwords safely right now.');
    (await loadSecrets())[k] = (await safeStorage.encryptStringAsync(String(v))).toString('base64'); await storeSecrets();
  },
  async 'secret-remove'(k) { delete (await loadSecrets())[k]; await storeSecrets(); },
  async 'file-pick'({ multiple = true, images = false } = {}) {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', ...(multiple ? ['multiSelections'] : [])], filters: images ? [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'] }] : [] });
    return Promise.all(r.filePaths.map(async (path) => { const id = `f-${randomUUID()}`; await copyFile(path, stored(id)); return { id, name: basename(path), size: (await stat(path)).size, type: '' }; }));
  },
  async 'file-save'(id, name) {
    const wanted = safeName(name), r = await dialog.showSaveDialog(win, { defaultPath: join(app.getPath('downloads'), wanted), filters: extname(wanted) ? [{ name: `${extname(wanted).slice(1).toUpperCase()} file`, extensions: [extname(wanted).slice(1)] }, { name: 'All files', extensions: ['*'] }] : [] });
    if (r.canceled) return { saved: false };
    await copyFile(stored(id), r.filePath); await markOfTheWeb(r.filePath);
    return { saved: true, name: basename(r.filePath) };
  },
  async 'file-open'(id, name) {
    const wanted = safeName(name);
    if (canRun(wanted)) return { opened: false, reason: 'This kind of file can run programs, so Aerogram does not open it. You can save it instead.' };
    const folder = join(opened, randomUUID()), path = join(folder, wanted);
    await mkdir(folder, { recursive: true }); await copyFile(stored(id), path); await markOfTheWeb(path);
    const problem = await shell.openPath(path);
    return problem ? { opened: false, reason: 'No program on this computer opens this kind of file. You can save it instead.' } : { opened: true };
  },
  async focus() { showWindow(); },
  async 'update-install'(file, version, signed) { leaving = { ...signed, file, version, hidden: !win?.isVisible() }; setImmediate(() => app.quit()); },
};
const ORDERS = {
  browse, log, broken: (message) => { dialog.showErrorBox('Aerogram cannot open your mailbox', `${message}\n\nYour mail on the server is not affected.`); },
  notify({ id, title, body, message, account, event, start, actions = [], silent = false }) {
    if (!Notification.isSupported()) return;
    ORDERS.dismiss(id);
    const n = new Notification({ title: String(title).slice(0, 200), body: String(body || '').slice(0, 400), silent, icon: join(HERE, 'icons', 'icon.png'), actions: actions.slice(0, 3).map((a) => ({ type: 'button', text: a.title })) });
    n.on('click', () => { showWindow(); if (message || event) toEngine({ kind: 'event', event: 'open', data: message ? { message, account } : { event, start } }); });
    n.on('action', (e, index) => { const a = actions[e?.actionIndex ?? index]; if (a) toEngine({ kind: 'call', method: 'notificationAction', params: { message, account, action: a.id } }); });
    n.on('close', () => notes.delete(id));
    notes.set(id, n); n.show();
  },
  dismiss(id) { notes.get(id)?.close(); notes.delete(id); },
  badge(count) {
    tray?.setToolTip(count ? `Aerogram: ${count} unread` : 'Aerogram');
    if (WINDOWS) win?.setOverlayIcon(count ? nativeImage.createFromPath(join(HERE, 'icons', 'unread.png')) : null, count ? `${count} unread messages` : '');
    else app.setBadgeCount(count);
  },
};

// --- the engine process -----------------------------------------------------------------------------------
let engine = null, quitting = false, falls = [];
const toEngine = (m, ports) => engine?.postMessage(m, ports);
function startEngine() {
  const e = utilityProcess.fork(join(HERE, 'engine.mjs'), [JSON.stringify({ dir: MAIL, version: app.getVersion(), update, extraCa: process.env.AEROGRAM_TEST_CA ? readFileSync(process.env.AEROGRAM_TEST_CA, 'utf8') : undefined })], { serviceName: 'Aerogram mail', stdio: 'pipe' });
  engine = e;
  e.stderr?.on('data', (d) => log('engine', d)); e.stdout?.on('data', (d) => log('engine', d));
  e.on('message', async ({ id, name, args }) => {
    if (!id) return ORDERS[name]?.(...args);
    try { e.postMessage({ id, result: await ANSWERS[name](...args) }); } catch (x) { log('error', `${name}: ${x.message}`); e.postMessage({ id, error: { message: x.message, ...(x.code === 'busy' && { code: 'busy' }) } }); }
  });
  e.on('exit', (code) => {
    if (engine !== e) return;
    engine = null;
    if (quitting) return;
    if (win && !win.isDestroyed()) win.webContents.send('engine-gone');
    log('error', `engine stopped with ${code}`);
    falls = [...falls.filter((t) => t > Date.now() - 60000), Date.now()];
    if (falls.length > 3) return dialog.showErrorBox('Aerogram has a problem', 'The mail engine keeps stopping. Please restart the app. Your mail is safe.');
    setTimeout(() => { startEngine(); connect(); }, 500 * falls.length);
  });
  e.postMessage({ kind: 'online', online: net.isOnline() });
}
/** Give the window a fresh direct line to the engine. */
function connect() {
  if (!win || win.isDestroyed() || !engine) return;
  const { port1, port2 } = new MessageChannelMain();
  toEngine({ kind: 'port' }, [port1]);
  win.webContents.postMessage('engine-port', null, [port2]);
}

// --- the window ---------------------------------------------------------------------------------------------
let win = null, tray = null, crashes = [];
const PAGE = `${ORIGIN}/index.html`;
// The frame of the interface is a night sky in both looks, so the buttons are light on it. The bar they lie in is 54 pixels high, more when the page is enlarged.
const overlay = () => ({ color: '#00000000', symbolColor: '#e8f1f6', height: Math.round(54 * settings.zoom) - 1 });
const leastSize = () => [Math.round(400 * Math.max(1, settings.zoom)), 480];
function zoom(way) {
  const now = zoomStep(settings.zoom, way);
  if (now !== settings.zoom) {
    settings.zoom = now; saveSettings();
    win.webContents.setZoomFactor(now); win.setMinimumSize(...leastSize()); win.setTitleBarOverlay(overlay());
  }
  win.webContents.send('shell', 'zoom', now);
}
function visibleBounds(b) { // the screen it was on may be gone
  return b && screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 60) ? b : { width: 1320, height: 860 };
}
function createWindow({ hidden = false } = {}) {
  win = new BrowserWindow({
    ...visibleBounds(settings.bounds), minWidth: leastSize()[0], minHeight: leastSize()[1], show: false, title: 'Aerogram', backgroundColor: '#0a1430', icon: join(HERE, 'icons', WINDOWS ? 'icon.ico' : 'icon.png'),
    titleBarStyle: 'hidden', titleBarOverlay: overlay(),
    webPreferences: { preload: join(HERE, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: true, devTools: !app.isPackaged, zoomFactor: settings.zoom },
  });
  win.removeMenu();
  if (settings.maximized && !hidden) win.maximize();
  const keep = () => { if (!win.isMinimized()) { settings.maximized = win.isMaximized(); settings.bounds = win.getNormalBounds(); saveSettings(); } };
  win.on('close', (e) => { keep(); if (quitting) return; e.preventDefault(); if (!settings.tray) return app.quit(); win.hide(); if (!settings.toldTray) { settings.toldTray = true; saveSettings(); if (WINDOWS) tray?.displayBalloon({ title: 'Aerogram keeps checking for mail', content: 'You find it beside the clock. To close it completely, right-click the symbol and choose Quit.' }); } });
  win.on('closed', () => { win = null; if (!quitting) app.quit(); });
  win.once('ready-to-show', () => { if (!hidden) win.show(); });
  // The window shows our one page and nothing else.
  const ours = (url) => url.split('#')[0] === PAGE;
  win.webContents.on('will-navigate', (e) => { if (!ours(e.url)) e.preventDefault(); });
  win.webContents.on('will-frame-navigate', (e) => { if (ours(e.url)) return; e.preventDefault(); if (e.isMainFrame) browse(e.url); }); // this one also hears of mailto:
  // Without a menu no key reloads the page or changes its size, so the ones for the size are looked after here.
  win.webContents.on('before-input-event', (e, input) => { const way = zoomKey(input); if (way !== null) { e.preventDefault(); zoom(way); } });
  win.webContents.on('zoom-changed', (_, way) => zoom(way === 'in' ? 1 : -1)); // Ctrl and the wheel
  win.webContents.on('dom-ready', () => { win?.webContents.setZoomFactor(settings.zoom); });
  win.webContents.setWindowOpenHandler(({ url }) => { browse(url); return { action: 'deny' }; });
  win.webContents.on('context-menu', (_, p) => {
    if (!p.isEditable && !p.selectionText && !p.linkURL) return;
    const items = p.dictionarySuggestions.map((s) => ({ label: s, click: () => win.webContents.replaceMisspelling(s) }));
    if (p.misspelledWord) items.push(...(items.length ? [{ type: 'separator' }] : []), { label: 'Add to dictionary', click: () => win.webContents.session.addWordToSpellCheckerDictionary(p.misspelledWord) }, { type: 'separator' });
    if (p.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle', label: 'Paste as plain text' }, { role: 'selectAll' });
    else { if (p.selectionText) items.push({ role: 'copy' }); if (p.linkURL && isWeb(p.linkURL)) items.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL.replace(/^mailto:/i, '')) }); }
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
  win.webContents.on('render-process-gone', (_, d) => {
    log('error', `interface stopped: ${d.reason}`);
    if (quitting || d.reason === 'clean-exit') return;
    crashes = [...crashes.filter((t) => t > Date.now() - 60000), Date.now()];
    if (crashes.length > 3) return dialog.showErrorBox('Aerogram has a problem', 'The window keeps stopping. Please restart the app. Your mail is safe.');
    win?.loadURL(PAGE);
  });
  win.loadURL(PAGE);
}
function showWindow() {
  if (!win) createWindow(); else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}
function createTray() {
  tray = new Tray(join(HERE, 'icons', WINDOWS ? 'icon.ico' : 'tray.png'));
  tray.setToolTip('Aerogram');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Aerogram', click: showWindow },
    { label: 'New message', click: () => { showWindow(); toEngine({ kind: 'event', event: 'compose', data: {} }); } },
    { label: 'Check for mail', click: () => toEngine({ kind: 'call', method: 'sync' }) },
    { type: 'separator' }, { label: 'Quit', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}

// --- links from other programs ------------------------------------------------------------------------------
function mailto(text) {
  const draft = readMailto(text);
  if (!draft) return;
  showWindow();
  toEngine({ kind: 'event', event: 'compose', data: draft });
}
const linkIn = (argv) => argv.find((a) => /^mailto:/i.test(a));
app.on('second-instance', (_, argv) => { const link = linkIn(argv); if (link) mailto(link); else showWindow(); });

// --- requests from the interface ------------------------------------------------------------------------------
const trusted = (e) => e.senderFrame?.url.startsWith(`${ORIGIN}/`) && e.sender === win?.webContents;
ipcMain.on('interface-ready', (e) => { if (e.sender === win?.webContents) connect(); });
ipcMain.on('look', (e, look) => { if (trusted(e) && ['dark', 'light', 'system'].includes(look)) { settings.look = look; nativeTheme.themeSource = look; saveSettings(); } });
ipcMain.on('close', (e) => { if (trusted(e)) win.close(); });
// What was open, for the page that takes the place of one that crashed. Only in memory, and gone with the app.
let kept = null, left = null;
ipcMain.on('keep', (e, text) => { if (trusted(e)) kept = text.slice(0, 200000); });
ipcMain.handle('kept', (e) => (trusted(e) ? kept : null));
ipcMain.on('left', (e) => { if (trusted(e)) left?.(); });
const isDefaultMail = async () => { try { return WINDOWS && (await app.getApplicationInfoForProtocol('mailto:x')).path.toLowerCase() === process.execPath.toLowerCase(); } catch { return false; } };
ipcMain.handle('shell-settings', async (e, patch) => {
  if (!trusted(e)) return null;
  if (typeof patch?.tray === 'boolean') settings.tray = patch.tray;
  if (typeof patch?.startWithWindows === 'boolean') { settings.startWithWindows = patch.startWithWindows; if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: patch.startWithWindows, args: ['--hidden'] }); }
  if (patch?.defaultMail) { if (WINDOWS) shell.openExternal(`ms-settings:defaultapps?registeredApp${/\\program files/i.test(process.execPath) ? 'Machine' : 'User'}=Aerogram`); }
  saveSettings();
  return { tray: settings.tray, startWithWindows: settings.startWithWindows, defaultMail: await isDefaultMail(), version: app.getVersion() };
});
ipcMain.handle('print', async (e, html, title) => { // a window without scripts or network, only for the printer
  if (!trusted(e)) return false;
  const paper = new BrowserWindow({ show: false, parent: win, webPreferences: { sandbox: true, javascript: false, partition: 'print' } });
  const file = join(app.getPath('temp'), `aerogram-print-${randomUUID()}.html`);
  try {
    await writeFile(file, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${title.replace(/[<>&"]/g, ' ')}</title>${html}`);
    await paper.loadFile(file);
    return await new Promise((done) => { paper.webContents.print({ printBackground: true }, (ok) => done(ok)); });
  } finally { paper.destroy(); await rm(file, { force: true }); }
});

// --- start and end ------------------------------------------------------------------------------------------------
Menu.setApplicationMenu(null); // its keys would reload the page or close it
app.whenReady().then(async () => {
  const job = await updates.atStart(process.argv);
  if (job === 'wait' || (job !== 'no' && updates.begin(job))) {
    if (job !== 'wait' && !job.hidden) new Notification({ title: 'Aerogram is being updated', body: 'It opens by itself in a moment.', silent: true, icon: join(HERE, 'icons', 'icon.png') }).show();
    setTimeout(() => app.exit(0), 300); // time for the notification to leave
    return;
  }
  await rm(opened, { recursive: true, force: true }).catch(() => {}); // copies opened in other programs last time
  nativeTheme.themeSource = settings.look;
  protocol.handle('app', (req) => {
    const { host, pathname } = new URL(req.url), file = normalize(join(UI, decodeURIComponent(pathname)));
    if (host !== 'aerogram' || !file.startsWith(UI + sep) || !existsSync(file)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });
  for (const s of [session.defaultSession, session.fromPartition('print')]) {
    s.setPermissionRequestHandler((_, name, done) => done(name === 'clipboard-sanitized-write'));
    s.setPermissionCheckHandler((_, name) => name === 'clipboard-sanitized-write');
    s.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] }, (_, done) => done({ cancel: true })); // the window has no network
  }
  startEngine();
  createWindow({ hidden: process.argv.includes('--hidden') });
  createTray();
  const link = linkIn(process.argv);
  if (link) mailto(link);
  powerMonitor.on('resume', () => toEngine({ kind: 'resume' })); powerMonitor.on('unlock-screen', () => toEngine({ kind: 'resume' }));
  setInterval(() => toEngine({ kind: 'online', online: net.isOnline() }), 5000);
});
app.on('activate', showWindow);
app.on('will-quit', () => { // the engine has ended by now
  if (leaving && !updates.begin(leaving)) app.relaunch({ args: ['--updated', ...(leaving.hidden ? ['--hidden'] : [])] }); // not the signed file any more: this version goes on, and says so
});
app.on('window-all-closed', () => { if (!settings.tray) app.quit(); });
app.on('before-quit', (e) => {
  if (!engine) { quitting = true; return; }
  e.preventDefault(); // first the page hands over what is being written, then the engine finishes what it is saving
  if (quitting) return;
  quitting = true;
  const stop = () => { left = null; clearTimeout(slow); if (!engine) return app.quit(); engine.once('exit', () => { engine = null; app.quit(); }); toEngine({ kind: 'stop' }); setTimeout(() => { engine?.kill(); }, 18000); };
  const slow = setTimeout(stop, 2000);
  if (!win || win.isDestroyed()) return stop();
  left = stop;
  win.webContents.send('shell', 'leaving');
});

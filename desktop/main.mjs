// The Windows shell: one window, the tray, notifications, files and encrypted secrets. Mail itself lives in engine.mjs.
import { app, BrowserWindow, Menu, MessageChannelMain, Notification, Tray, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, powerMonitor, protocol, safeStorage, screen, session, shell, utilityProcess } from 'electron';
import { appendFile, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, normalize, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const settings = { tray: true, startWithWindows: false, bounds: null, maximized: false, look: 'dark', ...(() => { try { return JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { return {}; } })() };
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

// --- secrets: encrypted by Windows for this person, one small file -----------------------------------------
const secretsFile = join(DATA, 'secrets.json');
let secrets = null, writing = Promise.resolve();
const loadSecrets = async () => { secrets ??= JSON.parse(await readFile(secretsFile, 'utf8').catch((e) => { if (e.code === 'ENOENT') return '{}'; throw e; })); return secrets; };
const storeSecrets = () => (writing = writing.catch(() => {}).then(async () => { await writeFile(`${secretsFile}.new`, JSON.stringify(secrets)); await rename(`${secretsFile}.new`, secretsFile); }));

// --- files -----------------------------------------------------------------------------------------------
// Types that can run something. They can be saved, never opened from the app.
const RUNS = /\.(ade|adp|appinstaller|application|appref-ms|appx|appxbundle|bat|cab|chm|cmd|com|cpl|diagcab|dll|exe|gadget|hlp|hta|img|inf|ins|iso|isp|jar|jnlp|js|jse|library-ms|lnk|mde|msc|msh\d?|mshxml|msi|msix|msixbundle|msp|mst|ops|pif|ps\d?(xml)?|psc\d|psd1|psm1|pyw?|reg|rdp|scf|scr|sct|search-ms|settingcontent-ms|shb|shs|sys|theme|url|vb|vbe|vbs|vhdx?|vxd|website|ws|wsc|wsf|wsh|xbap|xll)$/i;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
function safeName(name) {
  // eslint-disable-next-line no-control-regex
  let n = basename(String(name || 'file').replace(/[\\/]/g, '_')).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, '_').replace(/[. ]+$/, '').slice(-150) || 'file';
  if (RESERVED.test(n)) n = `_${n}`;
  return n;
}
const stored = (id) => { if (!/^[\w-]{1,120}$/.test(id)) throw new Error('Bad file id'); return join(MAIL, 'files', id); };
/** Tell Windows the file came from the internet, so Office opens it in Protected View and SmartScreen looks at it. */
const markOfTheWeb = (path) => (WINDOWS ? writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => {}) : null);
const opened = join(app.getPath('temp'), 'Aerogram');

// --- what the engine may ask for ----------------------------------------------------------------------------
const notes = new Map();
const isWeb = (url) => { try { return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol); } catch { return false; } };
const browse = (url) => { if (isWeb(url)) return shell.openExternal(url); log('warn', 'refused to open an address'); };
const ANSWERS = {
  async 'secret-get'(k) { const v = (await loadSecrets())[k]; if (!v) return null; const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(v, 'base64')); if (shouldReEncrypt) await ANSWERS['secret-set'](k, result); return result; },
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
    if (RUNS.test(wanted)) return { opened: false, reason: 'This kind of file can run programs, so Aerogram does not open it. You can save it instead.' };
    const folder = join(opened, randomUUID()), path = join(folder, wanted);
    await mkdir(folder, { recursive: true }); await copyFile(stored(id), path); await markOfTheWeb(path);
    const problem = await shell.openPath(path);
    return problem ? { opened: false, reason: 'No program on this computer opens this kind of file. You can save it instead.' } : { opened: true };
  },
  async focus() { showWindow(); },
};
const ORDERS = {
  browse, log, broken: (message) => { dialog.showErrorBox('Aerogram cannot open your mailbox', `${message}\n\nYour mail on the server is not affected.`); },
  notify({ id, title, body, message, account, actions = [], silent = false }) {
    if (!Notification.isSupported()) return;
    ORDERS.dismiss(id);
    const n = new Notification({ title: String(title).slice(0, 200), body: String(body || '').slice(0, 400), silent, icon: join(HERE, 'icons', 'icon.png'), actions: actions.slice(0, 3).map((a) => ({ type: 'button', text: a.title })) });
    n.on('click', () => { showWindow(); if (message) toEngine({ kind: 'event', event: 'open', data: { message, account } }); });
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
  const e = utilityProcess.fork(join(HERE, 'engine.mjs'), [JSON.stringify({ dir: MAIL, version: app.getVersion(), extraCa: process.env.AEROGRAM_TEST_CA ? readFileSync(process.env.AEROGRAM_TEST_CA, 'utf8') : undefined })], { serviceName: 'Aerogram mail', stdio: 'pipe' });
  engine = e;
  e.stderr?.on('data', (d) => log('engine', d)); e.stdout?.on('data', (d) => log('engine', d));
  e.on('message', async ({ id, name, args }) => {
    if (!id) return ORDERS[name]?.(...args);
    try { e.postMessage({ id, result: await ANSWERS[name](...args) }); } catch (x) { log('error', `${name}: ${x.message}`); e.postMessage({ id, error: { message: x.message } }); }
  });
  e.on('exit', (code) => {
    if (engine !== e) return;
    engine = null;
    if (quitting) return;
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
let win = null, tray = null;
const COLORS = { color: '#0a1430', symbolColor: '#e8f1f6', height: 52 };
function visibleBounds(b) { // the screen it was on may be gone
  return b && screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 60) ? b : { width: 1320, height: 860 };
}
function createWindow({ hidden = false } = {}) {
  win = new BrowserWindow({
    ...visibleBounds(settings.bounds), minWidth: 400, minHeight: 480, show: false, title: 'Aerogram', backgroundColor: '#0a1430', icon: join(HERE, 'icons', WINDOWS ? 'icon.ico' : 'icon.png'),
    titleBarStyle: 'hidden', titleBarOverlay: COLORS,
    webPreferences: { preload: join(HERE, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: true, devTools: !app.isPackaged },
  });
  win.removeMenu();
  if (settings.maximized && !hidden) win.maximize();
  const keep = () => { if (!win.isMinimized()) { settings.maximized = win.isMaximized(); settings.bounds = win.getNormalBounds(); saveSettings(); } };
  win.on('close', (e) => { keep(); if (!quitting && settings.tray) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; if (!quitting) app.quit(); });
  win.once('ready-to-show', () => { if (!hidden) win.show(); });
  // The window shows our own pages and nothing else.
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(`${ORIGIN}/`)) { e.preventDefault(); browse(url); } });
  win.webContents.on('will-frame-navigate', (e) => { if (!e.url.startsWith(`${ORIGIN}/`)) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => { browse(url); return { action: 'deny' }; });
  win.webContents.on('context-menu', (_, p) => {
    if (!p.isEditable && !p.selectionText && !p.linkURL) return;
    const items = p.dictionarySuggestions.map((s) => ({ label: s, click: () => win.webContents.replaceMisspelling(s) }));
    if (p.misspelledWord) items.push(...(items.length ? [{ type: 'separator' }] : []), { label: 'Add to dictionary', click: () => win.webContents.session.addWordToSpellCheckerDictionary(p.misspelledWord) }, { type: 'separator' });
    if (p.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle', label: 'Paste as plain text' }, { role: 'selectAll' });
    else { if (p.selectionText) items.push({ role: 'copy' }); if (p.linkURL && isWeb(p.linkURL)) items.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL.replace(/^mailto:/i, '')) }); }
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
  win.webContents.on('render-process-gone', (_, d) => { log('error', `interface stopped: ${d.reason}`); if (!quitting && d.reason !== 'clean-exit') win?.reload(); });
  win.loadURL(`${ORIGIN}/index.html`);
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
  let url; try { url = new URL(text); } catch { return; }
  if (url.protocol !== 'mailto:') return;
  const q = url.searchParams, list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  let to = ''; try { to = decodeURIComponent(url.pathname); } catch { to = url.pathname; }
  showWindow(); // attachments named in a link are ignored: a web page must not be able to add files
  toEngine({ kind: 'event', event: 'compose', data: { to: [...list(to), ...list(q.get('to'))], cc: list(q.get('cc')), bcc: list(q.get('bcc')), subject: q.get('subject') || '', body: q.get('body') || '' } });
}
const linkIn = (argv) => argv.find((a) => /^mailto:/i.test(a));
app.on('second-instance', (_, argv) => { const link = linkIn(argv); if (link) mailto(link); else showWindow(); });

// --- requests from the interface ------------------------------------------------------------------------------
const trusted = (e) => e.senderFrame?.url.startsWith(`${ORIGIN}/`) && e.sender === win?.webContents;
ipcMain.on('interface-ready', (e) => { if (e.sender === win?.webContents) connect(); });
ipcMain.on('look', (e, look) => { if (trusted(e) && ['dark', 'light', 'system'].includes(look)) { settings.look = look; nativeTheme.themeSource = look; saveSettings(); } });
const isDefaultMail = async () => { try { return WINDOWS && (await app.getApplicationInfoForProtocol('mailto:x')).path.toLowerCase() === process.execPath.toLowerCase(); } catch { return false; } };
ipcMain.handle('shell-settings', async (e, patch) => {
  if (!trusted(e)) return null;
  if (typeof patch?.tray === 'boolean') settings.tray = patch.tray;
  if (typeof patch?.startWithWindows === 'boolean') { settings.startWithWindows = patch.startWithWindows; if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: patch.startWithWindows, args: ['--hidden'] }); }
  if (patch?.defaultMail) { if (WINDOWS) shell.openExternal('ms-settings:defaultapps'); }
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
app.whenReady().then(async () => {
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
app.on('window-all-closed', () => { if (!settings.tray) app.quit(); });
app.on('before-quit', (e) => {
  if (quitting && !engine) return;
  quitting = true;
  if (!engine) return;
  e.preventDefault(); // let the engine finish what it is writing
  const done = () => { engine = null; app.quit(); };
  engine.once('exit', done); toEngine({ kind: 'stop' }); setTimeout(() => { engine?.kill(); }, 5000);
});

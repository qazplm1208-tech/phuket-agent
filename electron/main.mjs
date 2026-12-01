import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, net, shell } from 'electron';
import { ensureBackend, request, selectUiURL, stopOwnedBackend, webURL } from './backend.mjs';
import { createTray } from './tray.mjs';
import { createUpdater } from './updater.mjs';

let win, tray, updater, uiOrigin, cleanup;
let quitting = false, cleanedUp = false;
function prepareQuit() {
  quitting = true;
  updater?.cancelStartupCheck();
  if (!cleanup) {
    tray?.destroy();
    cleanup = Promise.resolve(stopOwnedBackend()).finally(() => { cleanedUp = true; });
  }
  return cleanup;
}
function showWindow() {
  if (!win || win.isDestroyed() || quitting) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
function notify(channel, value) {
  if (win && !win.isDestroyed() && webURL(win.webContents.getURL())?.origin === uiOrigin) win.webContents.send(channel, value);
}
function registerIPC() {
  function handle(channel, handler) {
    ipcMain.handle(channel, (event, ...args) => {
      const contents = win?.webContents;
      if (!contents || contents.isDestroyed() || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          webURL(event.senderFrame?.url)?.origin !== uiOrigin) throw new Error('Untrusted desktop IPC sender');
      return handler(...args);
    });
  }
  handle('window:minimize', () => win.minimize());
  handle('window:toggleMaximize', () => win.isMaximized() ? win.unmaximize() : win.maximize());
  handle('window:close', () => win.close());
  handle('window:isMaximized', () => win.isMaximized());
  handle('window:setTheme', theme => win.setBackgroundColor(theme === 'dark' ? '#202724' : '#fafbf9'));
  handle('app:openExternal', value => {
    const url = webURL(value);
    if (!url) throw new Error('Expected an HTTP(S) URL');
    return shell.openExternal(url.href);
  });
  handle('app:getVersion', () => app.getVersion());
  handle('updater:getState', () => updater.getState());
  handle('updater:check', () => updater.check());
  handle('updater:download', () => updater.download());
  handle('updater:install', () => updater.install());
  handle('app:quit', () => app.quit());
}
function createWindow() {
  const window = new BrowserWindow({
    title: 'Phuket Agent', icon: path.join(import.meta.dirname, 'icon.png'), backgroundColor: '#fafbf9',
    width: 1110, height: 740, minWidth: 680, minHeight: 480, show: false, autoHideMenuBar: true,
    ...(process.platform === 'win32' ? { frame: false } : process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    webPreferences: { preload: path.join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.once('ready-to-show', showWindow);
  window.on('maximize', () => notify('window:maximized', true));
  window.on('unmaximize', () => notify('window:maximized', false));
  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  window.once('closed', () => { win = undefined; });
  for (const eventName of ['will-navigate', 'will-redirect']) {
    window.webContents.on(eventName, event => { if (webURL(event.url)?.origin !== uiOrigin) event.preventDefault(); });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  return window;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (process.platform === 'win32') app.setAppUserModelId('com.phuketcore.agent');
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('before-quit', event => {
    if (!cleanedUp) { event.preventDefault(); void prepareQuit().then(() => app.quit(), () => app.quit()); }
  });
  app.whenReady().then(async () => {
    const ui = selectUiURL(app.isPackaged, process.env.PHUKET_AGENT_DEV_URL);
    uiOrigin = ui.origin;
    await ensureBackend(() => quitting);
    if (quitting) return;
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    updater = createUpdater({ app, net, request, notify, prepareQuit, currentVersion: app.getVersion(), owner: 'qazplm1208-tech', repo: 'phuket-agent',
      showInstallError: message => dialog.showErrorBox('Phuket Agent', message) });
    registerIPC();
    win = createWindow();
    tray = createTray({ showWindow, quit: () => app.quit(), checkUpdates: () => {
      showWindow(); notify('tray:changed', 'updates'); void updater.check();
    } });
    await win.loadURL(ui.href);
    if (!quitting) updater.scheduleStartupCheck();
  }).catch(error => { if (!quitting) { dialog.showErrorBox('Phuket Agent', error.message); app.quit(); } });
}

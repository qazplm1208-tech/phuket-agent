const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('Expected a callback');
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
contextBridge.exposeInMainWorld('phuketDesktop', {
  isElectron: true,
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke('app:getVersion'),
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  onMaximizeChange: cb => subscribe('window:maximized', cb),
  setTheme: theme => ipcRenderer.invoke('window:setTheme', theme),
  openExternal: url => ipcRenderer.invoke('app:openExternal', url),
  updater: {
    getState: () => ipcRenderer.invoke('updater:getState'),
    syncPreferences: ({ autoCheckUpdates, autoSilentUpdate }) => ipcRenderer.invoke('updater:syncPreferences', { autoCheckUpdates, autoSilentUpdate }),
    check: () => ipcRenderer.invoke('updater:check'),
    download: () => ipcRenderer.invoke('updater:download'),
    install: () => ipcRenderer.invoke('updater:install'),
    onStateChange: cb => subscribe('updater:state', cb),
  },
  onTrayChange: cb => subscribe('tray:changed', cb),
  quit: () => ipcRenderer.invoke('app:quit'),
});

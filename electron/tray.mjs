import path from 'node:path';
import { Menu, nativeImage, Tray } from 'electron';

export function createTray({ showWindow, checkUpdates, quit }) {
  const mac = process.platform === 'darwin';
  const image = nativeImage.createFromPath(path.join(import.meta.dirname, mac ? 'trayTemplate.png' : 'tray-icon.png'));
  if (mac) image.setTemplateImage(true);
  const tray = new Tray(mac ? image : image.resize({ width: 16, height: 16 }));
  tray.setToolTip('Phuket Agent');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: showWindow },
    { label: '检查更新', click: checkUpdates },
    { type: 'separator' },
    { label: '退出 Phuket Agent', click: quit },
  ]));
  if (!mac) tray.on('click', showWindow);
  return tray;
}

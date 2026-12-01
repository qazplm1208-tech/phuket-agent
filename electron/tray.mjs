import path from 'node:path';
import { Menu, nativeImage, Tray } from 'electron';

export function createTray({ showWindow, showUpdates, checkUpdates, installUpdate, quit }) {
  const mac = process.platform === 'darwin';
  const image = nativeImage.createFromPath(path.join(import.meta.dirname, mac ? 'trayTemplate.png' : 'tray-icon.png'));
  if (mac) image.setTemplateImage(true);
  const tray = new Tray(mac ? image : image.resize({ width: 16, height: 16 }));
  tray.setToolTip('Phuket Agent');
  let lastLabel;
  function setUpdateState(state = {}) {
    const version = state.latestVersion ? ` v${state.latestVersion}` : '';
    const item = state.status === 'downloaded' ? { label: `静默重启安装更新${version}`, click: installUpdate }
      : state.status === 'downloading' ? { label: `后台下载更新${version} (${state.progress?.percent ?? 0}%)`, click: showUpdates }
      : state.status === 'available' ? { label: `发现新版本${version}`, click: showUpdates }
      : { label: '检查更新', click: checkUpdates };
    if (lastLabel === item.label) return;
    lastLabel = item.label;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showWindow }, item, { type: 'separator' }, { label: '退出 Phuket Agent', click: quit },
    ]));
  }
  setUpdateState();
  if (!mac) tray.on('click', showWindow);
  return { setUpdateState, destroy: () => tray.destroy() };
}

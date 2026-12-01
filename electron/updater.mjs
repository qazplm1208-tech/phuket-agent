import pkg from 'electron-updater';
import semver from 'semver';

// Invalid versions are not update candidates. Never coerce an arbitrary Git tag into a version.
export function compareSemver(a, b) {
  return semver.valid(a) && semver.valid(b) ? semver.compare(a, b) : 0;
}

export function normalizeReleaseNotes(raw) {
  if (Array.isArray(raw)) return raw.map(entry => {
    const note = normalizeReleaseNotes(entry?.note);
    return note && [semver.valid(entry?.version), note].filter(Boolean).join('\n');
  }).filter(Boolean).join('\n\n').slice(0, 16000);
  if (typeof raw !== 'string') return '';
  // GitHub's Atom feed can contain HTML; the renderer always displays plain text.
  return raw.replace(/\r\n?/g, '\n').replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<br\s*\/?>|<\/(?:p|li|h[1-6]|div|ul|ol)>/gi, '\n').replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, 16000);
}

function releaseLink(raw, prefix) {
  const url = typeof raw === 'string' && URL.parse(raw);
  return url && !url.username && !url.password && !url.search && !url.hash && url.href.startsWith(prefix) ? url.href : undefined;
}

export function parseGithubRelease(payload, currentVersion, repoUrl, mode = 'portable', arch = process.arch, platform = process.platform) {
  const version = semver.valid(payload?.tag_name);
  if (!version || payload.draft || payload.prerelease || semver.prerelease(version) || compareSemver(version, currentVersion) <= 0) {
    return { status: 'not-available' };
  }
  const releases = `${repoUrl}/releases`;
  const assets = (Array.isArray(payload.assets) ? payload.assets : []).filter(asset => typeof asset?.name === 'string'
    && releaseLink(asset.browser_download_url, `${releases}/download/`));
  let asset;
  if (mode === 'dmg' || (mode === 'dev' && platform === 'darwin')) {
    for (const ext of ['.dmg', '.zip']) {
      const candidates = assets.filter(({ name }) => name.toLowerCase().endsWith(ext));
      asset = candidates.find(({ name }) => name.toLowerCase().slice(0, -ext.length).split(/[^a-z0-9]+/).includes(arch)) ?? candidates[0];
      if (asset) break;
    }
  } else {
    const executables = assets.filter(({ name }) => /\.exe$/i.test(name));
    asset = executables.find(({ name }) => /\bsetup\b/i.test(name) === (mode === 'nsis')) ?? executables[0];
  }
  return { status: 'available', latestVersion: version, releaseName: typeof payload.name === 'string' && payload.name.trim() || `v${version}`,
    releaseNotes: normalizeReleaseNotes(payload.body), releaseDate: payload.published_at || undefined,
    releaseUrl: releaseLink(payload.html_url, `${releases}/tag/`) ?? `${releases}/tag/${encodeURIComponent(payload.tag_name)}`,
    downloadUrl: asset?.browser_download_url };
}

const messages = {
  check: '无法检查更新。请检查网络或代理设置，稍后重试。',
  download: '下载或校验更新失败。请重新检查更新，或前往 GitHub Releases 下载。',
  install: '无法启动安装程序。请退出应用并从 GitHub Releases 下载安装包。',
};
const timestamp = () => new Date().toISOString();
const positive = n => Number.isFinite(n) && n > 0 ? n : 0;

export function createUpdater({ app, net, request, notify, prepareQuit, showInstallError, currentVersion, owner, repo, nativeUpdater, platform = process.platform, arch = process.arch, portable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR), periodicIntervalMs = 4 * 60 * 60 * 1000 }) {
  const mode = !app.isPackaged ? 'dev' : platform === 'darwin' ? 'dmg'
    : platform === 'win32' && !portable ? 'nsis' : 'portable';
  const repoUrl = `https://github.com/${owner}/${repo}`;
  const initial = { mode, currentVersion, status: 'idle' };
  let state = initial, checkFallback = initial, checking = false, quiet = false, installing = false, installErrorReported = false;
  let silentUpdateEnabled = true, autoCheckEnabled = true, downloadAttempt;
  let scheduled = false, readingSettings = false, revision = 0, startupTimer, periodicTimer;
  // Access the CJS getter only in installed builds: it constructs a native updater immediately.
  const { autoUpdater } = mode === 'nsis' ? (nativeUpdater ? { autoUpdater: nativeUpdater } : pkg) : {};
  function publish(next) { state = { ...initial, ...next }; notify('updater:state', state); return state; }
  function fail(operation) {
    if (operation === 'check' && quiet) return publish(checkFallback);
    return publish({ status: 'error', error: messages[operation], checkedAt: timestamp() });
  }
  function nativeRelease(info) {
    const version = semver.valid(info?.version);
    return { latestVersion: version, releaseName: info.releaseName || `v${version}`,
      releaseNotes: normalizeReleaseNotes(info.releaseNotes), releaseDate: info.releaseDate,
      releaseUrl: `${repoUrl}/releases/tag/v${version}`, checkedAt: timestamp() };
  }
  function installFailed() {
    if (installErrorReported) return;
    installErrorReported = true;
    // Cleanup already removed the tray and backend. Don't leave a hidden, unusable app.
    autoUpdater.autoInstallOnAppQuit = false;
    try { fail('install'); } finally {
      try { if (installing === 'restart') showInstallError(messages.install); } finally { app.quit(); }
    }
  }
  function downloadFailed(attempt) {
    // electron-updater can emit 'error' and reject the same download promise.
    if (!attempt || downloadAttempt !== attempt) return;
    downloadAttempt = undefined;
    if (attempt.silent) publish(attempt.release); else fail('download');
  }
  function maybeDownload() {
    if (autoUpdater && silentUpdateEnabled && !installing && state.status === 'available') void download({ silent: true });
  }
  if (autoUpdater) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = silentUpdateEnabled;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = null;
    autoUpdater.on('checking-for-update', () => { if (state.status !== 'checking') publish({ status: 'checking' }); });
    autoUpdater.on('update-available', info => {
      if (downloadAttempt || installing || state.status === 'downloaded') return;
      publish({ ...nativeRelease(info), status: 'available' }); maybeDownload();
    });
    autoUpdater.on('update-not-available', () => publish({ status: 'not-available', checkedAt: timestamp() }));
    autoUpdater.on('download-progress', p => {
      if (downloadAttempt) publish({ ...state, status: 'downloading', progress: {
        percent: Math.min(100, Math.round(positive(p.percent))), transferred: positive(p.transferred), total: positive(p.total), bytesPerSecond: positive(p.bytesPerSecond),
      } });
    });
    autoUpdater.on('update-downloaded', info => {
      const release = downloadAttempt?.release ?? nativeRelease(info);
      downloadAttempt = undefined;
      publish({ ...release, status: 'downloaded' });
    });
    autoUpdater.on('error', () => {
      if (installing) installFailed();
      else if (downloadAttempt) downloadFailed(downloadAttempt);
      else if (state.status === 'checking') fail('check');
    });
    autoUpdater.on('update-cancelled', () => downloadFailed(downloadAttempt));
  }

  async function check({ silent = false } = {}) {
    if (checking) { if (!silent) quiet = false; return state; }
    if (['downloading', 'downloaded'].includes(state.status) || installing) return state;
    checkFallback = state.status === 'available' ? state : initial;
    checking = true; quiet = silent;
    publish({ status: 'checking' });
    try {
      if (autoUpdater) {
        await autoUpdater.checkForUpdates(); // The native events own the result, including the checked version.
      } else {
        const response = await net.fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': `PhuketAgent/${currentVersion}` },
          credentials: 'omit', signal: AbortSignal.timeout(15000),
        });
        if (!response.ok && response.status !== 404) throw new Error();
        const release = parseGithubRelease(response.status === 404 ? null : await response.json(), currentVersion, repoUrl, mode, arch, platform);
        publish({ ...release, checkedAt: timestamp() });
      }
    } catch { if (state.status === 'checking') fail('check'); } finally { quiet = false; checking = false; }
    return state;
  }
  async function download({ silent = false } = {}) {
    if (!autoUpdater || state.status !== 'available' || downloadAttempt || installing) throw new Error('当前没有可自动下载的更新。');
    const attempt = { release: state, silent };
    downloadAttempt = attempt;
    publish({ ...state, status: 'downloading', silent });
    try { await autoUpdater.downloadUpdate(); } catch { downloadFailed(attempt); }
    return state;
  }
  function shouldInstallOnQuit() {
    return Boolean(autoUpdater?.autoInstallOnAppQuit && state.status === 'downloaded' && !installing);
  }
  async function install({ relaunch = true } = {}) {
    if (!autoUpdater || state.status !== 'downloaded' || installing) throw new Error('请先完成更新下载。');
    installing = relaunch ? 'restart' : 'quit';
    // Native errors may arrive after quitAndInstall returns. Keep the install phase until exit.
    try { await prepareQuit(); await autoUpdater.quitAndInstall(true, relaunch); }
    catch { installFailed(); }
    return state;
  }

  function updatePeriodicTimer() {
    if (!scheduled || !autoCheckEnabled) {
      clearInterval(periodicTimer); periodicTimer = undefined;
    } else if (periodicTimer === undefined) {
      periodicTimer = setInterval(() => void backgroundCheck(false), periodicIntervalMs);
      periodicTimer.unref?.();
    }
  }
  function syncPreferences({ autoCheckUpdates, autoSilentUpdate }) {
    if ([autoCheckUpdates, autoSilentUpdate].some(v => v !== undefined && typeof v !== 'boolean')) throw new TypeError('Expected boolean update preferences');
    revision++;
    const previouslySilent = silentUpdateEnabled;
    if (autoSilentUpdate !== undefined) silentUpdateEnabled = autoSilentUpdate;
    if (autoUpdater) autoUpdater.autoInstallOnAppQuit = silentUpdateEnabled;
    if (autoCheckUpdates !== undefined) autoCheckEnabled = autoCheckUpdates;
    updatePeriodicTimer();
    if (!previouslySilent && silentUpdateEnabled) maybeDownload();
  }
  async function backgroundCheck(startup) {
    if (!scheduled || !autoCheckEnabled || readingSettings || checking || installing || ['checking','downloading','downloaded'].includes(state.status)) return;
    const started = revision;
    readingSettings = true;
    try {
      const prefs = await request('/settings');
      // Don't overwrite a live opt-out or restart timers after shutdown with a stale read.
      if (revision !== started) return;
      syncPreferences(prefs);
      if (autoCheckEnabled && (!startup || state.status === 'idle')) await check({ silent: true });
    } catch { /* Don't check a remote server when preferences are unavailable. */ }
    finally { readingSettings = false; }
  }
  function cancelStartupCheck() {
    scheduled = false; revision++;
    clearTimeout(startupTimer); startupTimer = undefined;
    updatePeriodicTimer();
  }
  function scheduleStartupCheck() {
    cancelStartupCheck(); scheduled = true;
    startupTimer = setTimeout(() => { startupTimer = undefined; void backgroundCheck(true); }, 8000);
    startupTimer.unref?.();
    updatePeriodicTimer();
  }
  return { getState: () => state, check, download, install, shouldInstallOnQuit, syncPreferences, scheduleStartupCheck, cancelStartupCheck };
}

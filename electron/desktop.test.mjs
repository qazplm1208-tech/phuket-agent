import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { backendURL, detectBundledFfmpegDir, selectUiURL } from './backend.mjs';
import { createUpdater } from './updater.mjs';

const asset = name => readFileSync(new URL(name, import.meta.url));
function verifyPng(bytes, size, template = false) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const payload = [];
  let offset = 8, ended = false;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset), end = offset + 8 + length;
    const type = bytes.toString('ascii', offset + 4, offset + 8), data = bytes.subarray(offset + 8, end);
    assert.equal(crc32(bytes.subarray(offset + 4, end)), bytes.readUInt32BE(end));
    if (type === 'IHDR') {
      assert.equal(data.readUInt32BE(), size); assert.equal(data.readUInt32BE(4), size);
      assert.deepEqual([...data.subarray(8)], [8, 6, 0, 0, 0]);
    }
    if (type === 'IDAT') payload.push(data);
    if (type === 'IEND') { ended = true; assert.equal(end + 4, bytes.length); }
    offset = end + 4;
  }
  assert.ok(ended);
  const raw = inflateSync(Buffer.concat(payload)), stride = size * 4 + 1;
  assert.equal(raw.length, stride * size);
  let opaque = false, clear = false, teal = false;
  for (let row = 0; row < size; row++) {
    assert.equal(raw[row * stride], 0);
    for (let x = 0; x < size; x++) {
      const pixel = row * stride + 1 + 4 * x, a = raw[pixel + 3];
      opaque ||= a === 255; clear ||= a === 0;
      if (template) assert.equal(raw[pixel] | raw[pixel + 1] | raw[pixel + 2], 0);
      else teal ||= a === 255 && raw[pixel + 1] > raw[pixel] + 60 && raw[pixel + 2] > raw[pixel] + 50;
    }
  }
  assert.ok(opaque && clear && (template || teal));
}
test('desktop and tray PNGs decode at native sizes; Mac templates are alpha-only', () => {
  for (const [name, size] of [['icon.png', 512], ['icon-mac.png', 1024], ['tray-icon.png', 32], ['trayTemplate.png', 18], ['trayTemplate@2x.png', 36]]) {
    verifyPng(asset(name), size, name.includes('Template'));
  }
});
test('Windows ICO contains seven valid native-resolution PNGs', () => {
  const ico = asset('icon.ico'), sizes = [16, 24, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt32LE(), 0x00010000); assert.equal(ico.readUInt16LE(4), sizes.length);
  sizes.forEach((size, i) => {
    const entry = 6 + i * 16, offset = ico.readUInt32LE(entry + 12), length = ico.readUInt32LE(entry + 8);
    assert.equal(ico[entry] || 256, size); assert.equal(ico[entry + 1] || 256, size);
    verifyPng(ico.subarray(offset, offset + length), size);
  });
});
test('only a loopback development URL is accepted and it is ignored in packaged builds', () => {
  assert.equal(selectUiURL(true, 'http://example.org').href, backendURL.href);
  assert.equal(selectUiURL(false, 'http://127.0.0.1:5173').port, '5173');
  assert.throws(() => selectUiURL(false, 'https://example.org'));
});
test('detectBundledFfmpegDir prioritizes packaged resources/bin then dev vendor/ffmpeg/<os>-<arch>', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'phuket-agent-ff-'));
  try {
    const appDir = path.join(tmp, 'resources', 'app');
    const devBin = path.join(appDir, 'vendor', 'ffmpeg', 'win-x64');
    const pkgBin = path.join(tmp, 'resources', 'bin');
    mkdirSync(devBin, { recursive: true });
    writeFileSync(path.join(devBin, 'ffmpeg.exe'), 'MZ');
    assert.equal(detectBundledFfmpegDir(appDir, 'win32', 'x64'), path.resolve(devBin));
    mkdirSync(pkgBin, { recursive: true });
    writeFileSync(path.join(pkgBin, 'ffprobe.exe'), 'MZ');
    assert.equal(detectBundledFfmpegDir(appDir, 'win32', 'x64'), path.resolve(pkgBin));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

const release = { version: '2.0.0', releaseName: 'Test release', releaseNotes: '<p>Notes</p>', releaseDate: '2026-01-01' };
function updaterFixture(t, options = {}) {
  const native = new EventEmitter(), states = [], calls = [], prefs = { autoCheckUpdates: true, autoSilentUpdate: true };
  native.checkForUpdates = async () => { calls.push('check'); native.emit('update-available', release); };
  native.downloadUpdate = async () => { calls.push('download'); };
  native.quitAndInstall = (...args) => calls.push(args);
  const updater = createUpdater({ app: { isPackaged: true, quit: () => calls.push('quit') }, platform: 'win32', portable: false,
    currentVersion: '1.0.0', owner: 'fixture', repo: 'agent', nativeUpdater: native,
    notify: (_channel, value) => states.push(value), request: async route => { assert.equal(route, '/settings'); calls.push('prefs'); return { ...prefs }; },
    prepareQuit: async () => { calls.push('cleanup'); }, showInstallError: () => assert.fail('Unexpected install error'), ...options });
  t.after(() => updater.cancelStartupCheck());
  return { native, updater, states, calls, prefs };
}

test('NSIS automatically downloads an available release but never interrupts work', async t => {
  const { native, updater, calls } = updaterFixture(t);
  assert.equal(native.autoInstallOnAppQuit, true); assert.equal(native.autoDownload, false);
  await updater.check(); assert.deepEqual(calls, ['check','download']);
  native.emit('download-progress', { percent: 42.3 });
  assert.equal(updater.getState().silent, true); assert.equal(updater.getState().progress.percent, 42);
  native.emit('update-downloaded', release);
  assert.equal(updater.getState().status, 'downloaded'); assert.equal(updater.shouldInstallOnQuit(), true);
  await updater.check(); assert.deepEqual(calls, ['check','download']);
});

test('live silent opt-out leaves updates available; enabling starts exactly one download', async t => {
  const { native, updater, calls } = updaterFixture(t);
  updater.syncPreferences({ autoSilentUpdate: false }); assert.equal(native.autoInstallOnAppQuit, false);
  await updater.check(); assert.equal(updater.getState().status, 'available'); assert.deepEqual(calls, ['check']);
  updater.syncPreferences({ autoCheckUpdates: false }); assert.equal(native.autoInstallOnAppQuit, false);
  updater.syncPreferences({ autoSilentUpdate: true }); updater.syncPreferences({ autoSilentUpdate: true });
  assert.equal(native.autoInstallOnAppQuit, true); assert.equal(updater.getState().status, 'downloading');
  assert.deepEqual(calls, ['check','download']);
  updater.syncPreferences({ autoSilentUpdate: false }); native.emit('update-downloaded', release);
  assert.equal(updater.shouldInstallOnQuit(), false);
  updater.syncPreferences({ autoSilentUpdate: true }); assert.equal(updater.shouldInstallOnQuit(), true);
  assert.deepEqual(calls, ['check','download']);
});

test('an offline background recheck preserves a known release for manual retry', async t => {
  const { updater, native } = updaterFixture(t);
  updater.syncPreferences({ autoSilentUpdate: false });
  const release = await updater.check(); assert.equal(release.status, 'available');
  native.checkForUpdates = async () => { throw new Error('fixture offline'); };
  assert.deepEqual(await updater.check({ silent: true }), release);
  assert.equal((await updater.check()).status, 'error');
});

test('silent download errors restore all release metadata; a manual retry reports an error', async t => {
  const { native, updater, states } = updaterFixture(t);
  native.downloadUpdate = async () => {
    native.emit('download-progress', { percent: 70 });
    const error = new Error('fixture verification failed'); native.emit('error', error); throw error;
  };
  await updater.check(); await nextTurn();
  const available = states.find(s => s.status === 'available');
  assert.equal(available.latestVersion, release.version); assert.equal(available.releaseNotes, 'Notes'); assert.ok(available.releaseUrl && available.checkedAt);
  assert.deepEqual(updater.getState(), available); assert(!states.some(s => s.error));
  native.downloadUpdate = async () => { throw new Error('fixture retry failed'); };
  await updater.download(); assert.equal(updater.getState().status, 'error'); assert.ok(updater.getState().error);
});

for (const relaunch of [true, false]) test(`silent NSIS install awaits cleanup (relaunch=${relaunch})`, async t => {
  const cleanup = Promise.withResolvers();
  const { updater, native, calls } = updaterFixture(t, { prepareQuit: () => { calls.push('cleanup'); return cleanup.promise; } });
  native.emit('update-downloaded', release);
  const done = relaunch ? updater.install() : updater.install({ relaunch: false });
  assert.deepEqual(calls, ['cleanup']); await assert.rejects(updater.install());
  cleanup.resolve(); await done; assert.deepEqual(calls, ['cleanup', [true,relaunch]]);
});

test('startup and periodic checks use saved prefs, rearm only once, and cancel both timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout','setInterval'] });
  const tick = async ms => { t.mock.timers.tick(ms); await nextTurn(); };
  const { updater, native, calls, prefs } = updaterFixture(t, { periodicIntervalMs: 20000 });
  native.checkForUpdates = async () => { calls.push('check'); native.emit('update-not-available'); };
  updater.scheduleStartupCheck(); updater.cancelStartupCheck(); await tick(40000); assert.deepEqual(calls, []);
  prefs.autoSilentUpdate = false; updater.scheduleStartupCheck(); await tick(7999); assert.deepEqual(calls, []);
  await tick(1); assert.deepEqual(calls.splice(0), ['prefs','check']); assert.equal(native.autoInstallOnAppQuit, false);
  prefs.autoSilentUpdate = true; await tick(12000); assert.deepEqual(calls.splice(0), ['prefs','check']); assert.equal(native.autoInstallOnAppQuit, true);
  prefs.autoCheckUpdates = false; await tick(20000); assert.deepEqual(calls.splice(0), ['prefs']);
  await tick(40000); assert.deepEqual(calls, []);
  prefs.autoCheckUpdates = true; updater.syncPreferences(prefs); updater.syncPreferences(prefs);
  await tick(20000); assert.deepEqual(calls.splice(0), ['prefs','check']);
  updater.cancelStartupCheck(); await tick(40000); assert.deepEqual(calls, []);
});

test('periodic checks skip an outstanding check, transfer, ready release and installation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout','setInterval'] });
  const pending = Promise.withResolvers();
  const { updater, native, calls } = updaterFixture(t, { periodicIntervalMs: 100 });
  native.checkForUpdates = () => pending.promise;
  updater.scheduleStartupCheck(); const check = updater.check();
  const tick = async () => { t.mock.timers.tick(100); await nextTurn(); };
  await tick(); assert.deepEqual(calls, []);
  native.emit('update-available', release); pending.resolve(); await check;
  await tick(); native.emit('update-downloaded', release); await tick(); assert.deepEqual(calls, ['download']);
  await updater.install(); await tick(); assert.deepEqual(calls, ['download','cleanup',[true,true]]);
});

test('a pending settings read cannot undo a live opt-out or a timer cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout','setInterval'] });
  for (const cancel of [false,true]) {
    const pending = Promise.withResolvers(); let reads = 0;
    const { updater, native, calls } = updaterFixture(t, { request: () => { reads++; return pending.promise; } });
    updater.scheduleStartupCheck(); t.mock.timers.tick(8000); assert.equal(reads, 1);
    if (cancel) updater.cancelStartupCheck(); else updater.syncPreferences({ autoCheckUpdates: false, autoSilentUpdate: false });
    pending.resolve({ autoCheckUpdates: true, autoSilentUpdate: true }); await nextTurn();
    assert.deepEqual(calls, []); assert.equal(native.autoInstallOnAppQuit, cancel);
    updater.cancelStartupCheck();
  }
});

for (const platform of ['win32','darwin']) test(`${platform} link-only builds never use native download/install`, async t => {
  const { updater, native, calls } = updaterFixture(t, { platform, portable: true, net: { fetch: async () => Response.json({ tag_name: 'v2.0.0' }) } });
  const state = await updater.check({ silent: true }); assert.equal(state.status, 'available'); assert.ok(state.releaseUrl);
  assert.equal(state.mode, platform === 'win32' ? 'portable' : 'dmg');
  updater.syncPreferences({ autoSilentUpdate: false }); updater.syncPreferences({ autoSilentUpdate: true });
  await assert.rejects(updater.download()); await assert.rejects(updater.install());
  assert.equal(native.autoInstallOnAppQuit, undefined); assert.deepEqual(calls, []);
});

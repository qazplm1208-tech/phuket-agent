import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const projectRoot = path.dirname(import.meta.dirname);
const port = process.env.PHUKET_AGENT_PORT || '15730';
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid PHUKET_AGENT_PORT');
export const backendURL = new URL(`http://127.0.0.1:${port}`);
let ownedChild, stopping;

export function detectBundledFfmpegDir(root = projectRoot, platform = process.platform, arch = process.arch) {
  const ext = platform === 'win32' ? '.exe' : '';
  const osTag = platform === 'win32' ? 'win' : platform === 'darwin' ? 'mac' : platform;
  const candidates = [
    path.join(path.dirname(root), 'bin'),
    path.join(root, 'vendor', 'ffmpeg', `${osTag}-${arch}`),
  ];
  for (const dir of candidates) {
    try {
      if (
        fs.statSync(path.join(dir, `ffmpeg${ext}`), { throwIfNoEntry: false })?.isFile() ||
        fs.statSync(path.join(dir, `ffprobe${ext}`), { throwIfNoEntry: false })?.isFile()
      ) {
        return path.resolve(dir);
      }
    } catch { /* ignore unreadable candidate */ }
  }
  return null;
}

export function webURL(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\\\x00-\x1f\x7f]/.test(value)) return null;
  const url = URL.parse(value);
  return url?.hostname && !url.username && !url.password ? url : null;
}
export function selectUiURL(isPackaged, devUrl = process.env.PHUKET_AGENT_DEV_URL) {
  if (isPackaged || !devUrl) return backendURL;
  const url = webURL(devUrl);
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('PHUKET_AGENT_DEV_URL must be a loopback HTTP(S) URL.');
  return url;
}
export function request(route, timeout = 1200) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${backendURL.origin}/api${route}`, { agent: false, signal: AbortSignal.timeout(timeout) }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
}
async function healthy(timeout) {
  try {
    const result = await request('/health', timeout);
    return result.ok === true && result.app === 'phuket-agent' && result.apiVersion === 2;
  } catch { return false; }
}
export async function ensureBackend(isQuitting) {
  if (await healthy(800) || isQuitting()) return;
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PHUKET_AGENT_PORT: port };
  if (!env.PHUKET_FFMPEG_DIR?.trim()) {
    const bundledFfmpeg = detectBundledFfmpegDir();
    if (bundledFfmpeg) env.PHUKET_FFMPEG_DIR = bundledFfmpeg;
  }
  const child = spawn(process.execPath, ['--require', path.join(import.meta.dirname, 'backend-lifetime.cjs'), path.join(projectRoot, 'dist/server/index.js')], {
    cwd: projectRoot, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env,
  });
  ownedChild = child;
  child.once('exit', () => { if (ownedChild === child) ownedChild = undefined; });
  await once(child, 'spawn');
  const deadline = Date.now() + 12000;
  while (!isQuitting() && Date.now() < deadline) {
    if (await healthy(800)) return;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(150);
  }
  if (!isQuitting()) throw new Error(`Cannot start the Phuket Agent backend on port ${port}.`);
}
export function stopOwnedBackend() {
  const child = ownedChild;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  return stopping ??= (async () => {
    const exit = once(child, 'exit');
    const force = setTimeout(() => child.kill(), 3000);
    try {
      if (child.connected) child.disconnect(); else child.kill();
      await exit;
    } finally { clearTimeout(force); stopping = undefined; }
  })();
}

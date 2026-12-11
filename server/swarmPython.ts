import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { APP_VERSION, SWARM_SERVER_NAME, SWARM_VERSION } from '../shared/constants.js';
import type { SwarmPythonInfo } from '../shared/types.js';
import { conflict, isRecord } from './common.js';
import { pythonChildEnv } from './pythonEnv.js';

function swarmDir() {
  return path.resolve(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '..' : '../..', 'swarm');
}

export function bundledSwarmServerScript() {
  const file = path.join(swarmDir(), 'swarm_mcp_server.py');
  if (!fs.existsSync(file)) throw conflict('The bundled Swarm MCP server (swarm/swarm_mcp_server.py) is missing.');
  return file;
}

export function bundledSwarmEngineScript() {
  const file = path.join(swarmDir(), 'swarm_engine.py');
  if (!fs.existsSync(file)) throw conflict('The bundled Swarm engine (swarm/swarm_engine.py) is missing.');
  return file;
}

const pythonName = /^(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/i;
const stub = (p: string) => /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i.test(p);

function interpreter(name: string) {
  if (!pythonName.test(path.basename(name)) || stub(name)) return null;
  if (path.isAbsolute(name)) return name;
  if (path.basename(name) !== name) return null;
  const file = process.platform === 'win32' && !name.endsWith('.exe') ? name + '.exe' : name;
  return (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(p => path.isAbsolute(p) && !stub(p))
    .map(p => path.join(p, file))
    .find(p => fs.existsSync(p)) ?? null;
}

function pythonCandidates() {
  if (process.platform !== 'darwin') return ['py', 'python', 'python3'];
  const versions = ['3.14', '3.13', '3.12', '3.11', '3.10'];
  return [
    '/opt/homebrew/bin/python3',
    ...versions.map(v => `/opt/homebrew/bin/python${v}`),
    '/usr/local/bin/python3',
    ...['Current', ...versions].map(v => `/Library/Frameworks/Python.framework/Versions/${v}/bin/python3`),
    path.join(os.homedir(), '.pyenv', 'shims', 'python3'),
    path.join(os.homedir(), '.local', 'bin', 'python3'),
    'python3',
    'python',
  ];
}

const query = 'import json,sys;print(json.dumps([sys.executable,*sys.version_info[:3]]))';
const cache = new Map<string, { at: number; info: SwarmPythonInfo }>();

export function detectPython(custom?: string): SwarmPythonInfo {
  const key = (custom ?? '').trim(), hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.info;
  let info: SwarmPythonInfo = {
    available: false,
    executable: null,
    version: null,
    meetsMinimum: false,
    error: 'Python 3.10 or later was not found.',
  };
  for (const candidate of key ? [key] : pythonCandidates()) {
    const exe = interpreter(candidate);
    if (!exe) continue;
    try {
      const args = /^py(?:\.exe)?$/i.test(path.basename(exe)) ? ['-3'] : [];
      const [executable, major, minor, patch] = JSON.parse(
        execFileSync(exe, [...args, '-I', '-S', '-B', '-c', query], {
          encoding: 'utf8',
          timeout: 2500,
          maxBuffer: 8192,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      );
      if (typeof executable !== 'string' || !path.isAbsolute(executable) || stub(executable) || ![major, minor, patch].every(Number.isInteger)) continue;
      const meetsMinimum = major > 3 || (major === 3 && minor >= 10);
      info = {
        available: true,
        executable,
        version: `${major}.${minor}.${patch}`,
        meetsMinimum,
        ...(meetsMinimum ? {} : { error: 'Python 3.10 or later is required.' }),
      };
      if (meetsMinimum) break;
    } catch { /* Unavailable launcher or unsupported interpreter; do not expose stderr. */ }
  }
  if (cache.size > 32) cache.clear();
  cache.set(key, { at: Date.now(), info });
  return info;
}

/** Bounded, credential-free stdio helper for Python subprocesses. Always reaps the child. */
export async function pythonLines<T>(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  interact: (line: () => Promise<string>, write: (s: string) => void) => Promise<T>,
  timeoutMs = 8000,
): Promise<T> {
  const child = spawn(exe, ['-I', '-S', '-B', '-u', ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const iter = lines[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined, bytes = 0;
  const failure = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error('Python stdio check failed.'));
    child.once('error', fail);
    child.stdin.once('error', fail);
    timer = setTimeout(fail, timeoutMs);
    child.stdout.on('data', b => { if ((bytes += b.length) > 256 * 1024) fail(); });
  });
  try {
    const line = async () => {
      const r = await iter.next();
      if (r.done) throw new Error('Unexpected end of Python output.');
      return r.value;
    };
    return await Promise.race([failure, interact(line, s => { child.stdin.write(s + '\n'); })]);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
    await closed;
  }
}

const expectedTools = ['swarm', 'post_message', 'read_board', 'swarm_wait'];

export async function handshakeSwarm(executable: string, configJson: string) {
  const script = bundledSwarmServerScript();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phuket-swarm-check-'));
  try {
    const cfgFile = path.join(dir, 'swarm.json');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(cfgFile, configJson, { mode: 0o600, flag: 'wx' });
    const env: NodeJS.ProcessEnv = {
      ...pythonChildEnv(['SystemRoot', 'WINDIR', 'TEMP', 'TMP']),
      HOME: dir,
      USERPROFILE: dir,
      PHUKET_AGENT_USER_HOME: dir,
      SWARM_CONFIG_FILE: cfgFile,
      SWARM_STATE_DIR: stateDir,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    };
    return await pythonLines(executable, [script], dir, env, async (line, write) => {
      const send = (msg: object) => write(JSON.stringify({ jsonrpc: '2.0', ...msg }));
      const receive = async (id: number) => {
        const m = JSON.parse(await line());
        if (m?.jsonrpc !== '2.0' || m.id !== id || !isRecord(m.result)) throw new Error();
        return m.result;
      };
      send({
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Phuket Agent', version: APP_VERSION } },
      });
      const init = await receive(1);
      if (init.serverInfo?.name !== SWARM_SERVER_NAME || init.serverInfo?.version !== SWARM_VERSION) throw new Error();
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/list', params: {} });
      const list = (await receive(2)).tools;
      if (!Array.isArray(list) || !expectedTools.every(name => list.some(t => isRecord(t) && t.name === name))) throw new Error();
      return {
        tools: list.map(t => String(t.name)),
        serverVersion: String(init.serverInfo.version),
        toolsCount: list.length,
      };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

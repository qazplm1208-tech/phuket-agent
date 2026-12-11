import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { SystemApplyResult } from '../shared/types.js';
import { LEGACY_HARNESS_SERVER_NAME, LEGACY_SUBAGENT_SERVER_NAME, SWARM_SERVER_NAME } from '../shared/constants.js';
import { assertNotCcSwitch, conflict, getDataDir, getUserHome, isRecord, storagePath } from './common.js';
import type { AgentDb, StoredSwarmConfig } from './db.js';
import { switchDbPath } from './switchBridge.js';

export function swarmStateDir() {
  const override = process.env.SWARM_STATE_DIR;
  const dir = path.resolve(override && override.trim() ? override : path.join(getDataDir(), 'swarm', 'data'));
  assertNotCcSwitch(dir);
  return dir;
}

export function swarmPaths() {
  const home = getUserHome(), at = (...p: string[]) => path.join(home, ...p);
  const isolated = process.env.PHUKET_AGENT_USER_HOME !== undefined;
  const roaming = process.platform === 'win32'
    ? (!isolated && process.env.APPDATA || at('AppData', 'Roaming'))
    : process.platform === 'darwin' ? at('Library', 'Application Support') : at('.config');
  const local = process.platform === 'win32' ? (!isolated && process.env.LOCALAPPDATA || at('AppData', 'Local')) : roaming;
  const plugin = (...p: string[]) => at('.gemini', 'config', 'plugins', SWARM_SERVER_NAME, ...p);
  const runtime = (file: string) => path.join(getDataDir(), 'swarm', 'server', file);
  return {
    runtimeConfig: runtime('swarm.json'),
    runtimeServer: runtime('swarm_mcp_server.py'),
    runtimeEngine: runtime('swarm_engine.py'),
    pluginManifest: plugin('plugin.json'),
    pluginMcp: plugin('mcp_config.json'),
    pluginRules: plugin('rules', 'AGENTS.md'),
    pluginSkill: plugin('skills', SWARM_SERVER_NAME, 'SKILL.md'),
    pluginConfig: plugin('server', 'swarm.json'),
    pluginServer: plugin('server', 'swarm_mcp_server.py'),
    pluginEngine: plugin('server', 'swarm_engine.py'),
    dshMcp: at('.dsh', 'cordis.patch.yml'),
    dshRules: at('.dsh', 'AGENTS.md'),
    claudeMcp: at('.claude.json'),
    claudeRules: at('.claude', 'CLAUDE.md'),
    desktopMcp: path.join(roaming, 'Claude', 'claude_desktop_config.json'),
    desktop3pMcp: path.join(local, 'Claude-3p', 'claude_desktop_config.json'),
    codexMcp: at('.codex', 'config.toml'),
    codexRules: at('.codex', 'AGENTS.md'),
    geminiMcp: at('.gemini', 'settings.json'),
    geminiRules: at('.gemini', 'GEMINI.md'),
    cursorMcp: at('.cursor', 'mcp.json'),
    windsurfMcp: at('.codeium', 'windsurf', 'mcp_config.json'),
    windsurfRules: at('.codeium', 'windsurf', 'memories', 'global_rules.md'),
    opencodeMcp: at('.config', 'opencode', 'opencode.json'),
    opencodeRules: at('.config', 'opencode', 'AGENTS.md'),
    clineVsMcp: path.join(roaming, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
    clineMcp: at('.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    clineRules: at('.cline', 'rules', 'phuket-swarm.md'),
  };
}

/** Legacy v1 paths managed solely for detection and safe cleanup with backups. */
export function legacyPaths() {
  const home = getUserHome(), at = (...p: string[]) => path.join(home, ...p);
  const harnessPlugin = (...p: string[]) => at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME, ...p);
  const subagentPlugin = (...p: string[]) => at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME, ...p);
  const harnessRuntime = (file: string) => path.join(getDataDir(), 'harness', 'server', file);
  const subagentRuntime = (file: string) => path.join(getDataDir(), 'subagent', 'server', file);
  return {
    harnessPluginManifest: harnessPlugin('plugin.json'),
    harnessPluginMcp: harnessPlugin('mcp_config.json'),
    harnessPluginRules: harnessPlugin('rules', 'AGENTS.md'),
    harnessPluginSkill: harnessPlugin('skills', 'phuket-harness-preview', 'SKILL.md'),
    harnessPluginConfig: harnessPlugin('server', 'harness.json'),
    harnessPluginServer: harnessPlugin('server', 'harness_mcp_server.py'),
    harnessPluginAstra: harnessPlugin('server', 'astra_mcp_server.py'),
    harnessRuntimeConfig: harnessRuntime('harness.json'),
    harnessRuntimeServer: harnessRuntime('harness_mcp_server.py'),
    harnessRuntimeAstra: harnessRuntime('astra_mcp_server.py'),
    subagentPluginManifest: subagentPlugin('plugin.json'),
    subagentPluginMcp: subagentPlugin('mcp_config.json'),
    subagentPluginRules: subagentPlugin('rules', 'AGENTS.md'),
    subagentPluginSkill: subagentPlugin('skills', 'gpt-astra-orchestrator', 'SKILL.md'),
    subagentPluginProfiles: subagentPlugin('server', 'profiles.json'),
    subagentPluginServer: subagentPlugin('server', 'astra_mcp_server.py'),
    subagentRuntimeProfiles: subagentRuntime('profiles.json'),
    subagentRuntimeServer: subagentRuntime('astra_mcp_server.py'),
    clineLegacyHarnessRules: at('.cline', 'rules', 'phuket-harness.md'),
    clineLegacySubagentRules: at('.cline', 'rules', 'phuket-subagent.md'),
  };
}

export function managedCleanupDirs() {
  const home = getUserHome(), at = (...p: string[]) => path.join(home, ...p);
  const data = getDataDir();
  return new Set([
    at('.gemini', 'config', 'plugins', SWARM_SERVER_NAME, 'server'),
    at('.gemini', 'config', 'plugins', SWARM_SERVER_NAME, 'rules'),
    at('.gemini', 'config', 'plugins', SWARM_SERVER_NAME, 'skills', SWARM_SERVER_NAME),
    at('.gemini', 'config', 'plugins', SWARM_SERVER_NAME, 'skills'),
    at('.gemini', 'config', 'plugins', SWARM_SERVER_NAME),
    at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME, 'server'),
    at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME, 'rules'),
    at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME, 'skills', 'phuket-harness-preview'),
    at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME, 'skills'),
    at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME),
    at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME, 'server'),
    at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME, 'rules'),
    at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME, 'skills', 'gpt-astra-orchestrator'),
    at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME, 'skills'),
    at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME),
    path.join(data, 'swarm', 'server'),
    path.join(data, 'harness', 'server'),
    path.join(data, 'harness'),
    path.join(data, 'subagent', 'server'),
    path.join(data, 'subagent'),
  ]);
}

export function checkUnlinkedPath(file: string) {
  assertNotCcSwitch(file);
  const home = getUserHome(), real = storagePath(file);
  if (/(?:^|[\\/])\.phuket-switch(?:[\\/]|$)/i.test(real) || !path.relative(real, storagePath(switchDbPath()))) {
    throw conflict('Protected discovery path.');
  }
  for (let p = path.resolve(file); ; p = path.dirname(p)) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw conflict('Refusing a linked managed path.');
    if (!path.relative(p, home) || path.dirname(p) === p) break;
  }
}

function checkFile(file: string) {
  const allowed = [...Object.values(swarmPaths()), ...Object.values(legacyPaths())];
  if (!allowed.includes(file)) throw conflict('Not a managed file.');
  checkUnlinkedPath(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)) {
    throw conflict('Invalid or excessively large managed file.');
  }
  return stat;
}

export const managedText = (file: string) => (checkFile(file) ? fs.readFileSync(file, 'utf8') : null);
export const jsonText = (obj: unknown) => JSON.stringify(obj, null, 2) + '\n';
export function parseJson(text: string | null): Record<string, any> {
  if (text === null) return {};
  try {
    const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (isRecord(data)) return data;
  } catch { /* no excerpts */ }
  throw conflict('Invalid JSON configuration; no changes were made.');
}

function atomicWrite(file: string, value: string | null) {
  checkFile(file);
  if (value === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.agent-tmp-' + randomUUID();
  try {
    fs.writeFileSync(tmp, value, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function removeEmptyManagedDirs(dirs: string[]) {
  const allowed = managedCleanupDirs();
  // Clean deepest directories first.
  const ordered = [...new Set(dirs.filter(d => allowed.has(d)))].sort((a, b) => b.length - a.length);
  for (const dir of ordered) {
    try {
      checkUnlinkedPath(dir);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory()) continue;
      // Remove __pycache__ inside managed server/ folders so empty plugin dirs can be removed cleanly.
      if (path.basename(dir) === 'server') {
        const pycache = path.join(dir, '__pycache__');
        const pstat = fs.lstatSync(pycache, { throwIfNoEntry: false });
        if (pstat?.isDirectory() && !pstat.isSymbolicLink()) {
          fs.rmSync(pycache, { recursive: true, force: true });
        }
      }
      fs.rmdirSync(dir);
    } catch { /* Non-empty or already removed; preserve any non-managed files safely. */ }
  }
}

export function managedPurgeDirs() {
  const home = getUserHome(), at = (...p: string[]) => path.join(home, ...p);
  return new Set([
    at('.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME),
    at('.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME),
  ]);
}

function assertTreeHasNoSymlinks(dir: string) {
  checkUnlinkedPath(dir);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw conflict('Refusing to remove a linked or non-directory legacy plugin root.');
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw conflict('Refusing to remove a legacy plugin containing symbolic links.');
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return true;
}

function removeTreeBestEffort(dir: string): boolean {
  let allRemoved = true;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!removeTreeBestEffort(full)) allRemoved = false;
    } else {
      try {
        fs.unlinkSync(full);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        if (code === 'EPERM' || code === 'EBUSY') { allRemoved = false; continue; }
        throw err;
      }
    }
  }
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return allRemoved;
    if (code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY') return false;
    throw err;
  }
  return allRemoved;
}

function purgeManagedLegacyDirs(dirs: string[]): { removed: string[]; warnings: string[] } {
  const allowed = managedPurgeDirs();
  const removed: string[] = [];
  const warnings: string[] = [];
  for (const dir of [...new Set(dirs.filter(d => allowed.has(d)))]) {
    if (!assertTreeHasNoSymlinks(dir)) continue;
    const ok = removeTreeBestEffort(dir);
    if (ok) removed.push(dir);
    else warnings.push(`Legacy directory contents were cleaned, but the empty folder is still held by a running client process until restart: ${dir}`);
  }
  return { removed, warnings };
}

export type Plan = Map<string, string | null> & {
  swarm?: { config: StoredSwarmConfig };
  cleanDirs?: string[];
  purgeDirs?: string[];
};

export function commitFiles(db: AgentDb, reason: string, plan: Plan): SystemApplyResult {
  const changes = [...plan].map(([file, after]) => ({ file, before: managedText(file), after })).filter(c => c.before !== c.after);
  const swarm = plan.swarm;
  const dirsToClean = plan.cleanDirs ?? [];
  const dirsToPurge = plan.purgeDirs ?? [];
  const hasExistingCleanDir = dirsToClean.some(d => fs.lstatSync(d, { throwIfNoEntry: false })?.isDirectory());
  const hasExistingPurgeDir = dirsToPurge.some(d => fs.lstatSync(d, { throwIfNoEntry: false })?.isDirectory());
  if (!changes.length && !hasExistingCleanDir && !hasExistingPurgeDir && (!swarm || isDeepStrictEqual(db.get('swarm'), swarm.config))) {
    return { applied: false, changedPaths: [], backupId: null };
  }
  for (const dir of dirsToPurge) {
    if (managedPurgeDirs().has(dir)) assertTreeHasNoSymlinks(dir);
  }
  const backupId = randomUUID(), dir = path.join(getDataDir(), 'backups', backupId);
  checkUnlinkedPath(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const written: typeof changes = [];
  try {
    const files = changes.map(({ file, before }, index) => {
      if (before !== null) fs.writeFileSync(path.join(dir, `${index}.original`), before, { mode: 0o600, flag: 'wx' });
      return { path: file, existed: before !== null };
    });
    fs.writeFileSync(path.join(dir, 'manifest.json'), jsonText({ reason, files, purgedDirs: dirsToPurge }), { mode: 0o600, flag: 'wx' });
    for (const change of changes) {
      atomicWrite(change.file, change.after);
      written.push(change);
    }
    if (swarm) db.set('swarm', swarm.config);
  } catch (e) {
    for (const change of written.reverse()) atomicWrite(change.file, change.before);
    throw e;
  }
  const purgeResult = dirsToPurge.length ? purgeManagedLegacyDirs(dirsToPurge) : { removed: [], warnings: [] };
  if (dirsToClean.length) removeEmptyManagedDirs(dirsToClean);
  return {
    applied: true,
    changedPaths: [...changes.map(c => c.file), ...purgeResult.removed],
    backupId,
    ...(purgeResult.warnings.length ? { warnings: purgeResult.warnings } : {}),
  };
}

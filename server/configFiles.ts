import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { HarnessConfig, SystemApplyResult } from '../shared/types.js';
import { assertNotCcSwitch, conflict, getDataDir, getUserHome, isRecord, storagePath } from './common.js';
import type { AgentDb, StoredSubagentConfig } from './db.js';
import { readAstraUserEnvKey, writeAstraUserEnvKey } from './subagentEnvironment.js';
import { switchDbPath } from './switchBridge.js';

export function subagentPaths() {
  const home = getUserHome(), at = (...p: string[]) => path.join(home, ...p);
  const isolated = process.env.PHUKET_AGENT_USER_HOME !== undefined;
  const roaming = process.platform === 'win32' ? (!isolated && process.env.APPDATA || at('AppData', 'Roaming'))
    : process.platform === 'darwin' ? at('Library', 'Application Support') : at('.config');
  const local = process.platform === 'win32' ? (!isolated && process.env.LOCALAPPDATA || at('AppData', 'Local')) : roaming;
  const plugin = (...p: string[]) => at('.gemini', 'config', 'plugins', 'gpt-astra-subagent', ...p);
  const runtime = (file: string) => path.join(getDataDir(), 'subagent', 'server', file);
  return {
    runtimeProfiles: runtime('profiles.json'), pluginProfiles: plugin('server', 'profiles.json'), runtime: runtime('astra_mcp_server.py'),
    pluginManifest: plugin('plugin.json'), pluginMcp: plugin('mcp_config.json'), pluginRules: plugin('rules', 'AGENTS.md'),
    pluginSkill: plugin('skills', 'gpt-astra-orchestrator', 'SKILL.md'), pluginServer: plugin('server', 'astra_mcp_server.py'),
    dshMcp: at('.dsh', 'cordis.patch.yml'), dshRules: at('.dsh', 'AGENTS.md'),
    claudeMcp: at('.claude.json'), claudeRules: at('.claude', 'CLAUDE.md'), codexMcp: at('.codex', 'config.toml'), codexRules: at('.codex', 'AGENTS.md'),
    geminiMcp: at('.gemini', 'settings.json'), geminiRules: at('.gemini', 'GEMINI.md'),
    desktopMcp: path.join(roaming, 'Claude', 'claude_desktop_config.json'), desktop3pMcp: path.join(local, 'Claude-3p', 'claude_desktop_config.json'),
    cursorMcp: at('.cursor', 'mcp.json'), windsurfMcp: at('.codeium', 'windsurf', 'mcp_config.json'), windsurfRules: at('.codeium', 'windsurf', 'memories', 'global_rules.md'),
    opencodeMcp: at('.config', 'opencode', 'opencode.json'), opencodeRules: at('.config', 'opencode', 'AGENTS.md'),
    clineVsMcp: path.join(roaming, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
    clineMcp: at('.cline', 'data', 'settings', 'cline_mcp_settings.json'), clineRules: at('.cline', 'rules', 'phuket-subagent.md'),
  };
}
export function harnessPaths() {
  const runtime = (file: string) => path.join(getDataDir(), 'harness', 'server', file);
  const plugin = (...p: string[]) => path.join(getUserHome(), '.gemini', 'config', 'plugins', 'phuket-harness', ...p);
  return {
    runtimeConfig: runtime('harness.json'), runtimeServer: runtime('harness_mcp_server.py'), runtimeAstra: runtime('astra_mcp_server.py'),
    pluginManifest: plugin('plugin.json'), pluginMcp: plugin('mcp_config.json'), pluginRules: plugin('rules', 'AGENTS.md'),
    pluginSkill: plugin('skills', 'phuket-harness-preview', 'SKILL.md'), pluginServer: plugin('server', 'harness_mcp_server.py'),
    pluginAstra: plugin('server', 'astra_mcp_server.py'), pluginConfig: plugin('server', 'harness.json'),
    clineRules: path.join(getUserHome(), '.cline', 'rules', 'phuket-harness.md'),
  };
}
export function checkUnlinkedPath(file: string) {
  assertNotCcSwitch(file);
  const home = getUserHome(), real = storagePath(file);
  if (/(?:^|[\\/])\.phuket-switch(?:[\\/]|$)/i.test(real) || !path.relative(real, storagePath(switchDbPath()))) throw conflict('Protected discovery path.');
  for (let p = path.resolve(file); ; p = path.dirname(p)) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw conflict('Refusing a linked managed path.');
    if (!path.relative(p, home) || path.dirname(p) === p) break;
  }
}
function checkFile(file: string) {
  if (![...Object.values(subagentPaths()), ...Object.values(harnessPaths())].includes(file)) throw conflict('Not a managed file.');
  checkUnlinkedPath(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)) throw conflict('Invalid or excessively large managed file.');
  return stat;
}
export const managedText = (file: string) => checkFile(file) ? fs.readFileSync(file, 'utf8') : null;
export const jsonText = (obj: unknown) => JSON.stringify(obj, null, 2) + '\n';
export function parseJson(text: string | null): Record<string, any> {
  if (text === null) return {};
  try { const data: unknown = JSON.parse(text.replace(/^\uFEFF/, '')); if (isRecord(data)) return data; } catch { /* no excerpts */ }
  throw conflict('Invalid JSON configuration; no changes were made.');
}
function atomicWrite(file: string, value: string | null) {
  checkFile(file);
  if (value === null) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.agent-tmp-' + randomUUID();
  try { fs.writeFileSync(tmp, value, { flag: 'wx', mode: 0o600, flush: true }); fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}
export type Plan = Map<string, string | null> & { subagent?: { config: StoredSubagentConfig; userKey?: string }; harness?: { config: HarnessConfig } };
export function commitFiles(db: AgentDb, reason: string, plan: Plan): SystemApplyResult {
  const changes = [...plan].map(([file, after]) => ({ file, before: managedText(file), after })).filter(c => c.before !== c.after);
  const sub = plan.subagent, harness = plan.harness;
  const oldKey = sub?.userKey !== undefined ? readAstraUserEnvKey() : null;
  const keyChanged = sub?.userKey !== undefined && sub.userKey !== oldKey;
  if (!changes.length && !keyChanged && (!sub || isDeepStrictEqual(db.get('subagent'), sub.config)) && (!harness || isDeepStrictEqual(db.get('harness'), harness.config))) {
    return { applied: false, changedPaths: [], backupId: null };
  }
  const backupId = randomUUID(), dir = path.join(getDataDir(), 'backups', backupId);
  checkUnlinkedPath(dir); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const written: typeof changes = [];
  try {
    const files = changes.map(({ file, before }, index) => {
      if (before !== null) fs.writeFileSync(path.join(dir, `${index}.original`), before, { mode: 0o600, flag: 'wx' });
      return { path: file, existed: before !== null };
    });
    fs.writeFileSync(path.join(dir, 'manifest.json'), jsonText({ reason, files }), { mode: 0o600, flag: 'wx' });
    for (const change of changes) { atomicWrite(change.file, change.after); written.push(change); }
    if (keyChanged) writeAstraUserEnvKey(sub!.userKey!);
    if (sub) db.set('subagent', sub.config);
    if (harness) db.set('harness', harness.config);
  } catch (e) {
    for (const change of written.reverse()) atomicWrite(change.file, change.before);
    if (keyChanged) writeAstraUserEnvKey(oldKey);
    throw e;
  }
  return { applied: true, changedPaths: changes.map(c => c.file), backupId };
}

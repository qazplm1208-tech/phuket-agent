import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_HARNESS_DISPATCH, DEFAULT_HARNESS_POLICIES, DEFAULT_HARNESS_STEWARD } from '../shared/constants.js';
import { subagentHarnessIds, type AppSettings, type HarnessConfig, type SubagentConfig, type SubagentProfile } from '../shared/types.js';
import { assertNotCcSwitch, conflict, getDataDir, isRecord, storagePath } from './common.js';
import { switchDbPath } from './switchBridge.js';

export type StoredSubagentProfile = SubagentProfile & { apiKey: string };
export type StoredSubagentConfig = Omit<SubagentConfig, 'profiles'> & { apiKey: string; profiles: StoredSubagentProfile[] };
export const maskApiKey = (key: string) => !key ? '' : key.length > 8 ? `****${key.slice(-4)}` : '****';
interface Documents { settings: AppSettings; subagent: StoredSubagentConfig; harness: HarnessConfig }
const targets = Object.fromEntries(subagentHarnessIds.map(id => [id, false])) as SubagentConfig['targets'];
const defaults: Documents = {
  settings: { theme: 'system', language: 'zh-CN', seenTutorialVersion: '', autoCheckUpdates: true, autoSilentUpdate: true },
  subagent: { profiles: [], apiKey: '', keySource: 'manual', switchProviderId: null, groupName: '', maskedKey: '', baseUrl: '', protocol: 'openai-responses',
    model: '', models: [], notes: '', reasoningEffort: 'high', defaultMode: 'edit', maxContextTokens: 272000, enableChunkCompaction: true, compactTriggerPct: 88,
    compactKeepRecentGroups: 2, allowModelOverride: true, keyStorage: 'mcp-env', writeRules: true, targets, updatedAt: null },
  harness: { ...DEFAULT_HARNESS_DISPATCH, ...DEFAULT_HARNESS_POLICIES, ...DEFAULT_HARNESS_STEWARD, modelRuntimes: {}, preview: true, enabled: false,
    strictAntiChatter: true, maxPeerMessagesPerTurn: 4, maxMessagesPerPair: 3, allowAutoWakePeer: true, defaultWorkspace: '', teamInstructions: '', writeRules: true, agents: [], targets, updatedAt: null },
};
export class AgentDb {
  readonly #db: DatabaseSync;
  constructor() {
    const dir = getDataDir(), file = path.join(dir, 'phuket-agent.db');
    const foreign = storagePath(switchDbPath());
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
      const p = file + suffix, existing = lstatSync(p, { throwIfNoEntry: false });
      assertNotCcSwitch(p);
      if ((existing && (!existing.isFile() || existing.nlink !== 1)) || !path.relative(storagePath(p), foreign) || /(?:^|[\\/])\.phuket-switch(?:[\\/]|$)/i.test(storagePath(p))) throw conflict('Agent and Switch storage must be separate.');
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    try {
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      this.#db.exec('BEGIN; CREATE TABLE IF NOT EXISTS documents (name TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT');
      const insert = this.#db.prepare('INSERT OR IGNORE INTO documents(name, value) VALUES (?, ?)');
      for (const [name, value] of Object.entries(defaults)) insert.run(name, JSON.stringify(value));
      // Wave-one installations stored placeholder {version, config} documents.
      for (const name of ['subagent', 'harness'] as const) { const v = this.get(name); if ('version' in v && 'config' in v && isRecord(v.config)) this.set(name, defaults[name]); }
      const old = this.get('settings');
      if (!old.theme || !old.language || !Object.hasOwn(old, 'autoSilentUpdate')) this.set('settings', { ...defaults.settings, ...old });
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.close(); throw error; }
  }
  get<K extends keyof Documents>(name: K): Documents[K] {
    const row = this.#db.prepare('SELECT value FROM documents WHERE name = ?').get(name);
    if (typeof row?.value !== 'string') throw new Error('Missing Agent state document.');
    return JSON.parse(row.value) as Documents[K];
  }
  set<K extends keyof Documents>(name: K, value: Documents[K]) {
    this.#db.prepare('UPDATE documents SET value = ? WHERE name = ?').run(JSON.stringify(value), name);
  }
  close() { this.#db.close(); }
}

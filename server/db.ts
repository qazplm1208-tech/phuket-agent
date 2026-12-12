import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ALLOWED_RUNTIMES,
  DEFAULT_COMPACT_KEEP_RECENT_GROUPS,
  DEFAULT_COMPACT_TRIGGER_PCT,
  DEFAULT_SWARM_CONTEXT_TOKENS,
  DEFAULT_SWARM_TARGETS,
  MAX_SWARM_CONTEXT_TOKENS,
  MIN_SWARM_CONTEXT_TOKENS,
} from '../shared/constants.js';
import {
  swarmClientIds,
  swarmProtocols,
  swarmRuntimeTypes,
  type AppSettings,
  type SwarmClientId,
  type SwarmConfig,
  type SwarmMode,
  type SwarmProfile,
  type SwarmProtocol,
  type SwarmReasoningEffort,
  type SwarmRuntimeType,
  type SwarmWorkspaceMode,
} from '../shared/types.js';
import { assertNotCcSwitch, conflict, getDataDir, isRecord, now, storagePath } from './common.js';
import { switchDbPath } from './switchBridge.js';

export type StoredSwarmProfile = SwarmProfile & { apiKey: string };
export type StoredSwarmConfig = Omit<SwarmConfig, 'profiles'> & { profiles: StoredSwarmProfile[] };
export const maskApiKey = (key: string) => (!key ? '' : key.length > 8 ? `****${key.slice(-4)}` : '****');

interface Documents {
  settings: AppSettings;
  swarm: StoredSwarmConfig;
}

const emptyTargets = (): Record<SwarmClientId, boolean> => ({ ...DEFAULT_SWARM_TARGETS });

export function defaultSwarmConfig(): StoredSwarmConfig {
  return {
    profiles: [],
    defaultProfileId: '',
    defaultRuntime: 'native',
    defaultWorkspaceMode: 'inherit',
    defaultMode: 'edit',
    allowedRuntimes: [...DEFAULT_ALLOWED_RUNTIMES],
    modelNotes: {},
    modelRuntimes: {},
    openaiWebSocket: true,
    maxContextTokens: DEFAULT_SWARM_CONTEXT_TOKENS,
    enableChunkCompaction: true,
    compactTriggerPct: DEFAULT_COMPACT_TRIGGER_PCT,
    compactKeepRecentGroups: DEFAULT_COMPACT_KEEP_RECENT_GROUPS,
    writeRules: true,
    pythonPath: '',
    customInstructions: '',
    targets: emptyTargets(),
    updatedAt: null,
  };
}

const defaults: Documents = {
  settings: {
    theme: 'system',
    language: 'zh-CN',
    seenTutorialVersion: '',
    autoCheckUpdates: true,
    autoSilentUpdate: true,
  },
  swarm: defaultSwarmConfig(),
};

const reasoningEfforts: readonly SwarmReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const modes: readonly SwarmMode[] = ['edit', 'readonly'];

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asStrList(v: unknown): string[] {
  return Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))] : [];
}

function clampContext(v: unknown, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(MIN_SWARM_CONTEXT_TOKENS, Math.min(MAX_SWARM_CONTEXT_TOKENS, Math.round(v)));
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function mapLegacyRuntime(v: unknown): SwarmRuntimeType | null {
  if (v === 'astra-native' || v === 'native') return 'native';
  return swarmRuntimeTypes.find(rt => rt === v) ?? null;
}

function mapLegacyWorkspaceMode(v: unknown): SwarmWorkspaceMode {
  if (v === 'worktree' || v === 'share') return 'share';
  if (v === 'branch') return 'branch';
  return 'inherit';
}

function mapLegacyProtocol(v: unknown): SwarmProtocol {
  return swarmProtocols.find(p => p === v) ?? 'openai-responses';
}

function mapLegacyEffort(v: unknown): SwarmReasoningEffort {
  return reasoningEfforts.find(e => e === v) ?? 'high';
}

function mapLegacyProfile(raw: Record<string, unknown>, id: string, name: string, enabled: boolean): StoredSwarmProfile {
  const keySource = raw.keySource === 'phuket-switch' ? 'phuket-switch' : 'manual';
  const switchProviderId = keySource === 'phuket-switch' && typeof raw.switchProviderId === 'string' && raw.switchProviderId.trim()
    ? raw.switchProviderId.trim()
    : null;
  const apiKey = keySource === 'manual' ? asStr(raw.apiKey) : '';
  const model = asStr(raw.model);
  const rawModels = asStrList(raw.models);
  const models = model && !rawModels.some(m => m.toLowerCase() === model.toLowerCase())
    ? [model, ...rawModels]
    : rawModels;
  return {
    id,
    name: name || id,
    enabled,
    keySource,
    switchProviderId,
    groupName: asStr(raw.groupName),
    maskedKey: maskApiKey(apiKey),
    hasKey: Boolean(apiKey || switchProviderId),
    apiKey,
    protocol: mapLegacyProtocol(raw.protocol),
    baseUrl: asStr(raw.baseUrl),
    model,
    models,
    notes: asStr(raw.notes),
    reasoningEffort: mapLegacyEffort(raw.reasoningEffort),
    maxContextTokens: clampContext(raw.maxContextTokens, DEFAULT_SWARM_CONTEXT_TOKENS),
  };
}

function isPlaceholderDoc(v: unknown): boolean {
  return isRecord(v) && 'version' in v && 'config' in v && isRecord(v.config);
}

/** Losslessly migrate existing v1.x `subagent` + `harness` documents into v2.0 `swarm`. */
export function migrateLegacyDocuments(rawSubagent: unknown, rawHarness: unknown): StoredSwarmConfig {
  const base = defaultSwarmConfig();
  const sub = isRecord(rawSubagent) && !isPlaceholderDoc(rawSubagent) ? rawSubagent : null;
  const har = isRecord(rawHarness) && !isPlaceholderDoc(rawHarness) ? rawHarness : null;
  if (!sub && !har) return base;

  const profiles: StoredSwarmProfile[] = [];
  const seenIds = new Set<string>();

  if (sub) {
    const hasDefault = Boolean(
      (typeof sub.switchProviderId === 'string' && sub.switchProviderId.trim()) ||
      (typeof sub.baseUrl === 'string' && sub.baseUrl.trim()) ||
      (typeof sub.model === 'string' && sub.model.trim()) ||
      (typeof sub.apiKey === 'string' && sub.apiKey.trim()),
    );
    if (hasDefault) {
      const defName = asStr(sub.groupName).trim() || '默认分组';
      profiles.push(mapLegacyProfile(sub, 'default', defName, true));
      seenIds.add('default');
    }
    if (Array.isArray(sub.profiles)) {
      for (const item of sub.profiles) {
        if (!isRecord(item)) continue;
        const id = asStr(item.id).trim();
        if (!id || seenIds.has(id.toLowerCase())) continue;
        seenIds.add(id.toLowerCase());
        const name = asStr(item.name).trim() || asStr(item.groupName).trim() || id;
        const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
        profiles.push(mapLegacyProfile(item, id, name, enabled));
      }
    }
  }

  const defaultProfileId = profiles.find(p => p.id === 'default')?.id
    ?? profiles.find(p => p.enabled)?.id
    ?? profiles[0]?.id
    ?? '';

  let allowedRuntimes: SwarmRuntimeType[] = [...DEFAULT_ALLOWED_RUNTIMES];
  if (har && Array.isArray(har.allowedRuntimes)) {
    const mapped = [...new Set(har.allowedRuntimes.map(mapLegacyRuntime).filter((rt): rt is SwarmRuntimeType => rt !== null))];
    if (mapped.length) allowedRuntimes = mapped;
  }
  if (!allowedRuntimes.includes('native')) allowedRuntimes.unshift('native');

  const mappedDefaultRt = har ? mapLegacyRuntime(har.defaultRuntime) : null;
  const defaultRuntime: SwarmRuntimeType = mappedDefaultRt && allowedRuntimes.includes(mappedDefaultRt) ? mappedDefaultRt : 'native';

  const modelNotes: Record<string, string> = {};
  if (har && isRecord(har.modelNotes)) {
    for (const [k, val] of Object.entries(har.modelNotes)) {
      if (typeof val === 'string' && val.trim()) modelNotes[k] = val.slice(0, 200);
    }
  }

  const modelRuntimes: Record<string, SwarmRuntimeType> = {};
  if (har && isRecord(har.modelRuntimes)) {
    for (const [k, val] of Object.entries(har.modelRuntimes)) {
      const rt = mapLegacyRuntime(val);
      if (rt && allowedRuntimes.includes(rt)) modelRuntimes[k] = rt;
    }
  }

  const targets = emptyTargets();
  for (const id of swarmClientIds) {
    const subT = sub && isRecord(sub.targets) ? sub.targets[id] === true : false;
    const harT = har && isRecord(har.targets) ? har.targets[id] === true : false;
    targets[id] = subT || harT;
  }

  const subInstructions = sub ? asStr(sub.customInstructions).trim() : '';
  const harInstructions = har ? asStr(har.teamInstructions).trim() : '';
  const customInstructions = [subInstructions, harInstructions && harInstructions !== subInstructions ? harInstructions : '']
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 8192);

  const defaultMode = modes.find(m => m === har?.defaultMode) ?? modes.find(m => m === sub?.defaultMode) ?? 'edit';
  const defaultWorkspaceMode = har ? mapLegacyWorkspaceMode(har.defaultWorkspaceMode) : 'inherit';
  const maxContextTokens = sub ? clampContext(sub.maxContextTokens, DEFAULT_SWARM_CONTEXT_TOKENS) : DEFAULT_SWARM_CONTEXT_TOKENS;
  const enableChunkCompaction = typeof sub?.enableChunkCompaction === 'boolean' ? sub.enableChunkCompaction : true;
  const compactTriggerPct = clampInt(sub?.compactTriggerPct, 40, 95, DEFAULT_COMPACT_TRIGGER_PCT);
  const compactKeepRecentGroups = clampInt(sub?.compactKeepRecentGroups, 0, 20, DEFAULT_COMPACT_KEEP_RECENT_GROUPS);
  const writeRules = typeof har?.writeRules === 'boolean' ? har.writeRules : typeof sub?.writeRules === 'boolean' ? sub.writeRules : true;
  const pythonPath = sub ? asStr(sub.pythonPath).trim() : '';
  const updatedAt = asStr(sub?.updatedAt) || asStr(har?.updatedAt) || now();

  return {
    profiles,
    defaultProfileId,
    defaultRuntime,
    defaultWorkspaceMode,
    defaultMode,
    allowedRuntimes,
    modelNotes,
    modelRuntimes,
    openaiWebSocket: true,
    maxContextTokens,
    enableChunkCompaction,
    compactTriggerPct,
    compactKeepRecentGroups,
    writeRules,
    pythonPath,
    customInstructions,
    targets,
    updatedAt,
  };
}

function normalizeSwarmDoc(raw: unknown): StoredSwarmConfig {
  const base = defaultSwarmConfig();
  if (!isRecord(raw)) return base;
  const targets = emptyTargets();
  if (isRecord(raw.targets)) {
    for (const id of swarmClientIds) targets[id] = raw.targets[id] === true;
  }
  const allowedRuntimes = Array.isArray(raw.allowedRuntimes)
    ? [...new Set(raw.allowedRuntimes.map(mapLegacyRuntime).filter((rt): rt is SwarmRuntimeType => rt !== null))]
    : base.allowedRuntimes;
  const finalAllowed = allowedRuntimes.length ? allowedRuntimes : [...DEFAULT_ALLOWED_RUNTIMES];
  const defaultRuntime = mapLegacyRuntime(raw.defaultRuntime);
  const profiles = Array.isArray(raw.profiles)
    ? raw.profiles.filter(isRecord).map(p => mapLegacyProfile(p, asStr(p.id), asStr(p.name), typeof p.enabled === 'boolean' ? p.enabled : true)).filter(p => Boolean(p.id))
    : [];
  const defaultProfileId = typeof raw.defaultProfileId === 'string' && profiles.some(p => p.id === raw.defaultProfileId)
    ? raw.defaultProfileId
    : profiles.find(p => p.enabled)?.id ?? profiles[0]?.id ?? '';
  return {
    ...base,
    profiles,
    defaultProfileId,
    defaultRuntime: defaultRuntime && finalAllowed.includes(defaultRuntime) ? defaultRuntime : finalAllowed[0],
    defaultWorkspaceMode: mapLegacyWorkspaceMode(raw.defaultWorkspaceMode),
    defaultMode: modes.find(m => m === raw.defaultMode) ?? 'edit',
    allowedRuntimes: finalAllowed,
    modelNotes: isRecord(raw.modelNotes)
      ? Object.fromEntries(Object.entries(raw.modelNotes).filter(([, v]) => typeof v === 'string')) as Record<string, string>
      : {},
    modelRuntimes: isRecord(raw.modelRuntimes)
      ? Object.fromEntries(
        Object.entries(raw.modelRuntimes)
          .map(([k, v]) => [k, mapLegacyRuntime(v)] as const)
          .filter((entry): entry is [string, SwarmRuntimeType] => entry[1] !== null && finalAllowed.includes(entry[1])),
      )
      : {},
    openaiWebSocket: typeof raw.openaiWebSocket === 'boolean' ? raw.openaiWebSocket : true,
    maxContextTokens: clampContext(raw.maxContextTokens, DEFAULT_SWARM_CONTEXT_TOKENS),
    enableChunkCompaction: typeof raw.enableChunkCompaction === 'boolean' ? raw.enableChunkCompaction : true,
    compactTriggerPct: clampInt(raw.compactTriggerPct, 40, 95, DEFAULT_COMPACT_TRIGGER_PCT),
    compactKeepRecentGroups: clampInt(raw.compactKeepRecentGroups, 0, 20, DEFAULT_COMPACT_KEEP_RECENT_GROUPS),
    writeRules: typeof raw.writeRules === 'boolean' ? raw.writeRules : true,
    pythonPath: asStr(raw.pythonPath),
    customInstructions: asStr(raw.customInstructions),
    targets,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export class AgentDb {
  readonly #db: DatabaseSync;
  constructor() {
    const dir = getDataDir(), file = path.join(dir, 'phuket-agent.db');
    const foreign = storagePath(switchDbPath());
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
      const p = file + suffix, existing = lstatSync(p, { throwIfNoEntry: false });
      assertNotCcSwitch(p);
      if ((existing && (!existing.isFile() || existing.nlink !== 1)) || !path.relative(storagePath(p), foreign) || /(?:^|[\\/])\.phuket-switch(?:[\\/]|$)/i.test(storagePath(p))) {
        throw conflict('Agent and Switch storage must be separate.');
      }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    try {
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      this.#db.exec('BEGIN; CREATE TABLE IF NOT EXISTS documents (name TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT');
      const insert = this.#db.prepare('INSERT OR IGNORE INTO documents(name, value) VALUES (?, ?)');
      insert.run('settings', JSON.stringify(defaults.settings));

      const readRaw = (name: string): unknown => {
        const row = this.#db.prepare('SELECT value FROM documents WHERE name = ?').get(name);
        return typeof row?.value === 'string' ? JSON.parse(row.value) : undefined;
      };

      const existingSwarm = readRaw('swarm');
      if (existingSwarm === undefined) {
        const migrated = migrateLegacyDocuments(readRaw('subagent'), readRaw('harness'));
        insert.run('swarm', JSON.stringify(migrated));
      } else {
        const normalized = normalizeSwarmDoc(existingSwarm);
        this.#db.prepare('UPDATE documents SET value = ? WHERE name = ?').run(JSON.stringify(normalized), 'swarm');
      }

      const oldSettings = this.get('settings');
      if (!oldSettings.theme || !oldSettings.language || !Object.hasOwn(oldSettings, 'autoSilentUpdate')) {
        this.set('settings', { ...defaults.settings, ...oldSettings });
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }
  get<K extends keyof Documents>(name: K): Documents[K] {
    const row = this.#db.prepare('SELECT value FROM documents WHERE name = ?').get(name);
    if (typeof row?.value !== 'string') throw new Error('Missing Agent state document.');
    return JSON.parse(row.value) as Documents[K];
  }
  set<K extends keyof Documents>(name: K, value: Documents[K]) {
    this.#db.prepare('UPDATE documents SET value = ? WHERE name = ?').run(JSON.stringify(value), name);
  }
  close() {
    this.#db.close();
  }
}

import { swarmClientIds, swarmRuntimeTypes, type SwarmClientId, type SwarmRuntimeType } from './types.js';

export const APP_VERSION = '2.0.2';
export const SWARM_VERSION = '2.0.2';
export const DEFAULT_SERVER_PORT = 15730;
export const GITHUB_REPO_OWNER = 'qazplm1208-tech';
export const GITHUB_REPO_NAME = 'phuket-agent';

export const SWARM_SERVER_NAME = 'phuket-swarm';
export const LEGACY_HARNESS_SERVER_NAME = 'phuket-harness';
export const LEGACY_SUBAGENT_SERVER_NAME = 'gpt-astra-subagent';

export const MIN_SWARM_CONTEXT_TOKENS = 5712;
export const MAX_SWARM_CONTEXT_TOKENS = 1_000_000;
export const DEFAULT_SWARM_CONTEXT_TOKENS = 1_000_000;
export const DEFAULT_COMPACT_TRIGGER_PCT = 88;
export const DEFAULT_COMPACT_KEEP_RECENT_GROUPS = 2;

export const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;
export const SWARM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const SWARM_MEMBER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const SWARM_CHANNEL_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const SWARM_CLIENT_LABELS: Record<SwarmClientId, string> = {
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'gemini-cli': 'Gemini CLI',
  'deepseek-harness': 'DeepSeek Harness',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  opencode: 'OpenCode',
  cline: 'Cline',
};

export const SWARM_RUNTIME_LABELS: Record<SwarmRuntimeType, string> = {
  native: 'Native',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  'deepseek-harness': 'DSH',
};

export const DEFAULT_SWARM_TARGETS: Record<SwarmClientId, boolean> = Object.fromEntries(
  swarmClientIds.map(id => [id, false]),
) as Record<SwarmClientId, boolean>;

export const DEFAULT_ALLOWED_RUNTIMES: SwarmRuntimeType[] = [...swarmRuntimeTypes];

export function isValidSwarmMemberName(name: string): boolean {
  if (!SWARM_MEMBER_NAME.test(name)) return false;
  if (name === 'all' || name === 'coordinator' || name.startsWith('coordinator-')) return false;
  return true;
}

interface ParsedModelSortKey {
  raw: string;
  lower: string;
  hasVersion: boolean;
  version: number[];
  tier: number;
  penalty: number;
  date: number;
  latest: boolean;
}

const MODEL_DATE_RE = /(?:^|[-_.])(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?=$|[-_.])/g;
const MODEL_VERSION_RE = /(?:^|[-_/.]|(?<=[a-z]))(\d{1,3}(?:[.-]\d{1,3})*)(?=$|[-_/.]|o(?:$|[-_/.]))/i;

function parseModelSortKey(raw: string): ParsedModelSortKey {
  const lower = raw.toLowerCase();
  const normalized = lower.replace(/^(?:models\/|[a-z0-9._-]+\/)/, '');

  let date = 0;
  const withoutDate = normalized.replace(MODEL_DATE_RE, (_m, y: string, mo: string, d: string) => {
    const val = Number(`${y}${mo}${d}`);
    if (val > date) date = val;
    return '';
  });

  const versionMatch = MODEL_VERSION_RE.exec(withoutDate);
  const version = versionMatch
    ? versionMatch[1].split(/[.-]/).map(n => Number.parseInt(n, 10)).filter(Number.isFinite)
    : [];

  let tier = 2;
  if (/(?:^|[-_.])(astra|opus|ultra|max)(?:$|[-_.])/.test(withoutDate)) tier = 5;
  else if (/(?:^|[-_.])(sonnet|sol|pro|reasoner|r1)(?:$|[-_.])/.test(withoutDate)) tier = 4;
  else if (/(?:^|[-_.])(fable|mythos|codex|terra)(?:$|[-_.])/.test(withoutDate)) tier = 3;
  else if (/(?:^|[-_.])(haiku|flash|mini|lite|nano|fast)(?:$|[-_.])/.test(withoutDate)) tier = 1;
  else if (/(?:^|[-_.])(preview|exp|experimental|reserve|legacy)(?:$|[-_.])/.test(withoutDate)) tier = 0;

  let penalty = 0;
  if (/(?:^|[-_.])(fast|mini|lite|nano)(?:$|[-_.])/.test(withoutDate)) penalty += 1;
  if (/(?:^|[-_.])(preview|exp|experimental|reserve|legacy)(?:$|[-_.])/.test(withoutDate)) penalty += 2;

  return {
    raw,
    lower,
    hasVersion: version.length > 0,
    version,
    tier,
    penalty,
    date,
    latest: /(?:^|[-_.])latest(?:$|[-_.])/.test(withoutDate),
  };
}

/** Deduplicate (case-insensitively) and sort model slugs newest-first. */
export function sortModelsNewestFirst(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of models) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  const parsed = new Map(unique.map(m => [m, parseModelSortKey(m)]));
  return unique.sort((a, b) => {
    const ka = parsed.get(a)!;
    const kb = parsed.get(b)!;
    if (ka.hasVersion !== kb.hasVersion) return ka.hasVersion ? -1 : 1;
    const len = Math.max(ka.version.length, kb.version.length);
    for (let i = 0; i < len; i++) {
      const va = ka.version[i] ?? 0;
      const vb = kb.version[i] ?? 0;
      if (va !== vb) return vb - va;
    }
    if (ka.tier !== kb.tier) return kb.tier - ka.tier;
    if (ka.penalty !== kb.penalty) return ka.penalty - kb.penalty;
    if (ka.latest !== kb.latest) return ka.latest ? -1 : 1;
    if (ka.date !== kb.date) {
      if (ka.date === 0 || kb.date === 0) return ka.date === 0 ? -1 : 1;
      return kb.date - ka.date;
    }
    return ka.lower.localeCompare(kb.lower);
  });
}

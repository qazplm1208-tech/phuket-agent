import { swarmClientIds, swarmRuntimeTypes, type SwarmClientId, type SwarmRuntimeType } from './types.js';

export const APP_VERSION = '2.0.0';
export const SWARM_VERSION = '2.0.0';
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

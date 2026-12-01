import { harnessRuntimeTypes, type HarnessConfig } from './types.js';
export const APP_VERSION = '1.0.2';
export const SUBAGENT_VERSION = '1.8.1';
export const HARNESS_VERSION = '1.0.0-preview';
export const DEFAULT_SERVER_PORT = 15730;
export const GITHUB_REPO_OWNER = 'qazplm1208-tech';
export const GITHUB_REPO_NAME = 'phuket-agent';

export const DEFAULT_HARNESS_DISPATCH = {
  allowedRuntimes: [...harnessRuntimeTypes], defaultRuntime: 'astra-native', defaultWorkspaceMode: 'dedicated', defaultMode: 'edit', modelNotes: {},
} satisfies Pick<HarnessConfig, 'allowedRuntimes' | 'defaultRuntime' | 'defaultWorkspaceMode' | 'defaultMode' | 'modelNotes'>;
export const DEFAULT_HARNESS_POLICIES = { dispatchOnlyCoordinator: true, autoRecordWorklog: true, enableConflictBoard: true, defaultConflictResources: [] };
export const HARNESS_RESOURCE_ID = /^[a-z0-9][a-z0-9._:-]{1,63}$/;
export const HARNESS_RESERVED_AGENT_IDS = ['agent', 'worker', 'subagent', 'bot', 'helper', 'assistant', 'model', 'llm', 'ai', 'task', 'job', 'test', 'tmp', 'temp', 'foo', 'bar', 'demo', 'sample', 'default', 'all', 'coordinator', 'main', 'primary', 'secondary', 'general', 'misc', 'other', 'unknown', 'user', 'system', 'admin'] as const;
const reservedAgentIds = new Set<string>(HARNESS_RESERVED_AGENT_IDS);
export function isDescriptiveAgentId(id: string): boolean {
  return id.length >= 3 && id.length <= 48 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) && !reservedAgentIds.has(id.replace(/(?:-?\d)+$/, ''));
}
export const MIN_SUBAGENT_CONTEXT_TOKENS = 5712;
export const MAX_SUBAGENT_CONTEXT_TOKENS = 1_000_000;
export const DEFAULT_HARNESS_STEWARD = {
  enableCategorySteward: false, crossCategoryBoardConflict: false, stewardProfileId: '', stewardModel: '', stewardRuntime: '',
} as const;
export const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;

export interface AppSettings {
  theme: 'system' | 'light' | 'dark';
  language: 'zh-CN';
  seenTutorialVersion: string;
  autoCheckUpdates: boolean;
  autoSilentUpdate: boolean;
}

export interface DetectedSwitchGroup {
  readonly id: string;
  readonly providerId: string;
  readonly name: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly appType: string;
  readonly protocol: string;
  readonly baseUrl: string;
  readonly maskedKey: string;
  readonly hasKey: boolean;
  readonly model: string;
  readonly models: readonly string[];
  readonly isCurrent: boolean;
  readonly notes: string;
  readonly supported: boolean;
}

export interface LocalSwitchStatus {
  readonly dbPath: string | null;
  readonly installed: boolean;
  readonly groups: readonly DetectedSwitchGroup[];
  readonly error?: string;
}

export interface SystemApplyResult {
  applied: boolean;
  backupId: string | null;
  changedPaths: string[];
  warnings?: string[];
}

export interface ConfigDiffFile {
  path: string;
  before: string | null;
  after: string | null;
}

export const swarmClientIds = [
  'antigravity',
  'claude-code',
  'codex',
  'gemini-cli',
  'deepseek-harness',
  'cursor',
  'windsurf',
  'opencode',
  'cline',
] as const;
export type SwarmClientId = typeof swarmClientIds[number];

export const swarmRuntimeTypes = ['native', 'codex', 'claude-code', 'deepseek-harness'] as const;
export type SwarmRuntimeType = typeof swarmRuntimeTypes[number];

export const swarmProtocols = ['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini-native'] as const;
export type SwarmProtocol = typeof swarmProtocols[number];

export const swarmWorkspaceModes = ['inherit', 'share', 'branch'] as const;
export type SwarmWorkspaceMode = typeof swarmWorkspaceModes[number];

export type SwarmReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
export type SwarmMode = 'edit' | 'readonly';
export type SwarmKeySource = 'manual' | 'phuket-switch';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';

export interface SwarmProfile {
  id: string;
  name: string;
  enabled: boolean;
  keySource: SwarmKeySource;
  switchProviderId: string | null;
  groupName: string;
  maskedKey: string;
  hasKey: boolean;
  protocol: SwarmProtocol;
  baseUrl: string;
  model: string;
  models: string[];
  notes: string;
  reasoningEffort: SwarmReasoningEffort;
  maxContextTokens: number;
}

export interface SwarmProfileInput {
  id: string;
  name: string;
  enabled?: boolean;
  keySource?: SwarmKeySource;
  switchProviderId?: string | null;
  apiKey?: string;
  keepExistingKey?: boolean;
  protocol?: SwarmProtocol;
  baseUrl?: string;
  model?: string;
  models?: string[];
  notes?: string;
  reasoningEffort?: SwarmReasoningEffort;
  maxContextTokens?: number;
}

export interface SwarmConfig {
  profiles: SwarmProfile[];
  defaultProfileId: string;
  defaultRuntime: SwarmRuntimeType;
  defaultWorkspaceMode: SwarmWorkspaceMode;
  defaultMode: SwarmMode;
  allowedRuntimes: SwarmRuntimeType[];
  modelNotes: Record<string, string>;
  modelRuntimes: Record<string, SwarmRuntimeType>;
  openaiWebSocket: boolean;
  maxContextTokens: number;
  enableChunkCompaction: boolean;
  compactTriggerPct: number;
  compactKeepRecentGroups: number;
  writeRules: boolean;
  pythonPath?: string;
  customInstructions?: string;
  targets: Record<SwarmClientId, boolean>;
  updatedAt: string | null;
}

export interface SwarmPythonInfo {
  available: boolean;
  executable: string | null;
  version: string | null;
  meetsMinimum: boolean;
  error?: string;
}

export interface SwarmRuntimeInfo {
  id: SwarmRuntimeType;
  name: string;
  available: boolean;
  executable: string | null;
  supportsNativeSwarmTools: boolean;
  note: string;
}

export interface SwarmClientState {
  id: SwarmClientId;
  name: string;
  detected: boolean;
  installed: boolean;
  rulesInstalled: boolean;
  supportsRules: boolean;
  legacyHarnessInstalled: boolean;
  legacySubagentInstalled: boolean;
  installedVersion: string | null;
  installedProfileCount: number;
  mcpPath: string;
  rulesPath: string | null;
  snippet: string;
  rulesSnippet: string;
  notes: string[];
}

export interface SwarmStatus {
  version: string;
  config: SwarmConfig;
  python: SwarmPythonInfo;
  runtimes: SwarmRuntimeInfo[];
  clients: SwarmClientState[];
  hasLegacyInstalled: boolean;
  runtimeScriptPath: string;
  stateDir: string;
  rulesPreview: string;
  updatedAt: string;
}

export interface SaveSwarmRequest {
  profiles?: SwarmProfileInput[];
  defaultProfileId?: string;
  defaultRuntime?: SwarmRuntimeType;
  defaultWorkspaceMode?: SwarmWorkspaceMode;
  defaultMode?: SwarmMode;
  allowedRuntimes?: SwarmRuntimeType[];
  modelNotes?: Record<string, string>;
  modelRuntimes?: Record<string, SwarmRuntimeType>;
  openaiWebSocket?: boolean;
  maxContextTokens?: number;
  enableChunkCompaction?: boolean;
  compactTriggerPct?: number;
  compactKeepRecentGroups?: number;
  writeRules?: boolean;
  pythonPath?: string;
  customInstructions?: string;
}

export interface ApplySwarmRequest extends SaveSwarmRequest {
  targets: SwarmClientId[];
}

export interface RemoveSwarmRequest {
  targets: SwarmClientId[];
  removeRules?: boolean;
}

export interface CleanupLegacyRequest {
  targets?: SwarmClientId[];
  removeRules?: boolean;
}

export interface SwarmDiffPreview {
  files: ConfigDiffFile[];
  warnings: string[];
}

export interface ApplySwarmResult {
  status: SwarmStatus;
  system: SystemApplyResult;
}

export interface CleanupLegacyResult {
  status: SwarmStatus;
  system: SystemApplyResult;
  removedClients: SwarmClientId[];
  removedPlugins: string[];
}

export interface RefreshSwarmModelsRequest {
  profileId?: string;
}

export interface RefreshSwarmModelsResult {
  status: SwarmStatus;
  updatedCount: number;
  addedModels: string[];
  refreshedProfiles: string[];
  errors: Array<{ profileId: string; name: string }>;
}

export interface SwarmTestRequest {
  profileId?: string;
  pythonPath?: string;
  protocol?: SwarmProtocol;
  baseUrl?: string;
  model?: string;
  keySource?: SwarmKeySource;
  switchProviderId?: string | null;
  apiKey?: string;
  testUpstream?: boolean;
}

export interface SwarmTestResult {
  ok: boolean;
  latencyMs: number;
  handshakeLatencyMs?: number;
  pythonExecutable: string | null;
  pythonVersion: string | null;
  serverVersion: string | null;
  toolsCount: number;
  tools: string[];
  effectiveModel: string;
  effectiveProtocol: SwarmProtocol;
  upstreamOk?: boolean | null;
  upstreamError?: string;
  error?: string;
  testedAt: string;
}

export interface SwarmTokenUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRatePct: number;
}

export interface SwarmMeta {
  swarmId: string;
  title: string;
  workspace: string;
  createdAt: string | null;
  updatedAt: string | null;
  archived: boolean;
}

export interface SwarmPlanGoal {
  title: string;
  line: string;
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmPlan {
  goal: SwarmPlanGoal | null;
  tasks: Record<string, string>;
  threads: SwarmPlanThread[];
  updatedAt: string | null;
}

export interface SwarmMember {
  name: string;
  model: string;
  profile: string;
  runtime: SwarmRuntimeType;
  state: SwarmMemberState;
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string;
  channels: string[];
  parent: string;
  forkedFrom: string | null;
  parkedOn: string | null;
  parkedSince: string | null;
  lastReadSeq: number;
  lastPostSeq: number;
  lastPostAt: string | null;
  error: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  usage: SwarmTokenUsage;
}

export interface SwarmChannel {
  name: string;
  topic: string;
  creator: string;
  archived: boolean;
  subscribers: string[];
  messageCount: number;
  createdAt: string | null;
}

export interface SwarmScreenshot {
  path: string;
  caption: string;
  seq: number;
  sender: string;
  channel: string;
  ts: string | null;
  index: number;
  available: boolean;
  url: string | null;
}

export interface SwarmBoardMessage {
  seq: number;
  ts: string | null;
  sender: string;
  channel: string;
  text: string;
  mentions: string[];
  screenshots: SwarmScreenshot[];
  kind: string;
}

export interface SwarmBoardSummary {
  swarmId: string;
  title: string;
  workspace: string;
  archived: boolean;
  memberCount: number;
  workingCount: number;
  waitingCount: number;
  stoppedCount: number;
  killedCount: number;
  messageCount: number;
  channelCount: number;
  screenshotCount: number;
  latestSeq: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SwarmBoardsResponse {
  swarms: SwarmBoardSummary[];
  stateDir: string;
  updatedAt: string;
}

export interface SwarmBoardQuery {
  swarmId?: string;
  channel?: string;
}

export interface SwarmBoardSnapshot {
  swarmId: string;
  selectedChannel: string;
  meta: SwarmMeta;
  plan: SwarmPlan;
  members: SwarmMember[];
  channels: SwarmChannel[];
  messages: SwarmBoardMessage[];
  screenshots: SwarmScreenshot[];
  headSeq: number;
  updatedAt: string;
}

export interface PostSwarmBoardRequest {
  swarmId: string;
  text: string;
  channel?: string;
  sender?: string;
}

export interface PostSwarmBoardResponse {
  message: SwarmBoardMessage;
  headSeq: number;
}

export interface KillSwarmMemberRequest {
  swarmId: string;
  name: string;
}

export interface KillSwarmMemberResponse {
  ok: true;
  swarmId: string;
  name: string;
  state: 'killed';
  updatedAt: string;
}

export interface DeleteSwarmBoardQuery {
  swarmId: string;
}

export interface SwarmScreenshotQuery {
  swarmId: string;
  seq: number;
  index: number;
}

export type SwarmUsageSource = 'swarm' | 'legacy';

export interface SwarmUsageTotals extends SwarmTokenUsage {
  sessionCount: number;
  swarmCount: number;
  turns: number;
}

export interface SwarmUsageByModel extends SwarmTokenUsage {
  model: string;
  protocol: SwarmProtocol | null;
  sessionCount: number;
  turns: number;
}

export interface SwarmUsageByDay extends SwarmTokenUsage {
  date: string;
  source: SwarmUsageSource;
  sessionCount: number;
  turns: number;
}

export interface SwarmSessionUsage extends SwarmTokenUsage {
  source: SwarmUsageSource;
  swarmId: string | null;
  swarmTitle: string | null;
  memberName: string | null;
  runtime: SwarmRuntimeType | null;
  sessionId: string;
  cwd: string;
  model: string;
  profile: string | null;
  protocol: SwarmProtocol | null;
  turns: number;
  maxContextTokens: number;
  compactions: number;
  chunkCompactions: number;
  updatedAt: string | null;
}

export interface SwarmUsageResponse {
  totals: SwarmUsageTotals;
  bySource: Record<SwarmUsageSource, SwarmUsageTotals>;
  byModel: SwarmUsageByModel[];
  byDay: SwarmUsageByDay[];
  sessions: SwarmSessionUsage[];
  updatedAt: string;
}

export interface HealthStatus {
  ok: true;
  app: 'phuket-agent';
  apiVersion: 2;
  version: string;
}

export type Route<Input, Response, Status extends number = 200> = {
  input: Input;
  response: Response;
  status: Status;
};

export interface ApiContract {
  'GET /api/health': Route<void, HealthStatus>;
  'GET /api/settings': Route<void, AppSettings>;
  'PUT /api/settings': Route<Partial<AppSettings>, AppSettings>;
  'PATCH /api/settings': Route<Partial<AppSettings>, AppSettings>;
  'GET /api/switch/status': Route<void, LocalSwitchStatus>;
  'GET /api/swarm': Route<void, SwarmStatus>;
  'PUT /api/swarm': Route<SaveSwarmRequest, SwarmStatus>;
  'POST /api/swarm/preview-diff': Route<ApplySwarmRequest, SwarmDiffPreview>;
  'POST /api/swarm/apply': Route<ApplySwarmRequest, ApplySwarmResult>;
  'POST /api/swarm/remove': Route<RemoveSwarmRequest, ApplySwarmResult>;
  'POST /api/swarm/cleanup-legacy': Route<CleanupLegacyRequest, CleanupLegacyResult>;
  'POST /api/swarm/refresh-models': Route<RefreshSwarmModelsRequest, RefreshSwarmModelsResult>;
  'POST /api/swarm/test': Route<SwarmTestRequest, SwarmTestResult>;
  'GET /api/swarm/boards': Route<void, SwarmBoardsResponse>;
  'GET /api/swarm/board': Route<SwarmBoardQuery, SwarmBoardSnapshot>;
  'GET /api/swarm/board/screenshot': Route<SwarmScreenshotQuery, ArrayBuffer>;
  'POST /api/swarm/board/post': Route<PostSwarmBoardRequest, PostSwarmBoardResponse>;
  'POST /api/swarm/board/kill': Route<KillSwarmMemberRequest, KillSwarmMemberResponse>;
  'DELETE /api/swarm/board': Route<DeleteSwarmBoardQuery, void, 204>;
  'GET /api/swarm/usage': Route<void, SwarmUsageResponse>;
}

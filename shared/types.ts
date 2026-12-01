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
export interface ConfigDiffFile { path: string; before: string | null; after: string | null }
export const subagentHarnessIds = ['antigravity', 'claude-code', 'codex', 'gemini-cli', 'deepseek-harness', 'cursor', 'windsurf', 'opencode', 'cline'] as const;
export type SubagentHarnessId = typeof subagentHarnessIds[number];
export const subagentProtocols = ['openai-responses', 'openai-chat', 'anthropic-messages'] as const;
export type SubagentProtocol = typeof subagentProtocols[number];
export type SubagentReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type SubagentMode = 'edit' | 'readonly';
export type SubagentKeyStorage = 'user-env' | 'mcp-env';
export type SubagentKeySource = 'manual' | 'phuket-switch';
export interface SubagentConnection {
  keySource: SubagentKeySource; switchProviderId: string | null; groupName: string; maskedKey: string;
  protocol: SubagentProtocol; baseUrl: string; model: string; models: string[]; notes: string;
  reasoningEffort: SubagentReasoningEffort; maxContextTokens: number;
}
export interface SubagentConnectionInput extends Partial<Pick<SubagentConnection, 'keySource' | 'switchProviderId' | 'protocol' | 'baseUrl' | 'model' | 'models' | 'notes' | 'reasoningEffort' | 'maxContextTokens'>> { apiKey?: string; keepExistingKey?: boolean }
export interface SubagentProfile extends SubagentConnection { id: string; name: string; enabled: boolean }
export interface SubagentProfileInput extends SubagentConnectionInput { id: string; name: string; enabled?: boolean }
export interface SubagentConfig extends SubagentConnection {
  profiles: SubagentProfile[];
  enableChunkCompaction: boolean; compactTriggerPct: number; compactKeepRecentGroups: number;
  defaultMode: SubagentMode; maxContextTokens: number; allowModelOverride: boolean; keyStorage: SubagentKeyStorage;
  writeRules: boolean; pythonPath?: string; customInstructions?: string; targets: Record<SubagentHarnessId, boolean>; updatedAt: string | null;
}
export interface SubagentPythonInfo { available: boolean; executable: string | null; version: string | null; meetsMinimum: boolean; error?: string }
export interface SubagentHarnessState {
  id: SubagentHarnessId; name: string; detected: boolean; installed: boolean; rulesInstalled: boolean; supportsRules: boolean;
  installedModel: string | null; installedProtocol: SubagentProtocol | null; installedProfileCount?: number; mcpPath: string; rulesPath: string | null;
  snippet: string; rulesSnippet: string; notes: string[];
}
export interface SubagentStatus { config: SubagentConfig; python: SubagentPythonInfo; userEnvHasKey: boolean; runtimeScriptPath: string; harnesses: SubagentHarnessState[]; updatedAt: string }
export interface SubagentTokenUsage {
  inputTokens: number; cachedTokens: number; outputTokens: number; reasoningTokens: number; totalTokens: number; cacheHitRatePct: number;
}
export type SubagentUsageSource = 'subagent' | 'harness';
export interface SubagentSessionUsage extends SubagentTokenUsage {
  source?: SubagentUsageSource; teamId?: string | null; agentId?: string | null; harnessType?: HarnessRuntimeType | null;
  profile?: string | null;
  sessionId: string; cwd: string; mode: SubagentMode | null; reasoningEffort: SubagentReasoningEffort | null; model: string; protocol: SubagentProtocol | null;
  turns: number; lastInputTokens: number; maxContextTokens: number; compactions: number; chunkCompactions: number; filesChangedCount: number; updatedAt: string | null;
}
export interface SubagentWorkerUsage {
  source?: SubagentUsageSource; teamId?: string | null; agentId?: string | null; harnessType?: HarnessRuntimeType | null;
  profile?: string | null;
  workerId: string; workerName: string; sessionId: string; status: 'running' | 'completed' | 'failed' | 'unknown'; model: string; protocol: SubagentProtocol | null;
  stepsUsed: number; elapsedSeconds: number | null; startedAt: string | null; finishedAt: string | null; usage: SubagentTokenUsage | null;
}
export interface SubagentUsageTotals extends SubagentTokenUsage { sessionCount: number; turns: number }
export interface SubagentUsageByModel extends SubagentUsageTotals { model: string; protocol: SubagentProtocol | null }
/** Session counters are cumulative. Workers are metadata only, never added to totals. */
export interface SubagentUsageResponse {
  bySource?: Record<SubagentUsageSource, SubagentUsageTotals>;
  totals: SubagentUsageTotals; byModel: SubagentUsageByModel[]; sessions: SubagentSessionUsage[]; workers: SubagentWorkerUsage[]; updatedAt: string;
}
export interface SaveSubagentRequest extends SubagentConnectionInput, Partial<Pick<SubagentConfig, 'enableChunkCompaction' | 'compactTriggerPct' | 'compactKeepRecentGroups' | 'defaultMode' | 'allowModelOverride' | 'keyStorage' | 'writeRules' | 'pythonPath' | 'customInstructions'>> { profiles?: SubagentProfileInput[] }
export interface ApplySubagentRequest extends SaveSubagentRequest { targets: SubagentHarnessId[] }
export interface ApplySubagentResult { status: SubagentStatus; system: SystemApplyResult }
export interface RemoveSubagentRequest { targets: SubagentHarnessId[]; removeRules?: boolean }
export interface SubagentDiffPreview { files: ConfigDiffFile[]; warnings: string[] }
export interface SubagentTestRequest { profileId?: string; pythonPath?: string; model?: string; protocol?: SubagentProtocol; baseUrl?: string; keySource?: SubagentKeySource; switchProviderId?: string | null; apiKey?: string; testUpstream?: boolean }
export interface SubagentTestResult {
  ok: boolean; latencyMs: number; handshakeLatencyMs?: number; pythonExecutable: string | null; pythonVersion: string | null; serverVersion: string | null;
  toolsCount: number; tools: string[]; effectiveModel: string; effectiveProtocol: SubagentProtocol;
  upstreamOk?: boolean | null; upstreamError?: string; error?: string; testedAt: string;
}

export const harnessRuntimeTypes = ['astra-native', 'claude-code', 'codex', 'gemini-cli', 'deepseek-harness', 'opencode'] as const;
export type HarnessRuntimeType = typeof harnessRuntimeTypes[number];
export const harnessWorkspaceModes = ['dedicated', 'worktree', 'shared'] as const;
export type HarnessWorkspaceMode = typeof harnessWorkspaceModes[number];
export const harnessPeerMessageKinds = ['contract_query', 'contract_answer', 'handoff', 'blocker'] as const;
export type HarnessPeerMessageKind = typeof harnessPeerMessageKinds[number];

export interface HarnessAgentConfig {
  id: string;
  roleName: string;
  responsibility: string;
  enabled: boolean;
  profileId: string;
  model?: string;
  reasoningEffort: SubagentReasoningEffort;
  maxContextTokens: number;
  workspace: string;
  workspaceMode: HarnessWorkspaceMode;
  ownedPaths: string[];
  harnessType: HarnessRuntimeType;
  mode: SubagentMode;
  allowOutsideWorkspace: boolean;
  allowShell: boolean;
  maxSteps: number;
  extraArgs: string[];
  allowPeerMessaging: boolean;
  customPrompt?: string;
}
export interface HarnessConflictResource {
  resource: string;
  description: string;
  matchKeywords: string[];
}
export interface HarnessConfig {
  preview: true;
  enabled: boolean;
  allowedRuntimes: HarnessRuntimeType[];
  defaultRuntime: HarnessRuntimeType;
  defaultWorkspaceMode: HarnessWorkspaceMode;
  defaultMode: SubagentMode;
  modelNotes: Record<string, string>;
  modelRuntimes: Record<string, HarnessRuntimeType>;
  dispatchOnlyCoordinator: boolean;
  autoRecordWorklog: boolean;
  enableConflictBoard: boolean;
  enableCategorySteward: boolean;
  crossCategoryBoardConflict: boolean;
  stewardProfileId?: string;
  stewardModel?: string;
  stewardRuntime?: HarnessRuntimeType | '';
  defaultConflictResources: HarnessConflictResource[];
  strictAntiChatter: boolean;
  maxPeerMessagesPerTurn: number;
  maxMessagesPerPair: number;
  allowAutoWakePeer: boolean;
  defaultWorkspace: string;
  teamInstructions?: string;
  writeRules: boolean;
  agents: HarnessAgentConfig[];
  targets: Record<SubagentHarnessId, boolean>;
  updatedAt: string | null;
}
export interface HarnessRuntimeInfo {
  id: HarnessRuntimeType;
  name: string;
  available: boolean;
  executable: string | null;
  supportsNativePeerTools: boolean;
  note: string;
}
export interface HarnessClientState {
  id: SubagentHarnessId;
  name: string;
  detected: boolean;
  installed: boolean;
  rulesInstalled: boolean;
  supportsRules: boolean;
  installedAgentCount: number;
  installedRuntimeCount?: number;
  mcpPath: string;
  rulesPath: string | null;
  snippet: string;
  rulesSnippet: string;
  notes: string[];
}
export interface HarnessProfileSummary {
  id: string;
  name: string;
  groupName: string;
  protocol: SubagentProtocol;
  model: string;
  models: string[];
  isDefault: boolean;
  notes?: string;
}
export interface HarnessStatus {
  preview: true;
  version: string;
  config: HarnessConfig;
  python: SubagentPythonInfo;
  runtimes: HarnessRuntimeInfo[];
  availableProfiles: HarnessProfileSummary[];
  clients: HarnessClientState[];
  runtimeScriptPath: string;
  strictPromptPreview: string;
  updatedAt: string;
}
export interface SaveHarnessRequest {
  enabled?: boolean;
  allowedRuntimes?: HarnessRuntimeType[];
  defaultRuntime?: HarnessRuntimeType;
  defaultWorkspaceMode?: HarnessWorkspaceMode;
  defaultMode?: SubagentMode;
  modelNotes?: Record<string, string>;
  modelRuntimes?: Record<string, HarnessRuntimeType>;
  dispatchOnlyCoordinator?: boolean;
  autoRecordWorklog?: boolean;
  enableConflictBoard?: boolean;
  enableCategorySteward?: boolean;
  crossCategoryBoardConflict?: boolean;
  stewardProfileId?: string;
  stewardModel?: string;
  stewardRuntime?: HarnessRuntimeType | '';
  defaultConflictResources?: HarnessConflictResource[];
  strictAntiChatter?: boolean;
  maxPeerMessagesPerTurn?: number;
  maxMessagesPerPair?: number;
  allowAutoWakePeer?: boolean;
  defaultWorkspace?: string;
  teamInstructions?: string;
  writeRules?: boolean;
  agents?: HarnessAgentConfig[];
}
export interface ApplyHarnessRequest extends SaveHarnessRequest { targets: SubagentHarnessId[] }
export interface RemoveHarnessRequest { targets: SubagentHarnessId[]; removeRules?: boolean }
export interface HarnessDiffPreview { preview: true; files: ConfigDiffFile[]; warnings: string[] }
export interface ApplyHarnessResult { status: HarnessStatus; system: SystemApplyResult }
export interface HarnessTestRequest { agentId?: string; pythonPath?: string }
export interface HarnessTestAgentCheck {
  agentId: string;
  roleName: string;
  harnessType: HarnessRuntimeType;
  runtimeAvailable: boolean;
  workspace: string;
  workspaceExists: boolean;
  profileFound: boolean;
  ok: boolean;
  issue?: string;
}
export interface HarnessTestResult {
  ok: boolean;
  preview: true;
  latencyMs: number;
  handshakeLatencyMs?: number;
  pythonExecutable: string | null;
  pythonVersion: string | null;
  serverVersion: string | null;
  toolsCount: number;
  tools: string[];
  agents: HarnessTestAgentCheck[];
  error?: string;
  testedAt: string;
}
export interface HarnessBusQuery { teamId?: string; category?: string }
export const harnessStewardFeedKinds = ['dispatch_brief', 'delivery_report', 'blocker_escalation', 'steward_digest'] as const;
export type HarnessStewardFeedKind = typeof harnessStewardFeedKinds[number];
export interface HarnessCategorySummary {
  category: string;
  stewardAgentId: string | null;
  activeNoticeCount: number;
  feedCount: number;
  blockerCount: number;
  updatedAt: string | null;
}
export interface HarnessStewardFeedEntry {
  id: string;
  category: string;
  kind: HarnessStewardFeedKind;
  agentId: string;
  roleName: string;
  summary: string;
  createdAt: string;
}
export interface HarnessBusPeer {
  agentId: string;
  roleName: string;
  responsibility: string;
  harnessType: HarnessRuntimeType;
  workspace: string;
  ownedPaths: string[];
  mode: SubagentMode;
  status: 'idle' | 'running' | 'completed' | 'failed';
  updatedAt: string | null;
}
export interface HarnessBusMessage {
  id: string;
  fromAgent: string;
  fromRole: string;
  toAgent: string;
  kind: HarnessPeerMessageKind;
  subject: string;
  body: string;
  replyTo?: string | null;
  expectReply: boolean;
  createdAt: string;
}
export interface HarnessBoardNotice {
  noticeId: string; resource: string; holderAgent: string; holderRole: string;
  commandSummary: string; executed: boolean; postedAt: string;
}
export interface HarnessBoardWaiter { agentId: string; roleName: string; commandSummary: string; enqueuedAt: string }
export interface HarnessBoardPendingTurn { agentId: string; roleName: string; notifiedAt: string }
export interface HarnessBoardEvent { id: string; type: string; resource: string; agentId: string; detail: string; createdAt: string }
export interface HarnessBoardSnapshot {
  watchCategories?: string[];
  potentialConflicts: HarnessConflictResource[];
  activeNotices: HarnessBoardNotice[];
  queues: Record<string, HarnessBoardWaiter[]>;
  pendingTurns: Record<string, HarnessBoardPendingTurn>;
  recentEvents: HarnessBoardEvent[];
}
export interface HarnessWorklogAgentSummary { agentId: string; roleName: string; roundsCount: number; latestAt: string | null }
export interface HarnessWorklogQuery { teamId?: string; agentId: string; limit?: number }
export interface HarnessWorklogEntry {
  id: string; roundNumber: number; agentId: string; roleName: string; harnessType: HarnessRuntimeType;
  workspace: string; model: string; taskSummary: string; howImplemented: string;
  filesChanged: string[]; commandsRun: { command: string; exitCode: number | null }[];
  status: string; createdAt: string;
}
export interface HarnessWorklogResponse {
  preview: true; teamId: string; agentId: string; totalRounds: number; entries: HarnessWorklogEntry[]; updatedAt: string;
}
export interface HarnessConversationSummary {
  teamId: string;
  title: string;
  workspace: string;
  peerCount: number;
  messageCount: number;
  activeNoticeCount: number;
  worklogAgentCount: number;
  createdAt: string | null;
  updatedAt: string | null;
}
export interface HarnessBusSnapshot {
  preview: true;
  teamId: string;
  teams: string[];
  conversationTitle: string;
  conversations: HarnessConversationSummary[];
  category: string;
  categories: HarnessCategorySummary[];
  stewardFeed: HarnessStewardFeedEntry[];
  peers: HarnessBusPeer[];
  messages: HarnessBusMessage[];
  board: HarnessBoardSnapshot;
  worklogAgents: HarnessWorklogAgentSummary[];
  updatedAt: string;
}

export interface HealthStatus { ok: true; app: 'phuket-agent'; apiVersion: 1; version: string }
export type Route<Input, Response, Status extends number = 200> = { input: Input; response: Response; status: Status };
export interface ApiContract {
  'GET /api/health': Route<void, HealthStatus>;
  'GET /api/settings': Route<void, AppSettings>;
  'PUT /api/settings': Route<Partial<AppSettings>, AppSettings>;
  'PATCH /api/settings': Route<Partial<AppSettings>, AppSettings>;
  'GET /api/switch/status': Route<void, LocalSwitchStatus>;
  'GET /api/subagent': Route<void, SubagentStatus>;
  'PUT /api/subagent': Route<SaveSubagentRequest, SubagentStatus>;
  'GET /api/subagent/usage': Route<void, SubagentUsageResponse>;
  'POST /api/subagent/preview-diff': Route<ApplySubagentRequest, SubagentDiffPreview>;
  'POST /api/subagent/apply': Route<ApplySubagentRequest, ApplySubagentResult>;
  'POST /api/subagent/remove': Route<RemoveSubagentRequest, ApplySubagentResult>;
  'POST /api/subagent/test': Route<SubagentTestRequest, SubagentTestResult>;
  'GET /api/harness': Route<void, HarnessStatus>;
  'PUT /api/harness': Route<SaveHarnessRequest, HarnessStatus>;
  'POST /api/harness/preview-diff': Route<ApplyHarnessRequest, HarnessDiffPreview>;
  'POST /api/harness/apply': Route<ApplyHarnessRequest, ApplyHarnessResult>;
  'POST /api/harness/remove': Route<RemoveHarnessRequest, ApplyHarnessResult>;
  'POST /api/harness/test': Route<HarnessTestRequest, HarnessTestResult>;
  'GET /api/harness/bus': Route<HarnessBusQuery, HarnessBusSnapshot>;
  'GET /api/harness/worklogs': Route<HarnessWorklogQuery, HarnessWorklogResponse>;
  'DELETE /api/harness/bus': Route<HarnessBusQuery, void, 204>;
}

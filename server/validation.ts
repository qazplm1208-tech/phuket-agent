import { DEFAULT_HARNESS_STEWARD, HARNESS_RESOURCE_ID, isDescriptiveAgentId, MAX_SUBAGENT_CONTEXT_TOKENS, MIN_SUBAGENT_CONTEXT_TOKENS, MODEL_SLUG } from '../shared/constants.js';
import { harnessRuntimeTypes, harnessWorkspaceModes, subagentHarnessIds, subagentProtocols, type AppSettings, type ApplyHarnessRequest, type ApplySubagentRequest, type HarnessAgentConfig, type HarnessBusQuery, type HarnessConfig, type HarnessConflictResource, type HarnessTestRequest, type HarnessWorklogQuery, type RemoveHarnessRequest, type RemoveSubagentRequest, type SaveHarnessRequest, type SaveSubagentRequest, type SubagentConnectionInput, type SubagentProfileInput, type SubagentTestRequest } from '../shared/types.js';
import { httpBase, isRecord } from './common.js';
import { boolean, choice, fields, integer, invalid, list, schema, string, unique, type Read } from './input.js';
import { scrub } from './subagentRedaction.js';

const singleLine = (s: string) => !/[\x00-\x1f\x7f-\x9f\u2028\u2029]|PHUKET_SWITCH_/i.test(s);
const text = (max: number, min = 0) => string(max, min, singleLine);
const instructions = string(8192, 0, s => !/PHUKET_SWITCH_|\x00/i.test(s));
const model = string(256, 1, s => MODEL_SLUG.test(s) && singleLine(s));
const profileId = string(64, 1, s => /^[a-z0-9][a-z0-9._-]*$/i.test(s) && singleLine(s));
const effort = choice(['none', 'low', 'medium', 'high', 'xhigh', 'max']), mode = choice(['edit', 'readonly']);
const context = integer(MIN_SUBAGENT_CONTEXT_TOKENS, MAX_SUBAGENT_CONTEXT_TOKENS);
const runtime = choice(harnessRuntimeTypes), workspaceMode = choice(harnessWorkspaceModes);
const targets = (v: unknown) => unique(list(choice(subagentHarnessIds), subagentHarnessIds.length, 1)(v), x => x);
const nullable = <T>(read: Read<T>): Read<T | null> => v => v === null ? v : read(v);
const blankOr = <T>(read: Read<T>): Read<T | ''> => v => v === '' ? v : read(v);
const settingsFields = { theme: choice(['system','light','dark']), language: choice(['zh-CN']), seenTutorialVersion: text(80), autoCheckUpdates: boolean, autoSilentUpdate: boolean };
export const settings = schema(v => fields<Partial<AppSettings>>(v, settingsFields));
const keyFields = { keySource: choice(['manual','phuket-switch']), switchProviderId: nullable(text(256,1)), apiKey: string(16384,1,s => /^[\x21-\x7e]+$/.test(s)) };
const endpoint = { ...keyFields, protocol: choice(subagentProtocols), baseUrl: string(4096,1,httpBase), model };
const selection = { ...endpoint, keepExistingKey: boolean, models: list(model,100), reasoningEffort: effort, maxContextTokens: context, notes: text(200) };
function oneSource<T extends SubagentConnectionInput>(r: T) {
  if ((r.switchProviderId && r.keySource === 'manual') || ((r.switchProviderId || r.keySource === 'phuket-switch') && r.apiKey !== undefined)) invalid('Choose one credential source.');
  return r;
}
const profile = (v: unknown) => {
  const p = oneSource(fields<SubagentProfileInput>(v, { ...selection, id: profileId, name: text(80,1), enabled: boolean }, ['id','name']));
  if (p.id.toLowerCase() === 'default') invalid('The default profile ID is reserved.');
  return p;
};
const subagentFields = { ...selection, profiles: (v: unknown) => unique(list(profile,20)(v), p => p.id.toLowerCase()),
  defaultMode: mode, keyStorage: choice(['mcp-env','user-env']), writeRules: boolean, pythonPath: text(4096), customInstructions: instructions,
  allowModelOverride: boolean, enableChunkCompaction: boolean, compactTriggerPct: integer(40,95), compactKeepRecentGroups: integer(0,20) };
export const saveSubagent = schema(v => oneSource(fields<SaveSubagentRequest>(v, { ...subagentFields, baseUrl: blankOr(endpoint.baseUrl), model: blankOr(model) })));
export const applySubagent = schema(v => oneSource(fields<ApplySubagentRequest>(v, { ...subagentFields, targets }, ['targets'])));
export const removeSubagent = schema(v => fields<RemoveSubagentRequest>(v,{ targets, removeRules: boolean },['targets']));
export const testSubagent = schema(v => {
  const r = oneSource(fields<SubagentTestRequest>(v,{ ...endpoint, profileId, pythonPath: text(4096), testUpstream: boolean }));
  if (r.profileId && Object.keys(endpoint).some(k => Object.hasOwn(r,k))) invalid('Use a saved profile or an inline connection, not both.');
  return r;
});

const safeFilename = (s: string) => !s.endsWith('.') && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s);
const agentId = string(48,3,s => isDescriptiveAgentId(s) && safeFilename(s));
const agentFields = { id: agentId, roleName: text(60,2), responsibility: text(300,4), enabled: boolean, profileId, model, reasoningEffort: effort, maxContextTokens: context,
  workspace: text(4096), workspaceMode, ownedPaths: list(string(4096,1,s => singleLine(s) && !/^[\\/]|:/.test(s) && !s.split(/[\\/]/).includes('..')),30),
  harnessType: runtime, mode, allowOutsideWorkspace: boolean, allowShell: boolean, maxSteps: integer(0,200), extraArgs: list(text(4096),20), allowPeerMessaging: boolean, customPrompt: text(8192) };
const agent = (v: unknown) => fields<HarnessAgentConfig>(v, agentFields, Object.keys(agentFields).filter(k => k !== 'model' && k !== 'customPrompt'));
const resourceFields = { resource: string(64,2,s => HARNESS_RESOURCE_ID.test(s)), description: text(200,1), matchKeywords: list(text(80,2),12) };
const resource = (v: unknown) => fields<HarnessConflictResource>(v, resourceFields, Object.keys(resourceFields));
function modelMap<T>(parse: Read<T>): Read<Record<string,T>> {
  return v => {
    if (!isRecord(v) || Object.keys(v).length > 60) return invalid();
    unique(Object.keys(v), k => k.toLowerCase());
    return Object.fromEntries(Object.entries(v).map(([k,value]) => {
      if (['constructor','prototype','__proto__'].includes(k.toLowerCase())) invalid();
      return [model(k), parse(value)];
    }));
  };
}
export const harnessPublicText = (v: unknown) => typeof v === 'string' ? v
  .replace(/\b(?:gh[pousr]_\w{12,}|github_pat_\w{12,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{8,})/gi, '[REDACTED]')
  .replace(/(\b(?:\w{1,32}[_-])?(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret)["']?\s*[:=]\s*|--(?:api-key|token|password|secret)\s+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/gi, '$1[REDACTED]') : '';
export function scrubModelSettings(c: Pick<HarnessConfig,'modelNotes'|'modelRuntimes'>, keys: string[]) {
  const clean = (v: string) => harnessPublicText(scrub(v,keys));
  return { modelNotes: Object.fromEntries(Object.entries(c.modelNotes).filter(([id])=>clean(id)===id).map(([id,v])=>[id,clean(v).slice(0,200)])),
    modelRuntimes: Object.fromEntries(Object.entries(c.modelRuntimes).filter(([id])=>clean(id)===id)) };
}
const harnessFields = { enabled: boolean, allowedRuntimes: (v: unknown) => [...new Set(list(runtime,20,1)(v))], defaultRuntime: runtime, defaultWorkspaceMode: workspaceMode,
  defaultMode: mode, modelNotes: modelMap(text(200)), modelRuntimes: modelMap(runtime), dispatchOnlyCoordinator: boolean, autoRecordWorklog: boolean,
  enableConflictBoard: boolean, enableCategorySteward: boolean, crossCategoryBoardConflict: boolean, stewardProfileId: blankOr(profileId), stewardModel: blankOr(model), stewardRuntime: blankOr(runtime),
  defaultConflictResources: (v: unknown) => unique(list(resource,24)(v),r=>r.resource), strictAntiChatter: boolean, maxPeerMessagesPerTurn: integer(1,12), maxMessagesPerPair: integer(1,10),
  allowAutoWakePeer: boolean, defaultWorkspace: text(4096), teamInstructions: string(8192, 0, s => singleLine(s.replace(/[\r\n\t]/g, ''))), writeRules: boolean, agents: (v: unknown) => unique(list(agent,16)(v),a=>a.id) };
export function harnessRuntimeIssue(c: SaveHarnessRequest) {
  if (!c.allowedRuntimes) return;
  for (const [name, ids] of [['defaultRuntime',[c.defaultRuntime]],['stewardRuntime',[c.stewardRuntime]],['modelRuntimes',Object.values(c.modelRuntimes ?? {})]] as const) {
    if (ids.some(id=> id && !c.allowedRuntimes!.includes(id))) return { message: `${name} must reference allowedRuntimes.` };
  }
}
function checkRuntimes<T extends SaveHarnessRequest>(c: T) { const issue = harnessRuntimeIssue(c); return issue ? invalid(issue.message) : c; }
export const saveHarness = schema(v => checkRuntimes(fields<SaveHarnessRequest>(v,harnessFields)));
export const applyHarness = schema(v => checkRuntimes(fields<ApplyHarnessRequest>(v,{ ...harnessFields, targets }, ['targets'])));
export const testHarness = schema(v => fields<HarnessTestRequest>(v,{ agentId, pythonPath: text(4096) }));
export const removeHarness = schema(v => fields<RemoveHarnessRequest>(v,{ targets, removeRules: boolean },['targets']));
export const storedHarnessConfig = schema(v => {
  const rules = { ...harnessFields, preview: (v: unknown) => v === true ? v : invalid(),
    targets: (v: unknown) => fields(v,Object.fromEntries(subagentHarnessIds.map(id=>[id,boolean])),subagentHarnessIds),
    updatedAt: nullable(string(40,1,s=>Number.isFinite(Date.parse(s)))) };
  return checkRuntimes(fields<HarnessConfig>(isRecord(v) ? { ...DEFAULT_HARNESS_STEWARD, ...v } : v, rules, Object.keys(rules).filter(k=>k !== 'teamInstructions')));
});
const teamId = string(64,1,s=>/^[a-z0-9][a-z0-9._-]*$/i.test(s) && safeFilename(s));
export const harnessCategorySlug = schema(string(48,2,s=>/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(s) && safeFilename(s)));
export const harnessWorklogAgentId = schema(agentId);
export const harnessBusQuery = schema(v => fields<HarnessBusQuery>(v,{ teamId, category: blankOr(harnessCategorySlug.parse) }));
export const harnessWorklogQuery = schema(v => ({ limit: 10, ...fields<HarnessWorklogQuery>(v,{ teamId, agentId, limit: v=>integer(1,50)(typeof v === 'string' && /^\d{1,2}$/.test(v) ? Number(v) : v) }, ['agentId']) }));

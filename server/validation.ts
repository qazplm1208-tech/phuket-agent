import {
  isValidSwarmMemberName,
  MAX_SWARM_CONTEXT_TOKENS,
  MIN_SWARM_CONTEXT_TOKENS,
  MODEL_SLUG,
  SWARM_CHANNEL_NAME,
  SWARM_ID_PATTERN,
} from '../shared/constants.js';
import {
  swarmClientIds,
  swarmProtocols,
  swarmRuntimeTypes,
  swarmWorkspaceModes,
  type AppSettings,
  type ApplySwarmRequest,
  type CleanupLegacyRequest,
  type DeleteSwarmBoardQuery,
  type KillSwarmMemberRequest,
  type PostSwarmBoardRequest,
  type RefreshSwarmModelsRequest,
  type RemoveSwarmRequest,
  type SaveSwarmRequest,
  type SwarmBoardQuery,
  type SwarmConfig,
  type SwarmProfileInput,
  type SwarmScreenshotQuery,
  type SwarmTestRequest,
} from '../shared/types.js';
import { httpBase, isRecord } from './common.js';
import { boolean, choice, fields, integer, invalid, list, schema, string, unique, type Read } from './input.js';
import { scrub, swarmPublicText } from './swarmRedaction.js';

const singleLine = (s: string) => !/[\x00-\x1f\x7f-\x9f\u2028\u2029]|PHUKET_SWITCH_|PHUKET_SWARM_/i.test(s);
const text = (max: number, min = 0) => string(max, min, singleLine);
const multiline = (max: number, min = 0) => string(max, min, s => !/PHUKET_SWITCH_|PHUKET_SWARM_|\x00/i.test(s));
const model = string(256, 1, s => MODEL_SLUG.test(s) && singleLine(s));
const profileId = string(64, 1, s => /^[a-z0-9][a-z0-9._-]*$/i.test(s) && singleLine(s));
const effort = choice(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const mode = choice(['edit', 'readonly']);
const context = integer(MIN_SWARM_CONTEXT_TOKENS, MAX_SWARM_CONTEXT_TOKENS);
const runtime = choice(swarmRuntimeTypes);
const workspaceMode = choice(swarmWorkspaceModes);
const targets = (v: unknown) => unique(list(choice(swarmClientIds), swarmClientIds.length, 1)(v), x => x);
const nullable = <T>(read: Read<T>): Read<T | null> => v => (v === null ? v : read(v));
const blankOr = <T>(read: Read<T>): Read<T | ''> => v => (v === '' ? v : read(v));

const settingsFields = {
  theme: choice(['system', 'light', 'dark']),
  language: choice(['zh-CN']),
  seenTutorialVersion: text(80),
  autoCheckUpdates: boolean,
  autoSilentUpdate: boolean,
};
export const settings = schema(v => fields<Partial<AppSettings>>(v, settingsFields));

const keyFields = {
  keySource: choice(['manual', 'phuket-switch']),
  switchProviderId: nullable(text(256, 1)),
  apiKey: string(16384, 1, s => /^[\x21-\x7e]+$/.test(s)),
};
const endpoint = {
  ...keyFields,
  protocol: choice(swarmProtocols),
  baseUrl: string(4096, 1, httpBase),
  model,
};
const selection = {
  ...endpoint,
  keepExistingKey: boolean,
  models: list(model, 100),
  reasoningEffort: effort,
  maxContextTokens: context,
  notes: text(200),
};

function oneSource<T extends Pick<SwarmProfileInput, 'keySource' | 'switchProviderId' | 'apiKey'>>(r: T) {
  if ((r.switchProviderId && r.keySource === 'manual') || ((r.switchProviderId || r.keySource === 'phuket-switch') && r.apiKey !== undefined)) {
    invalid('Choose one credential source.');
  }
  return r;
}

const profileInput = (v: unknown) =>
  oneSource(
    fields<SwarmProfileInput>(
      v,
      {
        ...selection,
        baseUrl: blankOr(endpoint.baseUrl),
        model: blankOr(model),
        id: profileId,
        name: text(80, 1),
        enabled: boolean,
      },
      ['id', 'name'],
    ),
  );

function modelMap<T>(parse: Read<T>): Read<Record<string, T>> {
  return v => {
    if (!isRecord(v) || Object.keys(v).length > 80) return invalid();
    unique(Object.keys(v), k => k.toLowerCase());
    return Object.fromEntries(
      Object.entries(v).map(([k, value]) => {
        if (['constructor', 'prototype', '__proto__'].includes(k.toLowerCase())) invalid();
        return [model(k), parse(value)];
      }),
    );
  };
}

export function scrubModelSettings(c: Pick<SwarmConfig, 'modelNotes' | 'modelRuntimes'>, keys: string[]) {
  const clean = (v: string) => swarmPublicText(scrub(v, keys));
  return {
    modelNotes: Object.fromEntries(
      Object.entries(c.modelNotes)
        .filter(([id]) => clean(id) === id)
        .map(([id, v]) => [id, clean(v).slice(0, 200)]),
    ),
    modelRuntimes: Object.fromEntries(Object.entries(c.modelRuntimes).filter(([id]) => clean(id) === id)),
  };
}

const swarmFields = {
  profiles: (v: unknown) => unique(list(profileInput, 32)(v), p => p.id.toLowerCase()),
  defaultProfileId: blankOr(profileId),
  defaultRuntime: runtime,
  defaultWorkspaceMode: workspaceMode,
  defaultMode: mode,
  allowedRuntimes: (v: unknown) => [...new Set(list(runtime, swarmRuntimeTypes.length, 1)(v))],
  modelNotes: modelMap(text(200)),
  modelRuntimes: modelMap(runtime),
  openaiWebSocket: boolean,
  maxContextTokens: context,
  enableChunkCompaction: boolean,
  compactTriggerPct: integer(40, 95),
  compactKeepRecentGroups: integer(0, 20),
  writeRules: boolean,
  pythonPath: text(4096),
  customInstructions: multiline(8192, 0),
};

export function swarmRuntimeIssue(c: Pick<SaveSwarmRequest, 'allowedRuntimes' | 'defaultRuntime' | 'modelRuntimes'>) {
  if (!c.allowedRuntimes) return;
  if (c.defaultRuntime && !c.allowedRuntimes.includes(c.defaultRuntime)) {
    return { message: 'defaultRuntime must reference allowedRuntimes.' };
  }
  if (Object.values(c.modelRuntimes ?? {}).some(rt => !c.allowedRuntimes!.includes(rt))) {
    return { message: 'modelRuntimes must reference allowedRuntimes.' };
  }
}

function checkRuntimes<T extends SaveSwarmRequest>(c: T) {
  const issue = swarmRuntimeIssue(c);
  return issue ? invalid(issue.message) : c;
}

export const saveSwarm = schema(v => checkRuntimes(fields<SaveSwarmRequest>(v, swarmFields)));
export const applySwarm = schema(v => checkRuntimes(fields<ApplySwarmRequest>(v, { ...swarmFields, targets }, ['targets'])));
export const removeSwarm = schema(v => fields<RemoveSwarmRequest>(v, { targets, removeRules: boolean }, ['targets']));
export const cleanupLegacy = schema(v => fields<CleanupLegacyRequest>(v ?? {}, { targets, removeRules: boolean }));
export const refreshSwarmModels = schema(v => fields<RefreshSwarmModelsRequest>(v ?? {}, { profileId }));
export const testSwarm = schema(v => {
  const r = oneSource(fields<SwarmTestRequest>(v ?? {}, { ...endpoint, profileId, pythonPath: text(4096), testUpstream: boolean }));
  if (r.profileId && Object.keys(endpoint).some(k => Object.hasOwn(r, k))) {
    invalid('Use a saved profile or an inline connection, not both.');
  }
  return r;
});

const safeFilename = (s: string) => !s.endsWith('.') && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s);
export const swarmIdSchema = string(64, 1, s => SWARM_ID_PATTERN.test(s) && safeFilename(s));
export const swarmMemberNameSchema = string(24, 1, s => isValidSwarmMemberName(s) && safeFilename(s));
export const swarmChannelSchema = string(32, 1, s => s === '*' || (SWARM_CHANNEL_NAME.test(s) && safeFilename(s)));
const senderSchema = string(32, 1, s => /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(s) && safeFilename(s));

export const swarmBoardQuery = schema(v => fields<SwarmBoardQuery>(v ?? {}, { swarmId: swarmIdSchema, channel: blankOr(swarmChannelSchema) }));
export const postSwarmBoard = schema(v =>
  fields<PostSwarmBoardRequest>(
    v,
    {
      swarmId: swarmIdSchema,
      text: string(16384, 1, s => !s.includes('\x00')),
      channel: string(32, 1, s => SWARM_CHANNEL_NAME.test(s) && safeFilename(s)),
      sender: senderSchema,
    },
    ['swarmId', 'text'],
  ),
);
export const killSwarmMember = schema(v =>
  fields<KillSwarmMemberRequest>(v, { swarmId: swarmIdSchema, name: swarmMemberNameSchema }, ['swarmId', 'name']),
);
export const deleteSwarmBoardQuery = schema(v =>
  fields<DeleteSwarmBoardQuery>(v ?? {}, { swarmId: swarmIdSchema }, ['swarmId']),
);

const queryInt = (min: number, max: number): Read<number> => v => {
  if (typeof v === 'string' && /^\d{1,9}$/.test(v)) return integer(min, max)(Number(v));
  return integer(min, max)(v);
};

export const swarmScreenshotQuery = schema(v =>
  fields<SwarmScreenshotQuery>(
    v ?? {},
    { swarmId: swarmIdSchema, seq: queryInt(1, 10_000_000), index: queryInt(0, 100) },
    ['swarmId', 'seq', 'index'],
  ),
);

import { DEFAULT_SWARM_CONTEXT_TOKENS, MODEL_SLUG, sortModelsNewestFirst } from '../shared/constants.js';
import { parseSwarmBase } from '../shared/swarmEndpoint.js';
import {
  swarmProtocols,
  type SaveSwarmRequest,
  type SwarmProfileInput,
  type SwarmProtocol,
} from '../shared/types.js';
import { bad } from './common.js';
import { maskApiKey, type StoredSwarmConfig, type StoredSwarmProfile } from './db.js';
import { resolveSwitchProviderSecret } from './switchBridge.js';

const validModel = (s: string) => MODEL_SLUG.test(s) && !/PHUKET_SWITCH_/i.test(s);
const validKey = (s: string) => /^[\x21-\x7e]{1,16384}$/.test(s);

export function sameOrigin(next: string, old: string) {
  const origin = parseSwarmBase(next)?.origin;
  if (!origin || origin !== parseSwarmBase(old)?.origin) {
    throw bad('A new manual key is required for a different origin.');
  }
}

export function bindProfile(p: StoredSwarmProfile, required: boolean): StoredSwarmProfile {
  if (p.keySource !== 'phuket-switch') {
    return { ...p, maskedKey: maskApiKey(p.apiKey), hasKey: Boolean(p.apiKey) };
  }
  const group = p.switchProviderId && resolveSwitchProviderSecret(p.switchProviderId);
  if (!group || !swarmProtocols.includes(group.protocol as SwarmProtocol) || !parseSwarmBase(group.baseUrl) || !validKey(group.apiKey)) {
    if (required) throw bad('The bound Switch provider is unavailable, unsupported, or has no usable credential.');
    return { ...p, apiKey: '', maskedKey: '', hasKey: false, groupName: '', baseUrl: '', models: [] };
  }
  const models = sortModelsNewestFirst([...group.models.filter(validModel), ...p.models.filter(validModel)]);
  const model = p.model && (!models.length || models.includes(p.model)) ? p.model : models[0] || '';
  if (required && !validModel(model)) throw bad('Select a valid model for this provider.');
  return {
    ...p,
    baseUrl: group.baseUrl,
    protocol: group.protocol as SwarmProtocol,
    apiKey: group.apiKey,
    maskedKey: maskApiKey(group.apiKey),
    hasKey: true,
    groupName: group.groupName,
    model,
    models: sortModelsNewestFirst([model, ...models].filter(Boolean)),
  };
}

export function resolvedConfig(c: StoredSwarmConfig, required: boolean): StoredSwarmConfig {
  return {
    ...c,
    profiles: c.profiles.map(p => bindProfile(p, required && p.enabled)),
  };
}

export function selectProfile(
  previous: StoredSwarmProfile | undefined,
  req: SwarmProfileInput,
  fallbackContextTokens: number,
  requireKey: boolean,
  allowEmpty = false,
): StoredSwarmProfile {
  const base: StoredSwarmProfile = previous ?? {
    id: req.id,
    name: req.name,
    enabled: req.enabled ?? true,
    keySource: 'manual',
    switchProviderId: null,
    groupName: '',
    maskedKey: '',
    hasKey: false,
    apiKey: '',
    protocol: 'openai-responses',
    baseUrl: '',
    model: '',
    models: [],
    notes: '',
    reasoningEffort: 'high',
    maxContextTokens: fallbackContextTokens || DEFAULT_SWARM_CONTEXT_TOKENS,
  };

  const keySource = req.keySource ?? (req.switchProviderId ? 'phuket-switch' : req.apiKey ? 'manual' : base.keySource);
  const next: StoredSwarmProfile = {
    ...base,
    id: req.id,
    name: req.name,
    enabled: req.enabled ?? base.enabled,
    keySource,
    notes: req.notes ?? base.notes,
    reasoningEffort: req.reasoningEffort ?? base.reasoningEffort,
    maxContextTokens: req.maxContextTokens ?? base.maxContextTokens,
  };

  if (keySource === 'phuket-switch') {
    const id = req.switchProviderId === undefined ? base.switchProviderId : req.switchProviderId;
    if (!id || req.apiKey !== undefined) throw bad('Choose one local Switch provider.');
    const sameBinding = id === base.switchProviderId;
    const bound = bindProfile(
      {
        ...next,
        apiKey: '',
        switchProviderId: id,
        model: req.model ?? (sameBinding ? base.model : ''),
        models: sameBinding ? base.models : [],
      },
      true,
    );
    if ((req.baseUrl && req.baseUrl !== bound.baseUrl) || (req.protocol && req.protocol !== bound.protocol)) {
      throw bad('Switch endpoint and protocol are read-only.');
    }
    if (req.model && req.model !== bound.model) {
      throw bad('The selected model is not available in the bound group.');
    }
    return bound;
  }

  const wasManual = base.keySource === 'manual';
  const baseUrl = req.baseUrl ?? (wasManual ? base.baseUrl : '');
  const oldModel = wasManual ? base.model : '';
  const model = req.model ?? (req.models?.length && !req.models.includes(oldModel) ? req.models[0] : oldModel);
  const apiKey = req.apiKey ?? (wasManual && req.keepExistingKey !== false ? base.apiKey : '');
  const models = [...new Set([model, ...(req.models ?? (wasManual ? base.models : []))].filter(Boolean))];
  const unconfigured = allowEmpty && !baseUrl && !model && !models.length && !apiKey;
  if (!unconfigured && (!parseSwarmBase(baseUrl) || !validModel(model))) {
    throw bad('Enter a valid API base URL and model.');
  }
  if (apiKey && !req.apiKey) sameOrigin(baseUrl, base.baseUrl);
  if (requireKey && !validKey(apiKey)) throw bad('Enter a manual API key.');
  return {
    ...next,
    switchProviderId: null,
    groupName: '',
    baseUrl,
    model,
    protocol: req.protocol ?? base.protocol,
    models,
    apiKey,
    maskedKey: maskApiKey(apiKey),
    hasKey: Boolean(apiKey),
  };
}

export function prepareConfig(
  old: StoredSwarmConfig,
  req: SaveSwarmRequest,
  intent: 'save' | 'preview' | 'deploy',
): StoredSwarmConfig {
  const requireKey = intent === 'deploy';
  const c: StoredSwarmConfig = {
    ...old,
    targets: { ...old.targets },
    modelNotes: { ...old.modelNotes },
    modelRuntimes: { ...old.modelRuntimes },
    allowedRuntimes: [...old.allowedRuntimes],
  };

  for (const k of [
    'defaultProfileId',
    'defaultRuntime',
    'defaultWorkspaceMode',
    'defaultMode',
    'allowedRuntimes',
    'modelNotes',
    'modelRuntimes',
    'openaiWebSocket',
    'maxContextTokens',
    'enableChunkCompaction',
    'compactTriggerPct',
    'compactKeepRecentGroups',
    'writeRules',
    'pythonPath',
    'customInstructions',
  ] as const) {
    if (req[k] !== undefined) Object.assign(c, { [k]: req[k] });
  }

  if (req.profiles !== undefined) {
    c.profiles = req.profiles.map(input => {
      const prev = old.profiles.find(p => p.id.toLowerCase() === input.id.toLowerCase());
      const enabled = input.enabled ?? prev?.enabled ?? true;
      return selectProfile(prev, input, c.maxContextTokens, requireKey && enabled, intent === 'save' && !enabled);
    });
  } else {
    c.profiles = old.profiles.map(p => bindProfile(p, requireKey && p.enabled));
  }

  // Ensure defaultProfileId points to an existing profile (prefer enabled), or empty when no profiles exist.
  if (c.defaultProfileId) {
    const match = c.profiles.find(p => p.id.toLowerCase() === c.defaultProfileId.toLowerCase());
    if (match) {
      c.defaultProfileId = match.id;
    } else if (req.defaultProfileId !== undefined) {
      throw bad('defaultProfileId must reference a configured profile.');
    } else {
      c.defaultProfileId = c.profiles.find(p => p.enabled)?.id ?? c.profiles[0]?.id ?? '';
    }
  } else if (c.profiles.length) {
    c.defaultProfileId = c.profiles.find(p => p.enabled)?.id ?? c.profiles[0].id;
  }

  return c;
}

/** Store only the Switch binding, chosen model, and cached public model slugs—never a Switch credential or endpoint. */
export function forStorage(c: StoredSwarmConfig): StoredSwarmConfig {
  const strip = (p: StoredSwarmProfile): StoredSwarmProfile =>
    p.keySource === 'phuket-switch'
      ? {
          ...p,
          apiKey: '',
          maskedKey: '',
          hasKey: false,
          groupName: '',
          baseUrl: '',
          models: sortModelsNewestFirst(p.models.filter(validModel)),
        }
      : { ...p, maskedKey: maskApiKey(p.apiKey), hasKey: Boolean(p.apiKey) };
  return { ...c, profiles: c.profiles.map(strip) };
}

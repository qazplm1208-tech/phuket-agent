import { isDeepStrictEqual } from 'node:util';
import { MODEL_SLUG, sortModelsNewestFirst, SWARM_VERSION } from '../shared/constants.js';
import { parseSwarmBase, swarmApiRoot } from '../shared/swarmEndpoint.js';
import {
  swarmClientIds,
  type ApplySwarmRequest,
  type ApplySwarmResult,
  type CleanupLegacyRequest,
  type CleanupLegacyResult,
  type RefreshSwarmModelsRequest,
  type RefreshSwarmModelsResult,
  type RemoveSwarmRequest,
  type SaveSwarmRequest,
  type SwarmDiffPreview,
  type SwarmProtocol,
  type SwarmStatus,
  type SwarmTestRequest,
  type SwarmTestResult,
} from '../shared/types.js';
import { bad, elapsed, isRecord, missing, now } from './common.js';
import { commitFiles, managedText, parseJson, swarmPaths, swarmStateDir, type Plan } from './configFiles.js';
import type { AgentDb, StoredSwarmConfig, StoredSwarmProfile } from './db.js';
import {
  cleanupLegacyPlan,
  detectSwarmRuntimes,
  renderSwarmConfigFile,
  swarmClientStates,
  swarmInstallPlan,
  swarmUninstallPlan,
} from './swarmClients.js';
import { bindProfile, forStorage, prepareConfig, resolvedConfig, selectProfile } from './swarmConnections.js';
import { detectPython, handshakeSwarm } from './swarmPython.js';
import { configKeys, publicConfig, publicStrings, safeFile, scrub, secrets } from './swarmRedaction.js';
import { swarmRulesPreview } from './swarmTemplates.js';
import { detectLocalSwitch } from './switchBridge.js';
import * as v from './validation.js';

export function getSwarmStatus(db: AgentDb): SwarmStatus {
  const c = resolvedConfig(db.get('swarm'), false);
  const python = detectPython(c.pythonPath);
  const keys = secrets(db, configKeys(c));
  const scrubbed = { ...c, ...v.scrubModelSettings(c, keys) };
  const config = publicConfig(scrubbed, keys);
  const clients = swarmClientStates(scrubbed, python.executable ?? 'python', config);
  const hasLegacyInstalled = clients.some(client => client.legacyHarnessInstalled || client.legacySubagentInstalled);
  return publicStrings(
    {
      version: SWARM_VERSION,
      config,
      python,
      runtimes: detectSwarmRuntimes(python),
      clients,
      hasLegacyInstalled,
      runtimeScriptPath: swarmPaths().runtimeServer,
      stateDir: swarmStateDir(),
      rulesPreview: swarmRulesPreview(config, false),
      updatedAt: now(),
    },
    keys,
  );
}

function validateAndScrub(db: AgentDb, req: SaveSwarmRequest, intent: 'save' | 'preview' | 'deploy') {
  const c = prepareConfig(db.get('swarm'), req, intent);
  const runtimeIssue = v.swarmRuntimeIssue(c);
  if (runtimeIssue) throw bad(runtimeIssue.message);
  const keys = secrets(db, configKeys(c));
  c.customInstructions = scrub(c.customInstructions ?? '', keys);
  Object.assign(c, v.scrubModelSettings(c, keys));
  for (const p of c.profiles) {
    p.name = scrub(p.name, keys);
    p.groupName = scrub(p.groupName, keys);
    p.notes = scrub(p.notes, keys);
    if ([p.id, p.model, p.baseUrl, ...p.models, p.switchProviderId ?? ''].some(s => scrub(s, keys) !== s)) {
      throw bad('Do not put credentials in identifiers or endpoints.');
    }
  }
  return { c, keys };
}

export function saveSwarmConfig(db: AgentDb, input: SaveSwarmRequest): SwarmStatus {
  const { c } = validateAndScrub(db, v.saveSwarm.parse(input), 'save');
  const stored = forStorage(c);
  if (!isDeepStrictEqual(stored, db.get('swarm'))) {
    db.set('swarm', { ...stored, updatedAt: now() });
  }
  return getSwarmStatus(db);
}

function prepareDeploy(db: AgentDb, input: ApplySwarmRequest, preview: boolean) {
  const req = v.applySwarm.parse(input);
  const { c, keys } = validateAndScrub(db, req, preview ? 'preview' : 'deploy');
  for (const id of req.targets) c.targets[id] = true;
  const python = detectPython(c.pythonPath);
  if (!preview && !c.profiles.some(p => p.enabled && p.baseUrl && p.model)) {
    throw bad('Configure at least one enabled profile before deploying Phuket Swarm.');
  }
  if (!preview && !python.meetsMinimum) {
    throw bad(python.error ?? 'Python 3.10 or later is required to deploy Phuket Swarm.');
  }
  const plan = swarmInstallPlan(req.targets, c, python.executable ?? 'python', keys);
  return { c, keys, plan, python };
}

export function previewSwarm(db: AgentDb, input: ApplySwarmRequest): SwarmDiffPreview {
  const { c, keys, plan, python } = prepareDeploy(db, input, true);
  const warnings = ['启用的分组凭据仅写入权限受控（0600）的本地 swarm.json，不会写入外部客户端 MCP 环境变量。'];
  if (!c.profiles.some(p => p.enabled && p.baseUrl && p.model)) {
    warnings.push('尚未配置已启用的模型分组，正式部署前请先配置至少一个可用分组。');
  }
  if (!python.meetsMinimum) warnings.push('需要 Python 3.10 或更高版本才能部署并运行 Phuket Swarm。');
  return {
    warnings,
    files: [...plan].map(([file, after]) => ({
      path: scrub(file, keys),
      before: safeFile(file, managedText(file), keys),
      after: safeFile(file, after, keys),
    })),
  };
}

function commitSwarm(db: AgentDb, c: StoredSwarmConfig, plan: Plan, reason: string): ApplySwarmResult {
  const stored = forStorage(c);
  if (!isDeepStrictEqual(db.get('swarm'), stored) || [...plan].some(([file, after]) => managedText(file) !== after)) {
    stored.updatedAt = now();
  }
  plan.swarm = { config: stored };
  const system = commitFiles(db, reason, plan);
  return {
    system: publicStrings(system, secrets(db, configKeys(c))),
    status: getSwarmStatus(db),
  };
}

export function applySwarm(db: AgentDb, req: ApplySwarmRequest): ApplySwarmResult {
  const { c, plan } = prepareDeploy(db, req, false);
  return commitSwarm(db, c, plan, 'Deploy Phuket Swarm');
}

export function removeSwarm(db: AgentDb, input: RemoveSwarmRequest): ApplySwarmResult {
  const req = v.removeSwarm.parse(input);
  const c = db.get('swarm');
  const plan = swarmUninstallPlan(req.targets, req.removeRules !== false);
  for (const id of req.targets) c.targets[id] = false;
  return commitSwarm(db, c, plan, 'Remove Phuket Swarm');
}

export function cleanupLegacy(db: AgentDb, input: CleanupLegacyRequest = {}): CleanupLegacyResult {
  const req = v.cleanupLegacy.parse(input ?? {});
  const targets = req.targets?.length ? req.targets : [...swarmClientIds];
  const { plan, removedClients, removedPlugins } = cleanupLegacyPlan(targets, req.removeRules !== false);
  const system = commitFiles(db, 'Cleanup legacy phuket-harness and gpt-astra-subagent', plan);
  const keys = secrets(db);
  return {
    system: publicStrings(system, keys),
    status: getSwarmStatus(db),
    removedClients,
    removedPlugins,
  };
}

async function readModelList(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > 2 * 1024 * 1024) {
        await reader.cancel();
        return false;
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return Array.isArray(isRecord(body) ? body.data ?? body.models : body);
  } finally {
    reader.releaseLock();
  }
}

const REFRESH_CONCURRENCY = 4;
const REFRESH_TIMEOUT_MS = 8000;
const MAX_MODEL_LIST_BYTES = 2 * 1024 * 1024;
const MAX_STORED_PROFILE_MODELS = 100;

function isSafeModelSlug(value: string, keys: string[]): boolean {
  if (!MODEL_SLUG.test(value)) return false;
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]|PHUKET_SWITCH_|PHUKET_SWARM_/i.test(value)) return false;
  return scrub(value, keys) === value;
}

function normalizeDiscoveredModel(item: unknown, protocol: SwarmProtocol, keys: string[]): string | null {
  let raw = '';
  if (typeof item === 'string') {
    raw = item;
  } else if (isRecord(item)) {
    if (typeof item.id === 'string') raw = item.id;
    else if (typeof item.name === 'string') raw = item.name;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = protocol === 'gemini-native' || /^models\//i.test(trimmed)
    ? trimmed.replace(/^models\//i, '')
    : trimmed;
  return isSafeModelSlug(cleaned, keys) ? cleaned : null;
}

async function readModelIds(response: Response, protocol: SwarmProtocol, keys: string[]): Promise<string[] | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > MAX_MODEL_LIST_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const rawList = Array.isArray(body)
      ? body
      : isRecord(body)
        ? (Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : null)
        : null;
    if (!rawList) return null;
    const found: string[] = [];
    for (const item of rawList) {
      const slug = normalizeDiscoveredModel(item, protocol, keys);
      if (slug) found.push(slug);
    }
    return sortModelsNewestFirst(found);
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function fetchModelsAttempt(
  url: string,
  headers: Record<string, string>,
  protocol: SwarmProtocol,
  keys: string[],
  signal: AbortSignal,
  send: typeof fetch,
): Promise<{ status: number; models: string[] | null }> {
  try {
    const response = await send(url, {
      headers: new Headers(headers),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, models: null };
    }
    return { status: response.status, models: await readModelIds(response, protocol, keys) };
  } catch {
    return { status: 0, models: null };
  }
}

async function fetchProfileLiveModels(
  profile: StoredSwarmProfile,
  keys: string[],
  send: typeof fetch,
): Promise<string[] | null> {
  const parsed = parseSwarmBase(profile.baseUrl);
  if (!parsed || !profile.apiKey) return null;

  const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);

  if (profile.protocol === 'gemini-native') {
    const primaryUrl = `${swarmApiRoot(parsed, 'gemini-native')}/models`;
    const primary = await fetchModelsAttempt(
      primaryUrl,
      { 'x-goog-api-key': profile.apiKey },
      'gemini-native',
      keys,
      signal,
      send,
    );
    if (primary.models && primary.models.length > 0) return primary.models;

    const cleanPath = parsed.path.replace(/\/+$/, '').replace(/\/models(?:\/[^/]+)?$/i, '');
    const v1Prefix = /\/v\d+(?:alpha\d*|beta\d*)?$/i.test(cleanPath)
      ? cleanPath.replace(/\/v\d+(?:alpha\d*|beta\d*)?$/i, '/v1')
      : `${cleanPath}/v1`;
    const fallbackUrl = `${parsed.authority}${v1Prefix}/models`;

    if (fallbackUrl !== primaryUrl) {
      const fallbackGoog = await fetchModelsAttempt(
        fallbackUrl,
        { 'x-goog-api-key': profile.apiKey },
        'gemini-native',
        keys,
        signal,
        send,
      );
      if (fallbackGoog.models && fallbackGoog.models.length > 0) return fallbackGoog.models;

      if (fallbackGoog.status === 401 || fallbackGoog.status === 403 || !fallbackGoog.models) {
        const fallbackBearer = await fetchModelsAttempt(
          fallbackUrl,
          { authorization: `Bearer ${profile.apiKey}` },
          'gemini-native',
          keys,
          signal,
          send,
        );
        if (fallbackBearer.models && fallbackBearer.models.length > 0) return fallbackBearer.models;
        if (fallbackBearer.models) return fallbackBearer.models;
      }
      if (fallbackGoog.models) return fallbackGoog.models;
    }
    return primary.models;
  }

  const root = swarmApiRoot(parsed, profile.protocol);
  const url = `${root}/models`;

  if (profile.protocol === 'anthropic-messages') {
    const primary = await fetchModelsAttempt(
      url,
      { 'x-api-key': profile.apiKey, 'anthropic-version': '2023-06-01' },
      'anthropic-messages',
      keys,
      signal,
      send,
    );
    if (primary.models) return primary.models;
    if (primary.status === 401 || primary.status === 403) {
      const fallback = await fetchModelsAttempt(
        url,
        { authorization: `Bearer ${profile.apiKey}`, 'anthropic-version': '2023-06-01' },
        'anthropic-messages',
        keys,
        signal,
        send,
      );
      if (fallback.models) return fallback.models;
    }
    return null;
  }

  const result = await fetchModelsAttempt(
    url,
    { authorization: `Bearer ${profile.apiKey}` },
    profile.protocol,
    keys,
    signal,
    send,
  );
  return result.models;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function readDeployedProfileModels(): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const f = swarmPaths();
  for (const file of [f.runtimeConfig, f.pluginConfig]) {
    try {
      const text = managedText(file);
      if (text === null) continue;
      const doc = parseJson(text);
      if (!Array.isArray(doc.profiles)) continue;
      for (const item of doc.profiles) {
        if (!isRecord(item) || typeof item.id !== 'string' || !Array.isArray(item.models)) continue;
        const key = item.id.toLowerCase();
        if (!map.has(key)) {
          map.set(key, item.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0));
        }
      }
    } catch {
      // Ignore unreadable or non-managed files while sampling baseline.
    }
  }
  return map;
}

export async function refreshSwarmModels(
  db: AgentDb,
  input: RefreshSwarmModelsRequest = {},
  send: typeof fetch = fetch,
): Promise<RefreshSwarmModelsResult> {
  const req = v.refreshSwarmModels.parse(input ?? {});
  const rawStored = db.get('swarm');
  const resolved = resolvedConfig(rawStored, false);
  const switchStatus = detectLocalSwitch();
  const switchById = new Map(switchStatus.groups.map(g => [g.providerId, g]));
  const deployedModels = readDeployedProfileModels();

  let targets: StoredSwarmProfile[];
  if (req.profileId) {
    const match = resolved.profiles.find(p => p.id.toLowerCase() === req.profileId!.toLowerCase());
    if (!match) throw missing('Swarm profile');
    targets = [match];
  } else {
    targets = resolved.profiles.filter(p => p.enabled);
  }

  const keys = secrets(db, configKeys(resolved));
  const fetched = await mapConcurrent(targets, REFRESH_CONCURRENCY, async profile => ({
    profile,
    liveModels: await fetchProfileLiveModels(profile, keys, send),
  }));

  const nextStored: StoredSwarmConfig = {
    ...rawStored,
    targets: { ...rawStored.targets },
    modelNotes: { ...rawStored.modelNotes },
    modelRuntimes: { ...rawStored.modelRuntimes },
    allowedRuntimes: [...rawStored.allowedRuntimes],
    profiles: rawStored.profiles.map(p => ({ ...p, models: [...p.models] })),
  };

  let updatedCount = 0;
  const addedModels: string[] = [];
  const refreshedProfiles: string[] = [];
  const errors: Array<{ profileId: string; name: string }> = [];

  for (const { profile, liveModels } of fetched) {
    if (liveModels === null) {
      errors.push({ profileId: scrub(profile.id, keys), name: scrub(profile.name, keys) });
      continue;
    }

    refreshedProfiles.push(profile.id);
    const idx = nextStored.profiles.findIndex(p => p.id.toLowerCase() === profile.id.toLowerCase());
    if (idx < 0) continue;

    const storedProfile = nextStored.profiles[idx];
    const switchGroup =
      profile.keySource === 'phuket-switch' && profile.switchProviderId
        ? switchById.get(profile.switchProviderId)
        : undefined;
    const switchModels = switchGroup ? [switchGroup.model, ...switchGroup.models] : [];

    const candidates = [
      ...liveModels,
      ...switchModels,
      ...(profile.keySource === 'manual' ? storedProfile.models : []),
      storedProfile.model,
    ].filter(m => Boolean(m) && isSafeModelSlug(m, keys));

    let nextModels = sortModelsNewestFirst(candidates);
    if (nextModels.length > MAX_STORED_PROFILE_MODELS) {
      const capped = nextModels.slice(0, MAX_STORED_PROFILE_MODELS);
      if (storedProfile.model && !capped.some(m => m.toLowerCase() === storedProfile.model.toLowerCase())) {
        capped[capped.length - 1] = storedProfile.model;
        nextModels = sortModelsNewestFirst(capped);
      } else {
        nextModels = capped;
      }
    }

    const deployedBaseline = deployedModels.get(profile.id.toLowerCase());
    const baseline =
      storedProfile.models.length > 1
        ? storedProfile.models
        : deployedBaseline?.length
          ? [...storedProfile.models, ...deployedBaseline]
          : profile.models;
    const baselineSet = new Set(baseline.map(m => m.toLowerCase()));
    for (const m of nextModels) {
      if (!baselineSet.has(m.toLowerCase())) addedModels.push(m);
    }

    const dbChanged = !isDeepStrictEqual(storedProfile.models, nextModels);
    const deployedChanged = deployedBaseline !== undefined && !isDeepStrictEqual(deployedBaseline, nextModels);
    if (dbChanged || deployedChanged) {
      nextStored.profiles[idx] = { ...storedProfile, models: nextModels };
      updatedCount++;
    }
  }

  if (updatedCount > 0) {
    const stored = forStorage(nextStored);
    if (!isDeepStrictEqual(stored, rawStored)) {
      stored.updatedAt = now();
    }
    const freshResolved = resolvedConfig(stored, false);
    const freshKeys = secrets(db, configKeys(freshResolved));
    const plan: Plan = new Map();
    const configText = renderSwarmConfigFile(freshResolved, false, freshKeys);
    if (
      Buffer.byteLength(configText) <= 2 * 1024 * 1024 &&
      freshResolved.profiles.some(p => p.enabled && p.baseUrl && p.model && p.apiKey)
    ) {
      const f = swarmPaths();
      for (const file of [f.runtimeConfig, f.pluginConfig]) {
        try {
          if (managedText(file) !== null) plan.set(file, configText);
        } catch {
          // Skip unreadable or linked deployed targets without failing refresh.
        }
      }
    }
    if (plan.size > 0) {
      plan.swarm = { config: stored };
      commitFiles(db, 'Refresh Swarm model catalogs', plan);
    } else if (!isDeepStrictEqual(stored, rawStored)) {
      db.set('swarm', stored);
    }
  }

  return publicStrings(
    {
      status: getSwarmStatus(db),
      updatedCount,
      addedModels: sortModelsNewestFirst(addedModels),
      refreshedProfiles,
      errors,
    },
    keys,
  );
}

export async function testSwarm(db: AgentDb, input: SwarmTestRequest = {}, send: typeof fetch = fetch): Promise<SwarmTestResult> {
  const req = v.testSwarm.parse(input ?? {});
  const start = performance.now();
  const c = resolvedConfig(db.get('swarm'), false);

  let targetProfile: StoredSwarmProfile | undefined;
  const inlineKeys = ['keySource', 'switchProviderId', 'apiKey', 'protocol', 'baseUrl', 'model'] as const;
  const hasInline = inlineKeys.some(k => Object.hasOwn(req, k));

  if (req.profileId) {
    const found = c.profiles.find(p => p.id.toLowerCase() === req.profileId!.toLowerCase());
    if (!found) throw missing('Swarm profile');
    targetProfile = bindProfile(found, !!req.testUpstream);
  } else if (hasInline) {
    targetProfile = selectProfile(
      undefined,
      {
        id: 'inline-test',
        name: 'Inline Test',
        enabled: true,
        keySource: req.keySource,
        switchProviderId: req.switchProviderId,
        apiKey: req.apiKey,
        protocol: req.protocol,
        baseUrl: req.baseUrl,
        model: req.model,
      },
      c.maxContextTokens,
      !!req.testUpstream,
      !req.testUpstream,
    );
  } else {
    const def = c.profiles.find(p => p.id === c.defaultProfileId) ?? c.profiles.find(p => p.enabled) ?? c.profiles[0];
    if (def) targetProfile = bindProfile(def, !!req.testUpstream);
  }

  const effectiveModel = targetProfile?.model || '';
  const effectiveProtocol = targetProfile?.protocol || 'openai-responses';
  const python = detectPython(req.pythonPath ?? c.pythonPath);

  const result: SwarmTestResult = {
    ok: false,
    latencyMs: 0,
    pythonExecutable: python.executable,
    pythonVersion: python.version,
    serverVersion: null,
    toolsCount: 0,
    tools: [],
    effectiveModel,
    effectiveProtocol,
    testedAt: now(),
  };

  if (!python.executable || !python.meetsMinimum) {
    result.error = python.error ?? 'Python 3.10 or later is required.';
  } else {
    try {
      const at = performance.now();
      const maskedCfg = renderSwarmConfigFile(c, true, secrets(db, targetProfile?.apiKey ?? ''));
      const hs = await handshakeSwarm(python.executable, maskedCfg);
      Object.assign(result, {
        ok: true,
        tools: hs.tools,
        toolsCount: hs.toolsCount,
        serverVersion: hs.serverVersion,
        handshakeLatencyMs: elapsed(at),
      });
    } catch {
      result.error = 'The bundled Phuket Swarm MCP server did not complete its handshake.';
    }
  }

  if (req.testUpstream) {
    if (!targetProfile || !parseSwarmBase(targetProfile.baseUrl) || !targetProfile.apiKey) {
      result.upstreamOk = false;
      result.upstreamError = 'Select a configured profile with a valid base URL and API key before testing upstream.';
      result.ok = false;
    } else {
      try {
        const root = swarmApiRoot(parseSwarmBase(targetProfile.baseUrl)!, targetProfile.protocol);
        const url = targetProfile.protocol === 'gemini-native' ? `${root}/models` : `${root}/models`;
        const headers = new Headers(
          targetProfile.protocol === 'anthropic-messages'
            ? { 'x-api-key': targetProfile.apiKey, 'anthropic-version': '2023-06-01' }
            : targetProfile.protocol === 'gemini-native'
              ? { 'x-goog-api-key': targetProfile.apiKey }
              : { authorization: `Bearer ${targetProfile.apiKey}` },
        );
        const response = await send(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok) {
          await response.body?.cancel();
          result.upstreamOk = false;
        } else {
          result.upstreamOk = await readModelList(response);
        }
      } catch {
        result.upstreamOk = false;
      }
      if (!result.upstreamOk) result.upstreamError = 'The upstream models endpoint could not be verified.';
      result.ok &&= Boolean(result.upstreamOk);
    }
  }

  result.latencyMs = elapsed(start);
  return publicStrings(result, secrets(db, targetProfile?.apiKey ?? ''));
}

import { isDeepStrictEqual } from 'node:util';
import { SWARM_VERSION } from '../shared/constants.js';
import { parseSwarmBase, swarmApiRoot } from '../shared/swarmEndpoint.js';
import {
  swarmClientIds,
  type ApplySwarmRequest,
  type ApplySwarmResult,
  type CleanupLegacyRequest,
  type CleanupLegacyResult,
  type RemoveSwarmRequest,
  type SaveSwarmRequest,
  type SwarmDiffPreview,
  type SwarmStatus,
  type SwarmTestRequest,
  type SwarmTestResult,
} from '../shared/types.js';
import { bad, elapsed, isRecord, missing, now } from './common.js';
import { commitFiles, managedText, swarmPaths, swarmStateDir, type Plan } from './configFiles.js';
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
      if ((bytes += value.byteLength) > 1024 * 1024) {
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

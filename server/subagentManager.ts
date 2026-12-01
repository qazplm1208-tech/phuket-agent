import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { ApplySubagentRequest, ApplySubagentResult, RemoveSubagentRequest, SaveSubagentRequest, SubagentDiffPreview, SubagentStatus, SubagentTestRequest, SubagentTestResult } from '../shared/types.js';
import { parseSubagentBase, subagentApiRoot } from '../shared/subagentEndpoint.js';
import { bad, elapsed, isRecord, missing, now } from './common.js';
import { commitFiles, managedText, subagentPaths, type Plan } from './configFiles.js';
import type { AgentDb, StoredSubagentConfig } from './db.js';
import { readAstraUserEnvKey } from './subagentEnvironment.js';
import { checkUserKeyDestinations, harnessStates, installPlan, uninstallPlan, useUserEnv } from './subagentHarnesses.js';
import { bundledScript, detectPython, handshake } from './subagentPython.js';
import { configKeys, publicConfig, publicStrings, safeFile, scrub, secrets } from './subagentRedaction.js';
import { forStorage, prepareConfig, resolvedConfig, selectConnection } from './subagentConnections.js';
import * as v from './validation.js';

export function getSubagentStatus(db: AgentDb): SubagentStatus {
  const c = resolvedConfig(db.get('subagent'), false), python = detectPython(c.pythonPath), userKey = readAstraUserEnvKey();
  const keys = secrets(db, [...configKeys(c), userKey ?? '']), config = publicConfig(c, keys);
  return { config, ...publicStrings({ python, userEnvHasKey: !!userKey, runtimeScriptPath: subagentPaths().runtime,
    harnesses: harnessStates(c, python.executable ?? 'python', config), updatedAt: now() }, keys) };
}
function settings(db: AgentDb, req: SaveSubagentRequest, intent: 'save' | 'preview' | 'deploy') {
  const c = prepareConfig(db.get('subagent'), req, intent);
  const keys = secrets(db, [...configKeys(c), readAstraUserEnvKey() ?? '']);
  // Redact labels before persistence, while both old and replacement credentials are known.
  c.customInstructions = scrub(c.customInstructions ?? '', keys);
  for (const p of [c, ...c.profiles]) {
    p.notes = scrub(p.notes, keys); p.groupName = scrub(p.groupName, keys);
    if ('name' in p) p.name = scrub(p.name, keys);
    if ([p.model, p.baseUrl, ...p.models, p.switchProviderId ?? '', ...('id' in p ? [p.id] : [])].some(s => scrub(s, keys) !== s)) throw bad('Do not put credentials in identifiers or endpoints.');
  }
  return { c, keys };
}
export function saveSubagentConfig(db: AgentDb, input: SaveSubagentRequest): SubagentStatus {
  const { c } = settings(db, v.saveSubagent.parse(input), 'save');
  const stored = forStorage(c);
  if (!isDeepStrictEqual(stored, db.get('subagent'))) db.set('subagent', { ...stored, updatedAt: now() });
  return getSubagentStatus(db);
}
function prepare(db: AgentDb, input: ApplySubagentRequest, preview: boolean) {
  const req = v.applySubagent.parse(input), { c, keys } = settings(db, req, preview ? 'preview' : 'deploy');
  for (const id of req.targets) c.targets[id] = true;
  const python = detectPython(c.pythonPath);
  if (!preview && !python.meetsMinimum) throw bad(python.error!);
  const plan = installPlan(req.targets, c, python.executable ?? 'python', fs.readFileSync(bundledScript(), 'utf8'), keys);
  if (useUserEnv(c)) checkUserKeyDestinations(c.baseUrl, plan, !!c.apiKey);
  return { c, keys, plan, python };
}
export function previewSubagent(db: AgentDb, input: ApplySubagentRequest): SubagentDiffPreview {
  const { c, keys, plan, python } = prepare(db, input, true);
  const warnings = [useUserEnv(c) ? 'The default key is stored in the Windows user environment.' : 'Selected MCP configurations will contain the default credential.'];
  if (c.profiles.some(p => p.enabled)) warnings.push('Enabled profiles store their credentials in private profiles.json files.');
  if (!python.meetsMinimum) warnings.push('Python 3.10 or later is required to deploy.');
  return { warnings, files: [...plan].map(([file,after]) => ({ path: scrub(file,keys), before: safeFile(file,managedText(file),keys), after: safeFile(file,after,keys) })) };
}
function commit(db: AgentDb, c: StoredSubagentConfig, plan: Plan, reason: string, writeKey = false): ApplySubagentResult {
  const stored = forStorage(c);
  if (!isDeepStrictEqual(db.get('subagent'), stored) || [...plan].some(([file, after]) => managedText(file) !== after)) stored.updatedAt = now();
  plan.subagent = { config: stored, ...(writeKey && useUserEnv(c) && c.apiKey ? { userKey: c.apiKey } : {}) };
  const system = commitFiles(db, reason, plan);
  return { system: publicStrings(system, secrets(db, configKeys(c))), status: getSubagentStatus(db) };
}
export function applySubagent(db: AgentDb, req: ApplySubagentRequest) {
  const { c, plan } = prepare(db, req, false);
  return commit(db, c, plan, 'Deploy Subagent', true);
}
export function removeSubagent(db: AgentDb, input: RemoveSubagentRequest) {
  const req = v.removeSubagent.parse(input), c = db.get('subagent'), plan = uninstallPlan(req.targets, req.removeRules !== false, c);
  for (const id of req.targets) c.targets[id] = false;
  return commit(db, c, plan, 'Remove Subagent');
}
async function modelList(response: Response) {
  const reader = response.body?.getReader(); if (!reader) return false;
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const {done,value} = await reader.read(); if (done) break;
      if ((bytes += value.byteLength) > 1024 * 1024) { await reader.cancel(); return false; }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return Array.isArray(isRecord(body) ? body.data ?? body.models : body);
  } finally { reader.releaseLock(); }
}
export async function testSubagent(db: AgentDb, input: SubagentTestRequest, send: typeof fetch = fetch): Promise<SubagentTestResult> {
  const req = v.testSubagent.parse(input), start = performance.now(), c = db.get('subagent');
  const saved = req.profileId ? c.profiles.find(p => p.id.toLowerCase() === req.profileId!.toLowerCase()) : c;
  if (!saved) throw missing('Subagent profile');
  const connection = selectConnection(saved, req, !!req.testUpstream);
  const python = detectPython(req.pythonPath ?? c.pythonPath), { model, protocol, baseUrl, apiKey } = connection;
  const result: SubagentTestResult = { ok: false, latencyMs: 0, pythonExecutable: python.executable, pythonVersion: python.version, serverVersion: null, tools: [], toolsCount: 0,
    effectiveModel: model, effectiveProtocol: protocol, testedAt: now() };
  if (!python.executable || !python.meetsMinimum) result.error = python.error;
  else try {
    const at = performance.now(), { tools, version } = await handshake(python.executable, model, protocol);
    Object.assign(result, { ok: true, tools, toolsCount: tools.length, serverVersion: version, handshakeLatencyMs: elapsed(at) });
  } catch { result.error = 'The bundled Subagent server did not complete its MCP handshake.'; }
  if (req.testUpstream) {
    try {
      const headers = new Headers(protocol === 'anthropic-messages' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${apiKey}` });
      const response = await send(subagentApiRoot(parseSubagentBase(baseUrl)!, protocol) + '/models', { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) { await response.body?.cancel(); result.upstreamOk = false; }
      else result.upstreamOk = await modelList(response);
    } catch { result.upstreamOk = false; }
    if (!result.upstreamOk) result.upstreamError = 'The models endpoint could not be verified.';
    result.ok &&= result.upstreamOk;
  }
  result.latencyMs = elapsed(start); return publicStrings(result, secrets(db, apiKey));
}

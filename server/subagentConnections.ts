import { MODEL_SLUG } from '../shared/constants.js';
import { subagentProtocols, type SaveSubagentRequest, type SubagentConnectionInput, type SubagentProtocol } from '../shared/types.js';
import { parseSubagentBase } from '../shared/subagentEndpoint.js';
import { bad } from './common.js';
import { maskApiKey, type StoredSubagentConfig, type StoredSubagentProfile } from './db.js';
import { resolveSwitchProviderSecret } from './switchBridge.js';

type Connection = StoredSubagentConfig | StoredSubagentProfile;
const validModel = (s: string) => MODEL_SLUG.test(s) && !/PHUKET_SWITCH_/i.test(s);
const validKey = (s: string) => /^[\x21-\x7e]{1,16384}$/.test(s);
export function sameOrigin(next: string, old: string) {
  const origin = parseSubagentBase(next)?.origin;
  if (!origin || origin !== parseSubagentBase(old)?.origin) throw bad('A new manual key is required for a different origin.');
}
function bind<T extends Connection>(c: T, required: boolean): T {
  if (c.keySource !== 'phuket-switch') return c;
  const group = c.switchProviderId && resolveSwitchProviderSecret(c.switchProviderId);
  if (!group || !subagentProtocols.includes(group.protocol as SubagentProtocol) || !parseSubagentBase(group.baseUrl) || !validKey(group.apiKey)) {
    if (required) throw bad('The bound Switch provider is unavailable, unsupported, or has no usable credential.');
    return { ...c, apiKey: '', maskedKey: '', groupName: '', baseUrl: '', models: [] };
  }
  const models = group.models.filter(validModel);
  const model = c.model && (!models.length || models.includes(c.model)) ? c.model : models[0] || '';
  if (required && !validModel(model)) throw bad('Select a valid model for this provider.');
  return { ...c, baseUrl: group.baseUrl, protocol: group.protocol, apiKey: group.apiKey, maskedKey: maskApiKey(group.apiKey),
    groupName: group.groupName, model, models: [...new Set([model,...models].filter(Boolean))] };
}
export function resolvedConfig(c: StoredSubagentConfig, required: boolean): StoredSubagentConfig {
  return { ...bind(c, required), profiles: c.profiles.map(p => bind(p, required && p.enabled)) };
}
export function selectConnection<T extends Connection>(previous: T, req: SubagentConnectionInput, requireKey: boolean, allowEmpty = false): T {
  const keySource = req.keySource ?? (req.switchProviderId ? 'phuket-switch' : req.apiKey ? 'manual' : previous.keySource);
  const c = { ...previous, keySource, notes: req.notes ?? previous.notes, reasoningEffort: req.reasoningEffort ?? previous.reasoningEffort,
    maxContextTokens: req.maxContextTokens ?? previous.maxContextTokens };
  if (keySource === 'phuket-switch') {
    const id = req.switchProviderId === undefined ? previous.switchProviderId : req.switchProviderId;
    if (!id || req.apiKey !== undefined) throw bad('Choose one local Switch provider.');
    const bound = bind({ ...c, apiKey: '', switchProviderId: id, model: req.model ?? (id === previous.switchProviderId ? previous.model : '') }, true);
    if ((req.baseUrl && req.baseUrl !== bound.baseUrl) || (req.protocol && req.protocol !== bound.protocol)) throw bad('Switch endpoint and protocol are read-only.');
    if (req.model && req.model !== bound.model) throw bad('The selected model is not available in the bound group.');
    return bound;
  }
  const wasManual = previous.keySource === 'manual';
  const baseUrl = req.baseUrl ?? (wasManual ? previous.baseUrl : '');
  const oldModel = wasManual ? previous.model : '';
  const model = req.model ?? (req.models?.length && !req.models.includes(oldModel) ? req.models[0] : oldModel);
  const apiKey = req.apiKey ?? (wasManual && req.keepExistingKey !== false ? previous.apiKey : '');
  const models = [...new Set([model, ...(req.models ?? (wasManual ? previous.models : []))].filter(Boolean))];
  const unconfigured = allowEmpty && !baseUrl && !model && !models.length && !apiKey;
  if (!unconfigured && (!parseSubagentBase(baseUrl) || !validModel(model))) throw bad('Enter a valid API base URL and model.');
  if (apiKey && !req.apiKey) sameOrigin(baseUrl, previous.baseUrl);
  if (requireKey && !validKey(apiKey)) throw bad('Enter a manual API key.');
  return { ...c, switchProviderId: null, groupName: '', baseUrl, model, protocol: req.protocol ?? previous.protocol,
    models, apiKey, maskedKey: maskApiKey(apiKey) };
}
export function prepareConfig(old: StoredSubagentConfig, req: SaveSubagentRequest, intent: 'save' | 'preview' | 'deploy'): StoredSubagentConfig {
  const requireKey = intent === 'deploy';
  const c = selectConnection(old, req, requireKey, intent === 'save');
  for (const k of ['enableChunkCompaction','compactTriggerPct','compactKeepRecentGroups','defaultMode','allowModelOverride','keyStorage','writeRules','pythonPath','customInstructions'] as const) {
    if (req[k] !== undefined) Object.assign(c,{ [k]: req[k] });
  }
  if (c.keySource === 'phuket-switch') c.keyStorage = 'mcp-env';
  c.targets = { ...old.targets };
  if (req.profiles) c.profiles = req.profiles.map(input => {
    const prev = old.profiles.find(p => p.id.toLowerCase() === input.id.toLowerCase());
    const profile: StoredSubagentProfile = { keySource: 'manual', switchProviderId: null, maskedKey: '', apiKey: '', groupName: '', baseUrl: '', protocol: c.protocol,
      model: '', models: [], notes: '', reasoningEffort: c.reasoningEffort, maxContextTokens: c.maxContextTokens, ...prev, id: input.id, name: input.name, enabled: input.enabled ?? prev?.enabled ?? true };
    return selectConnection(profile, input, requireKey && profile.enabled);
  });
  return { ...c, profiles: c.profiles.map(p => req.profiles ? p : bind(p, requireKey && p.enabled)) };
}
// Store only the binding and model preference, never a copy of a Switch credential or endpoint.
export function forStorage(c: StoredSubagentConfig): StoredSubagentConfig {
  const strip = <T extends Connection>(p: T) => p.keySource === 'phuket-switch' ? { ...p, apiKey: '', maskedKey: '', groupName: '', baseUrl: '', models: [] } : p;
  return { ...strip(c), profiles: c.profiles.map(strip) };
}

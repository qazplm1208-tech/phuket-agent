import type { SaveSubagentRequest, DetectedSwitchGroup, SubagentConfig, SubagentConnection, SubagentConnectionInput, SubagentProfile } from '../../../shared/types';
import { MODEL_SLUG, MIN_SUBAGENT_CONTEXT_TOKENS, MAX_SUBAGENT_CONTEXT_TOKENS } from '../../../shared/constants';
import { parseSubagentBase } from '../../../shared/subagentEndpoint';

export interface Connection extends Omit<SubagentConnection, 'models'> { modelsText: string; apiKey: string; savedOrigin: string }
export interface Profile extends Connection { uid: string; id: string; savedId: string; name: string; enabled: boolean }
export const formConnection = (c: SubagentConnection): Connection => ({ keySource: c.keySource, switchProviderId: c.switchProviderId, groupName: c.groupName, maskedKey: c.maskedKey, baseUrl: c.baseUrl, protocol: c.protocol, model: c.model, reasoningEffort: c.reasoningEffort, maxContextTokens: c.maxContextTokens, notes: c.notes, modelsText: c.models.join(', '), apiKey: '', savedOrigin: c.keySource === 'manual' ? parseSubagentBase(c.baseUrl)?.origin ?? '' : '' });
const formProfile = (p: SubagentProfile): Profile => ({ ...formConnection(p), uid: `saved:${p.id}`, id: p.id, savedId: p.id, name: p.name, enabled: p.enabled });
export function formSub(c: SubagentConfig) {
  return { ...formConnection(c), profiles: c.profiles.map(formProfile), enableChunkCompaction: c.enableChunkCompaction, compactTriggerPct: c.compactTriggerPct, compactKeepRecentGroups: c.compactKeepRecentGroups, defaultMode: c.defaultMode, allowModelOverride: c.allowModelOverride, writeRules: c.writeRules, keyStorage: c.keyStorage, pythonPath: c.pythonPath ?? '', customInstructions: c.customInstructions ?? '' };
}
export type SubDraft = ReturnType<typeof formSub>;
export const independent = (): Partial<Connection> => ({ keySource: 'manual', switchProviderId: null, groupName: '', baseUrl: '', protocol: 'openai-responses', maskedKey: '', apiKey: '', savedOrigin: '', model: '', modelsText: '' });
export const groupBinding = (g: DetectedSwitchGroup): Partial<Connection> => ({ keySource: 'phuket-switch', switchProviderId: g.providerId, groupName: g.groupName, protocol: g.protocol as Connection['protocol'], baseUrl: g.baseUrl, maskedKey: g.maskedKey, apiKey: '', savedOrigin: '', model: g.model || g.models[0] || '', modelsText: g.models.join(', ') });
export function newProfile(d: SubDraft, g?: DetectedSwitchGroup): Profile {
  const stem = (g?.providerId || 'profile').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'profile';
  let id = stem, n = 1; while (id === 'default' || d.profiles.some(p => p.id.toLowerCase() === id)) id = `${stem}-${++n}`;
  return { keySource: 'manual', switchProviderId: null, baseUrl: '', protocol: 'openai-responses', groupName: '', model: '', modelsText: '', maskedKey: '', savedOrigin: '', apiKey: '', maxContextTokens: d.maxContextTokens, reasoningEffort: d.reasoningEffort, ...(g && groupBinding(g)), uid: crypto.randomUUID(), id, savedId: '', name: g?.groupName.slice(0,80) ?? '', enabled: true, notes: '' };
}
export const splitModels = (s: string) => [...new Set(s.split(/[,，\n]/).map(v => v.trim()).filter(Boolean))];
export function issue(c: Connection, keyRequired: boolean, allowEmpty = false) {
  const unconfigured = allowEmpty && c.keySource === 'manual' && ![c.baseUrl,c.model,c.modelsText,c.apiKey,c.maskedKey].some(s => s.trim());
  if (c.keySource === 'phuket-switch' && !c.switchProviderId) return '请选择一个可用的本机分组。';
  if (!unconfigured && !parseSubagentBase(c.baseUrl.trim())) return '请输入有效的 HTTP(S) 基础地址，不含账号、密码、查询参数或片段。';
  if (!unconfigured && !MODEL_SLUG.test(c.model.trim())) return '请填写有效的模型标识。';
  const models = splitModels(c.model + ',' + c.modelsText);
  if (models.length > 100 || models.some(v => !MODEL_SLUG.test(v))) return '模型目录最多包含 100 个有效标识。';
  if (c.keySource === 'manual' && (c.apiKey ? !/^[\x21-\x7e]{1,16384}$/.test(c.apiKey.trim()) : (keyRequired && !c.maskedKey) || (!!c.maskedKey && parseSubagentBase(c.baseUrl.trim())?.origin !== c.savedOrigin))) return '请填写此端点的 API 密钥。更换来源后不会沿用原密钥。';
  if (!Number.isInteger(c.maxContextTokens) || c.maxContextTokens < MIN_SUBAGENT_CONTEXT_TOKENS || c.maxContextTokens > MAX_SUBAGENT_CONTEXT_TOKENS) return '上下文上限须为 5,712 至 1,000,000 的整数。';
  return '';
}
export function source(c: Connection): SubagentConnectionInput {
  return c.keySource === 'phuket-switch' ? { keySource: c.keySource, switchProviderId: c.switchProviderId!, model: c.model.trim() } : { keySource: 'manual', baseUrl: c.baseUrl.trim(), protocol: c.protocol, model: c.model.trim(), ...(c.apiKey.trim() ? { apiKey: c.apiKey.trim() } : { keepExistingKey: !!c.maskedKey }) };
}
function connectionInput(c: Connection): SubagentConnectionInput {
  return { ...source(c), models: splitModels(c.model + ',' + c.modelsText), reasoningEffort: c.reasoningEffort, maxContextTokens: c.maxContextTokens, notes: c.notes.trim() };
}
export function subRequest(d: SubDraft, intent: 'save' | 'preview' | 'deploy'): SaveSubagentRequest {
  const requireKey = intent === 'deploy';
  const problem = issue(d, requireKey, intent === 'save'); if (problem) throw new Error(problem);
  if (![d.compactTriggerPct, d.compactKeepRecentGroups].every(Number.isInteger) || d.compactTriggerPct < 40 || d.compactTriggerPct > 95 || d.compactKeepRecentGroups < 0 || d.compactKeepRecentGroups > 20) throw new Error('压缩阈值为 40–95%，保留组数为 0–20。');
  const ids = new Set(['default']);
  const profiles = d.profiles.map(p => {
    const err = issue(p, requireKey && p.enabled); if (err) throw new Error(`Profile ${p.name || p.id}：${err}`);
    if (!p.name.trim() || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(p.id) || ids.has(p.id.toLowerCase())) throw new Error('请检查 Profile 名称与标识：标识须唯一，且不能为 default。');
    ids.add(p.id.toLowerCase()); return { ...connectionInput(p), id: p.id, name: p.name.trim(), enabled: p.enabled };
  });
  return { ...connectionInput(d), profiles, defaultMode: d.defaultMode, keyStorage: d.keySource === 'phuket-switch' ? 'mcp-env' : d.keyStorage, writeRules: d.writeRules, allowModelOverride: d.allowModelOverride, pythonPath: d.pythonPath.trim(), customInstructions: d.customInstructions.trim(), enableChunkCompaction: d.enableChunkCompaction, compactTriggerPct: d.compactTriggerPct, compactKeepRecentGroups: d.compactKeepRecentGroups };
}

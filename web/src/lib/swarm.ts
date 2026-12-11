import {
  DEFAULT_SWARM_CONTEXT_TOKENS,
  MAX_SWARM_CONTEXT_TOKENS,
  MIN_SWARM_CONTEXT_TOKENS,
  MODEL_SLUG,
} from '../../../shared/constants';
import { parseSwarmBase } from '../../../shared/swarmEndpoint';
import type {
  DetectedSwitchGroup,
  SaveSwarmRequest,
  SwarmConfig,
  SwarmProfile,
  SwarmProfileInput,
  SwarmProtocol,
  SwarmReasoningEffort,
} from '../../../shared/types';

export interface ProfileDraft {
  uid: string;
  id: string;
  savedId: string;
  name: string;
  enabled: boolean;
  keySource: 'manual' | 'phuket-switch';
  switchProviderId: string | null;
  groupName: string;
  maskedKey: string;
  hasKey: boolean;
  protocol: SwarmProtocol;
  baseUrl: string;
  model: string;
  modelsText: string;
  notes: string;
  reasoningEffort: SwarmReasoningEffort;
  maxContextTokens: number;
  apiKey: string;
  savedOrigin: string;
}

export interface SwarmDraft {
  profiles: ProfileDraft[];
  defaultProfileId: string;
  defaultRuntime: SwarmConfig['defaultRuntime'];
  defaultWorkspaceMode: SwarmConfig['defaultWorkspaceMode'];
  defaultMode: SwarmConfig['defaultMode'];
  allowedRuntimes: SwarmConfig['allowedRuntimes'];
  modelNotes: Record<string, string>;
  modelRuntimes: Record<string, SwarmConfig['defaultRuntime']>;
  openaiWebSocket: boolean;
  maxContextTokens: number;
  enableChunkCompaction: boolean;
  compactTriggerPct: number;
  compactKeepRecentGroups: number;
  writeRules: boolean;
  pythonPath: string;
  customInstructions: string;
}

export const splitModels = (s: string) =>
  [...new Set(s.split(/[,，\n]/).map(v => v.trim()).filter(Boolean))];

export function formProfile(p: SwarmProfile): ProfileDraft {
  return {
    uid: `saved:${p.id}`,
    id: p.id,
    savedId: p.id,
    name: p.name,
    enabled: p.enabled,
    keySource: p.keySource,
    switchProviderId: p.switchProviderId,
    groupName: p.groupName,
    maskedKey: p.maskedKey,
    hasKey: p.hasKey,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    model: p.model,
    modelsText: p.models.join(', '),
    notes: p.notes,
    reasoningEffort: p.reasoningEffort,
    maxContextTokens: p.maxContextTokens,
    apiKey: '',
    savedOrigin: p.keySource === 'manual' ? parseSwarmBase(p.baseUrl)?.origin ?? '' : '',
  };
}

export function formSwarm(c: SwarmConfig): SwarmDraft {
  const profiles = c.profiles.length ? c.profiles.map(formProfile) : [createEmptyProfile('default', '默认端点')];
  const defaultProfileId = profiles.some(p => p.id === c.defaultProfileId) ? c.defaultProfileId : profiles[0].id;
  return {
    profiles,
    defaultProfileId,
    defaultRuntime: c.defaultRuntime,
    defaultWorkspaceMode: c.defaultWorkspaceMode,
    defaultMode: c.defaultMode,
    allowedRuntimes: [...c.allowedRuntimes],
    modelNotes: { ...c.modelNotes },
    modelRuntimes: { ...c.modelRuntimes },
    openaiWebSocket: c.openaiWebSocket,
    maxContextTokens: c.maxContextTokens,
    enableChunkCompaction: c.enableChunkCompaction,
    compactTriggerPct: c.compactTriggerPct,
    compactKeepRecentGroups: c.compactKeepRecentGroups,
    writeRules: c.writeRules,
    pythonPath: c.pythonPath ?? '',
    customInstructions: c.customInstructions ?? '',
  };
}

export function createEmptyProfile(id = 'profile', name = ''): ProfileDraft {
  return {
    uid: crypto.randomUUID(),
    id,
    savedId: '',
    name,
    enabled: true,
    keySource: 'manual',
    switchProviderId: null,
    groupName: '',
    maskedKey: '',
    hasKey: false,
    protocol: 'openai-responses',
    baseUrl: '',
    model: '',
    modelsText: '',
    notes: '',
    reasoningEffort: 'max',
    maxContextTokens: DEFAULT_SWARM_CONTEXT_TOKENS,
    apiKey: '',
    savedOrigin: '',
  };
}

export const independentProfile = (): Partial<ProfileDraft> => ({
  keySource: 'manual',
  switchProviderId: null,
  groupName: '',
  baseUrl: '',
  protocol: 'openai-responses',
  maskedKey: '',
  hasKey: false,
  apiKey: '',
  savedOrigin: '',
  model: '',
  modelsText: '',
});

export const groupBinding = (g: DetectedSwitchGroup): Partial<ProfileDraft> => ({
  keySource: 'phuket-switch',
  switchProviderId: g.providerId,
  groupName: g.groupName,
  protocol: (g.protocol as SwarmProtocol) || 'openai-responses',
  baseUrl: g.baseUrl,
  maskedKey: g.maskedKey,
  hasKey: g.hasKey,
  apiKey: '',
  savedOrigin: '',
  model: g.model || g.models[0] || '',
  modelsText: g.models.join(', '),
});

export function newProfileFromDraft(d: SwarmDraft, g?: DetectedSwitchGroup): ProfileDraft {
  const stem = (g?.providerId || 'profile').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'profile';
  let id = stem;
  let n = 1;
  while (d.profiles.some(p => p.id.toLowerCase() === id)) id = `${stem}-${++n}`;
  return {
    ...createEmptyProfile(id, g?.groupName.slice(0, 80) ?? ''),
    maxContextTokens: d.maxContextTokens,
    ...(g && groupBinding(g)),
  };
}

export function profileIssue(p: ProfileDraft, keyRequired: boolean, allowEmpty = false): string {
  const unconfigured =
    allowEmpty &&
    p.keySource === 'manual' &&
    ![p.baseUrl, p.model, p.modelsText, p.apiKey, p.maskedKey].some(s => s.trim());
  if (p.keySource === 'phuket-switch' && !p.switchProviderId) return '请选择一个可用的本机 Phuket Switch 分组。';
  if (!unconfigured && !parseSwarmBase(p.baseUrl.trim())) {
    return '请输入有效的 HTTP(S) 基础地址，不含账号、密码、查询参数或片段。';
  }
  if (!unconfigured && !MODEL_SLUG.test(p.model.trim())) return '请填写有效的默认模型标识。';
  const models = splitModels(p.model + ',' + p.modelsText);
  if (models.length > 100 || models.some(v => !MODEL_SLUG.test(v))) return '可选模型目录最多包含 100 个有效标识。';
  if (
    p.keySource === 'manual' &&
    (p.apiKey
      ? !/^[\x21-\x7e]{1,16384}$/.test(p.apiKey.trim())
      : (keyRequired && !p.hasKey && !p.maskedKey) ||
        (!!p.maskedKey && parseSwarmBase(p.baseUrl.trim())?.origin !== p.savedOrigin))
  ) {
    return '请填写此端点的 API 密钥。更换域名来源后不会沿用原密钥。';
  }
  if (
    !Number.isInteger(p.maxContextTokens) ||
    p.maxContextTokens < MIN_SWARM_CONTEXT_TOKENS ||
    p.maxContextTokens > MAX_SWARM_CONTEXT_TOKENS
  ) {
    return `上下文上限须为 ${MIN_SWARM_CONTEXT_TOKENS.toLocaleString('zh-CN')} 至 ${MAX_SWARM_CONTEXT_TOKENS.toLocaleString('zh-CN')} 的整数。`;
  }
  return '';
}

export function toProfileInput(p: ProfileDraft): SwarmProfileInput {
  const models = splitModels(p.model + ',' + p.modelsText);
  if (p.keySource === 'phuket-switch') {
    return {
      id: p.id.trim(),
      name: p.name.trim() || p.groupName || p.id.trim(),
      enabled: p.enabled,
      keySource: 'phuket-switch',
      switchProviderId: p.switchProviderId,
      model: p.model.trim(),
      models,
      reasoningEffort: p.reasoningEffort,
      maxContextTokens: p.maxContextTokens,
      notes: p.notes.trim(),
    };
  }
  return {
    id: p.id.trim(),
    name: p.name.trim() || p.id.trim(),
    enabled: p.enabled,
    keySource: 'manual',
    baseUrl: p.baseUrl.trim(),
    protocol: p.protocol,
    model: p.model.trim(),
    models,
    reasoningEffort: p.reasoningEffort,
    maxContextTokens: p.maxContextTokens,
    notes: p.notes.trim(),
    ...(p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : { keepExistingKey: p.hasKey || !!p.maskedKey }),
  };
}

export function swarmRequest(d: SwarmDraft, intent: 'save' | 'preview' | 'deploy'): SaveSwarmRequest {
  const requireKey = intent === 'deploy';
  if (
    !Number.isInteger(d.maxContextTokens) ||
    d.maxContextTokens < MIN_SWARM_CONTEXT_TOKENS ||
    d.maxContextTokens > MAX_SWARM_CONTEXT_TOKENS
  ) {
    throw new Error('默认上下文上限须为 5,712 至 1,000,000 的整数。');
  }
  if (
    ![d.compactTriggerPct, d.compactKeepRecentGroups].every(Number.isInteger) ||
    d.compactTriggerPct < 40 ||
    d.compactTriggerPct > 95 ||
    d.compactKeepRecentGroups < 0 ||
    d.compactKeepRecentGroups > 20
  ) {
    throw new Error('分段压缩触发阈值为 40–95%，保留最近交互组数为 0–20。');
  }
  if (!d.allowedRuntimes.length) throw new Error('至少需要启用一个 Worker 运行器。');
  if (Object.keys(d.modelRuntimes).length > 60 || Object.keys(d.modelNotes).length > 60) {
    throw new Error('单模型运行器绑定和说明各最多 60 项。');
  }
  const seen = new Set<string>();
  const profiles = d.profiles.map(p => {
    const id = p.id.trim();
    if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || seen.has(id.toLowerCase())) {
      throw new Error(`Profile 标识「${id || '空'}」无效或重复。`);
    }
    seen.add(id.toLowerCase());
    const allowEmpty = intent === 'save' && d.profiles.length === 1 && id === d.defaultProfileId;
    const err = profileIssue(p, requireKey && (p.enabled || id === d.defaultProfileId), allowEmpty);
    if (err) throw new Error(`Profile ${p.name || id}：${err}`);
    return toProfileInput(p);
  });
  return {
    profiles,
    defaultProfileId: profiles.some(p => p.id === d.defaultProfileId) ? d.defaultProfileId : profiles[0]?.id ?? 'default',
    defaultRuntime: d.allowedRuntimes.includes(d.defaultRuntime) ? d.defaultRuntime : d.allowedRuntimes[0],
    defaultWorkspaceMode: d.defaultWorkspaceMode,
    defaultMode: d.defaultMode,
    allowedRuntimes: d.allowedRuntimes,
    modelNotes: d.modelNotes,
    modelRuntimes: d.modelRuntimes,
    openaiWebSocket: d.openaiWebSocket,
    maxContextTokens: d.maxContextTokens,
    enableChunkCompaction: d.enableChunkCompaction,
    compactTriggerPct: d.compactTriggerPct,
    compactKeepRecentGroups: d.compactKeepRecentGroups,
    writeRules: d.writeRules,
    pythonPath: d.pythonPath.trim(),
    customInstructions: d.customInstructions.trim(),
  };
}

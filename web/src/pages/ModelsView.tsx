import { useMemo, useState } from 'react';
import {
  Activity,
  Cable,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Database,
  KeyRound,
  Layers3,
  LockKeyhole,
  Plus,
  RefreshCw,
  Save,
  Star,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  MAX_SWARM_CONTEXT_TOKENS,
  MIN_SWARM_CONTEXT_TOKENS,
  SWARM_VERSION,
} from '../../../shared/constants';
import type {
  DetectedSwitchGroup,
  LocalSwitchStatus,
  SwarmMode,
  SwarmRuntimeType,
  SwarmStatus,
  SwarmTestResult,
  SwarmWorkspaceMode,
} from '../../../shared/types';
import { api, useAction } from '../lib/api';
import { mask, nf, protocols, runtimeFullNames, workspaceModes } from '../lib/display';
import {
  formSwarm,
  groupBinding,
  newProfileFromDraft,
  profileIssue,
  swarmRequest,
  type ProfileDraft,
  type SwarmDraft,
} from '../lib/swarm';
import { ModelBindingsPanel } from '../components/ModelBindingsPanel';
import { ProfileFields } from '../components/ProfileFields';
import { Badge, Btn, Field, IconBtn, Modal, Notice, PageHead, Section, Toggle } from '../components/ui';

export function ModelsView({
  active,
  status,
  local,
  accept,
  refreshGroups,
  notify,
}: {
  active: boolean;
  status: SwarmStatus;
  local?: LocalSwitchStatus;
  accept: (s: SwarmStatus) => void;
  refreshGroups: () => void;
  notify: (s: string) => void;
}) {
  const savedDraft = useMemo(() => formSwarm(status.config), [status.config]);
  const [draft, setDraft] = useState<SwarmDraft | null>(null);
  const d = draft ?? savedDraft;
  const [expandedUid, setExpandedUid] = useState<string>(() => {
    const def = savedDraft.profiles.find(p => p.id === savedDraft.defaultProfileId) ?? savedDraft.profiles[0];
    return def?.uid ?? '';
  });
  const [testResult, setTestResult] = useState<SwarmTestResult | null>(null);
  const [testTarget, setTestTarget] = useState<string>('');
  const action = useAction();
  const busy = !!action.busy;
  const groups = local?.installed ? local.groups : [];

  const defaultProfile = d.profiles.find(p => p.id === d.defaultProfileId) ?? d.profiles[0];

  const patch = (v: Partial<SwarmDraft>) =>
    setDraft(old => {
      const next = { ...(old ?? savedDraft), ...v };
      return JSON.stringify(next) === JSON.stringify(savedDraft) ? null : next;
    });

  function patchProfile(uid: string, v: Partial<ProfileDraft>) {
    patch({
      profiles: d.profiles.map(p => (p.uid === uid ? { ...p, ...v } : p)),
    });
  }

  function bindAsDefault(g: DetectedSwitchGroup) {
    if (!defaultProfile) return;
    const updated = d.profiles.map(p =>
      p.id === d.defaultProfileId
        ? { ...p, ...groupBinding(g), name: g.groupName.slice(0, 80), enabled: true }
        : p,
    );
    patch({ profiles: updated });
    setExpandedUid(defaultProfile.uid);
    notify(`默认分组已切换为 ${g.groupName}，点击「保存配置」生效`);
  }

  function importGroupProfile(g: DetectedSwitchGroup) {
    if (d.profiles.length >= 20) {
      notify('最多可配置 20 个分组 Profile');
      return;
    }
    const created = newProfileFromDraft(d, g);
    patch({ profiles: [...d.profiles, created] });
    setExpandedUid(created.uid);
    notify(`已导入分组 ${g.groupName} 为 Profile，记得保存配置`);
  }

  function addManualProfile() {
    if (d.profiles.length >= 20) {
      notify('最多可配置 20 个分组 Profile');
      return;
    }
    const created = newProfileFromDraft(d);
    patch({ profiles: [...d.profiles, created] });
    setExpandedUid(created.uid);
  }

  function removeProfile(p: ProfileDraft) {
    if (d.profiles.length <= 1) return;
    const remaining = d.profiles.filter(item => item.uid !== p.uid);
    const nextDefault = d.defaultProfileId === p.id ? remaining[0].id : d.defaultProfileId;
    patch({ profiles: remaining, defaultProfileId: nextDefault });
  }

  function toggleRuntime(id: SwarmRuntimeType) {
    const allowed = d.allowedRuntimes.includes(id)
      ? d.allowedRuntimes.filter(r => r !== id)
      : [...d.allowedRuntimes, id];
    if (!allowed.length) return;
    patch({
      allowedRuntimes: allowed,
      defaultRuntime: allowed.includes(d.defaultRuntime) ? d.defaultRuntime : allowed[0],
      modelRuntimes: Object.fromEntries(
        Object.entries(d.modelRuntimes).filter(([, rt]) => allowed.includes(rt)),
      ),
    });
  }

  function saveConfig() {
    const submitted = draft;
    void action.run('保存配置', async () => {
      const next = await api('PUT /api/swarm', swarmRequest(d, 'save'));
      accept(next);
      // Keep edits made while PUT was in flight.
      setDraft(current => (current === submitted ? null : current));
      notify('模型与引擎配置已保存');
    });
  }

  function refreshModels() {
    void action.run('刷新模型列表', async () => {
      const res = await api('POST /api/swarm/refresh-models', {});
      accept(res.status);
      refreshGroups();
      setDraft(old => {
        if (!old) return null;
        const byId = new Map(res.status.config.profiles.map(p => [p.id.toLowerCase(), p]));
        const profiles = old.profiles.map(p => {
          const fresh = p.savedId ? byId.get(p.savedId.toLowerCase()) : undefined;
          return fresh ? { ...p, modelsText: fresh.models.join(', ') } : p;
        });
        const next = { ...old, profiles };
        return JSON.stringify(next) === JSON.stringify(formSwarm(res.status.config)) ? null : next;
      });
      if (res.addedModels.length > 0) {
        const preview = res.addedModels.slice(0, 2).join('、');
        const suffix = res.addedModels.length > 2 ? ' 等' : '';
        notify(`已刷新模型列表（新增 ${preview}${suffix}）`);
      } else if (res.updatedCount > 0) {
        notify(`已刷新模型列表（更新 ${res.updatedCount} 个分组）`);
      } else if (res.errors.length > 0 && res.refreshedProfiles.length === 0) {
        notify(`未能从上游拉取模型列表（${res.errors.length} 个分组连接失败）`);
      } else if (res.refreshedProfiles.length === 0) {
        notify('当前没有可刷新的启用分组');
      } else {
        notify('模型列表已是最新');
      }
    });
  }

  function runTest(target: ProfileDraft | null, upstream: boolean) {
    void action.run(upstream ? '测试上游连接' : '本机握手测试', async () => {
      const p = target ?? defaultProfile;
      if (p && upstream) {
        const err = profileIssue(p, true, false);
        if (err) throw new Error(err);
      }
      const isSavedUnmodified = p && p.savedId && !draft;
      const req = isSavedUnmodified
        ? { profileId: p.savedId, testUpstream: upstream, pythonPath: d.pythonPath.trim() }
        : p
          ? p.keySource === 'manual' && !p.apiKey.trim() && p.savedId
            ? { profileId: p.savedId, testUpstream: upstream, pythonPath: d.pythonPath.trim() }
            : {
                protocol: p.protocol,
                baseUrl: p.baseUrl.trim(),
                model: p.model.trim(),
                keySource: p.keySource,
                switchProviderId: p.keySource === 'phuket-switch' ? p.switchProviderId : null,
                ...(p.keySource === 'manual' && p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
                testUpstream: upstream,
                pythonPath: d.pythonPath.trim(),
              }
          : { testUpstream: false, pythonPath: d.pythonPath.trim() };

      setTestTarget(p ? `${p.name || p.id} (${p.model || '未指定模型'})` : 'MCP 握手');
      setTestResult(await api('POST /api/swarm/test', req));
    });
  }

  if (!active) return null;

  return (
    <div className="page">
      <PageHead
        title="模型与引擎"
        detail={`phuket-swarm  /  v${SWARM_VERSION}  ·  Profiles, WebSocket & Worker Runtimes`}
        icon={Cpu}
        badge={draft ? <Badge tone="amber">未保存</Badge> : undefined}
        action={
          <div className="row wrap">
            <Btn icon={RefreshCw} disabled={busy} onClick={refreshModels}>
              刷新模型
            </Btn>
            <Btn icon={Activity} disabled={busy} onClick={() => runTest(defaultProfile ?? null, false)}>
              本机握手
            </Btn>
            <Btn icon={Cable} disabled={busy} onClick={() => runTest(defaultProfile ?? null, true)}>
              测试连接
            </Btn>
            <Btn icon={Save} tone="primary" disabled={busy || !draft} onClick={saveConfig}>
              保存配置
            </Btn>
          </div>
        }
      />

      <div className="overview-strip">
        <div>
          <small>默认分组 / 模型</small>
          <b className="mono">{defaultProfile?.model || '待配置'}</b>
        </div>
        <div>
          <small>Responses 传输通道</small>
          <b>
            <Badge tone={d.openaiWebSocket ? 'good' : ''} dot>
              {d.openaiWebSocket ? 'WebSocket 默认开启' : 'HTTP SSE'}
            </Badge>
          </b>
        </div>
        <div>
          <small>默认运行器</small>
          <b className="mono">{runtimeFullNames[d.defaultRuntime]}</b>
        </div>
        <div>
          <small>已配置 Profiles</small>
          <b>
            {d.profiles.filter(p => p.enabled).length}
            <em> / {d.profiles.length} 启用</em>
          </b>
        </div>
      </div>

      {action.error && <Notice error>{action.error}</Notice>}
      {busy && (
        <div className="muted" role="status">
          {action.busy}中…
        </div>
      )}

      {/* 1. Phuket Switch One-Click Sync Strip */}
      <Section
        title="Phuket Switch 本机分组一键同步"
        sub="只读读取本机 Phuket Switch 分组，无需手动复制 API Key，一键设为默认或导入为多模型 Profile。"
        action={
          <div className="row">
            <Badge tone={local?.installed ? 'good' : ''} dot>
              {local?.installed ? `${groups.length} 个分组` : '独立端点模式'}
            </Badge>
            <IconBtn icon={RefreshCw} label="刷新本机分组" onClick={refreshGroups} />
          </div>
        }
      >
        {groups.length ? (
          <div className="group-grid">
            {groups.map(g => {
              const isDefaultBound =
                defaultProfile?.keySource === 'phuket-switch' &&
                defaultProfile.switchProviderId === g.providerId;
              const isImported = d.profiles.some(
                p => p.keySource === 'phuket-switch' && p.switchProviderId === g.providerId,
              );
              return (
                <article
                  className={'group-card' + (isDefaultBound ? ' selected' : '')}
                  key={g.providerId}
                >
                  <div className="group-heading">
                    <span className="tile">
                      <Database size={16} aria-hidden />
                    </span>
                    <strong>{g.groupName}</strong>
                  </div>
                  <div className="row wrap">
                    <Badge tone="good">
                      <LockKeyhole size={10} aria-hidden />
                      Switch 只读
                    </Badge>
                    <Badge>{protocols[g.protocol as keyof typeof protocols] || g.protocol || '未知协议'}</Badge>
                    {!g.supported && <Badge tone="amber">暂不支持</Badge>}
                  </div>
                  <div className="group-meta">
                    <span>
                      <Layers3 size={13} aria-hidden />
                      {g.models.length} 个模型
                    </span>
                    <span>
                      <KeyRound size={13} aria-hidden />
                      <code>{mask(g.maskedKey)}</code>
                    </span>
                  </div>
                  <footer className="group-actions">
                    <Btn
                      size="sm"
                      icon={Check}
                      disabled={busy || !g.supported || !g.hasKey || isDefaultBound}
                      onClick={() => bindAsDefault(g)}
                    >
                      {isDefaultBound ? '当前默认' : '设为默认'}
                    </Btn>
                    <Btn
                      size="sm"
                      icon={Plus}
                      disabled={busy || !g.supported || !g.hasKey}
                      onClick={() => importGroupProfile(g)}
                    >
                      {isImported ? '再次导入' : '导入 Profile'}
                    </Btn>
                  </footer>
                </article>
              );
            })}
          </div>
        ) : (
          <Notice>
            未检测到本机 Phuket Switch 分组，当前处于独立端点模式；您可以直接在下方添加任意 OpenAI / Anthropic / Gemini 兼容端点。
          </Notice>
        )}
      </Section>

      {/* 2. Profiles & Default Endpoint Studio */}
      <Section
        title="默认配置与扩展分组 Profile"
        sub="支持跨供应商与多协议混编；点击任意卡片展开编辑或单独测试连接。"
        action={
          <Btn icon={Plus} disabled={busy || d.profiles.length >= 20} onClick={addManualProfile}>
            新增 Profile
          </Btn>
        }
      >
        <div className="profile-list">
          {d.profiles.map(p => {
            const isDefault = p.id === d.defaultProfileId;
            const isOpen = expandedUid === p.uid;
            return (
              <article className={'profile-card' + (isDefault ? ' is-default' : '')} key={p.uid}>
                <div
                  className="profile-card-head"
                  role="button"
                  tabIndex={0}
                  aria-expanded={isOpen}
                  onClick={() => setExpandedUid(isOpen ? '' : p.uid)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setExpandedUid(isOpen ? '' : p.uid);
                    }
                  }}
                >
                  <div className="row wrap">
                    <b>{p.name || '未命名 Profile'}</b>
                    <code>{p.id}</code>
                    {isDefault && (
                      <Badge tone="good">
                        <Star size={10} aria-hidden />
                        默认
                      </Badge>
                    )}
                    <Badge>{protocols[p.protocol]}</Badge>
                    {p.model && <Badge tone="runtime">{p.model}</Badge>}
                    {p.keySource === 'phuket-switch' && <Badge tone="good">Switch</Badge>}
                    {!p.enabled && <Badge>已停用</Badge>}
                  </div>
                  <div className="row">
                    <Btn
                      size="sm"
                      icon={Cable}
                      disabled={busy}
                      onClick={e => {
                        e.stopPropagation();
                        runTest(p, true);
                      }}
                    >
                      测试连接
                    </Btn>
                    {isOpen ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
                  </div>
                </div>

                {isOpen && (
                  <div className="profile-card-body">
                    <div className="fields">
                      <Field label="Profile 名称">
                        <input
                          value={p.name}
                          maxLength={80}
                          placeholder="例如：主力编码 / 前端专用"
                          onChange={e => patchProfile(p.uid, { name: e.target.value })}
                        />
                      </Field>
                      <Field label="Profile 标识">
                        <input
                          className="mono"
                          value={p.id}
                          maxLength={64}
                          readOnly={!!p.savedId || isDefault}
                          onChange={e => patchProfile(p.uid, { id: e.target.value })}
                        />
                      </Field>
                    </div>

                    <ProfileFields p={p} groups={groups} patch={v => patchProfile(p.uid, v)} />

                    <div className="spread wrap">
                      <div className="row wrap">
                        <Toggle
                          label="启用此 Profile"
                          checked={p.enabled}
                          disabled={isDefault}
                          change={v => patchProfile(p.uid, { enabled: v })}
                        />
                      </div>
                      <div className="row">
                        {!isDefault && (
                          <Btn
                            size="sm"
                            icon={Star}
                            disabled={busy}
                            onClick={() => patch({ defaultProfileId: p.id })}
                          >
                            设为默认 Profile
                          </Btn>
                        )}
                        {d.profiles.length > 1 && (
                          <Btn
                            size="sm"
                            tone="danger"
                            icon={Trash2}
                            disabled={busy}
                            aria-label={`移除 Profile ${p.name || p.id}`}
                            onClick={() => removeProfile(p)}
                          >
                            移除
                          </Btn>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </Section>

      {/* 3. Engine Transport, Context & Compaction Controls */}
      <Section
        title="引擎传输与上下文预算"
        sub="控制 OpenAI Responses 持久 WebSocket 传输、默认 Worker 工作区隔离策略及自动分段压缩。"
        action={
          <Badge tone={d.openaiWebSocket ? 'good' : ''}>
            <Zap size={11} aria-hidden />
            {d.openaiWebSocket ? 'WS 持久连接' : 'HTTP SSE'}
          </Badge>
        }
      >
        <Toggle
          name="openaiWebSocket"
          label="OpenAI Responses WebSocket（默认开启）"
          checked={d.openaiWebSocket}
          change={v => patch({ openaiWebSocket: v })}
          hint="启用持久 WebSocket 连接池以显著降低多轮工具调用延迟，遇到不支持端点或握手异常时自动无缝回退 HTTP SSE。"
        />

        <div className="fields thirds">
          <Field label="默认运行器">
            <select
              value={d.defaultRuntime}
              onChange={e => patch({ defaultRuntime: e.target.value as SwarmRuntimeType })}
            >
              {d.allowedRuntimes.map(r => (
                <option key={r} value={r}>
                  {runtimeFullNames[r]} ({r})
                </option>
              ))}
            </select>
          </Field>
          <Field label="默认工作区模式">
            <select
              value={d.defaultWorkspaceMode}
              onChange={e => patch({ defaultWorkspaceMode: e.target.value as SwarmWorkspaceMode })}
            >
              {Object.entries(workspaceModes).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="默认执行权限">
            <select
              value={d.defaultMode}
              onChange={e => patch({ defaultMode: e.target.value as SwarmMode })}
            >
              <option value="edit">可编辑 · edit</option>
              <option value="readonly">只读审查 · readonly</option>
            </select>
          </Field>
        </div>

        <Toggle
          name="enableChunkCompaction"
          label="自动上下文分段压缩（Chunk Compaction）"
          checked={d.enableChunkCompaction}
          change={v => patch({ enableChunkCompaction: v })}
          hint="长对话接近上下文预算时自动归档早期轮次摘要，保持高缓存命中并防止上下文溢出。"
        />

        <div className="fields thirds inset">
          <Field label="全局默认上下文上限（词元）">
            <input
              type="number"
              min={MIN_SWARM_CONTEXT_TOKENS}
              max={MAX_SWARM_CONTEXT_TOKENS}
              value={d.maxContextTokens || ''}
              onChange={e => patch({ maxContextTokens: +e.target.value })}
            />
          </Field>
          <Field label="压缩触发阈值（%）">
            <input
              type="number"
              name="compactTriggerPct"
              min={40}
              max={95}
              disabled={!d.enableChunkCompaction}
              value={d.compactTriggerPct || ''}
              onChange={e => patch({ compactTriggerPct: +e.target.value })}
            />
          </Field>
          <Field label="保留最近交互组数">
            <input
              type="number"
              name="compactKeepRecentGroups"
              min={0}
              max={20}
              disabled={!d.enableChunkCompaction}
              value={d.compactKeepRecentGroups}
              onChange={e => patch({ compactKeepRecentGroups: +e.target.value })}
            />
          </Field>
        </div>

        <Field label="全局蜂群补充指令（选填）" hint="写入托管规则并同步给协调器参考，最多 8192 字符。">
          <textarea
            rows={3}
            maxLength={8192}
            value={d.customInstructions}
            placeholder="例如：代码变更必须附带测试结果；前端改动需提供亮暗主题截图验收。"
            onChange={e => patch({ customInstructions: e.target.value })}
          />
        </Field>
      </Section>

      {/* 4. Worker Runtimes Availability */}
      <Section
        title="Worker 运行器可用性"
        sub="原生引擎内置全套蜂群工具；外部 CLI（Codex / Claude Code / DSH）将在拉起时自动注入同一套 phuket-swarm MCP 共享留言板。"
      >
        <div className="runtime-grid" role="group" aria-label="允许的运行器">
          {status.runtimes.map(rt => {
            const allowed = d.allowedRuntimes.includes(rt.id);
            return (
              <label
                key={rt.id}
                className={'runtime-card' + (rt.available ? '' : ' unavailable')}
              >
                <input
                  type="checkbox"
                  value={rt.id}
                  checked={allowed}
                  disabled={allowed && d.allowedRuntimes.length === 1}
                  onChange={() => toggleRuntime(rt.id)}
                />
                <span className="runtime-name">
                  <b>{rt.name}</b>
                  <code>{rt.executable || rt.id}</code>
                </span>
                <Badge tone={rt.available ? 'good' : allowed ? 'amber' : ''} dot>
                  {rt.available ? '已就绪' : allowed ? '未检测到 CLI' : '未检测到'}
                </Badge>
              </label>
            );
          })}
        </div>
      </Section>

      {/* 5. Model Routing & Notes */}
      <ModelBindingsPanel draft={d} groups={groups} patch={patch} />

      {/* Connection Test Result Modal */}
      {testResult && (
        <Modal
          title="连接与握手诊断结果"
          eyebrow={testTarget || 'phuket-swarm'}
          close={() => setTestResult(null)}
          footer={<Btn onClick={() => setTestResult(null)}>关闭</Btn>}
        >
          <div className="row wrap">
            <Badge tone={testResult.ok ? 'good' : 'amber'} dot>
              {testResult.ok ? '连接就绪' : '需要检查'}
            </Badge>
            <Badge>{testResult.latencyMs} ms 总耗时</Badge>
            {testResult.handshakeLatencyMs != null && (
              <Badge>{testResult.handshakeLatencyMs} ms 握手</Badge>
            )}
          </div>
          <dl className="facts">
            <div>
              <dt>Python</dt>
              <dd>
                <code>{testResult.pythonExecutable || '—'}</code>{' '}
                {testResult.pythonVersion ? `(v${testResult.pythonVersion})` : ''}
              </dd>
            </div>
            <div>
              <dt>MCP Server</dt>
              <dd>
                <code>phuket-swarm {testResult.serverVersion ? `v${testResult.serverVersion}` : ''}</code>
              </dd>
            </div>
            <div>
              <dt>已暴露工具 ({testResult.toolsCount})</dt>
              <dd>
                <code>{testResult.tools.join(' · ') || '—'}</code>
              </dd>
            </div>
            <div>
              <dt>生效模型 / 协议</dt>
              <dd>
                <code>{testResult.effectiveModel || '—'}</code> · {protocols[testResult.effectiveProtocol] || testResult.effectiveProtocol}
              </dd>
            </div>
            <div>
              <dt>上游连通性</dt>
              <dd>
                {testResult.upstreamOk == null ? (
                  '未请求（仅本机握手）'
                ) : testResult.upstreamOk ? (
                  <Badge tone="good" dot>
                    上游端点可用
                  </Badge>
                ) : (
                  <Badge tone="bad" dot>
                    上游不可用
                  </Badge>
                )}
              </dd>
            </div>
          </dl>
          {(testResult.error || testResult.upstreamError) && (
            <Notice error>{[testResult.error, testResult.upstreamError].filter(Boolean).join(' · ')}</Notice>
          )}
        </Modal>
      )}
    </div>
  );
}

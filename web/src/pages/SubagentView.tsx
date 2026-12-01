import { useEffect, useMemo, useState } from 'react';
import { Activity, Cable, Layers3, Network, PackagePlus, Save } from 'lucide-react';
import type { DetectedSwitchGroup, LocalSwitchStatus, SubagentDiffPreview, SubagentHarnessId, SubagentStatus, SubagentTestResult } from '../../../shared/types';
import { SUBAGENT_VERSION } from '../../../shared/constants';
import { api, useAction } from '../lib/api';
import { formSub, groupBinding, issue, newProfile, source, subRequest, type SubDraft } from '../lib/subagent';
import { ConnectionFields } from '../components/ConnectionFields';
import { DetectedGroups } from '../components/DetectedGroups';
import { DiffModal } from '../components/Deployment';
import { SubagentHarnessPanel } from '../components/SubagentHarnessPanel';
import { SubagentProfilesPanel } from '../components/SubagentProfilesPanel';
import { Badge, Btn, Field, Modal, Notice, PageHead, Section, Tabs, Toggle } from '../components/ui';

const tabs = [['connection','默认端点'],['profiles','跨分组 Profile'],['clients','客户端部署'],['diagnostics','诊断']] as const;
export function SubagentView({ active, status, local, accept, refresh, notify, overview }: { active: boolean; status: SubagentStatus; local?: LocalSwitchStatus; accept: (s: SubagentStatus) => void; refresh: () => void; notify: (s: string) => void; overview: number }) {
  const [tab, setTab] = useState<typeof tabs[number][0]>('connection'), [draft, set] = useState<SubDraft | null>(null);
  const savedDraft = useMemo(() => formSub(status.config), [status.config]);
  const d = draft ?? savedDraft;
  const [targets, select] = useState<SubagentHarnessId[]>(() => status.harnesses.filter(h => status.config.targets[h.id] || h.installed).map(h => h.id));
  const [diff, setDiff] = useState<{ preview: SubagentDiffPreview; apply: boolean } | null>(null);
  const [test, setTest] = useState<SubagentTestResult | null>(null), [probe, setProbe] = useState('');
  const action = useAction(), busy = !!action.busy, groups = local?.installed ? local.groups : [];
  useEffect(() => { setTab('connection'); }, [overview]);
  const patch = (v: Partial<SubDraft>) => set(old => {
    const next = { ...(old ?? savedDraft), ...v };
    return JSON.stringify(next) === JSON.stringify(savedDraft) ? null : next;
  });
  function add(g?: DetectedSwitchGroup) {
    if (d.profiles.length >= 20) { notify('最多可添加 20 个 Profile'); return; }
    patch({ profiles: [...d.profiles, newProfile(d, g)] }); setTab('profiles');
  }
  function save() { void action.run('保存配置', async () => {
    accept(await api('PUT /api/subagent', subRequest(d, 'save'))); set(null); notify('子代理配置已保存；客户端需另行部署');
  }); }
  function preview(apply: boolean) { void action.run('生成差异', async () => { const req = { ...subRequest(d, apply ? 'deploy' : 'preview'), targets }; setDiff({ preview: await api('POST /api/subagent/preview-diff', req), apply }); }); }
  function installed(s: SubagentStatus) { accept(s); set(null); select(s.harnesses.filter(h => h.installed || s.config.targets[h.id]).map(h => h.id)); }
  function apply() { void action.run('部署', async () => { const r = await api('POST /api/subagent/apply', { ...subRequest(d, 'deploy'), targets }); installed(r.status); setDiff(null); notify(`已部署 · ${r.system.changedPaths.length} 个文件变更`); }); }
  function diagnose(upstream: boolean) { void action.run('测试连接', async () => {
    const problem = !probe && issue(d, upstream); if (problem) throw new Error(problem);
    const { keepExistingKey: _, ...endpoint } = source(d);
    setTest(await api('POST /api/subagent/test', { ...(probe ? { profileId: probe } : endpoint), testUpstream: upstream, pythonPath: d.pythonPath.trim() }));
  }); }
  if (!active) return null;
  return <><PageHead title="子代理" detail={`gpt-astra-subagent  /  v${SUBAGENT_VERSION}`} icon={Layers3} action={<div className="row wrap"><Btn icon={PackagePlus} disabled={busy} onClick={() => setTab('clients')}>客户端部署</Btn>{draft && <Badge tone="amber">未保存</Badge>}<Btn icon={Save} tone="primary" disabled={busy || !draft} onClick={save}>保存配置</Btn></div>}/>
    <div className="overview-strip"><div><small>默认端点</small><b>{d.keySource === 'phuket-switch' ? d.groupName || '本机分组' : '独立端点'}</b></div><div><small>默认模型</small><b className="mono">{d.model || '待配置'}</b></div><div><small>已部署客户端</small><b>{status.harnesses.filter(h => h.installed).length}<em> / {status.harnesses.length}</em></b></div></div>
    <Tabs label="子代理工作区" panelId="subagent-panel" items={tabs} value={tab} change={setTab}/>{action.error && !diff && <Notice error>{action.error}</Notice>}{busy && !diff && <div className="muted" role="status">{action.busy}中…</div>}
    <div id="subagent-panel" role="tabpanel" aria-labelledby={`subagent-panel-${tab}`} tabIndex={0}><fieldset disabled={busy} className="editor">{tab === 'connection' ? <>
      <DetectedGroups groups={groups} selected={d.switchProviderId} bind={g => { patch(groupBinding(g)); notify(`默认端点已选为 ${g.groupName}，配置尚未保存`); }} add={add} refresh={refresh}/>
      <Section title="默认连接" sub="OpenAI / Anthropic 兼容端点" action={<Badge>{d.keySource === 'manual' ? '手动配置' : '只读绑定'}</Badge>}><ConnectionFields c={d} groups={groups} patch={patch}/><div className="fields"><Field label="执行模式"><select value={d.defaultMode} onChange={e => patch({ defaultMode: e.target.value as SubDraft['defaultMode'] })}><option value="edit">可编辑 · edit</option><option value="readonly">只读 · readonly</option></select></Field><Field label="密钥存储"><select disabled={d.keySource !== 'manual'} value={d.keySource === 'manual' ? d.keyStorage : 'mcp-env'} onChange={e => patch({ keyStorage: e.target.value as SubDraft['keyStorage'] })}><option value="mcp-env">客户端 MCP 环境</option><option value="user-env" disabled={!/Win/i.test(window.phuketDesktop?.platform ?? navigator.platform)}>Windows 用户环境变量</option></select></Field></div></Section>
      <Section title="上下文与执行规则"><Toggle label="分段压缩" name="enableChunkCompaction" checked={d.enableChunkCompaction} change={v => patch({ enableChunkCompaction: v })}/>{d.enableChunkCompaction && <div className="fields inset"><Field label="压缩触发阈值（%）"><input type="number" name="compactTriggerPct" min={40} max={95} value={d.compactTriggerPct || ''} onChange={e => patch({ compactTriggerPct: +e.target.value })}/></Field><Field label="保留最近交互组数"><input type="number" name="compactKeepRecentGroups" min={0} max={20} value={d.compactKeepRecentGroups} onChange={e => patch({ compactKeepRecentGroups: +e.target.value })}/></Field></div>}
        <Toggle label="允许任务覆盖默认模型" checked={d.allowModelOverride} change={v => patch({ allowModelOverride: v })}/><Toggle label="写入客户端规则" hint="开工前先与主代理核对范围、接口与交付要求。" checked={d.writeRules} change={v => patch({ writeRules: v })}/><Field label="补充规则"><textarea maxLength={8192} value={d.customInstructions} onChange={e => patch({ customInstructions: e.target.value })}/></Field></Section>
    </> : tab === 'profiles' ? <SubagentProfilesPanel profiles={d.profiles} groups={groups} add={add} remove={uid => patch({ profiles: d.profiles.filter(p => p.uid !== uid) })} patch={(uid, v) => patch({ profiles: d.profiles.map(p => p.uid === uid ? { ...p, ...v } : p) })}/> : tab === 'clients' ? <SubagentHarnessPanel items={status.harnesses} targets={targets} select={select} busy={busy} diff={() => preview(false)} deploy={() => preview(true)} remove={removeRules => void action.run('卸载', async () => { const r = await api('POST /api/subagent/remove', { targets, removeRules }); accept(r.status); select([]); notify('已卸载所选客户端'); })}/> : <Section title="连接诊断" sub="本机 MCP 握手不会请求模型服务；上游测试会向所选端点读取模型目录。"><div className="fields"><Field label="Python 解释器" hint={status.python.executable ?? '需要 Python 3.10+'}><input className="mono" value={d.pythonPath} placeholder="自动检测" onChange={e => patch({ pythonPath: e.target.value })}/></Field><Field label="测试连接"><select value={probe} onChange={e => setProbe(e.target.value)}><option value="">当前默认端点（草稿）</option>{status.config.profiles.map(p => <option key={p.id} value={p.id}>{p.name} · 已保存</option>)}</select></Field></div><div className="actions"><Btn icon={Activity} onClick={() => diagnose(false)}>本机握手</Btn><Btn icon={Cable} onClick={() => diagnose(true)}>测试上游连接</Btn></div><dl className="facts"><div><dt>运行时脚本</dt><dd><code>{status.runtimeScriptPath}</code></dd></div><div><dt>用户密钥环境</dt><dd>{status.userEnvHasKey ? '已配置' : '未配置'}</dd></div></dl></Section>}</fieldset></div>
    {diff && <DiffModal {...diff.preview} apply={diff.apply ? apply : undefined} close={() => setDiff(null)} busy={busy} error={action.error}/>}
    {test && <Modal title="子代理诊断结果" close={() => setTest(null)}><div className="row"><Network size={18}/><Badge tone={test.ok ? 'good' : 'amber'}>{test.ok ? '连接就绪' : '需要检查'}</Badge><small>{test.latencyMs} ms</small></div><dl className="facts">{Object.entries({ 'Python': test.pythonExecutable, '模型': test.effectiveModel, '协议': test.effectiveProtocol, 'MCP 版本': test.serverVersion, '工具': test.tools.join(' · '), '上游': test.upstreamOk == null ? '未请求' : test.upstreamOk ? '可用' : '不可用' }).map(([k,v]) => <div key={k}><dt>{k}</dt><dd>{v || '—'}</dd></div>)}</dl>{(test.error || test.upstreamError) && <Notice error>{[test.error, test.upstreamError].filter(Boolean).join(' · ')}</Notice>}</Modal>}
  </>;
}

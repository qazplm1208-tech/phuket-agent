import { useState } from 'react';
import { Activity, Save, Workflow } from 'lucide-react';
import type { HarnessConfig, HarnessDiffPreview, HarnessRuntimeType, HarnessStatus, HarnessTestResult, LocalSwitchStatus, SaveHarnessRequest, SubagentHarnessId } from '../../../shared/types';
import { HARNESS_RESOURCE_ID, MODEL_SLUG } from '../../../shared/constants';
import { api, useAction } from '../lib/api';
import { safe } from '../lib/display';
import { DiffModal } from '../components/Deployment';
import { HarnessBoardBusPanel } from '../components/HarnessBoardBusPanel';
import { HarnessClientsPanel } from '../components/HarnessClientsPanel';
import { HarnessModelsPanel } from '../components/HarnessModelsPanel';
import { HarnessPolicies } from '../components/HarnessPolicies';
import { Badge, Btn, Field, Modal, Notice, PageHead, Section, Tabs, Toggle } from '../components/ui';

const tabs = [['runtime','运行环境'],['models','模型绑定'],['policy','协作策略'],['monitor','协作监控'],['clients','客户端部署']] as const;
function request(c: HarnessConfig): SaveHarnessRequest {
  const { agents: _a, targets: _t, preview: _p, updatedAt: _u, ...v } = c;
  if (v.stewardModel && !MODEL_SLUG.test(v.stewardModel)) throw new Error('总管模型标识无效。');
  const seen = new Set<string>();
  for (const r of v.defaultConflictResources) {
    if (!HARNESS_RESOURCE_ID.test(r.resource) || seen.has(r.resource) || !r.description.trim() || r.matchKeywords.length > 12 || r.matchKeywords.some(k => k.length < 2 || k.length > 80)) throw new Error('请检查冲突资源：标识须唯一（2–64 位），填写原因，最多 12 个关键词（各 2–80 字）。');
    seen.add(r.resource);
  }
  if (Object.keys(v.modelRuntimes).length > 60 || Object.keys(v.modelNotes).length > 60) throw new Error('模型说明与运行器绑定各最多 60 项。');
  if (!Number.isInteger(v.maxPeerMessagesPerTurn) || v.maxPeerMessagesPerTurn < 1 || v.maxPeerMessagesPerTurn > 12 || !Number.isInteger(v.maxMessagesPerPair) || v.maxMessagesPerPair < 1 || v.maxMessagesPerPair > 10) throw new Error('每轮消息上限为 1–12，每对代理消息上限为 1–10。');
  return v;
}
export function HarnessView({ status: s, local, active, accept, notify }: { status: HarnessStatus; local?: LocalSwitchStatus; active: boolean; accept: (s: HarnessStatus) => void; notify: (s: string) => void }) {
  const [draft, setDraft] = useState<HarnessConfig | null>(null), d = draft ?? s.config;
  const [tab, setTab] = useState<typeof tabs[number][0]>('runtime');
  const [targets, select] = useState<SubagentHarnessId[]>(() => s.clients.filter(c => s.config.targets[c.id] || c.installed).map(c => c.id));
  const [diff, setDiff] = useState<{ result: HarnessDiffPreview; apply: boolean } | null>(null), [test, setTest] = useState<HarnessTestResult | null>(null);
  const action = useAction(), busy = !!action.busy, groups = local?.installed ? local.groups : [];
  const patch = (p: Partial<HarnessConfig>) => setDraft(old => ({ ...(old ?? s.config), ...p }));
  function runtime(id: HarnessRuntimeType) {
    const allowed = d.allowedRuntimes.includes(id) ? d.allowedRuntimes.filter(r => r !== id) : [...d.allowedRuntimes, id];
    if (!allowed.length) return;
    patch({ allowedRuntimes: allowed, defaultRuntime: allowed.includes(d.defaultRuntime) ? d.defaultRuntime : allowed[0],
      stewardRuntime: d.stewardRuntime && allowed.includes(d.stewardRuntime) ? d.stewardRuntime : '', modelRuntimes: Object.fromEntries(Object.entries(d.modelRuntimes).filter(([,r]) => allowed.includes(r))) });
  }
  function saved(v: HarnessStatus) {
    accept(v);
    // Model bindings stay editable during a save. Only clear the draft that was submitted.
    setDraft(current => current === draft ? null : current);
  }
  function preview(apply: boolean) { void action.run('生成差异', async () => { setDiff({ result: await api('POST /api/harness/preview-diff', { ...request(d), targets }), apply }); }); }
  if (!active) return null;
  return <><PageHead icon={Workflow} title="多代理编排" preview detail={`phuket-harness  /  ${s.version}`} action={<Btn icon={Save} tone="primary" disabled={busy || !draft} onClick={() => void action.run('保存配置', async () => { saved(await api('PUT /api/harness', request(d))); notify('编排配置已保存'); })}>保存配置</Btn>}/>
    <div className="overview-strip"><div><small>编排状态</small><b>{d.enabled ? '已启用' : '未启用'}{draft && <Badge tone="amber">未保存</Badge>}</b></div><div><small>默认运行器</small><b className="mono">{d.defaultRuntime}</b></div><div><small>项目层级</small><b>{d.enableCategorySteward ? '两层 / 三层' : '两层'}</b></div></div>
    <Tabs label="编排工作区" panelId="harness-panel" value={tab} items={tabs} change={setTab}/>{action.error && !diff && <Notice error>{action.error}</Notice>}{busy && !diff && <div className="muted" role="status">{action.busy}中…</div>}
    <div id="harness-panel" role="tabpanel" aria-labelledby={`harness-panel-${tab}`} tabIndex={0}><fieldset className="editor" disabled={busy && tab !== 'models'}>{tab === 'runtime' ? <Section title="编排环境"><Toggle label="启用多代理编排" checked={d.enabled} change={v => patch({ enabled: v })} hint="由主代理按任务命名专家，分配模型、运行器与工作区。"/>
      <h3 id="allowed-runtimes">允许的运行器</h3><div className="runtime-grid" role="group" aria-labelledby="allowed-runtimes">{s.runtimes.map(r => {
        const allowed = d.allowedRuntimes.includes(r.id), statusId = `runtime-status-${r.id}`;
        return <label className={r.available ? 'runtime' : 'runtime unavailable'} key={r.id}>
          <input type="checkbox" value={r.id} aria-labelledby={`runtime-${r.id}`} aria-describedby={statusId} checked={allowed} disabled={allowed && d.allowedRuntimes.length === 1} onChange={() => runtime(r.id)}/>
          <span className="runtime-name"><b id={`runtime-${r.id}`}>{r.name}</b><code>{r.id}</code></span>
          <Badge id={statusId} tone={r.available ? 'good' : allowed ? 'amber' : ''}>{r.available ? '已就绪' : allowed ? '未检测到 CLI' : '未检测到'}</Badge>
        </label>;
      })}</div>
    <div className="fields"><Field label="默认运行器"><select value={d.defaultRuntime} onChange={e => patch({ defaultRuntime: e.target.value as HarnessRuntimeType })}>{d.allowedRuntimes.map(r => <option key={r}>{r}</option>)}</select></Field><Field label="工作区模式"><select value={d.defaultWorkspaceMode} onChange={e => patch({ defaultWorkspaceMode: e.target.value as HarnessConfig['defaultWorkspaceMode'] })}><option value="dedicated">独立目录</option><option value="worktree">Git worktree</option><option value="shared">共享工作区</option></select></Field><Field label="默认执行模式"><select value={d.defaultMode} onChange={e => patch({ defaultMode: e.target.value as HarnessConfig['defaultMode'] })}><option value="edit">可编辑</option><option value="readonly">只读</option></select></Field><Field label="默认工作区"><input className="mono" value={d.defaultWorkspace} maxLength={4096} placeholder="调用方工作区" onChange={e => patch({ defaultWorkspace: e.target.value })}/></Field></div></Section> : tab === 'models' ? <HarnessModelsPanel config={d} profiles={s.availableProfiles} groups={groups} patch={patch}/> : tab === 'policy' ? <HarnessPolicies d={d} profiles={s.availableProfiles} preview={safe(s.strictPromptPreview)} patch={patch}/> : tab === 'monitor' ? <HarnessBoardBusPanel notify={notify}/> : <><HarnessClientsPanel items={s.clients} targets={targets} select={select} busy={busy} diff={() => preview(false)} deploy={() => preview(true)} remove={removeRules => void action.run('卸载', async () => { const r = await api('POST /api/harness/remove', { targets, removeRules }); accept(r.status); select([]); notify('已卸载所选客户端'); })}><Toggle label="写入规则与 Skill" checked={d.writeRules} change={v => patch({ writeRules: v })}/></HarnessClientsPanel>
    <Section title="运行时诊断" action={<Btn icon={Activity} onClick={() => void action.run('诊断', async () => setTest(await api('POST /api/harness/test', {})))}>测试握手</Btn>}><code className="path">{s.runtimeScriptPath}</code></Section></>}</fieldset></div>
    {diff && <DiffModal {...diff.result} close={() => setDiff(null)} busy={busy} error={action.error} apply={diff.apply ? () => void action.run('部署', async () => { const r = await api('POST /api/harness/apply', { ...request(d), targets }); saved(r.status); setDiff(null); notify(`已部署 · ${r.system.changedPaths.length} 个文件变更`); }) : undefined}/>}
    {test && <Modal title="编排诊断结果" close={() => setTest(null)}><Badge tone={test.ok ? 'good' : 'amber'}>{test.ok ? '握手完成' : '需要检查'}</Badge><dl className="facts"><div><dt>Python</dt><dd>{test.pythonExecutable || '—'}</dd></div><div><dt>耗时</dt><dd>{test.latencyMs} ms</dd></div><div><dt>工具 · {test.toolsCount}</dt><dd>{test.tools.join(' · ') || '—'}</dd></div></dl>{test.agents.map(a => <p key={a.agentId}>{a.roleName} · {a.harnessType} · {a.issue || '就绪'}</p>)}{test.error && <Notice error>{test.error}</Notice>}</Modal>}
  </>;
}

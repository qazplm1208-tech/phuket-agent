import { useEffect, useState, type ReactNode } from 'react';
import { Activity, RefreshCw, Trash2 } from 'lucide-react';
import type { HarnessBoardSnapshot, HarnessBusSnapshot } from '../../../shared/types';
import { api, useAction, useLoad } from '../lib/api';
import { safe, time } from '../lib/display';
import { Badge, Btn, Empty, Field, Loading, Modal, Notice, Section, Tabs } from './ui';

const tabs = [['board','冲突留言板'],['feed','分区总管汇报流'],['bus','直连总线'],['log','工作日志']] as const;
const kinds = { dispatch_brief: '派单提示词', delivery_report: '交付说明', blocker_escalation: '卡点上报', steward_digest: '总控汇总' };
function Stream({ title, children, empty }: { title: string; children: ReactNode[]; empty: string }) {
  return <section className="stream"><h3>{title} <Badge>{children.length}</Badge></h3>{children.length ? <ul>{children}</ul> : <p className="muted">{empty}</p>}</section>;
}
function Board({ b }: { b: HarnessBoardSnapshot }) {
  const queues = [...new Set([...Object.keys(b.queues).filter(k => b.queues[k].length), ...Object.keys(b.pendingTurns)])];
  const empty = !b.activeNotices.length && !queues.length && !b.potentialConflicts.length && !b.recentEvents.length;
  return <>{!!b.watchCategories?.length && <div className="chips watch" aria-label="定向关注跨板"><b>定向关注跨板:</b>{b.watchCategories.map(c => <Badge key={c} tone="good">{safe(c)}</Badge>)}</div>}
    {empty ? <div className="board-empty"><b><Activity size={16} aria-hidden/>暂无留言板记录</b><dl>{['占用留言','FIFO 队列','潜在冲突资源','最近事件'].map(label => <div key={label}><dt>{label}</dt><dd>0</dd></div>)}</dl></div> : <>
    <Stream title="占用留言" empty="当前没有资源被占用。">{b.activeNotices.map(n => <li key={n.resource}><div className="row"><b>{safe(n.resource)}</b><Badge tone="amber">{n.executed ? '已执行' : '占用中'}</Badge><small>{time(n.postedAt)}</small></div>{safe(n.holderRole || n.holderAgent)} · <code>{safe(n.commandSummary)}</code></li>)}</Stream>
    <Stream title="FIFO 队列" empty="没有排队或到号通知。">{queues.map(k => <li key={k}><b>{safe(k)}</b>{b.pendingTurns[k] && <p>到号待认领：{safe(b.pendingTurns[k].roleName || b.pendingTurns[k].agentId)}</p>}<ol>{b.queues[k]?.map((q,i) => <li key={i}>{safe(q.roleName || q.agentId)} · {safe(q.commandSummary)} <small>{time(q.enqueuedAt)}</small></li>)}</ol></li>)}</Stream>
    <Stream title="潜在冲突资源" empty="尚未登记冲突资源。">{b.potentialConflicts.map((r,i) => <li key={i}><b>{safe(r.resource)}</b><p>{safe(r.description)}</p>{r.matchKeywords.map((k,i) => <Badge key={i}>{safe(k)}</Badge>)}</li>)}</Stream>
    <Stream title="最近事件" empty="暂无留言板事件。">{b.recentEvents.slice().reverse().map((e,i) => <li key={i}><Badge>{safe(e.type)}</Badge> <b>{safe(e.resource)}</b> · {safe(e.agentId)} <small>{time(e.createdAt)}</small><p>{safe(e.detail)}</p></li>)}</Stream></>}</>;
}
function Bus({ d }: { d: HarnessBusSnapshot }) {
  const names = { contract_query: '契约询问', contract_answer: '契约回复', handoff: '交付交接', blocker: '卡点' };
  return <><Stream title="对话成员" empty="暂无成员。">{d.peers.map((p,i) => <li key={i}><b>{safe(p.roleName || p.agentId)}</b> <Badge>{p.status}</Badge><p>{safe(p.responsibility)}</p><code>{p.harnessType} · {safe(p.workspace)}</code></li>)}</Stream><Stream title="直连消息" empty="暂无直连消息。">{d.messages.slice().reverse().map((m,i) => <li key={i}><Badge>{names[m.kind]}</Badge> {safe(m.fromAgent)} → {safe(m.toAgent)} <small>{time(m.createdAt)}</small><p><b>{safe(m.subject)}</b></p>{safe(m.body)}</li>)}</Stream></>;
}
function Worklogs({ d }: { d: HarnessBusSnapshot }) {
  const [agent, select] = useState(''); const id = d.worklogAgents.some(a => a.agentId === agent) ? agent : '';
  const log = useLoad(id ? `${d.teamId}/${id}` : null, s => api('GET /api/harness/worklogs', { teamId: d.teamId, agentId: id, limit: 20 }, s), 12000);
  return !d.worklogAgents.length ? <Empty>当前对话暂无工作日志</Empty> : <><Field label="查阅代理"><select value={id} onChange={e => select(e.target.value)}><option value="">选择代理</option>{d.worklogAgents.map(a => <option key={a.agentId} value={a.agentId}>{safe(a.roleName || a.agentId)} · {a.roundsCount} 轮</option>)}</select></Field>{id && (log.error ? <Notice error retry={log.reload}>{log.error}</Notice> : !log.data ? <Loading/> : <Stream title={`最近轮次 / 共 ${log.data.totalRounds} 轮`} empty="暂无记录。">{log.data.entries.map((e,i) => <li key={i}><Badge>第 {e.roundNumber} 轮</Badge> <b>{safe(e.taskSummary)}</b> <small>{time(e.createdAt)}</small><p>{safe(e.howImplemented)}</p>{e.filesChanged.map((f,i) => <code className="path" key={i}>{safe(f)}</code>)}{e.commandsRun.map((c,i) => <div key={i}><code>{safe(c.command)}</code> · 退出码 {c.exitCode ?? '—'}</div>)}</li>)}</Stream>)}</>;
}
export function HarnessBoardBusPanel({ notify }: { notify: (s: string) => void }) {
  const [scope, setScope] = useState({ teamId: '', category: '' }), [tab, setTab] = useState<typeof tabs[number][0]>('board');
  const [confirm, ask] = useState<'category' | 'team' | null>(null); const action = useAction();
  const bus = useLoad(JSON.stringify(scope), s => api('GET /api/harness/bus', { teamId: scope.teamId || undefined, category: scope.category || undefined }, s), confirm || action.busy ? 0 : 12000), d = bus.data;
  useEffect(() => { if (!scope.teamId && d?.conversations[0]) setScope({ teamId: d.conversations[0].teamId, category: '' }); }, [scope.teamId, d]);
  const category = scope.category;
  function clear() {
    if (!d || !confirm) return;
    const teamId = d.teamId, part = confirm === 'category' ? category : undefined;
    if (confirm === 'category' && (!part || !d.categories.some(c => c.category === part))) return;
    void action.run('清空', async () => { await api('DELETE /api/harness/bus', { teamId, ...(part && { category: part }) }); ask(null); setScope({ teamId, category: part || '' }); bus.reload(); notify(part ? `已清空分类 ${part}` : '已清空当前对话'); });
  }
  return <Section title="协作监控" sub="按对话隔离 · 项目子类别" action={<Btn icon={RefreshCw} aria-label="刷新监控" disabled={bus.loading} onClick={bus.reload}>刷新</Btn>}>
    {bus.error && <Notice error retry={bus.reload}>{bus.error}</Notice>}{!d ? !bus.error && <Loading/> : <><h3>对话</h3>{d.conversations.length ? <div className="conversation-grid">{d.conversations.map(c => <button className="conversation" key={c.teamId} aria-pressed={c.teamId === d.teamId} onClick={() => setScope({ teamId: c.teamId, category: '' })}><b>{safe(c.title)}</b><code>{safe(c.teamId)}</code><span className="chips"><Badge>{c.peerCount} 位成员</Badge><Badge>{c.messageCount} 消息</Badge><Badge tone={c.activeNoticeCount ? 'amber' : ''}>{c.activeNoticeCount} 占用</Badge></span><small>{time(c.updatedAt)}</small></button>)}</div> : <Empty icon={Activity}>暂无协作对话</Empty>}
    <h3>项目子类别</h3><div className="category-list" role="group" aria-label="项目子类别"><button className="chip" aria-pressed={!category} onClick={() => setScope({ teamId: d.teamId, category: '' })}>根级</button>{d.categories.map(c => <button className="chip" key={c.category} aria-pressed={category === c.category} onClick={() => setScope({ teamId: d.teamId, category: c.category })}><b>{safe(c.category)}</b><Badge tone={c.stewardAgentId ? 'good' : ''}>{c.stewardAgentId ? '分区总管' : '两层'}</Badge><small>{c.activeNoticeCount} 占用 · {c.blockerCount} 卡点</small></button>)}</div>
    <Tabs label="协作监控视图" panelId="monitor-panel" items={tabs} value={tab} change={setTab}/><div id="monitor-panel" role="tabpanel" aria-labelledby={`monitor-panel-${tab}`} tabIndex={0}>{tab === 'board' ? <Board b={d.board}/> : tab === 'bus' ? <Bus d={d}/> : tab === 'log' ? <Worklogs key={d.teamId} d={d}/> : <Stream title="分区总管汇报流" empty={category ? '本分类暂无汇报。' : '选择一个项目子类别查看汇报。'}>{d.stewardFeed.map((e,i) => <li key={i}><Badge tone={e.kind === 'blocker_escalation' ? 'amber' : 'good'}>{kinds[e.kind]}</Badge> <b>{safe(e.roleName || e.agentId)}</b> <small>{time(e.createdAt)}</small><p>{safe(e.summary)}</p></li>)}</Stream>}</div>
    <div className="actions">{category && <Btn icon={Trash2} onClick={() => ask('category')}>清空当前分类</Btn>}<Btn tone="ghost" icon={Trash2} disabled={!d.conversations.some(c => c.teamId === d.teamId)} onClick={() => ask('team')}>清空整个对话</Btn></div></>}
    {confirm && d && <Modal title={confirm === 'category' ? '清空当前分类？' : '清空整个对话？'} close={() => ask(null)} busy={!!action.busy} footer={<><Btn disabled={!!action.busy} onClick={() => ask(null)}>取消</Btn><Btn tone="danger" disabled={!!action.busy} onClick={clear}>确认清空</Btn></>}><p>{confirm === 'category' ? `仅移除「${safe(category)}」的留言板、汇报和分类元数据。根级与其他分类不变。` : `移除对话「${safe(d.conversationTitle)}」及其所有分类的留言、消息和日志。其他对话不变。`}</p>{action.error && <Notice error>{action.error}</Notice>}</Modal>}
  </Section>;
}

import { useMemo, useState } from 'react';
import { ChartNoAxesColumn, RefreshCw } from 'lucide-react';
import type { SubagentSessionUsage as Session, SubagentUsageSource as Source } from '../../../shared/types';
import { api, useLoad } from '../lib/api';
import { nf, time } from '../lib/display';
import { Badge, Empty, IconBtn, Loading, Notice, PageHead, Section, Tabs } from '../components/ui';

const sources = [['all','全部'],['subagent','子代理'],['harness','多代理编排（预览版）']] as const;
const dims = [['profile','Profile'],['agentId','代理'],['teamId','团队']] as const;
function sums(rows: Session[]) { return rows.reduce((a,s) => ({ input: a.input+s.inputTokens, output: a.output+s.outputTokens, cached: a.cached+s.cachedTokens, total: a.total+s.totalTokens, turns: a.turns+s.turns, sessions: a.sessions+1 }), { input: 0, output: 0, cached: 0, total: 0, turns: 0, sessions: 0 }); }
function group(rows: Session[], key: (s: Session) => string) { const map = new Map<string, Session[]>(); for (const r of rows) { const k = key(r); if (!map.has(k)) map.set(k,[]); map.get(k)!.push(r); } return [...map].map(([id,v]) => ({ id, ...sums(v) })).sort((a,b) => b.total-a.total); }
const pct = (n: number, d: number) => (d ? Math.min(100, 100*n/d) : 0).toFixed(1) + '%';
function Ledger({ rows, label }: { rows: ReturnType<typeof group>; label: string }) {
  return rows.length ? <div className="table-scroll"><table><thead><tr><th>{label}</th>{['会话','输入','输出','合计','缓存命中'].map(t => <th className="num" key={t}>{t}</th>)}</tr></thead><tbody>{rows.map(r => <tr key={r.id}><td>{r.id}</td>{[r.sessions,r.input,r.output,r.total].map((v,i) => <td className="num" key={i}>{nf.format(v)}</td>)}<td className="num">{pct(r.cached,r.input)}</td></tr>)}</tbody></table></div> : <Empty>暂无用量记录</Empty>;
}
function Daily({ rows }: { rows: Session[] }) {
  const days = Array.from({ length: 7 }, (_,i) => { const t = new Date(); t.setDate(t.getDate()-6+i); return { key: t.toLocaleDateString('sv-SE'), label: `${t.getMonth()+1}/${t.getDate()}`, subagent: 0, harness: 0 }; });
  for (const s of rows) { const day = s.updatedAt && days.find(d => d.key === new Date(s.updatedAt!).toLocaleDateString('sv-SE')); if (day) day[s.source ?? 'subagent'] += s.totalTokens; }
  const peak = Math.max(1,...days.map(d => d.subagent+d.harness));
  return <div className="plot"><div className="plot-head"><span>词元</span><div className="legend"><span><i/>子代理</span><span><i/>多代理编排</span></div></div><svg viewBox="0 0 700 132" role="img" aria-label="最近七日按会话最后活动日期归集的词元"><g className="grid-lines">{[14,58,102].map(y => <line x1="0" x2="700" y1={y} y2={y} key={y}/>)}</g>{days.map((d,i) => { const a = d.subagent*84/peak, b = d.harness*84/peak; return <g key={d.key}><title>{d.key} · 子代理 {nf.format(d.subagent)} · 多代理编排 {nf.format(d.harness)}</title><rect className="bar-a" x={i*100+33} y={102-a} width="34" height={a}/><rect className="bar-b" x={i*100+33} y={102-a-b} width="34" height={b}/><text x={i*100+50} y="124" textAnchor="middle">{d.label}</text></g>; })}</svg></div>;
}
export function UsageView() {
  const load = useLoad('usage', s => api('GET /api/subagent/usage', undefined, s), 30000), [source, setSource] = useState<Source | 'all'>('all'), [dim, setDim] = useState<typeof dims[number][0]>('profile');
  const rows = useMemo(() => (load.data?.sessions ?? []).filter(s => source === 'all' || (s.source ?? 'subagent') === source), [load.data, source]);
  const total = sums(rows);
  return <><PageHead title="用量" detail="本地账本 / Usage ledger" icon={ChartNoAxesColumn} action={<IconBtn icon={RefreshCw} label="刷新用量" disabled={load.loading} onClick={load.reload}/>}/><Tabs segments label="用量来源" items={sources} value={source} change={setSource}/>
    {load.error && <Notice error retry={load.reload}>{load.error}</Notice>}{!load.data ? !load.error && <Loading/> : <><div className="kpis">{[['总词元', nf.format(total.total)],['会话数', nf.format(total.sessions)],['交互轮次', nf.format(total.turns)],['缓存命中率', pct(total.cached,total.input)]].map(([k,v]) => <div key={k}><small>{k}</small><strong>{v}</strong></div>)}</div>
    <Section title="每日用量" sub="按会话最后活动日期归集累计词元；不重复计入 Worker。" action={<Badge>近 7 日</Badge>}><Daily rows={rows}/></Section>
    <Section title="模型明细" action={<small>更新时间 {time(load.data.updatedAt)}</small>}><Ledger rows={group(rows, s => s.model+(s.protocol ? ' · '+s.protocol : ''))} label="模型 / 协议"/></Section>
    <Section title="分组明细" action={<Tabs segments label="分组维度" items={dims} value={dim} change={setDim}/>}><Ledger rows={group(rows, s => s[dim] || (dim === 'profile' ? 'default' : '未指定'))} label={dims.find(d => d[0] === dim)![1]}/></Section></>}
  </>;
}

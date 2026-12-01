import { Check, Database, KeyRound, Layers3, LockKeyhole, Plus, RefreshCw } from 'lucide-react';
import type { DetectedSwitchGroup } from '../../../shared/types';
import { mask, protocols } from '../lib/display';
import { Badge, Btn, IconBtn, Section } from './ui';

export function DetectedGroups({ groups, selected, bind, add, refresh, compact }: { groups: readonly DetectedSwitchGroup[]; selected?: string | null; bind?: (g: DetectedSwitchGroup) => void; add?: (g: DetectedSwitchGroup) => void; refresh?: () => void; compact?: boolean }) {
  if (!groups.length) return null;
  const count = <Badge tone="good" dot>{groups.length} 个分组</Badge>;
  const cards = <div className="group-grid">{groups.map(g => <article className={'group-card' + (selected === g.providerId ? ' selected' : '')} key={g.providerId}>
    <div className="group-heading"><span className="tile"><Database size={17}/></span><strong>{g.groupName}</strong></div>
    <div className="row wrap"><Badge tone="good"><LockKeyhole size={10}/>来自本机 Phuket Switch（只读）</Badge><Badge>{protocols[g.protocol as keyof typeof protocols] || g.protocol || '未知协议'}</Badge>{!g.supported && <Badge tone="amber">暂不支持</Badge>}</div>
    <div className="group-meta"><span><Layers3 size={13}/>{g.models.length} 个模型</span><span><KeyRound size={13}/><code>{mask(g.maskedKey)}</code></span></div>
    {bind && add && <footer className="group-actions"><Btn icon={Check} disabled={!g.supported || !g.hasKey || selected === g.providerId} onClick={() => bind(g)}>{selected === g.providerId ? '当前默认' : '设为默认'}</Btn><Btn icon={Plus} disabled={!g.supported || !g.hasKey} onClick={() => add(g)}>添加为 Profile</Btn></footer>}
  </article>)}</div>;
  if (compact) return <details className="disclosure group-disclosure"><summary>本机分组 {count}</summary>{cards}</details>;
  return <Section title="本机分组" action={<div className="row">{count}{refresh && <IconBtn icon={RefreshCw} label="刷新分组" onClick={refresh}/>}</div>}>{cards}</Section>;
}

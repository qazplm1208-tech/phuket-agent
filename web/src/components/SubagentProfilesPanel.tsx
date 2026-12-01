import { Plus, Trash2 } from 'lucide-react';
import type { DetectedSwitchGroup } from '../../../shared/types';
import type { Profile } from '../lib/subagent';
import { ConnectionFields } from './ConnectionFields';
import { Badge, Btn, Empty, Field, IconBtn, Section, Toggle } from './ui';
export function SubagentProfilesPanel({ profiles, groups, patch, add, remove }: { profiles: Profile[]; groups: readonly DetectedSwitchGroup[]; patch: (uid: string, p: Partial<Profile>) => void; add: () => void; remove: (uid: string) => void }) {
  return <Section title="跨分组 Profile" sub="按任务切换端点、模型与上下文预算。部署时保存到本机。" action={<Btn icon={Plus} disabled={profiles.length >= 20} onClick={add}>添加 Profile</Btn>}>
    {!profiles.length && <Empty>暂无跨分组 Profile</Empty>}{profiles.map((p, i) => <details className="disclosure" key={p.uid} open={!p.savedId || undefined}><summary><span><Badge>#{i + 1}</Badge> {p.name || '新 Profile'} <code>{p.id}</code></span><Badge tone={p.enabled ? 'good' : ''}>{p.enabled ? '启用' : '停用'}</Badge></summary><div className="disclosure-body"><div className="fields"><Field label="名称"><input value={p.name} maxLength={80} onChange={e => patch(p.uid, { name: e.target.value })}/></Field><Field label="Profile 标识"><input className="mono" value={p.id} maxLength={64} readOnly={!!p.savedId} onChange={e => patch(p.uid, { id: e.target.value })}/></Field></div>
    <ConnectionFields c={p} patch={v => patch(p.uid, v)} groups={groups}/><Field label="用途说明"><input maxLength={200} value={p.notes} onChange={e => patch(p.uid, { notes: e.target.value })}/></Field><div className="spread"><Toggle label="启用此 Profile" checked={p.enabled} change={v => patch(p.uid, { enabled: v })}/><IconBtn icon={Trash2} label={`移除 Profile ${p.name || p.id}`} onClick={() => remove(p.uid)}/></div></div></details>)}</Section>;
}

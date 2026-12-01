import { useId, useState } from 'react';
import { MODEL_SLUG } from '../../../shared/constants';
import type { DetectedSwitchGroup, HarnessConfig, HarnessProfileSummary, HarnessRuntimeType } from '../../../shared/types';
import { DetectedGroups } from './DetectedGroups';
import { Badge, Field, Section } from './ui';

interface Props { config: HarnessConfig; profiles: HarnessProfileSummary[]; groups: readonly DetectedSwitchGroup[]; patch: (p: Partial<HarnessConfig>) => void }
export function HarnessModelsPanel({ config: d, profiles, groups, patch }: Props) {
  const [model, setModel] = useState(''), listId = useId();
  const keys = [...new Set([...profiles.flatMap(p => [p.model, ...p.models]), ...groups.filter(g => g.supported).flatMap(g => g.models), ...Object.keys(d.modelNotes), ...Object.keys(d.modelRuntimes)])].filter(Boolean);
  const valid = (k: string) => MODEL_SLUG.test(k) && !['prototype','constructor','__proto__'].includes(k.toLowerCase());
  function bindingFields(id: string, profile: boolean) {
    const binding = Object.keys(d.modelRuntimes).find(k => k.toLowerCase() === id.toLowerCase()) ?? id;
    const key = Object.keys(d.modelNotes).find(k => k.toLowerCase() === id.toLowerCase()) ?? id;
    return <div className="fields"><Field label={profile ? 'Profile 运行器' : '模型运行器'}><select disabled={!valid(id)} value={Object.hasOwn(d.modelRuntimes, binding) ? d.modelRuntimes[binding] : ''} onChange={e => {
      const next = { ...d.modelRuntimes }; if (e.target.value) next[binding] = e.target.value as HarnessRuntimeType; else delete next[binding]; patch({ modelRuntimes: next });
    }}><option value="">{profile ? `沿用全局 · ${d.defaultRuntime}` : '沿用 Profile / 全局默认'}</option>{d.allowedRuntimes.map(r => <option key={r}>{r}</option>)}</select></Field>
    <Field label={profile ? 'Profile 短说明' : '模型短说明'}><input disabled={!valid(id)} maxLength={200} placeholder="选填" value={Object.hasOwn(d.modelNotes, key) ? d.modelNotes[key] : ''} onChange={e => { const next = { ...d.modelNotes }; if (e.target.value) next[key] = e.target.value; else delete next[key]; patch({ modelNotes: next }); }}/></Field></div>;
  }
  return <><DetectedGroups compact groups={groups}/><Section title="模型与运行器" sub="主代理按任务自由选模。单模型绑定优先于 Profile，未绑定时沿用全局默认。">
    {profiles.map(p => <div className="binding" key={p.id}><div className="row"><b>{p.isDefault ? '默认 Profile' : p.name}</b><Badge>{p.id}</Badge></div><div className="chips">{[...new Set([p.model,...p.models])].filter(Boolean).map(m => <button key={m} className="chip" onClick={() => setModel(m)}>{m}</button>)}</div>{bindingFields(p.id, true)}</div>)}
    <h3>单模型配置</h3><div className="chips">{[...new Set([...Object.keys(d.modelNotes), ...Object.keys(d.modelRuntimes)])].filter(id => !profiles.some(p => p.id === id)).map(id => <button className="chip" key={id} onClick={() => setModel(id)}>{id}</button>)}</div>
    <Field label="模型标识" hint={model && !valid(model) ? '请输入有效的模型标识。' : undefined}><input className="mono" list={listId} maxLength={256} placeholder="选择或输入模型" value={model} onChange={e => setModel(e.target.value)}/></Field><datalist id={listId}>{keys.map(m => <option key={m} value={m}/>)}</datalist>{bindingFields(model.trim(), false)}</Section></>;
}

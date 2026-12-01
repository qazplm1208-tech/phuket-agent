import { useId } from 'react';
import type { DetectedSwitchGroup, SubagentProtocol } from '../../../shared/types';
import { mask, protocols } from '../lib/display';
import { groupBinding, independent, splitModels, type Connection } from '../lib/subagent';
import { Field } from './ui';
export function ConnectionFields({ c, patch, groups }: { c: Connection; patch: (p: Partial<Connection>) => void; groups: readonly DetectedSwitchGroup[] }) {
  const id = useId(), bound = c.keySource === 'phuket-switch';
  const options = groups.filter(g => g.supported && g.hasKey);
  return <div className="fields"><Field label="凭据来源"><select value={bound ? c.switchProviderId ?? '' : ''} onChange={e => { const g = options.find(g => g.providerId === e.target.value); patch(g ? groupBinding(g) : independent()); }}>
    <option value="">手动端点 · manual</option>{bound && c.switchProviderId && !options.some(g => g.providerId === c.switchProviderId) && <option value={c.switchProviderId}>绑定的分组不可用</option>}{options.map(g => <option key={g.providerId} value={g.providerId}>{g.groupName} · phuket-switch</option>)}</select></Field>
    <Field label="协议"><select value={c.protocol} disabled={bound} onChange={e => patch({ protocol: e.target.value as SubagentProtocol })}>{Object.entries(protocols).map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select></Field>
    <Field label="基础地址"><input type="url" className="mono" readOnly={bound} value={c.baseUrl} placeholder="https://api.openai.com/v1" spellCheck={false} maxLength={4096} onChange={e => { const v = e.target.value; patch({ baseUrl: v, ...(URL.parse(v)?.origin !== URL.parse(c.baseUrl)?.origin && { apiKey: '' }) }); }}/></Field>
    <Field label="API 密钥">{bound ? <input readOnly value={mask(c.maskedKey) + ' · 只读引用'}/> : <input type="password" autoComplete="new-password" spellCheck={false} maxLength={16384} value={c.apiKey} placeholder={c.maskedKey && URL.parse(c.baseUrl)?.origin === c.savedOrigin ? '沿用已保存密钥 ' + mask(c.maskedKey) : '输入此端点的密钥'} onChange={e => patch({ apiKey: e.target.value })}/>}</Field>
    <Field label="默认模型">{bound && splitModels(c.modelsText).length ? <select value={c.model} onChange={e => patch({ model: e.target.value })}>{splitModels(c.modelsText).map(m => <option key={m}>{m}</option>)}</select> : <input className="mono" spellCheck={false} value={c.model} maxLength={256} list={id} placeholder="模型标识" onChange={e => patch({ model: e.target.value })}/>}</Field><datalist id={id}>{splitModels(c.modelsText).map(m => <option key={m} value={m}/>)}</datalist>
    <Field label="推理强度"><select value={c.reasoningEffort} onChange={e => patch({ reasoningEffort: e.target.value as Connection['reasoningEffort'] })}>{['none','low','medium','high','xhigh','max'].map(v => <option key={v}>{v}</option>)}</select></Field>
    <Field label="上下文上限（词元）"><input type="number" min={5712} max={1000000} value={c.maxContextTokens || ''} onChange={e => patch({ maxContextTokens: +e.target.value })}/></Field>
    <Field label="可选模型目录"><input value={c.modelsText} className="mono" readOnly={bound} placeholder="多个模型以逗号分隔" onChange={e => patch({ modelsText: e.target.value })}/></Field>
  </div>;
}

import { useId, useRef, useState, type FormEvent } from 'react';
import { LockKeyhole, Plus, Trash2 } from 'lucide-react';
import { MODEL_SLUG } from '../../../shared/constants';
import type { DetectedSwitchGroup, HarnessConfig, HarnessProfileSummary, HarnessRuntimeType } from '../../../shared/types';
import { Badge, Btn, Field, IconBtn, Section } from './ui';

interface Props { config: HarnessConfig; profiles: HarnessProfileSummary[]; groups: readonly DetectedSwitchGroup[]; patch: (p: Partial<HarnessConfig>) => void }
type Runtime = HarnessRuntimeType | '';
interface Binding { id: string; runtime: Runtime; note: string }
interface QuickDraft { id: string; runtime?: Runtime; note?: string }
const names: Record<HarnessRuntimeType, string> = {
  'astra-native': 'Astra Native', 'claude-code': 'Claude Code', codex: 'Codex',
  'gemini-cli': 'Gemini CLI', 'deepseek-harness': 'DeepSeek Harness', opencode: 'OpenCode',
};
const validKey = (id: string) => MODEL_SLUG.test(id) && !['prototype', 'constructor', '__proto__'].includes(id.toLowerCase()) && !/PHUKET_SWITCH_/i.test(id);

function uniqueModels(ids: readonly string[]) {
  const seen = new Map<string, string>();
  for (const value of ids) { const id = value.trim(); if (id && !seen.has(id.toLowerCase())) seen.set(id.toLowerCase(), id); }
  return [...seen.values()];
}

// Dispatch matches selectors case-insensitively. Keep the stored spelling when editing either map.
function withValue<T extends string>(map: Record<string, T>, id: string, value: T | '') {
  const key = Object.keys(map).find(k => k.toLowerCase() === id.toLowerCase()) ?? id;
  const next = { ...map };
  if (value) next[key] = value; else delete next[key];
  return next;
}
function bindingIndex(d: HarnessConfig) {
  const index = new Map<string, Binding>();
  for (const [id, runtime] of Object.entries(d.modelRuntimes)) index.set(id.toLowerCase(), { id, runtime, note: '' });
  for (const [id, note] of Object.entries(d.modelNotes)) {
    const key = id.toLowerCase(), binding = index.get(key);
    index.set(key, { id: binding?.id ?? id, runtime: binding?.runtime ?? '', note });
  }
  return index;
}

export function HarnessModelsPanel({ config: d, profiles, groups, patch }: Props) {
  const [quick, setQuick] = useState<QuickDraft>({ id: '' });
  const [problem, setProblem] = useState<{ location: string; message: string } | null>(null);
  const base = useId(), modelInput = useRef<HTMLInputElement>(null), runtimeSelect = useRef<HTMLSelectElement>(null);
  const index = bindingIndex(d), profileIds = new Set(profiles.map(p => p.id.toLowerCase()));
  const rows = [...index.values()].filter(b => !profileIds.has(b.id.toLowerCase())).sort((a,b) => a.id.localeCompare(b.id));
  const sources = [
    ...profiles.map(p => ({ key: `profile:${p.id}`, profile: p, name: p.isDefault ? '默认 Profile' : p.name, models: uniqueModels([p.model, ...p.models]) })),
    ...groups.filter(g => g.supported).map(g => ({ key: `group:${g.providerId}`, profile: null, name: g.groupName, models: uniqueModels([g.model, ...g.models]) })),
  ];
  const suggestions = uniqueModels([...sources.flatMap(s => s.models), ...rows.map(b => b.id)]);
  const options = d.allowedRuntimes.map(r => <option key={r} value={r}>{names[r]} ({r})</option>);
  const modelOptions = <><option value="">不限（沿用 Profile / 全局默认）</option>{options}</>;
  const slug = quick.id.trim(), existing = index.get(slug.toLowerCase());
  const runtime = quick.runtime ?? existing?.runtime ?? (slug ? d.defaultRuntime : ''), note = quick.note ?? existing?.note ?? '';
  const errorAt = (location: string) => problem?.location === location && <p className="binding-error" id={`${base}-error`} role="alert">{problem.message}</p>;

  function reject(location: string, message: string) { setProblem({ location, message }); return false; }
  function update(id: string, rt: Runtime, text: string, location: string) {
    if (!validKey(id)) return reject(location, '请输入有效的模型标识（1–256 位，不能使用保留字）。');
    const current = index.get(id.toLowerCase()), key = current?.id ?? id;
    const modelRuntimes = withValue(d.modelRuntimes, key, rt), modelNotes = withValue(d.modelNotes, key, text);
    if (Object.keys(modelRuntimes).length > 60 || Object.keys(modelNotes).length > 60) return reject(location, '运行器绑定和短说明各最多 60 项。');
    if (rt !== (current?.runtime ?? '') || text !== (current?.note ?? '') || (current && !rt && !text)) patch({ modelRuntimes, modelNotes });
    setProblem(null); return true;
  }
  function editQuick(fields: Partial<QuickDraft>) { setQuick(old => ({ ...old, ...fields })); setProblem(null); }
  function pick(id: string) {
    setQuick({ id, runtime: index.get(id.toLowerCase())?.runtime || d.defaultRuntime });
    setProblem(null); runtimeSelect.current?.focus();
  }
  function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (profileIds.has(slug.toLowerCase())) { reject('quick', '该标识已用作 Profile ID，请在下方编辑对应的 Profile。'); modelInput.current?.focus(); return; }
    if (validKey(slug) && !existing && !runtime && !note.trim()) { reject('quick', '请选择专属运行器或填写短说明。'); runtimeSelect.current?.focus(); return; }
    if (update(slug, runtime, note.trim(), 'quick')) setQuick({ id: '' });
    modelInput.current?.focus();
  }
  function remove(id: string) {
    if (update(id, '', '', `model:${id}`)) { if (slug.toLowerCase() === id.toLowerCase()) setQuick({ id: '' }); modelInput.current?.focus(); }
  }

  return <Section title="模型与运行器" sub="生效优先级：单次派单指定 > 单模型运行器绑定 > Profile 运行器绑定 > 全局默认运行器">
    <div className="model-editor">
      <form className="model-quick" aria-labelledby={`${base}-quick`} onSubmit={add}>
        <h3 id={`${base}-quick`}>按模型单独绑定运行器（Harness）</h3>
        <div className="model-quick-fields">
          <Field label="模型标识"><input ref={modelInput} list={`${base}-models`} className="mono" spellCheck={false} autoComplete="off" value={quick.id} placeholder="例如 gpt-6.2-astra / claude-sonnet-5-5" aria-invalid={problem?.location === 'quick' && (!validKey(slug) || profileIds.has(slug.toLowerCase())) || undefined} aria-describedby={problem?.location === 'quick' ? `${base}-error` : undefined} onChange={e => editQuick({ id: e.target.value })}/></Field>
          <Field label="专属运行器（Harness）"><select ref={runtimeSelect} value={runtime} onChange={e => editQuick({ runtime: e.target.value as Runtime })}>{modelOptions}</select></Field>
          <Field label="模型短说明（选填）"><input maxLength={200} value={note} placeholder="例如：复杂架构与审查优先" onChange={e => editQuick({ note: e.target.value })}/></Field>
          <Btn icon={Plus} tone="primary" type="submit">添加 / 更新</Btn>
        </div>
        <datalist id={`${base}-models`}>{suggestions.map(id => <option key={id} value={id}/>)}</datalist>{errorAt('quick')}
      </form>

      <section aria-labelledby={`${base}-bound`}>
        <h3 id={`${base}-bound`}>已设置的单模型绑定 <Badge>{rows.length}</Badge></h3>
        {rows.length ? <ul className="model-binding-list">{rows.map(b => <li className="model-binding-row" key={b.id.toLowerCase()}>
          <code className="bound-slug">{b.id}</code>
          <Field label="专属运行器"><select aria-label={`${b.id} 的专属运行器`} value={b.runtime} onChange={e => update(b.id, e.target.value as Runtime, b.note, `model:${b.id}`)}>{modelOptions}</select></Field>
          <Field label="短说明"><input aria-label={`${b.id} 的短说明`} value={b.note} maxLength={200} placeholder="选填" onChange={e => update(b.id, b.runtime, e.target.value, `model:${b.id}`)}/></Field>
          <IconBtn icon={Trash2} label={`移除 ${b.id} 的绑定`} onClick={() => remove(b.id)}/>{errorAt(`model:${b.id}`)}
        </li>)}</ul> : <p className="binding-empty">尚未单独绑定任何模型；可在上方输入/选择模型，或点击下方分组中的任意模型一键添加。</p>}
      </section>

      <section aria-labelledby={`${base}-sources`}>
        <h3 id={`${base}-sources`}>模型来源 · Profile 与本机分组</h3>
        <ul className="model-source-list">{sources.map(s => {
          const p = s.profile, fallback = p && index.get(p.id.toLowerCase());
          return <li className={p ? 'model-source configured' : 'model-source detected'} key={s.key}>
            <div className="source-catalog"><div className="row wrap"><b>{s.name}</b>{p ? <Badge>Profile · {p.id}</Badge> : <Badge><LockKeyhole size={11} aria-hidden/>本机 Phuket Switch · 只读</Badge>}</div>
              <div className="model-chips">{s.models.length ? s.models.map(id => {
                const bound = !profileIds.has(id.toLowerCase()) && index.get(id.toLowerCase())?.runtime;
                return <button type="button" className={'chip' + (bound ? ' model-bound' : '')} key={id} onClick={() => pick(id)}>{id}{bound && ` · ${bound}`}</button>;
              }) : <small>暂无模型</small>}</div>
            </div>
            {p && <><Field label="Profile 运行器"><select value={fallback?.runtime ?? ''} aria-label={`${s.name} 的 Profile 运行器`} onChange={e => update(p.id, e.target.value as Runtime, fallback?.note ?? '', s.key)}><option value="">沿用全局 · {names[d.defaultRuntime]}</option>{options}</select></Field>
              <Field label="Profile 短说明"><input value={fallback?.note ?? ''} aria-label={`${s.name} 的 Profile 短说明`} maxLength={200} placeholder="选填" onChange={e => update(p.id, fallback?.runtime ?? '', e.target.value, s.key)}/></Field>{errorAt(s.key)}</>}
          </li>;
        })}</ul>
      </section>
    </div>
  </Section>;
}

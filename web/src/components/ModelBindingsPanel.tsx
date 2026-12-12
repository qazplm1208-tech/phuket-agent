import { useId, useRef, useState, type FormEvent } from 'react';
import { LockKeyhole, Plus, Trash2 } from 'lucide-react';
import { MODEL_SLUG, sortModelsNewestFirst } from '../../../shared/constants';
import type { DetectedSwitchGroup, SwarmRuntimeType } from '../../../shared/types';
import { runtimeFullNames } from '../lib/display';
import { splitModels, type SwarmDraft } from '../lib/swarm';
import { Badge, Btn, Field, IconBtn, Section } from './ui';

type RuntimeOpt = SwarmRuntimeType | '';
interface Binding {
  id: string;
  runtime: RuntimeOpt;
  note: string;
}
interface QuickDraft {
  id: string;
  runtime?: RuntimeOpt;
  note?: string;
}

const validKey = (id: string) =>
  MODEL_SLUG.test(id) && !['prototype', 'constructor', '__proto__'].includes(id.toLowerCase()) && !/PHUKET_SWITCH_/i.test(id);

function uniqueModels(ids: readonly string[]) {
  const seen = new Map<string, string>();
  for (const value of ids) {
    const id = value.trim();
    if (id && !seen.has(id.toLowerCase())) seen.set(id.toLowerCase(), id);
  }
  return [...seen.values()];
}

function withValue<T extends string>(map: Record<string, T>, id: string, value: T | '') {
  const key = Object.keys(map).find(k => k.toLowerCase() === id.toLowerCase()) ?? id;
  const next = { ...map };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

function bindingIndex(d: SwarmDraft) {
  const index = new Map<string, Binding>();
  for (const [id, runtime] of Object.entries(d.modelRuntimes)) {
    index.set(id.toLowerCase(), { id, runtime, note: '' });
  }
  for (const [id, note] of Object.entries(d.modelNotes)) {
    const key = id.toLowerCase();
    const prev = index.get(key);
    index.set(key, { id: prev?.id ?? id, runtime: prev?.runtime ?? '', note });
  }
  return index;
}

export function ModelBindingsPanel({
  draft: d,
  groups,
  patch,
}: {
  draft: SwarmDraft;
  groups: readonly DetectedSwitchGroup[];
  patch: (p: Partial<SwarmDraft>) => void;
}) {
  const [quick, setQuick] = useState<QuickDraft>({ id: '' });
  const [problem, setProblem] = useState<{ location: string; message: string } | null>(null);
  const base = useId();
  const modelInput = useRef<HTMLInputElement>(null);
  const runtimeSelect = useRef<HTMLSelectElement>(null);

  const index = bindingIndex(d);
  const profileIds = new Set(d.profiles.map(p => p.id.toLowerCase()));
  const rows = [...index.values()]
    .filter(b => !profileIds.has(b.id.toLowerCase()))
    .sort((a, b) => a.id.localeCompare(b.id));

  const sources = [
    ...d.profiles.map(p => ({
      key: `profile:${p.id}`,
      profile: p,
      name: p.id === d.defaultProfileId ? `${p.name || '默认分组'} (默认)` : p.name || p.id,
      models: sortModelsNewestFirst(uniqueModels([p.model, ...splitModels(p.modelsText)])),
    })),
    ...groups
      .filter(g => g.supported)
      .map(g => ({
        key: `group:${g.providerId}`,
        profile: null,
        name: g.groupName,
        models: sortModelsNewestFirst(uniqueModels([g.model, ...g.models])),
      })),
  ];

  const suggestions = uniqueModels([...sources.flatMap(s => s.models), ...rows.map(b => b.id)]);
  const options = d.allowedRuntimes.map(r => (
    <option key={r} value={r}>
      {runtimeFullNames[r]} ({r})
    </option>
  ));
  const modelOptions = (
    <>
      <option value="">自动（沿用 Profile / 默认运行器）</option>
      {options}
    </>
  );

  const slug = quick.id.trim();
  const existing = index.get(slug.toLowerCase());
  const runtime = quick.runtime ?? existing?.runtime ?? (slug ? d.defaultRuntime : '');
  const note = quick.note ?? existing?.note ?? '';
  const errorAt = (loc: string) =>
    problem?.location === loc && (
      <p className="binding-error" id={`${base}-error`} role="alert">
        {problem.message}
      </p>
    );

  function reject(location: string, message: string) {
    setProblem({ location, message });
    return false;
  }

  function update(id: string, rt: RuntimeOpt, text: string, location: string) {
    if (!validKey(id)) return reject(location, '请输入有效的模型标识（1–256 位，不可使用保留字）。');
    const current = index.get(id.toLowerCase());
    const key = current?.id ?? id;
    const modelRuntimes = withValue(d.modelRuntimes, key, rt);
    const modelNotes = withValue(d.modelNotes, key, text);
    if (Object.keys(modelRuntimes).length > 60 || Object.keys(modelNotes).length > 60) {
      return reject(location, '单模型绑定与短说明各最多 60 项。');
    }
    if (rt !== (current?.runtime ?? '') || text !== (current?.note ?? '') || (current && !rt && !text)) {
      patch({ modelRuntimes, modelNotes });
    }
    setProblem(null);
    return true;
  }

  function editQuick(fields: Partial<QuickDraft>) {
    setQuick(old => ({ ...old, ...fields }));
    setProblem(null);
  }

  function pick(id: string) {
    setQuick({ id, runtime: index.get(id.toLowerCase())?.runtime || d.defaultRuntime });
    setProblem(null);
    runtimeSelect.current?.focus();
  }

  function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (profileIds.has(slug.toLowerCase())) {
      reject('quick', '该标识已被用作 Profile ID，请在下方直接设置该 Profile。');
      modelInput.current?.focus();
      return;
    }
    if (validKey(slug) && !existing && !runtime && !note.trim()) {
      reject('quick', '请选择专属运行器或填写路由说明。');
      runtimeSelect.current?.focus();
      return;
    }
    if (update(slug, runtime, note.trim(), 'quick')) setQuick({ id: '' });
    modelInput.current?.focus();
  }

  function remove(id: string) {
    if (update(id, '', '', `model:${id}`)) {
      if (slug.toLowerCase() === id.toLowerCase()) setQuick({ id: '' });
      modelInput.current?.focus();
    }
  }

  return (
    <Section
      title="模型运行器与路由说明"
      sub="生效优先级：派单指定 runtime > 单模型绑定 > Profile 绑定 > 全局默认运行器"
    >
      <div className="model-editor">
        <form className="model-quick" aria-labelledby={`${base}-quick`} onSubmit={add}>
          <h3 id={`${base}-quick`}>单模型运行器绑定与路由提示</h3>
          <div className="model-quick-fields">
            <Field label="模型标识">
              <input
                ref={modelInput}
                list={`${base}-models`}
                className="mono"
                spellCheck={false}
                autoComplete="off"
                value={quick.id}
                placeholder="例如 gpt-6.2-astra / claude-sonnet-5-5"
                aria-invalid={
                  (problem?.location === 'quick' && (!validKey(slug) || profileIds.has(slug.toLowerCase()))) ||
                  undefined
                }
                aria-describedby={problem?.location === 'quick' ? `${base}-error` : undefined}
                onChange={e => editQuick({ id: e.target.value })}
              />
            </Field>
            <Field label="专属运行器">
              <select
                ref={runtimeSelect}
                value={runtime}
                onChange={e => editQuick({ runtime: e.target.value as RuntimeOpt })}
              >
                {modelOptions}
              </select>
            </Field>
            <Field label="模型短说明（选填）">
              <input
                maxLength={200}
                value={note}
                placeholder="例如：后端架构与审查优先"
                onChange={e => editQuick({ note: e.target.value })}
              />
            </Field>
            <Btn icon={Plus} tone="primary" type="submit">
              添加 / 更新
            </Btn>
          </div>
          <datalist id={`${base}-models`}>
            {suggestions.map(id => (
              <option key={id} value={id} />
            ))}
          </datalist>
          {errorAt('quick')}
        </form>

        <section aria-labelledby={`${base}-bound`}>
          <h3 id={`${base}-bound`}>
            已配置的模型路由 <Badge>{rows.length}</Badge>
          </h3>
          {rows.length ? (
            <ul className="model-binding-list">
              {rows.map(b => (
                <li className="model-binding-row" key={b.id.toLowerCase()}>
                  <code className="bound-slug">{b.id}</code>
                  <Field label="专属运行器">
                    <select
                      aria-label={`${b.id} 的专属运行器`}
                      value={b.runtime}
                      onChange={e => update(b.id, e.target.value as RuntimeOpt, b.note, `model:${b.id}`)}
                    >
                      {modelOptions}
                    </select>
                  </Field>
                  <Field label="短说明">
                    <input
                      aria-label={`${b.id} 的短说明`}
                      value={b.note}
                      maxLength={200}
                      placeholder="选填"
                      onChange={e => update(b.id, b.runtime, e.target.value, `model:${b.id}`)}
                    />
                  </Field>
                  <IconBtn icon={Trash2} label={`移除 ${b.id} 的绑定`} onClick={() => remove(b.id)} />
                  {errorAt(`model:${b.id}`)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="binding-empty">
              尚未单独绑定模型；在上方输入或点击下方任意模型标签即可快速配置专属运行器与用途提示。
            </p>
          )}
        </section>

        <section aria-labelledby={`${base}-sources`}>
          <h3 id={`${base}-sources`}>模型目录 · 已配置 Profile 与本机 Switch 分组</h3>
          <ul className="model-source-list">
            {sources.map(s => {
              const p = s.profile;
              const fallback = p ? index.get(p.id.toLowerCase()) : undefined;
              return (
                <li className={p ? 'model-source configured' : 'model-source detected'} key={s.key}>
                  <div className="source-catalog">
                    <div className="row wrap">
                      <b>{s.name}</b>
                      {p ? (
                        <Badge tone="good">Profile · {p.id}</Badge>
                      ) : (
                        <Badge>
                          <LockKeyhole size={11} aria-hidden />
                          本机 Phuket Switch · 只读
                        </Badge>
                      )}
                    </div>
                    <div className="model-chips">
                      {s.models.length ? (
                        s.models.map(id => {
                          const bound = !profileIds.has(id.toLowerCase()) && index.get(id.toLowerCase())?.runtime;
                          return (
                            <button
                              type="button"
                              className={'chip' + (bound ? ' model-bound' : '')}
                              key={id}
                              onClick={() => pick(id)}
                            >
                              {id}
                              {bound ? ` · ${bound}` : ''}
                            </button>
                          );
                        })
                      ) : (
                        <small>暂无模型</small>
                      )}
                    </div>
                  </div>
                  {p && (
                    <>
                      <Field label="Profile 运行器">
                        <select
                          value={fallback?.runtime ?? ''}
                          aria-label={`${s.name} 的 Profile 运行器`}
                          onChange={e => update(p.id, e.target.value as RuntimeOpt, fallback?.note ?? '', s.key)}
                        >
                          <option value="">沿用默认 · {runtimeFullNames[d.defaultRuntime]}</option>
                          {options}
                        </select>
                      </Field>
                      <Field label="Profile 路由说明">
                        <input
                          value={fallback?.note ?? ''}
                          aria-label={`${s.name} 的 Profile 路由说明`}
                          maxLength={200}
                          placeholder="选填"
                          onChange={e => update(p.id, fallback?.runtime ?? '', e.target.value, s.key)}
                        />
                      </Field>
                      {errorAt(s.key)}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </Section>
  );
}

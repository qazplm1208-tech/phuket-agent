import { useId } from 'react';
import { MAX_SWARM_CONTEXT_TOKENS, MIN_SWARM_CONTEXT_TOKENS } from '../../../shared/constants';
import { parseSwarmBase } from '../../../shared/swarmEndpoint';
import type { DetectedSwitchGroup, SwarmProtocol, SwarmReasoningEffort } from '../../../shared/types';
import { mask, protocols } from '../lib/display';
import { groupBinding, independentProfile, splitModels, type ProfileDraft } from '../lib/swarm';
import { Field } from './ui';

const efforts: ReadonlyArray<readonly [SwarmReasoningEffort, string]> = [
  ['none', 'none'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['max', 'max'],
  ['ultra', 'ultra'],
  ['persistent', 'persistent · 持久思考'],
];

export function ProfileFields({
  p,
  patch,
  groups,
}: {
  p: ProfileDraft;
  patch: (v: Partial<ProfileDraft>) => void;
  groups: readonly DetectedSwitchGroup[];
}) {
  const listId = useId();
  const bound = p.keySource === 'phuket-switch';
  const options = groups.filter(g => g.supported && g.hasKey);
  const models = splitModels(p.modelsText);

  return (
    <div className="fields">
      <Field label="凭据来源">
        <select
          value={bound ? p.switchProviderId ?? '' : ''}
          onChange={e => {
            const g = options.find(item => item.providerId === e.target.value);
            patch(g ? groupBinding(g) : independentProfile());
          }}
        >
          <option value="">手动端点 · manual</option>
          {bound && p.switchProviderId && !options.some(g => g.providerId === p.switchProviderId) && (
            <option value={p.switchProviderId}>绑定的分组不可用 ({p.groupName || p.switchProviderId})</option>
          )}
          {options.map(g => (
            <option key={g.providerId} value={g.providerId}>
              {g.groupName} · Phuket Switch
            </option>
          ))}
        </select>
      </Field>

      <Field label="接口协议">
        <select
          value={p.protocol}
          disabled={bound}
          onChange={e => patch({ protocol: e.target.value as SwarmProtocol })}
        >
          {Object.entries(protocols).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </Field>

      <Field label="基础地址">
        <input
          type="url"
          className="mono"
          readOnly={bound}
          value={p.baseUrl}
          placeholder="https://api.openai.com/v1"
          spellCheck={false}
          maxLength={4096}
          onChange={e => {
            const v = e.target.value;
            const changedOrigin = parseSwarmBase(v)?.origin !== parseSwarmBase(p.baseUrl)?.origin;
            patch({ baseUrl: v, ...(changedOrigin && { apiKey: '' }) });
          }}
        />
      </Field>

      <Field label="API 密钥">
        {bound ? (
          <input readOnly value={mask(p.maskedKey) + ' · Phuket Switch 只读引用'} />
        ) : (
          <input
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            maxLength={16384}
            value={p.apiKey}
            placeholder={
              p.maskedKey && parseSwarmBase(p.baseUrl)?.origin === p.savedOrigin
                ? '沿用已保存密钥 ' + mask(p.maskedKey)
                : '输入此端点的 API Key'
            }
            onChange={e => patch({ apiKey: e.target.value })}
          />
        )}
      </Field>

      <Field label="默认模型">
        {bound && models.length > 0 ? (
          <select value={p.model} onChange={e => patch({ model: e.target.value })}>
            {!models.includes(p.model) && p.model && <option value={p.model}>{p.model}</option>}
            {models.map(m => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : (
          <input
            className="mono"
            spellCheck={false}
            value={p.model}
            maxLength={256}
            list={listId}
            placeholder="例如 gpt-6.2-astra"
            onChange={e => patch({ model: e.target.value })}
          />
        )}
        <datalist id={listId}>
          {models.map(m => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </Field>

      <Field label="推理强度">
        <select
          value={p.reasoningEffort}
          onChange={e => patch({ reasoningEffort: e.target.value as SwarmReasoningEffort })}
        >
          {efforts.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </Field>

      <Field label="上下文上限（词元）">
        <input
          type="number"
          min={MIN_SWARM_CONTEXT_TOKENS}
          max={MAX_SWARM_CONTEXT_TOKENS}
          value={p.maxContextTokens || ''}
          onChange={e => patch({ maxContextTokens: +e.target.value })}
        />
      </Field>

      <Field label="可选模型目录">
        <input
          value={p.modelsText}
          className="mono"
          readOnly={bound}
          placeholder="多个模型以逗号分隔"
          onChange={e => patch({ modelsText: e.target.value })}
        />
      </Field>

      <Field label="分组说明" wide>
        <input
          maxLength={200}
          value={p.notes}
          placeholder="简短描述此分组擅长场景，例如：前端与视觉优先"
          onChange={e => patch({ notes: e.target.value })}
        />
      </Field>
    </div>
  );
}

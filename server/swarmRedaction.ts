import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import TOML from '@iarna/toml';
import type { SwarmConfig } from '../shared/types.js';
import { isRecord, redactRecognizable, secretField } from './common.js';
import { jsonText, parseJson } from './configFiles.js';
import { maskApiKey, type AgentDb, type StoredSwarmConfig } from './db.js';
import { redactDshYaml } from './dshYaml.js';
import { parseToml, redactToml } from './surgicalToml.js';
import { resolveSwitchProviderSecret } from './switchBridge.js';

export const configKeys = (c: StoredSwarmConfig) => c.profiles.map(p => p.apiKey).filter(Boolean);

export function secrets(db: AgentDb, extra: string | string[] = '') {
  const c = db.get('swarm');
  const ids = new Set(c.profiles.flatMap(p => (p.keySource === 'phuket-switch' && p.switchProviderId ? [p.switchProviderId] : [])));
  const keys = [extra, ...configKeys(c), ...Array.from(ids, id => resolveSwitchProviderSecret(id)?.apiKey)].flat();
  return [...new Set(keys.filter((s): s is string => !!s))].sort((a, b) => b.length - a.length);
}

export const swarmPublicText = (v: unknown) => typeof v === 'string'
  ? v
    .replace(/\b(?:gh[pousr]_\w{12,}|github_pat_\w{12,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{8,})/gi, '[REDACTED]')
    .replace(/(\b(?:\w{1,32}[_-])?(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret)["']?\s*[:=]\s*|--(?:api-key|token|password|secret)\s+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/gi, '$1[REDACTED]')
  : '';

export function scrub(text: string, keys: string[]) {
  return swarmPublicText(redactRecognizable(keys.reduce((s, key) => (key ? s.replaceAll(key, '[REDACTED]') : s), text)));
}

export function publicStrings<T>(value: T, keys: string[]): T {
  if (typeof value === 'string') return scrub(value, keys) as T;
  if (Array.isArray(value)) return value.map(v => publicStrings(v, keys)) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, publicStrings(v, keys)])) as T;
  return value;
}

export function publicConfig(c: StoredSwarmConfig, keys: string[]): SwarmConfig {
  const { profiles, ...config } = c;
  return publicStrings(
    {
      ...config,
      profiles: profiles.map(({ apiKey, ...p }) => ({
        ...p,
        maskedKey: maskApiKey(apiKey),
        hasKey: Boolean(apiKey),
      })),
    },
    keys,
  );
}

function redactFields(value: unknown, keys: string[]): unknown {
  if (Array.isArray(value)) return value.map(v => redactFields(v, keys));
  if (typeof value === 'string') return scrub(value, keys);
  if (!isRecord(value) || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const budget =
        (['max_context_tokens', 'total_input_tokens', 'total_cached_tokens', 'total_output_tokens', 'total_reasoning_tokens', 'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens'].includes(k) && Number.isSafeInteger(v)) ||
        (['ASTRA_MAX_CONTEXT_TOKENS', 'ASTRA_COMPACT_TRIGGER_TOKENS', 'SWARM_MAX_CONTEXT_TOKENS'].includes(k) && /^\d{1,7}$/.test(String(v)));
      return [scrub(k, keys), (!budget && secretField(k)) || /headers/i.test(k) ? '[REDACTED]' : redactFields(v, keys)];
    }),
  );
}

export function safeFile(file: string, text: string | null, keys: string[]) {
  if (text === null) return null;
  if (file.endsWith('.py')) return `# Python script; ${Buffer.byteLength(text)} bytes; SHA-256 ${createHash('sha256').update(text).digest('hex')}`;
  if (file.endsWith('.json')) text = jsonText(redactFields(parseJson(text), keys));
  else if (/\.ya?ml$/i.test(file)) text = redactDshYaml(text);
  else if (file.endsWith('.toml')) {
    text = redactToml(text);
    const tree = parseToml(text), safe = redactFields(tree, keys);
    if (!isDeepStrictEqual(tree, safe)) text = TOML.stringify(safe as ReturnType<typeof parseToml>);
  }
  return scrub(text, keys);
}

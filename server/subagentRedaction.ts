import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import TOML from '@iarna/toml';
import { jsonText, parseJson } from './configFiles.js';
import { redactDshYaml } from './dshYaml.js';
import { parseToml, redactToml } from './surgicalToml.js';
import type { SubagentConfig } from '../shared/types.js';
import { isRecord, redactRecognizable, secretField } from './common.js';
import { maskApiKey, type StoredSubagentConfig, type AgentDb } from './db.js';
import { resolveSwitchProviderSecret } from './switchBridge.js';

export const configKeys = (c: StoredSubagentConfig) => [c.apiKey, ...c.profiles.map(p => p.apiKey)];
export function secrets(db: AgentDb, extra: string | string[] = '') {
  const c = db.get('subagent');
  const ids = new Set([c, ...c.profiles].flatMap(p => p.keySource === 'phuket-switch' && p.switchProviderId ? [p.switchProviderId] : []));
  const keys = [extra, ...configKeys(c), ...Array.from(ids, id => resolveSwitchProviderSecret(id)?.apiKey)].flat();
  return [...new Set(keys.filter((s): s is string => !!s))].sort((a,b) => b.length-a.length);
}
export function scrub(text: string, keys: string[]) {
  return redactRecognizable(keys.reduce((s, key) => key ? s.replaceAll(key, '[REDACTED]') : s, text));
}
export function publicStrings<T>(value: T, keys: string[]): T {
  if (typeof value === 'string') return scrub(value, keys) as T;
  if (Array.isArray(value)) return value.map(v => publicStrings(v, keys)) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, publicStrings(v, keys)])) as T;
  return value;
}
export function publicConfig(c: StoredSubagentConfig, keys: string[]): SubagentConfig {
  const { apiKey, profiles, ...config } = c;
  return publicStrings({ ...config, maskedKey: maskApiKey(apiKey), profiles: profiles.map(({ apiKey, ...p }) => ({ ...p, maskedKey: maskApiKey(apiKey) })) }, keys);
}

function redactFields(value: unknown, keys: string[]): unknown {
  if (Array.isArray(value)) return value.map(v => redactFields(v, keys));
  if (typeof value === 'string') return scrub(value, keys);
  if (!isRecord(value) || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    const budget = k === 'max_context_tokens' && Number.isSafeInteger(v) || ['ASTRA_MAX_CONTEXT_TOKENS', 'ASTRA_COMPACT_TRIGGER_TOKENS'].includes(k) && /^\d{1,7}$/.test(String(v));
    const keywords = k === 'match_keywords' && Array.isArray(v) && v.every(item => typeof item === 'string');
    return [scrub(k, keys), (!budget && !keywords && secretField(k)) || /headers/i.test(k) ? '[REDACTED]' : redactFields(v, keys)];
  }));
}
export function safeFile(file: string, text: string | null, keys: string[]) {
  if (text === null) return null;
  if (file.endsWith('.py')) return `# Python script; ${Buffer.byteLength(text)} bytes; SHA-256 ${createHash('sha256').update(text).digest('hex')}`;
  if (file.endsWith('.json')) text = jsonText(redactFields(parseJson(text), keys));
  else if (/\.ya?ml$/i.test(file)) text = redactDshYaml(text);
  else if (file.endsWith('.toml')) {
    text = redactToml(text);
    // TOML keys and string contents may be escaped. Check decoded fields and arbitrary HTTP headers, not just their spelling in the file.
    const tree = parseToml(text), safe = redactFields(tree, keys);
    if (!isDeepStrictEqual(tree, safe)) text = TOML.stringify(safe as ReturnType<typeof parseToml>);
  }
  return scrub(text, keys);
}

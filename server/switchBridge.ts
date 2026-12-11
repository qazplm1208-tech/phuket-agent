import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { DetectedSwitchGroup, LocalSwitchStatus } from '../shared/types.js';
import { assertNotCcSwitch, getUserHome, isRecord, redactRecognizable } from './common.js';

export function switchDbPath() {
  const override = process.env.PHUKET_AGENT_SWITCH_DB_PATH;
  return path.resolve(override ?? path.join(process.env.PHUKET_SWITCH_HOME || path.join(getUserHome(), '.phuket-switch'), 'phuket-switch.db'));
}

function readOnlyPath(file: string) {
  // A normal SQLite reader can create WAL sidecars on a cleanly closed WAL database.
  // Only use immutable mode for a checkpointed snapshot, never to ignore a live WAL.
  if (existsSync(`${file}-wal`)) {
    if (!existsSync(`${file}-shm`)) throw new Error('WAL index unavailable');
    return file;
  }
  const fd = openSync(file, 'r');
  const header = Buffer.alloc(20);
  try { readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
  if (header[18] !== 2 || header[19] !== 2) return file;
  return `${pathToFileURL(file).href}?mode=ro&immutable=1`;
}

function readRows(file: string) {
  const dbPath = readOnlyPath(file);
  const before = dbPath !== file ? statSync(file, { bigint: true }).mtimeNs : undefined;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM providers').all();
    // A writer may have started while we were reading the checkpointed snapshot.
    if (before !== undefined && (existsSync(`${file}-wal`) || statSync(file, { bigint: true }).mtimeNs !== before)) {
      throw new Error('Snapshot changed');
    }
    return rows;
  } finally { db.close(); }
}

type Row = Record<string, unknown>;
function json(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}
const text = (value: unknown) => typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';

// Switch records can be a JSON document keyed by id, or individual SQL columns.
// Read only named fields from either representation; never spread a record into a DTO.
function provider(row: Row) {
  let doc: Row = {};
  for (const [column, value] of Object.entries(row)) {
    if (!/^(?:json|(?:data|value|body|payload|config|provider|record)(?:_?json)?)$/i.test(column)) continue;
    const parsed = json(value);
    if (isRecord(parsed)) { doc = parsed; break; }
  }
  function field(...keys: string[]) {
    for (const record of [doc, row]) for (const key of keys) if (record[key] != null) return record[key];
    return undefined;
  }
  const providerId = text(field('providerId', 'provider_id', 'id'));
  if (!providerId) return null;
  const id = text(field('id')) || providerId;
  const name = text(field('name')) || providerId;
  const model = text(field('model'));
  const available = json(field('availableModels', 'available_models', 'available_models_json', 'models'));
  const models = [...new Set([model, ...(Array.isArray(available) ? available.map(m => text(isRecord(m) ? m.id : m)) : [])].filter(Boolean))];
  const current = field('isCurrent', 'is_current');
  return { id, providerId, name, groupId: text(field('groupId', 'group_id', 'phuketGroupId')), groupName: text(field('groupName', 'group_name', 'phuketGroupName')) || name,
    protocol: text(field('protocol', 'apiProtocol', 'api_protocol')), baseUrl: text(field('baseUrl', 'base_url')),
    apiKey: text(field('apiKey', 'api_key')), model, models, appType: text(field('appType', 'app_type')),
    isCurrent: current === true || current === 1 || current === '1' || current === 'true', notes: text(field('notes')) };
}

const supported = new Set(['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini-native']);
type Provider = NonNullable<ReturnType<typeof provider>>;
function project(row: Provider, keys: readonly string[]): DetectedSwitchGroup {
  const clean = (value: string) => {
    for (const key of keys) value = value.replaceAll(key, '[REDACTED]');
    return redactRecognizable(value);
  };
  const { apiKey } = row;
  return { id: clean(row.id), providerId: clean(row.providerId), name: clean(row.name), groupId: clean(row.groupId),
    groupName: clean(row.groupName), appType: clean(row.appType), protocol: clean(row.protocol), baseUrl: clean(row.baseUrl),
    maskedKey: apiKey ? (apiKey.length > 8 ? `****${apiKey.slice(-4)}` : '****') : '', hasKey: !!apiKey,
    model: clean(row.model), models: row.models.map(clean), isCurrent: row.isCurrent, notes: clean(row.notes), supported: supported.has(row.protocol) };
}

function load(): Provider[] | null {
  const file = switchDbPath();
  assertNotCcSwitch(file);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  return readRows(file).map(provider).filter((p): p is Provider => p !== null);
}

export function detectLocalSwitch(): LocalSwitchStatus {
  try {
    const providers = load();
    if (!providers) return { installed: false, dbPath: null, groups: [] };
    const keys = [...new Set(providers.map(p => p.apiKey).filter(Boolean))].sort((a, b) => b.length - a.length);
    return { installed: true, dbPath: keys.reduce((p, k) => p.replaceAll(k, '[REDACTED]'), switchDbPath()), groups: providers.map(p => project(p, keys)) };
  } catch {
    return { installed: true, dbPath: null, groups: [], error: 'Local provider data could not be read.' };
  }
}

// Server only. Resolve afresh at the point of use; never cache, log or route this object.
export function resolveSwitchProviderSecret(providerId: string) {
  try {
    const p = load()?.find(p => p.providerId === providerId);
    if (!p) return null;
    const { name, groupId, groupName, protocol, baseUrl, apiKey, model, models } = p;
    return { providerId, name, groupId, groupName, protocol, baseUrl, apiKey, model, models };
  } catch { return null; }
}

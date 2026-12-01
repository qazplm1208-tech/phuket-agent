import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_SUBAGENT_CONTEXT_TOKENS, MIN_SUBAGENT_CONTEXT_TOKENS } from '../shared/constants.js';
import { harnessRuntimeTypes, subagentProtocols, type SubagentSessionUsage, type SubagentTokenUsage, type SubagentUsageByModel, type SubagentUsageResponse, type SubagentUsageSource, type SubagentUsageTotals, type SubagentWorkerUsage } from '../shared/types.js';
import { cacheHitRatePct, getUserHome, isRecord, now, own } from './common.js';
import type { AgentDb } from './db.js';
import { scrub, secrets } from './subagentRedaction.js';
import { harnessPublicText } from './validation.js';

const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const count = (v: unknown): number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]) => allowed.find(item => item === v) ?? null;
function timestamp(seconds: unknown) {
  if (typeof seconds !== 'number' || seconds < 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function usage(input: unknown, cached: unknown, output: unknown, reasoning: unknown): SubagentTokenUsage {
  const inputTokens = count(input), cachedTokens = Math.min(count(cached), inputTokens), outputTokens = count(output);
  return { inputTokens, cachedTokens, outputTokens, reasoningTokens: count(reasoning), totalTokens: inputTokens + outputTokens, cacheHitRatePct: cacheHitRatePct(cachedTokens, inputTokens) };
}

type UsageRoot = { source: SubagentUsageSource; dir: string };
// Trust the configured parent (or the real user home), but not links/junctions in either plugin tree.
async function dataRoot(plugin: string, override?: string) {
  try {
    let dir: string;
    if (override) {
      const requested = path.resolve(override);
      dir = path.join(await fs.realpath(path.dirname(requested)), path.basename(requested));
    } else dir = path.join(await fs.realpath(getUserHome()), '.gemini', 'antigravity', 'plugin_data', plugin);
    const real = await fs.realpath(dir);
    if (!path.relative(dir, real) && (await fs.lstat(dir)).isDirectory()) return real;
  } catch { /* Missing or inaccessible roots are independent. */ }
}
async function usageRoots() {
  const isolatedPlugin = process.env.PLUGIN_DATA && process.env.PHUKET_AGENT_USER_HOME === undefined;
  const [subagent, harness] = await Promise.all([
    dataRoot('gpt-astra-subagent', process.env.PLUGIN_DATA),
    process.env.PHUKET_HARNESS_DATA || !isolatedPlugin ? dataRoot('phuket-harness', process.env.PHUKET_HARNESS_DATA) : undefined,
  ]);
  const roots: UsageRoot[] = [];
  if (subagent) roots.push({ source: 'subagent', dir: subagent });
  if (harness && (!subagent || path.relative(subagent, harness))) roots.push({ source: 'harness', dir: harness });
  return { roots, hasHarnessRoot: !!harness };
}
async function readSnapshot(file: string) {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_SNAPSHOT_BYTES || path.relative(file, await fs.realpath(file))) return;
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > MAX_SNAPSHOT_BYTES) return;
    // Bound the read itself as well as the stat: a concurrent writer can grow a file.
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let i = 0; i < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, i, bytes.length - i, i);
      if (!bytesRead) return;
      i += bytesRead;
    }
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (isRecord(value)) return value;
  } finally { await handle.close(); }
}
async function snapshots<T>(roots: UsageRoot[], kind: 'sessions' | 'workers', project: (v: Record<string, unknown>, source: SubagentUsageSource) => T) {
  const idKey = kind === 'sessions' ? 'session_id' : 'worker_id', timeKey = kind === 'sessions' ? 'updated_at' : 'started_at';
  const newest = new Map<string, { at: number; row: T }>();
  for (const root of roots) {
    const dir = path.join(root.dir, kind);
    try {
      if (path.relative(dir, await fs.realpath(dir))) continue;
      for await (const entry of await fs.opendir(dir)) {
        if (!entry.isFile() || !/^[A-Za-z0-9._-]+\.json$/.test(entry.name)) continue;
        try {
          const v = await readSnapshot(path.join(dir, entry.name)), id = entry.name.slice(0, -5);
          if (!v || v[idKey] !== id) continue;
          // Compare the original ID and timestamp, not the redacted ID or millisecond-rounded display time.
          const at = timestamp(v[timeKey]) !== null ? v[timeKey] as number : -Infinity, previous = newest.get(id);
          if (!previous || at > previous.at) newest.set(id, { at, row: project(v, root.source) });
        } catch { /* Corrupt, unreadable or concurrently replaced snapshot. */ }
      }
    } catch { /* A missing or inaccessible directory does not hide the other source. */ }
  }
  return Array.from(newest.values(), entry => entry.row);
}

const emptyTotals = (): SubagentUsageTotals => ({ ...usage(0, 0, 0, 0), sessionCount: 0, turns: 0 });
function addSession(total: SubagentUsageTotals, session: SubagentSessionUsage) {
  total.sessionCount++; total.turns += session.turns;
  for (const key of ['inputTokens', 'cachedTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const) total[key] += session[key];
  total.cacheHitRatePct = cacheHitRatePct(total.cachedTokens, total.inputTokens);
}

export async function getSubagentUsage(db: AgentDb): Promise<SubagentUsageResponse> {
  const totals = emptyTotals(), models = new Map<string, SubagentUsageByModel>();
  const { roots, hasHarnessRoot } = await usageRoots(), bySource = { subagent: emptyTotals(), harness: emptyTotals() };
  if (!roots.length) return { totals, bySource, byModel: [], sessions: [], workers: [], updatedAt: now() };
  const envSecrets = Object.entries(process.env).flatMap(([name, value]) => value && /(?:^|_)(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(name) ? [value] : []);
  const config = db.get('subagent'), keys = secrets(db, envSecrets);
  const text = (v: unknown) => typeof v === 'string' && v.length <= 32768 ? harnessPublicText(scrub(v, keys)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') : '';
  const origin = (v: Record<string, unknown>, fallback: SubagentUsageSource) => ({
    source: oneOf(v.source, ['subagent', 'harness'] as const) ?? fallback, teamId: text(v.team_id) || null, agentId: text(v.agent_id) || null, harnessType: oneOf(v.harness_type, harnessRuntimeTypes),
  });
  const initialLimit = Math.max(MIN_SUBAGENT_CONTEXT_TOKENS, Math.min(MAX_SUBAGENT_CONTEXT_TOKENS, count(config.maxContextTokens)));
  const sessions = await snapshots<SubagentSessionUsage>(roots, 'sessions', (s, source) => {
    const limit = count(s.max_context_tokens);
    return {
      ...origin(s, source),
      sessionId: text(s.session_id), cwd: text(s.cwd), mode: oneOf(s.mode, ['edit', 'readonly']), reasoningEffort: oneOf(s.reasoning_effort, ['none', 'low', 'medium', 'high', 'xhigh', 'max']),
      model: text(s.model) || 'unknown', profile: text(s.profile) || null, protocol: oneOf(s.protocol, subagentProtocols), turns: count(s.turns), lastInputTokens: count(s.last_input_tokens),
      maxContextTokens: limit >= MIN_SUBAGENT_CONTEXT_TOKENS && limit <= MAX_SUBAGENT_CONTEXT_TOKENS ? limit : initialLimit,
      compactions: count(s.compactions), chunkCompactions: count(s.chunk_compactions), filesChangedCount: Array.isArray(s.files_changed) ? s.files_changed.length : 0, updatedAt: timestamp(s.updated_at),
      ...usage(s.total_input_tokens, s.total_cached_tokens, s.total_output_tokens, s.total_reasoning_tokens),
    };
  });
  const workerRows = await snapshots(roots, 'workers', (w, source) => {
    const u = w.usage ?? own(w.result).usage;
    const row: SubagentWorkerUsage = {
      workerId: text(w.worker_id), workerName: text(w.worker_name), sessionId: text(w.session_id), status: oneOf(w.status, ['running', 'completed', 'failed']) ?? 'unknown',
      model: text(w.model) || 'unknown', profile: text(w.profile) || null, protocol: oneOf(w.api_format, subagentProtocols), stepsUsed: count(w.steps_used),
      elapsedSeconds: typeof w.elapsed_s === 'number' && Number.isFinite(w.elapsed_s) && w.elapsed_s >= 0 ? w.elapsed_s : null,
      startedAt: timestamp(w.started_at), finishedAt: timestamp(w.finished_at), usage: isRecord(u) ? usage(u.input_tokens, u.cached_tokens, u.output_tokens, u.reasoning_tokens) : null,
    };
    return { row, origin: origin(w, source), tagged: ['source', 'team_id', 'agent_id', 'harness_type'].some(k => Object.hasOwn(w, k)) };
  });
  // A shared PLUGIN_DATA may contain explicitly tagged Harness snapshots even when there is no separate Harness root.
  const unified = hasHarnessRoot || sessions.some(s => s.source === 'harness') || workerRows.some(w => w.origin.source === 'harness');
  const workers = workerRows.map(({ row, origin, tagged }) => unified || tagged ? { ...row, ...origin } : row);
  for (const s of sessions) {
    const key = JSON.stringify([s.model, s.protocol]);
    const group = models.get(key) ?? { ...emptyTotals(), model: s.model, protocol: s.protocol };
    addSession(group, s); models.set(key, group); addSession(totals, s); addSession(bySource[s.source ?? 'subagent'], s);
  }
  const byModel = [...models.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model) || (a.protocol ?? '').localeCompare(b.protocol ?? ''));
  sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.sessionId.localeCompare(b.sessionId));
  workers.sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '') || a.workerId.localeCompare(b.workerId));
  return { totals, bySource, byModel, sessions, workers, updatedAt: now() };
}

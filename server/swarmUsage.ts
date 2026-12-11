import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_SWARM_CONTEXT_TOKENS, MIN_SWARM_CONTEXT_TOKENS } from '../shared/constants.js';
import {
  swarmProtocols,
  swarmRuntimeTypes,
  type SwarmSessionUsage,
  type SwarmTokenUsage,
  type SwarmUsageByDay,
  type SwarmUsageByModel,
  type SwarmUsageResponse,
  type SwarmUsageSource,
  type SwarmUsageTotals,
} from '../shared/types.js';
import { cacheHitRatePct, getUserHome, isRecord, now } from './common.js';
import { swarmStateDir } from './configFiles.js';
import type { AgentDb } from './db.js';
import { scrub, secrets, swarmPublicText } from './swarmRedaction.js';

const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]) => allowed.find(item => item === v) ?? null;

function toTimestamp(val: unknown): { iso: string; ms: number } | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return { iso: d.toISOString(), ms };
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return { iso: new Date(ms).toISOString(), ms };
  }
  return null;
}

function tokenUsage(input: unknown, cached: unknown, output: unknown, reasoning: unknown): SwarmTokenUsage {
  const inputTokens = count(input);
  const cachedTokens = Math.min(count(cached), inputTokens);
  const outputTokens = count(output);
  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    reasoningTokens: count(reasoning),
    totalTokens: inputTokens + outputTokens,
    cacheHitRatePct: cacheHitRatePct(cachedTokens, inputTokens),
  };
}

async function readSnapshot(file: string): Promise<Record<string, unknown> | undefined> {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_SNAPSHOT_BYTES || path.relative(file, await fs.realpath(file))) {
    return undefined;
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > MAX_SNAPSHOT_BYTES) {
      return undefined;
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let i = 0; i < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, i, bytes.length - i, i);
      if (!bytesRead) return undefined;
      i += bytesRead;
    }
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (isRecord(parsed)) return parsed;
  } finally {
    await handle.close();
  }
  return undefined;
}

async function safeDir(dir: string): Promise<string | undefined> {
  try {
    const resolved = path.resolve(dir);
    const parent = path.join(await fs.realpath(path.dirname(resolved)), path.basename(resolved));
    const real = await fs.realpath(parent);
    if (!path.relative(parent, real) && (await fs.lstat(parent)).isDirectory()) return real;
  } catch { /* Missing or inaccessible directory */ }
  return undefined;
}

const emptyTotals = (): SwarmUsageTotals => ({ ...tokenUsage(0, 0, 0, 0), sessionCount: 0, swarmCount: 0, turns: 0 });

function addTokens(target: SwarmTokenUsage & { sessionCount: number; turns: number }, session: SwarmSessionUsage) {
  target.sessionCount++;
  target.turns += session.turns;
  target.inputTokens += session.inputTokens;
  target.cachedTokens += session.cachedTokens;
  target.outputTokens += session.outputTokens;
  target.reasoningTokens += session.reasoningTokens;
  target.totalTokens += session.totalTokens;
  target.cacheHitRatePct = cacheHitRatePct(target.cachedTokens, target.inputTokens);
}

export async function getSwarmUsage(db: AgentDb): Promise<SwarmUsageResponse> {
  const envSecrets = Object.entries(process.env).flatMap(([name, value]) =>
    value && /(?:^|_)(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(name) ? [value] : [],
  );
  const config = db.get('swarm');
  const keys = secrets(db, envSecrets);
  const clean = (v: unknown) =>
    typeof v === 'string' && v.length <= 32768
      ? swarmPublicText(scrub(v, keys)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()
      : '';
  const initialLimit = Math.max(MIN_SWARM_CONTEXT_TOKENS, Math.min(MAX_SWARM_CONTEXT_TOKENS, count(config.maxContextTokens) || MAX_SWARM_CONTEXT_TOKENS));

  const sessions: SwarmSessionUsage[] = [];

  // 1. Live Swarm sessions: <SWARM_STATE_DIR>/swarms/<swarmId>/sessions/*.json
  const swarmsDir = await safeDir(path.join(swarmStateDir(), 'swarms'));
  if (swarmsDir) {
    try {
      for await (const swarmEntry of await fs.opendir(swarmsDir)) {
        if (!swarmEntry.isDirectory() || swarmEntry.isSymbolicLink()) continue;
        const swarmId = swarmEntry.name;
        const dir = path.join(swarmsDir, swarmId);
        const sessionsDir = await safeDir(path.join(dir, 'sessions'));
        if (!sessionsDir) continue;

        const meta = await readSnapshot(path.join(dir, 'meta.json')).catch(() => undefined);
        const roster = await readSnapshot(path.join(dir, 'roster.json')).catch(() => undefined);
        const swarmTitle = clean(meta?.title) || swarmId;

        for await (const fileEntry of await fs.opendir(sessionsDir)) {
          if (!fileEntry.isFile() || !/^[A-Za-z0-9._-]+\.json$/.test(fileEntry.name)) continue;
          try {
            const s = await readSnapshot(path.join(sessionsDir, fileEntry.name));
            if (!s) continue;
            const memberName = clean(s.member) || fileEntry.name.slice(0, -5);
            const rosterEntry = roster && isRecord(roster[memberName]) ? roster[memberName] as Record<string, unknown> : undefined;
            const runtime = oneOf(s.runtime ?? rosterEntry?.runtime, swarmRuntimeTypes) ?? 'native';
            const ts = toTimestamp(s.updated_at);
            const limit = count(s.max_context_tokens);
            sessions.push({
              source: 'swarm',
              swarmId: clean(s.swarm_id) || swarmId,
              swarmTitle,
              memberName,
              runtime,
              sessionId: clean(s.session_id) || `${swarmId}:${memberName}`,
              cwd: clean(s.cwd),
              model: clean(s.model) || clean(rosterEntry?.model) || 'unknown',
              profile: clean(s.profile) || clean(rosterEntry?.profile) || null,
              protocol: oneOf(s.protocol, swarmProtocols),
              turns: count(s.turns),
              maxContextTokens: limit >= MIN_SWARM_CONTEXT_TOKENS && limit <= MAX_SWARM_CONTEXT_TOKENS ? limit : initialLimit,
              compactions: count(s.compactions),
              chunkCompactions: count(s.chunk_compactions),
              updatedAt: ts?.iso ?? null,
              ...tokenUsage(s.total_input_tokens, s.total_cached_tokens, s.total_output_tokens, s.total_reasoning_tokens),
            });
          } catch { /* Skip corrupt or concurrently replaced snapshot */ }
        }
      }
    } catch { /* Unreadable swarms root */ }
  }

  // 2. Read-only legacy archive snapshots: ~/.gemini/antigravity/plugin_data/{phuket-harness,gpt-astra-subagent}/sessions/*.json
  const home = await fs.realpath(getUserHome()).catch(() => getUserHome());
  const legacyCandidateDirs = [
    process.env.PHUKET_HARNESS_DATA || path.join(home, '.gemini', 'antigravity', 'plugin_data', 'phuket-harness'),
    process.env.PLUGIN_DATA || path.join(home, '.gemini', 'antigravity', 'plugin_data', 'gpt-astra-subagent'),
  ];
  const seenRoots = new Set<string>();
  const legacyBySessionId = new Map<string, { ms: number; row: SwarmSessionUsage }>();

  for (const candidate of legacyCandidateDirs) {
    const root = await safeDir(candidate);
    if (!root || seenRoots.has(root)) continue;
    seenRoots.add(root);
    const sessionsDir = await safeDir(path.join(root, 'sessions'));
    if (!sessionsDir) continue;
    try {
      for await (const entry of await fs.opendir(sessionsDir)) {
        if (!entry.isFile() || !/^[A-Za-z0-9._-]+\.json$/.test(entry.name)) continue;
        try {
          const s = await readSnapshot(path.join(sessionsDir, entry.name));
          const id = entry.name.slice(0, -5);
          if (!s || s.session_id !== id) continue;
          const ts = toTimestamp(s.updated_at);
          const ms = ts?.ms ?? -Infinity;
          const prev = legacyBySessionId.get(id);
          if (prev && ms <= prev.ms) continue;
          const limit = count(s.max_context_tokens);
          const rawRt = s.harness_type === 'astra-native' ? 'native' : s.harness_type;
          legacyBySessionId.set(id, {
            ms,
            row: {
              source: 'legacy',
              swarmId: clean(s.team_id) || null,
              swarmTitle: clean(s.team_id) ? `历史会话 · ${clean(s.team_id)}` : null,
              memberName: clean(s.agent_id) || null,
              runtime: oneOf(rawRt, swarmRuntimeTypes),
              sessionId: clean(s.session_id),
              cwd: clean(s.cwd),
              model: clean(s.model) || 'unknown',
              profile: clean(s.profile) || null,
              protocol: oneOf(s.protocol, swarmProtocols),
              turns: count(s.turns),
              maxContextTokens: limit >= MIN_SWARM_CONTEXT_TOKENS && limit <= MAX_SWARM_CONTEXT_TOKENS ? limit : initialLimit,
              compactions: count(s.compactions),
              chunkCompactions: count(s.chunk_compactions),
              updatedAt: ts?.iso ?? null,
              ...tokenUsage(s.total_input_tokens, s.total_cached_tokens, s.total_output_tokens, s.total_reasoning_tokens),
            },
          });
        } catch { /* Skip corrupt snapshot */ }
      }
    } catch { /* Ignore unreadable legacy folder */ }
  }

  for (const { row } of legacyBySessionId.values()) sessions.push(row);

  const totals = emptyTotals();
  const bySource: Record<SwarmUsageSource, SwarmUsageTotals> = { swarm: emptyTotals(), legacy: emptyTotals() };
  const swarmIdsAll = new Set<string>();
  const swarmIdsBySource: Record<SwarmUsageSource, Set<string>> = { swarm: new Set(), legacy: new Set() };
  const byModelMap = new Map<string, SwarmUsageByModel>();
  const byDayMap = new Map<string, SwarmUsageByDay>();

  for (const s of sessions) {
    addTokens(totals, s);
    addTokens(bySource[s.source], s);
    if (s.swarmId) {
      swarmIdsAll.add(`${s.source}:${s.swarmId}`);
      swarmIdsBySource[s.source].add(s.swarmId);
    }

    const modelKey = JSON.stringify([s.model, s.protocol]);
    const modelGroup = byModelMap.get(modelKey) ?? {
      ...tokenUsage(0, 0, 0, 0),
      model: s.model,
      protocol: s.protocol,
      sessionCount: 0,
      turns: 0,
    };
    addTokens(modelGroup, s);
    byModelMap.set(modelKey, modelGroup);

    if (s.updatedAt) {
      const date = s.updatedAt.slice(0, 10);
      const dayKey = `${date}:${s.source}`;
      const dayGroup = byDayMap.get(dayKey) ?? {
        ...tokenUsage(0, 0, 0, 0),
        date,
        source: s.source,
        sessionCount: 0,
        turns: 0,
      };
      addTokens(dayGroup, s);
      byDayMap.set(dayKey, dayGroup);
    }
  }

  totals.swarmCount = swarmIdsAll.size;
  bySource.swarm.swarmCount = swarmIdsBySource.swarm.size;
  bySource.legacy.swarmCount = swarmIdsBySource.legacy.size;

  const byModel = [...byModelMap.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model) || (a.protocol ?? '').localeCompare(b.protocol ?? ''),
  );
  const byDay = [...byDayMap.values()].sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source));
  sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.sessionId.localeCompare(b.sessionId));

  return { totals, bySource, byModel, byDay, sessions, updatedAt: now() };
}

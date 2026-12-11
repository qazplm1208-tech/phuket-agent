import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  swarmRuntimeTypes,
  swarmWorkspaceModes,
  type KillSwarmMemberRequest,
  type KillSwarmMemberResponse,
  type PostSwarmBoardRequest,
  type PostSwarmBoardResponse,
  type SwarmBoardMessage,
  type SwarmBoardSnapshot,
  type SwarmBoardSummary,
  type SwarmBoardsResponse,
  type SwarmChannel,
  type SwarmMember,
  type SwarmMemberState,
  type SwarmMeta,
  type SwarmPlan,
  type SwarmPlanThread,
  type SwarmScreenshot,
  type SwarmTokenUsage,
} from '../shared/types.js';
import { cacheHitRatePct, conflict, isRecord, missing, now } from './common.js';
import { checkUnlinkedPath, jsonText, parseJson, swarmStateDir } from './configFiles.js';
import type { AgentDb } from './db.js';
import { pythonChildEnv } from './pythonEnv.js';
import { detectPython, pythonLines } from './swarmPython.js';
import { publicStrings, scrub, secrets, swarmPublicText } from './swarmRedaction.js';
import * as v from './validation.js';

const MAX_BOARD_BYTES = 16 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
const MEMBER_STATES: readonly SwarmMemberState[] = ['working', 'waiting', 'stopped', 'killed'];

function count(val: unknown): number {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : 0;
}

function toIsoTimestamp(val: unknown): string | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

function boardKeys(db: AgentDb) {
  const env = Object.entries(process.env).flatMap(([name, value]) =>
    value && /(?:^|_)(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(name) ? [value] : [],
  );
  return secrets(db, env);
}

function swarmsRoot() {
  return path.join(swarmStateDir(), 'swarms');
}

function swarmDirPath(swarmId: string) {
  const validId = v.swarmIdSchema(swarmId);
  const root = swarmsRoot();
  const dir = path.join(root, validId);
  checkUnlinkedPath(dir);
  return { swarmId: validId, root, dir };
}

function safeStat(file: string) {
  checkUnlinkedPath(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw conflict('Refusing a linked or non-regular swarm state file.');
  }
  return stat;
}

function readBoundedText(file: string): string | null {
  const before = safeStat(file);
  if (!before) return null;
  if (before.size > MAX_BOARD_BYTES) throw conflict('Swarm board file exceeds the 16 MiB read limit.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > MAX_BOARD_BYTES) {
      throw conflict('Swarm state file changed concurrently; retry.');
    }
    const buf = Buffer.allocUnsafe(stat.size);
    for (let i = 0; i < buf.length;) {
      const n = fs.readSync(fd, buf, i, buf.length - i, i);
      if (!n) throw conflict('Swarm state file truncated; retry.');
      i += n;
    }
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readJsonOrEmpty(file: string): Record<string, any> {
  try {
    return parseJson(readBoundedText(file));
  } catch {
    return {};
  }
}

function* readJsonLines(file: string): Generator<Record<string, any>> {
  const text = readBoundedText(file);
  if (!text) return;
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(parsed)) yield parsed;
  }
}

function tokenUsage(raw: unknown): SwarmTokenUsage {
  const u = isRecord(raw) ? raw : {};
  const inputTokens = count(u.input_tokens ?? u.inputTokens);
  const cachedTokens = Math.min(count(u.cached_tokens ?? u.cachedTokens), inputTokens);
  const outputTokens = count(u.output_tokens ?? u.outputTokens);
  const reasoningTokens = count(u.reasoning_tokens ?? u.reasoningTokens);
  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens,
    cacheHitRatePct: cacheHitRatePct(cachedTokens, inputTokens),
  };
}

function imageMimeFromMagic(ext: string, head: Buffer): string | null {
  if (ext === '.png' && head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return 'image/png';
  }
  if ((ext === '.jpg' || ext === '.jpeg') && head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'image/jpeg';
  }
  if (ext === '.gif' && head.length >= 6 && head.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
    return 'image/gif';
  }
  if (
    ext === '.webp' &&
    head.length >= 12 &&
    head.subarray(0, 4).toString('ascii') === 'RIFF' &&
    head.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function validateScreenshotFile(rawPath: string): { file: string; contentType: string; size: number } | null {
  if (!rawPath || !path.isAbsolute(rawPath) || rawPath.includes('\x00')) return null;
  const ext = path.extname(rawPath).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) return null;
  try {
    const stat = fs.lstatSync(rawPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_SCREENSHOT_BYTES) return null;
    const fd = fs.openSync(rawPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const head = Buffer.alloc(16);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      const contentType = imageMimeFromMagic(ext, head.subarray(0, n));
      if (!contentType) return null;
      return { file: rawPath, contentType, size: stat.size };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseInlineScreenshots(text: string): { path: string; caption: string }[] {
  const result: { path: string; caption: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*Screenshot:\s*([^|\r\n]+?)(?:\s*\|\s*(.*))?$/i.exec(line);
    if (!match) continue;
    const p = match[1].trim();
    const caption = (match[2] ?? '').trim();
    if (p) result.push({ path: p, caption });
  }
  return result;
}

function parseMentions(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s([{"'])@(#?[a-z0-9][a-z0-9_-]{0,31})\b/gi)) {
    found.add(m[1].toLowerCase());
  }
  return [...found];
}

function cleanLabel(val: unknown, keys: string[], maxLen = 200): string {
  if (typeof val !== 'string') return '';
  return swarmPublicText(scrub(val, keys)).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim().slice(0, maxLen);
}

function parseMeta(swarmId: string, raw: Record<string, any>, keys: string[]): SwarmMeta {
  return {
    swarmId,
    title: cleanLabel(raw.title, keys, 120) || swarmId,
    workspace: cleanLabel(raw.workspace, keys, 4096),
    createdAt: toIsoTimestamp(raw.created_at ?? raw.createdAt),
    updatedAt: toIsoTimestamp(raw.updated_at ?? raw.updatedAt),
    archived: raw.archived === true,
  };
}

function parsePlan(raw: Record<string, any>, keys: string[]): SwarmPlan {
  const goal = isRecord(raw.goal) && (typeof raw.goal.title === 'string' || typeof raw.goal.line === 'string')
    ? {
      title: cleanLabel(raw.goal.title, keys, 200),
      line: cleanLabel(raw.goal.line, keys, 500),
    }
    : null;
  const tasks: Record<string, string> = {};
  if (isRecord(raw.tasks)) {
    for (const [k, val] of Object.entries(raw.tasks)) {
      if (typeof val === 'string') tasks[cleanLabel(k, keys, 64)] = cleanLabel(val, keys, 500);
    }
  }
  const threads: SwarmPlanThread[] = Array.isArray(raw.threads)
    ? raw.threads.filter(isRecord).map((t, i) => ({
      id: cleanLabel(t.id, keys, 64) || `thread-${i + 1}`,
      title: cleanLabel(t.title, keys, 120),
      goal: cleanLabel(t.goal, keys, 400),
      tasks: Array.isArray(t.tasks) ? t.tasks.filter((x): x is string => typeof x === 'string').map(x => cleanLabel(x, keys, 64)) : [],
    }))
    : [];
  return {
    goal,
    tasks,
    threads,
    updatedAt: toIsoTimestamp(raw.updated_at ?? raw.updatedAt),
  };
}

function parseMembers(raw: Record<string, any>, keys: string[]): SwarmMember[] {
  const members: SwarmMember[] = [];
  for (const [key, item] of Object.entries(raw)) {
    if (!isRecord(item)) continue;
    const name = cleanLabel(item.name ?? key, keys, 32);
    if (!name) continue;
    const runtime = swarmRuntimeTypes.find(rt => rt === item.runtime) ?? 'native';
    const state = MEMBER_STATES.find(s => s === item.state) ?? 'stopped';
    const workspaceMode = swarmWorkspaceModes.find(m => m === (item.workspace_mode ?? item.workspaceMode)) ?? 'inherit';
    members.push({
      name,
      model: cleanLabel(item.model, keys, 128),
      profile: cleanLabel(item.profile, keys, 64),
      runtime,
      state,
      workspaceMode,
      workspacePath: cleanLabel(item.workspace_path ?? item.workspacePath, keys, 4096),
      channels: Array.isArray(item.channels)
        ? item.channels.filter((c): c is string => typeof c === 'string').map(c => cleanLabel(c, keys, 32)).filter(Boolean)
        : ['main'],
      parent: cleanLabel(item.parent, keys, 32) || 'coordinator',
      forkedFrom: cleanLabel(item.forked_from ?? item.forkedFrom, keys, 32) || null,
      parkedOn: cleanLabel(item.parked_on ?? item.parkedOn, keys, 120) || null,
      parkedSince: toIsoTimestamp(item.parked_since ?? item.parkedSince),
      lastReadSeq: count(item.last_read_seq ?? item.lastReadSeq),
      lastPostSeq: count(item.last_post_seq ?? item.lastPostSeq),
      lastPostAt: toIsoTimestamp(item.last_post_at ?? item.lastPostAt),
      error: cleanLabel(item.error, keys, 500) || null,
      createdAt: toIsoTimestamp(item.created_at ?? item.createdAt),
      updatedAt: toIsoTimestamp(item.updated_at ?? item.updatedAt),
      usage: tokenUsage(item.usage),
    });
  }
  const order: Record<SwarmMemberState, number> = { working: 0, waiting: 1, stopped: 2, killed: 3 };
  return members.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
}

function screenshotUrl(swarmId: string, seq: number, index: number) {
  return `/api/swarm/board/screenshot?swarmId=${encodeURIComponent(swarmId)}&seq=${seq}&index=${index}`;
}

function parseBoardMessages(swarmId: string, dir: string, keys: string[], validateImages: boolean) {
  const messages: SwarmBoardMessage[] = [];
  const allScreenshots: SwarmScreenshot[] = [];
  const channelCounts = new Map<string, number>();
  let headSeq = 0;

  for (const row of readJsonLines(path.join(dir, 'board.jsonl'))) {
    const seq = count(row.seq);
    if (seq <= 0) continue;
    headSeq = Math.max(headSeq, seq);
    const ts = toIsoTimestamp(row.ts ?? row.time ?? row.created_at);
    const sender = cleanLabel(row.sender ?? row.agent, keys, 32) || 'unknown';
    const channel = cleanLabel(row.channel, keys, 32) || 'main';
    const text = typeof row.text === 'string' ? swarmPublicText(scrub(row.text, keys)) : '';
    const kind = cleanLabel(row.kind, keys, 24) || 'message';
    const mentions = Array.isArray(row.mentions)
      ? row.mentions.filter((m): m is string => typeof m === 'string').map(m => cleanLabel(m, keys, 40)).filter(Boolean)
      : parseMentions(text);

    const rawShots = Array.isArray(row.screenshots) && row.screenshots.length
      ? row.screenshots.filter(isRecord).map(s => ({
        path: typeof s.path === 'string' ? s.path.trim() : '',
        caption: typeof s.caption === 'string' ? s.caption.trim() : '',
      }))
      : parseInlineScreenshots(text);

    const screenshots: SwarmScreenshot[] = rawShots
      .filter(s => Boolean(s.path))
      .map((s, index) => {
        const available = validateImages ? validateScreenshotFile(s.path) !== null : false;
        const shot: SwarmScreenshot = {
          path: scrub(s.path, keys),
          caption: cleanLabel(s.caption, keys, 200),
          seq,
          sender,
          channel,
          ts,
          index,
          available,
          url: available ? screenshotUrl(swarmId, seq, index) : null,
        };
        allScreenshots.push(shot);
        return shot;
      });

    channelCounts.set(channel, (channelCounts.get(channel) ?? 0) + 1);
    messages.push({ seq, ts, sender, channel, text, mentions, screenshots, kind });
  }

  messages.sort((a, b) => a.seq - b.seq);
  return { messages, allScreenshots, channelCounts, headSeq };
}

function parseChannels(raw: Record<string, any>, counts: Map<string, number>, keys: string[]): SwarmChannel[] {
  const byName = new Map<string, SwarmChannel>();
  for (const [key, item] of Object.entries(raw)) {
    if (!isRecord(item)) continue;
    const name = cleanLabel(item.name ?? key, keys, 32);
    if (!name) continue;
    byName.set(name, {
      name,
      topic: cleanLabel(item.topic, keys, 200),
      creator: cleanLabel(item.creator, keys, 32) || 'coordinator',
      archived: item.archived === true,
      subscribers: Array.isArray(item.subscribers)
        ? item.subscribers.filter((s): s is string => typeof s === 'string').map(s => cleanLabel(s, keys, 32)).filter(Boolean)
        : [],
      messageCount: counts.get(name) ?? 0,
      createdAt: toIsoTimestamp(item.created_at ?? item.createdAt),
    });
  }
  if (!byName.has('main')) {
    byName.set('main', {
      name: 'main',
      topic: 'Main swarm board',
      creator: 'coordinator',
      archived: false,
      subscribers: [],
      messageCount: counts.get('main') ?? 0,
      createdAt: null,
    });
  }
  for (const [name, msgCount] of counts) {
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        topic: '',
        creator: 'coordinator',
        archived: false,
        subscribers: [],
        messageCount: msgCount,
        createdAt: null,
      });
    }
  }
  return [...byName.values()].sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.name.localeCompare(b.name)));
}

function summarizeSwarm(swarmId: string, dir: string, keys: string[]): SwarmBoardSummary {
  const meta = parseMeta(swarmId, readJsonOrEmpty(path.join(dir, 'meta.json')), keys);
  const members = parseMembers(readJsonOrEmpty(path.join(dir, 'roster.json')), keys);
  const { messages, allScreenshots, channelCounts, headSeq } = parseBoardMessages(swarmId, dir, keys, false);
  const channels = parseChannels(readJsonOrEmpty(path.join(dir, 'channels.json')), channelCounts, keys);

  let latestIso = meta.updatedAt;
  const observe = (ts: string | null) => {
    if (ts && (!latestIso || ts > latestIso)) latestIso = ts;
  };
  for (const m of members) observe(m.updatedAt);
  for (const msg of messages) observe(msg.ts);

  return {
    swarmId,
    title: meta.title,
    workspace: meta.workspace,
    archived: meta.archived,
    memberCount: members.length,
    workingCount: members.filter(m => m.state === 'working').length,
    waitingCount: members.filter(m => m.state === 'waiting').length,
    stoppedCount: members.filter(m => m.state === 'stopped').length,
    killedCount: members.filter(m => m.state === 'killed').length,
    messageCount: messages.length,
    channelCount: channels.length,
    screenshotCount: allScreenshots.length,
    latestSeq: headSeq,
    createdAt: meta.createdAt,
    updatedAt: latestIso,
  };
}

function listSwarmIds(): string[] {
  const root = swarmsRoot();
  if (!fs.existsSync(root)) return [];
  checkUnlinkedPath(root);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.isSymbolicLink() && v.swarmBoardQuery.safeParse({ swarmId: e.name }).success)
    .map(e => e.name)
    .sort();
}

export function listSwarmBoards(db: AgentDb): SwarmBoardsResponse {
  const keys = boardKeys(db);
  const swarms = listSwarmIds()
    .map(id => {
      try {
        return summarizeSwarm(id, path.join(swarmsRoot(), id), keys);
      } catch {
        return null;
      }
    })
    .filter((s): s is SwarmBoardSummary => s !== null)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.swarmId.localeCompare(b.swarmId));
  return publicStrings({ swarms, stateDir: swarmStateDir(), updatedAt: now() }, keys);
}

export function getSwarmBoard(db: AgentDb, requestedSwarmId?: string, requestedChannel?: string): SwarmBoardSnapshot {
  const parsed = v.swarmBoardQuery.parse({
    ...(requestedSwarmId ? { swarmId: requestedSwarmId } : {}),
    ...(requestedChannel !== undefined ? { channel: requestedChannel } : {}),
  });
  const keys = boardKeys(db);
  const selectedChannel = parsed.channel && parsed.channel !== '' ? parsed.channel : '*';

  let swarmId = parsed.swarmId;
  if (!swarmId) {
    const listed = listSwarmBoards(db).swarms;
    if (!listed.length) {
      return {
        swarmId: '',
        selectedChannel,
        meta: { swarmId: '', title: '', workspace: '', createdAt: null, updatedAt: null, archived: false },
        plan: { goal: null, tasks: {}, threads: [], updatedAt: null },
        members: [],
        channels: [{ name: 'main', topic: 'Main swarm board', creator: 'coordinator', archived: false, subscribers: [], messageCount: 0, createdAt: null }],
        messages: [],
        screenshots: [],
        headSeq: 0,
        updatedAt: now(),
      };
    }
    swarmId = listed[0].swarmId;
  }

  const { dir } = swarmDirPath(swarmId);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) throw missing('Swarm');

  const meta = parseMeta(swarmId, readJsonOrEmpty(path.join(dir, 'meta.json')), keys);
  const plan = parsePlan(readJsonOrEmpty(path.join(dir, 'plan.json')), keys);
  const members = parseMembers(readJsonOrEmpty(path.join(dir, 'roster.json')), keys);
  const { messages, allScreenshots, channelCounts, headSeq } = parseBoardMessages(swarmId, dir, keys, true);
  const channels = parseChannels(readJsonOrEmpty(path.join(dir, 'channels.json')), channelCounts, keys);
  const filteredMessages = selectedChannel === '*' ? messages : messages.filter(m => m.channel === selectedChannel);

  return publicStrings(
    {
      swarmId,
      selectedChannel,
      meta,
      plan,
      members,
      channels,
      messages: filteredMessages,
      screenshots: allScreenshots,
      headSeq,
      updatedAt: now(),
    },
    keys,
  );
}

export function readBoardScreenshot(query: unknown): { contentType: string; data: Buffer } {
  const { swarmId, seq, index } = v.swarmScreenshotQuery.parse(query);
  const { dir } = swarmDirPath(swarmId);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw missing('Swarm');

  let rawPath: string | null = null;
  for (const row of readJsonLines(path.join(dir, 'board.jsonl'))) {
    if (count(row.seq) !== seq) continue;
    const rawShots = Array.isArray(row.screenshots) && row.screenshots.length
      ? row.screenshots.filter(isRecord).map(s => (typeof s.path === 'string' ? s.path.trim() : '')).filter(Boolean)
      : typeof row.text === 'string'
        ? parseInlineScreenshots(row.text).map(s => s.path)
        : [];
    rawPath = rawShots[index] ?? null;
    break;
  }
  if (!rawPath) throw missing('Screenshot');
  const validated = validateScreenshotFile(rawPath);
  if (!validated) throw missing('Screenshot file');
  const data = fs.readFileSync(validated.file);
  return { contentType: validated.contentType, data };
}

async function withSwarmLock<T>(db: AgentDb, dir: string, action: () => T): Promise<T> {
  const lockFile = path.join(dir, '.swarm.lock');
  safeStat(lockFile);
  const python = detectPython(db.get('swarm').pythonPath);
  if (python.meetsMinimum && python.executable) {
    const source = `import os, stat, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1: raise ValueError('invalid lock')
if os.name == 'nt':
 import msvcrt
 msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
else:
 import fcntl
 fcntl.flock(fd, fcntl.LOCK_EX)
print('locked', flush=True)
sys.stdin.readline()`;
    return pythonLines(
      python.executable,
      ['-c', source, lockFile],
      dir,
      pythonChildEnv(['SystemRoot', 'WINDIR', 'TEMP', 'TMP']),
      async line => {
        if ((await line()) !== 'locked') throw conflict('Could not lock swarm state.');
        return action();
      },
      10000,
    );
  }
  return action();
}

function writeAtomicJson(file: string, obj: unknown) {
  safeStat(file);
  const tmp = file + '.tmp-' + randomUUID();
  checkUnlinkedPath(tmp);
  try {
    fs.writeFileSync(tmp, jsonText(obj), { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export async function postBoardMessage(db: AgentDb, input: PostSwarmBoardRequest): Promise<PostSwarmBoardResponse> {
  const req = v.postSwarmBoard.parse(input);
  const { swarmId, dir } = swarmDirPath(req.swarmId);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) throw missing('Swarm');
  const keys = boardKeys(db);
  const channel = req.channel ?? 'main';
  const sender = req.sender ?? 'coordinator';
  const cleanText = swarmPublicText(scrub(req.text, keys));

  const created = await withSwarmLock(db, dir, () => {
    const boardPath = path.join(dir, 'board.jsonl');
    safeStat(boardPath);
    let headSeq = 0;
    for (const row of readJsonLines(boardPath)) {
      headSeq = Math.max(headSeq, count(row.seq));
    }
    const seq = headSeq + 1;
    const tsSec = Date.now() / 1000;
    const mentions = parseMentions(cleanText);
    const inlineShots = parseInlineScreenshots(cleanText);
    const kind = cleanText.includes('[done]') ? 'done' : cleanText.includes('[stall]') ? 'stall' : 'message';
    const record = {
      seq,
      ts: tsSec,
      sender,
      channel,
      text: cleanText,
      mentions,
      screenshots: inlineShots,
      kind,
    };
    fs.appendFileSync(boardPath, JSON.stringify(record) + '\n', { mode: 0o600 });

    const metaPath = path.join(dir, 'meta.json');
    const meta = readJsonOrEmpty(metaPath);
    writeAtomicJson(metaPath, {
      swarm_id: swarmId,
      title: typeof meta.title === 'string' && meta.title ? meta.title : swarmId,
      workspace: typeof meta.workspace === 'string' ? meta.workspace : '',
      created_at: typeof meta.created_at === 'number' ? meta.created_at : tsSec,
      updated_at: tsSec,
      archived: meta.archived === true,
    });

    const tsIso = new Date(tsSec * 1000).toISOString();
    const screenshots: SwarmScreenshot[] = inlineShots.map((s, index) => {
      const available = validateScreenshotFile(s.path) !== null;
      return {
        path: scrub(s.path, keys),
        caption: cleanLabel(s.caption, keys, 200),
        seq,
        sender,
        channel,
        ts: tsIso,
        index,
        available,
        url: available ? screenshotUrl(swarmId, seq, index) : null,
      };
    });

    const message: SwarmBoardMessage = {
      seq,
      ts: tsIso,
      sender,
      channel,
      text: cleanText,
      mentions,
      screenshots,
      kind,
    };
    return { message, headSeq: seq };
  });

  return publicStrings(created, keys);
}

export async function killBoardMember(db: AgentDb, input: KillSwarmMemberRequest): Promise<KillSwarmMemberResponse> {
  const req = v.killSwarmMember.parse(input);
  const { swarmId, dir } = swarmDirPath(req.swarmId);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw missing('Swarm');

  const updatedAt = await withSwarmLock(db, dir, () => {
    const rosterPath = path.join(dir, 'roster.json');
    const roster = readJsonOrEmpty(rosterPath);
    const member = roster[req.name];
    if (!isRecord(member)) throw missing('Swarm member');

    const tsSec = Date.now() / 1000;
    roster[req.name] = {
      ...member,
      state: 'killed',
      parked_on: null,
      parked_since: null,
      updated_at: tsSec,
    };
    writeAtomicJson(rosterPath, roster);

    // Clean managed share/branch workspace strictly inside <swarmDir>/workspaces/<name>.
    const wsMode = member.workspace_mode ?? member.workspaceMode;
    const managedWs = path.resolve(dir, 'workspaces', req.name);
    if ((wsMode === 'share' || wsMode === 'branch') && fs.lstatSync(managedWs, { throwIfNoEntry: false })?.isDirectory()) {
      checkUnlinkedPath(managedWs);
      if (!path.relative(path.resolve(dir, 'workspaces'), path.dirname(managedWs))) {
        fs.rmSync(managedWs, { recursive: true, force: true, maxRetries: 3 });
      }
    }

    const boardPath = path.join(dir, 'board.jsonl');
    safeStat(boardPath);
    let headSeq = 0;
    for (const row of readJsonLines(boardPath)) headSeq = Math.max(headSeq, count(row.seq));
    fs.appendFileSync(
      boardPath,
      JSON.stringify({
        seq: headSeq + 1,
        ts: tsSec,
        sender: 'coordinator',
        channel: 'main',
        text: `@${req.name} killed from Desktop UI.`,
        mentions: [req.name],
        screenshots: [],
        kind: 'system',
      }) + '\n',
      { mode: 0o600 },
    );

    const metaPath = path.join(dir, 'meta.json');
    const meta = readJsonOrEmpty(metaPath);
    writeAtomicJson(metaPath, {
      swarm_id: swarmId,
      title: typeof meta.title === 'string' && meta.title ? meta.title : swarmId,
      workspace: typeof meta.workspace === 'string' ? meta.workspace : '',
      created_at: typeof meta.created_at === 'number' ? meta.created_at : tsSec,
      updated_at: tsSec,
      archived: meta.archived === true,
    });

    return new Date(tsSec * 1000).toISOString();
  });

  return { ok: true, swarmId, name: req.name, state: 'killed', updatedAt };
}

export async function deleteBoard(db: AgentDb, swarmIdInput: string): Promise<void> {
  const { swarmId } = v.deleteSwarmBoardQuery.parse({ swarmId: swarmIdInput });
  const { dir } = swarmDirPath(swarmId);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw conflict('Swarm path must be a directory.');
  // Acquire lock first to ensure we don't delete while a write is mid-flight, then remove after release.
  await withSwarmLock(db, dir, () => true);
  checkUnlinkedPath(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { APP_VERSION, HARNESS_RESOURCE_ID, HARNESS_VERSION } from '../shared/constants.js';
import { harnessPeerMessageKinds, harnessRuntimeTypes, harnessStewardFeedKinds, type HarnessCategorySummary, type HarnessStewardFeedEntry, type ApplyHarnessRequest, type ApplyHarnessResult, type HarnessBoardSnapshot, type HarnessBusMessage,
  type HarnessBusPeer, type HarnessBusSnapshot, type HarnessConversationSummary, type HarnessConfig, type HarnessDiffPreview, type HarnessProfileSummary, type HarnessStatus,
  type HarnessTestRequest, type HarnessTestResult, type HarnessWorklogAgentSummary, type HarnessWorklogEntry, type HarnessWorklogQuery, type HarnessWorklogResponse,
  type RemoveHarnessRequest, type SaveHarnessRequest } from '../shared/types.js';
import { bad, conflict, elapsed, getUserHome, isRecord, missing, now } from './common.js';
import { checkUnlinkedPath, commitFiles, harnessPaths, jsonText, managedText, parseJson, type Plan } from './configFiles.js';
import type { StoredSubagentConfig, AgentDb } from './db.js';
import { bundledHarnessScript, detectHarnessRuntimes, harnessClientStates, harnessInstallPlan, harnessServerName, harnessUninstallPlan, renderHarnessConfigFile } from './harnessHarnesses.js';
import { strictAntiChatterPreview } from './harnessTemplates.js';
import { pythonChildEnv } from './pythonEnv.js';
import { resolvedConfig } from './subagentConnections.js';
import { detectPython } from './subagentPython.js';
import { publicStrings, safeFile, scrub, secrets } from './subagentRedaction.js';
import { applyHarness as applyInput, harnessBusQuery, harnessCategorySlug, harnessPublicText as text, harnessWorklogAgentId, harnessWorklogQuery, removeHarness as removeInput, saveHarness as saveInput, harnessRuntimeIssue, scrubModelSettings, storedHarnessConfig, testHarness as testInput } from './validation.js';

function connections(db: AgentDb, requireBindings = false) {
  const sub = resolvedConfig(db.get('subagent'), requireBindings);
  return { sub, keys: secrets(db, [sub.apiKey, ...sub.profiles.map(p => p.apiKey)]) };
}
function summaries(sub: StoredSubagentConfig): HarnessProfileSummary[] {
  return [{ id: 'default', name: sub.groupName || 'Default', groupName: sub.groupName, protocol: sub.protocol, model: sub.model, models: sub.models, isDefault: true, notes: sub.notes },
    ...sub.profiles.filter(p => p.enabled).map(({ id, name, groupName, protocol, model, models, notes }) => ({ id, name, groupName, protocol, model, models, isDefault: false, notes: text(notes) }))];
}
export function getHarnessStatus(db: AgentDb): HarnessStatus {
  const { sub, keys } = connections(db), saved = db.get('harness'), python = detectPython(sub.pythonPath);
  const config = { ...saved, ...scrubModelSettings(saved, keys) }, availableProfiles = publicStrings(summaries(sub), keys);
  return publicStrings({ preview: true, version: HARNESS_VERSION, config, python, runtimes: detectHarnessRuntimes(python), availableProfiles,
    clients: harnessClientStates(config, python.executable ?? 'python', availableProfiles), runtimeScriptPath: harnessPaths().runtimeServer,
    strictPromptPreview: strictAntiChatterPreview(config), updatedAt: now() }, keys);
}
function settings(db: AgentDb, options: SaveHarnessRequest, keys: string[]) {
  // Scrub before persisting, not just at display time: a rotated credential will no longer be in the redaction set.
  const merged = { ...db.get('harness'), ...options };
  const issue = harnessRuntimeIssue(merged);
  if (issue) throw bad(issue.message);
  const parsed = storedHarnessConfig.safeParse(publicStrings({ ...merged, ...scrubModelSettings(merged, keys) }, keys));
  if (!parsed.success) throw bad('Invalid harness configuration after credential redaction. Check IDs, paths and text lengths.');
  return parsed.data;
}
export function saveHarnessConfig(db: AgentDb, req: SaveHarnessRequest): HarnessStatus {
  const c = settings(db, saveInput.parse(req), connections(db).keys);
  if (!isDeepStrictEqual(c, db.get('harness'))) db.set('harness', { ...c, updatedAt: now() });
  return getHarnessStatus(db);
}
function prepare(db: AgentDb, req: ApplyHarnessRequest, preview: boolean) {
  const { sub, keys } = connections(db, true), { targets, ...options } = applyInput.parse(req), python = detectPython(sub.pythonPath);
  if (!preview && (!sub.baseUrl || !sub.model)) throw bad('Configure the default Subagent connection before deploying the harness.');
  if (!preview && !python.meetsMinimum) throw bad(python.error ?? 'Python 3.10 or later is required to deploy the harness.');
  const config = settings(db, { ...options, enabled: options.enabled ?? true }, keys);
  for (const id of targets) config.targets[id] = true;
  const plan = harnessInstallPlan(targets, config, sub, python.executable ?? 'python', keys, publicStrings(summaries(sub), keys));
  return { plan, config, keys, python };
}
export function previewHarness(db: AgentDb, req: ApplyHarnessRequest): HarnessDiffPreview {
  const { plan, keys, python } = prepare(db, req, true);
  const warnings = ['Selected runtimes store the default and enabled profile credentials in private harness.json files (mode 0600).'];
  if (!python.meetsMinimum) warnings.push('Python 3.10 or later is required to apply.');
  return { preview: true, warnings, files: [...plan].map(([file, next]) => ({ path: scrub(file, keys), before: safeFile(file, managedText(file), keys), after: safeFile(file, next?.toString() ?? null, keys) })) };
}
function commit(db: AgentDb, plan: Plan, config: HarnessConfig, reason: string): ApplyHarnessResult {
  if (!isDeepStrictEqual(db.get('harness'), config) || [...plan].some(([file, next]) => managedText(file) !== (next?.toString() ?? null))) config.updatedAt = now();
  plan.harness = { config };
  const system = commitFiles(db, reason, plan);
  return { system: publicStrings(system, secrets(db, process.env.ASTRA_API_KEY)), status: getHarnessStatus(db) };
}
export function applyHarness(db: AgentDb, req: ApplyHarnessRequest): ApplyHarnessResult {
  const { plan, config } = prepare(db, req, false);
  return commit(db, plan, config, 'Apply multi-agent harness');
}
export function removeHarness(db: AgentDb, req: RemoveHarnessRequest): ApplyHarnessResult {
  const { targets, removeRules } = removeInput.parse(req), config = db.get('harness'), plan = harnessUninstallPlan(targets, removeRules !== false);
  for (const id of targets) config.targets[id] = false;
  if (!Object.values(config.targets).some(Boolean)) config.enabled = false;
  return commit(db, plan, config, 'Remove multi-agent harness');
}

// A bounded, credential-free stdio conversation. Always reap the child, including on malformed output or timeout.
async function pythonLines<T>(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, interact: (line: () => Promise<string>, write: (s: string) => void) => Promise<T>) {
  const child = spawn(exe, ['-I', '-S', '-B', '-u', ...args], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout }), iter = lines[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined, bytes = 0;
  const failure = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error('Python stdio check failed.'));
    child.once('error', fail); child.stdin.once('error', fail); timer = setTimeout(fail, 8000);
    child.stdout.on('data', b => { if ((bytes += b.length) > 128 * 1024) fail(); });
  });
  try {
    const line = async () => { const r = await iter.next(); if (r.done) throw new Error('Unexpected end of Python output.'); return r.value; };
    return await Promise.race([failure, interact(line, s => { child.stdin.write(s + '\n'); })]);
  } finally { clearTimeout(timer); lines.close(); child.stdin.end(); child.kill(); await closed; }
}
const tools = ['harness_list_agents', 'harness_run_agent', 'harness_spawn_agent', 'harness_agent_status', 'harness_wait_agent', 'harness_list_bus', 'harness_send_peer_message', 'harness_read_worklogs', 'harness_set_conflict_catalog', 'harness_board_status'];
async function handshake(exe: string, config: string) {
  const script = bundledHarnessScript(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phuket-harness-check-'));
  try {
    const file = path.join(dir, 'harness.json'); fs.writeFileSync(file, config, { mode: 0o600, flag: 'wx' });
    const env = { ...pythonChildEnv(['SystemRoot', 'WINDIR', 'TEMP', 'TMP']), HOME: dir, USERPROFILE: dir, PHUKET_AGENT_USER_HOME: dir, PHUKET_HARNESS_DATA: dir, PLUGIN_DATA: dir, HARNESS_CONFIG_FILE: file };
    return await pythonLines(exe, [script], dir, env, async (line, write) => {
      const send = (msg: object) => write(JSON.stringify({ jsonrpc: '2.0', ...msg }));
      const receive = async (id: number) => { const m = JSON.parse(await line()); if (m?.jsonrpc !== '2.0' || m.id !== id || !isRecord(m.result)) throw new Error(); return m.result; };
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Phuket Agent', version: APP_VERSION } } });
      const init = await receive(1);
      if (init.serverInfo?.name !== harnessServerName || init.serverInfo.version !== HARNESS_VERSION) throw new Error();
      send({ method: 'notifications/initialized' }); send({ id: 2, method: 'tools/list', params: {} });
      const list = (await receive(2)).tools;
      if (!Array.isArray(list) || list.length !== tools.length || !tools.every(n => list.some(t => t?.name === n))) throw new Error();
      return { tools: list.map(t => String(t.name)), serverVersion: init.serverInfo.version, toolsCount: list.length };
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
function workspaceExists(c: HarnessConfig, workspace: string) {
  if (!workspace) return true; // A caller can supply cwd at run time.
  const h = harnessPaths(), files = c.targets.antigravity ? [h.pluginConfig] : [];
  if (!files.length || Object.entries(c.targets).some(([id, enabled]) => id !== 'antigravity' && enabled)) files.push(h.runtimeConfig);
  const expanded = workspace.replace(/^~(?=[\\/]|$)/, () => getUserHome());
  return files.every(file => { try { return fs.statSync(path.resolve(path.dirname(file), expanded)).isDirectory(); } catch { return false; } });
}
export async function testHarness(db: AgentDb, req: HarnessTestRequest): Promise<HarnessTestResult> {
  const start = performance.now(), { agentId, pythonPath } = testInput.parse(req), { sub, keys } = connections(db, true), c = db.get('harness');
  const python = detectPython(pythonPath ?? sub.pythonPath), runtimes = detectHarnessRuntimes(python), profiles = new Set(summaries(sub).map(p => p.id.toLowerCase()));
  const runtimeReady = runtimes.some(r => c.allowedRuntimes.includes(r.id) && r.available), workspaceReady = workspaceExists(c, c.defaultWorkspace);
  const selected = c.agents.filter(a => a.enabled && (!agentId || a.id === agentId));
  if (agentId && !selected.length) throw missing('Enabled harness agent');
  const agents = selected.map(a => {
    const workspace = a.workspace || c.defaultWorkspace, exists = workspaceExists(c, workspace), runtimeAvailable = runtimes.some(r => r.id === a.harnessType && r.available), profileFound = profiles.has(a.profileId.toLowerCase());
    const allowed = c.allowedRuntimes.includes(a.harnessType);
    const issues = [!exists && 'Workspace directory not found.', !allowed && 'Runtime is disabled in allowedRuntimes.', !runtimeAvailable && 'Runtime not available.', !profileFound && 'Enabled profile not found.'].filter(Boolean);
    return { agentId: a.id, roleName: a.roleName, harnessType: a.harnessType, runtimeAvailable, workspace, workspaceExists: exists, profileFound, ok: !issues.length, ...(issues.length ? { issue: issues.join(' ') } : {}) };
  });
  const result: HarnessTestResult = { ok: false, preview: true, latencyMs: 0, pythonExecutable: python.executable, pythonVersion: python.version, serverVersion: null, toolsCount: 0, tools: [], agents, testedAt: now() };
  if (!python.meetsMinimum || !python.executable) result.error = python.error ?? 'Python 3.10 or later is required.';
  else try {
    const at = performance.now(); Object.assign(result, await handshake(python.executable, renderHarnessConfigFile(c, sub, true, keys)), { handshakeLatencyMs: elapsed(at) });
    const issues = [!runtimeReady && 'No allowed harness runtime is available.', !workspaceReady && 'Default workspace directory not found.',
      agents.some(a => !a.ok) && 'One or more enabled agents failed readiness checks.'].filter(Boolean);
    result.ok = !issues.length;
    if (issues.length) result.error = issues.join(' ');
  } catch { result.error = 'The bundled harness server did not complete its MCP handshake.'; }
  result.latencyMs = elapsed(start); return publicStrings(result, keys);
}

const MAX_BUS_BYTES = 4 * 1024 * 1024;
function busPaths(requested?: string, requestedCategory?: string) {
  const { teamId = 'default', category = '' } = harnessBusQuery.parse({ teamId: requested, category: requestedCategory });
  const data = process.env.PHUKET_HARNESS_DATA || process.env.PLUGIN_DATA || path.join(getUserHome(), '.gemini', 'antigravity', 'plugin_data', harnessServerName);
  const bus = path.resolve(data, 'bus'), team = path.join(bus, teamId);
  checkUnlinkedPath(team);
  if (category) checkUnlinkedPath(path.join(team, 'categories', category));
  return { teamId, bus, team, category };
}
function busStat(file: string) {
  checkUnlinkedPath(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw conflict('Refusing a linked or non-regular harness bus file.');
  return stat;
}
function withBusFile<T>(file: string, read: (fd: number, size: number) => T) {
  const before = busStat(file);
  if (!before) return null;
  if (before.size > MAX_BUS_BYTES) throw conflict('Harness bus file exceeds the 4 MiB read limit.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > MAX_BUS_BYTES) throw conflict('Harness bus file changed; retry.');
    return read(fd, stat.size);
  } finally { fs.closeSync(fd); }
}
function readRange(fd: number, start: number, end: number) {
  const bytes = Buffer.allocUnsafe(end - start);
  for (let i = 0; i < bytes.length;) {
    const n = fs.readSync(fd, bytes, i, bytes.length - i, start + i);
    if (!n) throw conflict('Harness bus file changed; retry.');
    i += n;
  }
  return bytes;
}
const busText = (file: string) => withBusFile(file, (fd, size) => readRange(fd, 0, size).toString('utf8'));
function timestamp(v: unknown) {
  const ms = typeof v === 'number' ? v * 1000 : typeof v === 'string' ? Date.parse(v) : NaN, date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function validPeer(v: unknown): v is Record<string, any> {
  return isRecord(v) && harnessRuntimeTypes.some(type => type === v.harness_type) && ['idle', 'running', 'completed', 'failed'].some(s => s === v.status) && ['edit', 'readonly'].some(m => m === v.mode);
}
function busPeer(key: string, v: unknown): HarnessBusPeer[] {
  if (!validPeer(v)) return [];
  return [{ agentId: text(v.agent_id ?? v.id ?? key), roleName: text(v.role_name), responsibility: text(v.responsibility), harnessType: v.harness_type,
    workspace: text(v.workspace), ownedPaths: Array.isArray(v.owned_paths) ? v.owned_paths.filter((s: unknown) => typeof s === 'string') : [], mode: v.mode, status: v.status, updatedAt: timestamp(v.updated_at) }];
}
function messageTime(row: Record<string, any>) {
  return harnessPeerMessageKinds.includes(row.kind) && typeof row.id === 'string' && row.id && typeof row.from_agent === 'string' && row.from_agent && typeof row.to_agent === 'string' && row.to_agent
    ? timestamp(row.created_at) : null;
}
function busMessage(v: Record<string, any>): HarnessBusMessage | null {
  const createdAt = messageTime(v);
  return createdAt ? { id: v.id, fromAgent: v.from_agent, fromRole: text(v.from_role), toAgent: v.to_agent, kind: v.kind,
    subject: text(v.subject), body: text(v.body), replyTo: text(v.reply_to) || null, expectReply: v.expect_reply === true, createdAt } : null;
}
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string').map(text) : [];
const rows = (v: unknown): Record<string, any>[] => Array.isArray(v) ? v.filter(isRecord) : [];
function busKeys(db: AgentDb) {
  const env = Object.entries(process.env).flatMap(([name, value]) => value && /(?:^|_)(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(name) ? [value] : []);
  return secrets(db, env);
}
const resources = (v: unknown) => Object.entries(isRecord(v) ? v : {}).filter(([name]) => HARNESS_RESOURCE_ID.test(name));
function* activeNotices(b: Record<string, any>) {
  for (const [resource, row] of resources(b.active_notices)) {
    const postedAt = timestamp(isRecord(row) ? row.posted_at : null);
    if (isRecord(row) && postedAt) yield { resource, row, postedAt };
  }
}
function boardSnapshot(b: Record<string, any>, category: string, keys: string[]): HarnessBoardSnapshot {
  const watchCategories = [...new Set(strings(b.watch_categories))].filter(id => id !== category && harnessCategorySlug.safeParse(id).success && scrub(id, keys) === id);
  return {
    watchCategories,
    potentialConflicts: rows(b.potential_conflicts).filter(r => HARNESS_RESOURCE_ID.test(text(r.resource))).map(r => ({ resource: text(r.resource), description: text(r.description), matchKeywords: strings(r.match_keywords) })),
    activeNotices: Array.from(activeNotices(b), ({ resource, row, postedAt }) => ({ noticeId: text(row.notice_id), resource, holderAgent: text(row.holder_agent), holderRole: text(row.holder_role), commandSummary: text(row.command_summary), executed: row.executed === true, postedAt })),
    queues: Object.fromEntries(resources(b.queues).map(([resource, queue]) => [scrub(resource, keys), rows(queue).flatMap(w => {
      const enqueuedAt = timestamp(w.enqueued_at);
      return enqueuedAt ? [{ agentId: text(w.agent_id), roleName: text(w.role_name), commandSummary: text(w.command_summary), enqueuedAt }] : [];
    })])),
    pendingTurns: Object.fromEntries(resources(b.pending_turns).flatMap(([resource, turn]) => {
      const notifiedAt = timestamp(isRecord(turn) ? turn.notified_at : null);
      return isRecord(turn) && notifiedAt ? [[scrub(resource, keys), { agentId: text(turn.agent_id), roleName: text(turn.role_name), notifiedAt }]] : [];
    })),
    recentEvents: rows(b.recent_events).slice(-100).flatMap(e => {
      const createdAt = timestamp(e.created_at), type = text(e.type ?? e.event), resource = text(e.resource), agentId = text(e.agent_id);
      if (!type || !createdAt) return [];
      // Runtime events use `event` and event-specific fields. Do not serialize the whole record into detail.
      const detail = text(e.detail) || [text(e.reason), text(e.outcome), Number.isSafeInteger(e.queue_position) ? `#${e.queue_position}` : '', strings(e.resources).join(', ')].filter(Boolean).join(': ');
      const id = text(e.id) || createHash('sha256').update(JSON.stringify([createdAt, type, resource, agentId, detail])).digest('hex').slice(0, 20);
      return [{ id, type, resource, agentId, detail, createdAt }];
    }),
  };
}
function worklogFiles(team: string) {
  const dir = path.join(team, 'worklogs'); checkUnlinkedPath(dir);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw conflict('Harness worklogs must be a regular directory.');
  return fs.readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort().map(name => path.join(dir, name));
}
function* jsonLines(file: string) {
  for (const [line] of (busText(file) ?? '').matchAll(/[^\r\n]+/g)) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; } // A concurrent append can leave an incomplete final line.
    if (isRecord(row)) yield row;
  }
}
// The runtime atomically replaces each JSONL and numbers rounds from one. Read from the end: the bus overview needs one row's metadata, never an agent's whole history.
function worklogTail<T>(file: string, agentId: string, limit: number, project: (r: Record<string, any>, createdAt: string) => T) {
  const entries: T[] = []; let totalRounds = 0;
  withBusFile(file, (fd, size) => {
    let lineEnd = size;
    const consume = (start: number) => {
      const end = lineEnd; lineEnd = start - 1;
      if (start >= end) return;
      let row: unknown;
      try { row = JSON.parse(readRange(fd, start, end).toString('utf8')); } catch (err) { if (err instanceof SyntaxError) return; throw err; }
      if (!isRecord(row) || row.agent_id !== agentId || typeof row.round_number !== 'number' || !Number.isSafeInteger(row.round_number) || row.round_number <= 0) return;
      const createdAt = timestamp(row.created_at);
      if (!createdAt || !harnessRuntimeTypes.some(t => t === row.harness_type)) return;
      if (!entries.length) totalRounds = row.round_number;
      entries.push(project(row, createdAt));
    };
    for (let end = size; end > 0 && entries.length < limit;) {
      const start = Math.max(0, end - 8192), block = readRange(fd, start, end);
      for (let i = block.length - 1; i >= 0 && entries.length < limit; i--) if (block[i] === 10) consume(start + i + 1);
      end = start;
    }
    if (entries.length < limit) consume(0);
  });
  return { entries: entries.reverse(), totalRounds };
}
function worklogAgents(files: string[]): HarnessWorklogAgentSummary[] {
  return files.flatMap(file => {
    const agentId = path.basename(file, '.jsonl');
    if (!harnessWorklogAgentId.safeParse(agentId).success) return [];
    const { entries, totalRounds } = worklogTail(file, agentId, 1, (row, at) => ({ roleName: text(row.role_name), latestAt: at }));
    return [{ agentId, roundsCount: totalRounds, roleName: entries[0]?.roleName ?? '', latestAt: entries[0]?.latestAt ?? null }];
  });
}
export function getHarnessWorklogs(db: AgentDb, req: HarnessWorklogQuery): HarnessWorklogResponse {
  const { agentId, limit, teamId: requested } = harnessWorklogQuery.parse(req), { team, teamId } = busPaths(requested);
  // This route never enumerates the directory or opens another agent's log.
  const rounds = worklogTail<HarnessWorklogEntry>(path.join(team, 'worklogs', agentId + '.jsonl'), agentId, limit, (row, createdAt) => ({
    id: text(row.id), roundNumber: row.round_number, agentId, roleName: text(row.role_name), harnessType: row.harness_type, workspace: text(row.workspace),
    model: text(row.model), taskSummary: text(row.task_summary), howImplemented: text(row.how_implemented), filesChanged: strings(row.files_changed),
    commandsRun: rows(row.commands_run).map(c => ({ command: text(c.command), exitCode: Number.isSafeInteger(c.exit_code) ? c.exit_code : null })), status: text(row.status), createdAt,
  }));
  return publicStrings({ preview: true, teamId, agentId, ...rounds, updatedAt: now() }, busKeys(db));
}
// An unreadable sibling artifact does not prevent inspecting the selected conversation. Direct reads and destructive operations remain strict.
function indexRead<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}
function categoryNames(team: string, clearing = false) {
  const dir = path.join(team, 'categories'); checkUnlinkedPath(dir);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw conflict('Harness categories must be a regular directory.');
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    if (!harnessCategorySlug.safeParse(e.name).success) return [];
    if (clearing && e.isSymbolicLink()) throw conflict('Cannot clear a linked category.');
    return e.isDirectory() ? [e.name] : [];
  }).sort();
}
const boardFile = (dir: string) => parseJson(busText(path.join(dir, 'board.json')));
const activity = (c: { updatedAt: string | null }) => c.updatedAt ? Date.parse(c.updatedAt) : Number.MIN_SAFE_INTEGER;
function categoryView(team: string, category: string, selected: boolean) {
  const dir = path.join(team, 'categories', category), board = selected ? boardFile(dir) : indexRead(() => boardFile(dir)) ?? {};
  const readMeta = () => parseJson(busText(path.join(dir, 'meta.json')));
  const raw = selected ? readMeta() : indexRead(readMeta), meta = raw?.category === undefined || raw.category === category ? raw : undefined;
  const feed: HarnessStewardFeedEntry[] = [];
  let latest = timestamp(meta?.updated_at), activeNoticeCount = 0, feedCount = 0, blockerCount = 0;
  const observe = (at: string | null) => { if (at && (!latest || at > latest)) latest = at; };
  for (const n of activeNotices(board)) { activeNoticeCount++; observe(n.postedAt); }
  for (const e of rows(board.recent_events)) observe(timestamp(e.created_at));
  const scan = () => {
    for (const row of jsonLines(path.join(dir, 'steward_feed.jsonl'))) {
      const createdAt = timestamp(row.created_at);
      const kind = harnessStewardFeedKinds.find(k => k === row.kind);
      if (!createdAt || !kind || typeof row.id !== 'string' || !row.id || row.category !== category) continue;
      feedCount++; if (row.kind === 'blocker_escalation') blockerCount++; observe(createdAt);
      if (!selected) continue; // Index counts never expose briefs or delivery details from another category.
      const pos = feed.findIndex(e => e.createdAt <= createdAt);
      if (pos < 0 && feed.length === 50) continue;
      feed.splice(pos < 0 ? feed.length : pos, 0, { id: text(row.id), category, kind, agentId: text(row.agent_id), roleName: text(row.role_name), summary: text(row.summary), createdAt });
      if (feed.length > 50) feed.pop();
    }
  };
  if (selected) scan(); else indexRead(scan);
  const summary: HarnessCategorySummary = { category, stewardAgentId: text(meta?.steward_agent_id) || null, activeNoticeCount, feedCount, blockerCount, updatedAt: latest };
  return { summary, board, feed };
}
type SelectedBus = { roster: Record<string, any>; board: Record<string, any>; messages: HarnessBusMessage[]; logs: string[]; categories: HarnessCategorySummary[] };
function conversationSummary(teamId: string, team: string, keys: string[], selected?: SelectedBus): HarnessConversationSummary {
  const json = (file: string) => indexRead(() => parseJson(busText(path.join(team, file)))) ?? {};
  const raw = json('meta.json'), meta = raw.team_id === undefined || raw.team_id === teamId ? raw : {};
  const roster = selected?.roster ?? json('roster.json'), board = selected?.board ?? json('board.json');
  const label = (value: unknown, limit: number) => {
    const plain = scrub(text(value), keys).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim();
    const clean = scrub(text(plain), keys); // Strip controls before the final scrub; cap by Unicode characters as the writer does.
    return Array.from(clean.slice(0, limit * 2)).slice(0, limit).join('');
  };
  const updatedAt = timestamp(meta.updated_at);
  let latest = -Infinity, peerCount = 0, messageCount = 0, activeNoticeCount = 0, worklogAgentCount = 0;
  const observe = (at: string | null) => { if (!updatedAt && at) latest = Math.max(latest, Date.parse(at)); };
  for (const row of Object.values(roster)) if (validPeer(row)) { peerCount++; observe(timestamp(row.updated_at)); }
  if (selected) {
    messageCount = selected.messages.length;
    if (!updatedAt) for (const m of selected.messages) observe(m.createdAt);
  } else indexRead(() => {
    for (const row of jsonLines(path.join(team, 'messages.jsonl'))) {
      const at = messageTime(row); if (at) { messageCount++; observe(at); }
    }
  });
  for (const notice of activeNotices(board)) { activeNoticeCount++; observe(notice.postedAt); }
  if (selected) activeNoticeCount += selected.categories.reduce((count, c) => count + c.activeNoticeCount, 0);
  else for (const id of indexRead(() => categoryNames(team)) ?? []) {
    // Conversation cards need only the number of notices, never another team's category feed.
    const child = indexRead(() => boardFile(path.join(team, 'categories', id)));
    if (child) for (const _ of activeNotices(child)) activeNoticeCount++;
  }
  if (!updatedAt) {
    for (const event of rows(board.recent_events)) observe(timestamp(event.created_at));
    for (const [, queue] of resources(board.queues)) for (const waiter of rows(queue)) observe(timestamp(waiter.enqueued_at));
    for (const [, turn] of resources(board.pending_turns)) observe(timestamp(isRecord(turn) ? turn.notified_at : null));
  }
  // Worklogs may contain private implementation details. The index only needs safe filenames and their modification times.
  for (const file of selected?.logs ?? indexRead(() => worklogFiles(team)) ?? []) {
    if (!harnessWorklogAgentId.safeParse(path.basename(file, '.jsonl')).success) continue;
    const stat = indexRead(() => busStat(file));
    if (!stat || stat.size > MAX_BUS_BYTES) continue;
    worklogAgentCount++; latest = Math.max(latest, stat.mtimeMs);
  }
  // A legacy roster or catalog can contain real data but no recorded activity time. Ignore incidental lock/directory mtimes.
  if (!updatedAt && !Number.isFinite(latest)) {
    for (const name of [peerCount && 'roster.json', rows(board.potential_conflicts).length && 'board.json']) if (name) {
      const stat = indexRead(() => busStat(path.join(team, name))); if (stat) latest = Math.max(latest, stat.mtimeMs);
    }
  }
  return { teamId, title: label(meta.title, 120) || label(meta.conversation_title, 120) || teamId, workspace: label(meta.workspace, 4096),
    peerCount, messageCount, activeNoticeCount, worklogAgentCount, createdAt: timestamp(meta.created_at), updatedAt: updatedAt ?? (Number.isFinite(latest) ? new Date(latest).toISOString() : null) };
}
export function getHarnessBus(db: AgentDb, requested?: string, requestedCategory?: string): HarnessBusSnapshot {
  const { teamId, bus, team, category } = busPaths(requested, requestedCategory);
  const teams = fs.existsSync(bus) ? fs.readdirSync(bus, { withFileTypes: true }).filter(e => e.isDirectory() && harnessBusQuery.safeParse({ teamId: e.name }).success).map(e => e.name).sort() : [];
  const roster = parseJson(busText(path.join(team, 'roster.json'))), peers = Object.entries(roster).flatMap(([key, v]) => busPeer(key, v));
  const messages: HarnessBusMessage[] = [];
  for (const row of jsonLines(path.join(team, 'messages.jsonl'))) { const message = busMessage(row); if (message) messages.push(message); }
  const detail = category ? categoryView(team, category, true) : undefined;
  const categories = (indexRead(() => categoryNames(team)) ?? []).map(id => id === category && detail ? detail.summary : categoryView(team, id, false).summary)
    .sort((a, b) => activity(b) - activity(a));
  const board = category ? indexRead(() => boardFile(team)) ?? {} : boardFile(team), logs = worklogFiles(team), keys = busKeys(db);
  const selected = conversationSummary(teamId, team, keys, { roster, board, messages, logs, categories });
  // Stable sort preserves the existing alphabetical team ID order when activity timestamps tie.
  const conversations = teams.map(id => id === teamId ? selected : conversationSummary(id, path.join(bus, id), keys)).sort((a, b) => activity(b) - activity(a));
  return publicStrings({ preview: true, teamId, teams, conversationTitle: selected.title, conversations, peers, messages,
    category, categories, stewardFeed: detail?.feed ?? [], board: boardSnapshot(detail?.board ?? board, category, keys), worklogAgents: worklogAgents(logs), updatedAt: now() }, keys);
}
const categoryFilenames = ['board.json', 'steward_feed.jsonl', 'steward_read_state.json', 'meta.json'];
function unlinkBusFiles(files: string[]) {
  for (const file of files) if (busStat(file)) fs.unlinkSync(file);
}
function removeEmptyDirectory(dir: string) {
  checkUnlinkedPath(dir);
  try { fs.rmdirSync(dir); } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
}
function clearTeam(team: string, category: string) {
  const parent = path.join(team, 'categories');
  const dirs = (category ? [category] : categoryNames(team, true)).map(id => path.join(parent, id));
  // Preflight every managed category leaf before changing the roster or removing any file.
  const categoryFiles = dirs.flatMap(dir => categoryFilenames.map(name => path.join(dir, name))).filter(p => busStat(p));
  if (category) { unlinkBusFiles(categoryFiles); return; }
  const file = path.join(team, 'roster.json'), roster = parseJson(busText(file));
  const clear = ['messages.jsonl', 'read_state.json', 'board.json', 'meta.json'].map(name => path.join(team, name)).concat(worklogFiles(team)).filter(p => busStat(p));
  const entries = Object.entries(roster), keep = entries.filter(([, row]) => !isRecord(row) || row.status !== 'idle');
  if (keep.length !== entries.length) {
    const tmp = file + '.tmp-' + randomUUID();
    try {
      checkUnlinkedPath(tmp); fs.writeFileSync(tmp, jsonText(Object.fromEntries(keep)), { flag: 'wx', mode: 0o600, flush: true });
      busStat(file); fs.renameSync(tmp, file);
    } finally { checkUnlinkedPath(tmp); fs.rmSync(tmp, { force: true }); }
  }
  unlinkBusFiles([...clear, ...categoryFiles]);
  for (const dir of dirs) removeEmptyDirectory(dir);
  removeEmptyDirectory(parent);
  if (keep.length === 0 && path.relative(path.join(path.dirname(team), 'default'), team) !== '') removeEmptyDirectory(path.join(team, 'worklogs'));
}
export async function clearHarnessBus(db: AgentDb, requested?: string, requestedCategory?: string) {
  const { team, category } = busPaths(requested, requestedCategory), lock = path.join(team, '.bus.lock');
  const directory = fs.lstatSync(team, { throwIfNoEntry: false });
  if (!directory) return; // Missing team: don't create anything.
  if (!directory.isDirectory()) throw conflict('Harness team must be a directory.');
  busStat(lock); // Reject a linked lock; the runtime helper creates a missing one inside this team.
  // Use the same persistent flock/msvcrt lock even for an offline import: a worker can start claiming or appending during a clear.
  const python = detectPython(db.get('subagent').pythonPath);
  if (!python.meetsMinimum || !python.executable) throw conflict('Python is required to lock a live harness bus.');
  const source = `import os, stat, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1: raise ValueError('invalid lock')
if os.name == 'nt':
 import msvcrt
 msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
else:
 import fcntl
 fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
print('locked', flush=True)
sys.stdin.readline()`;
  try {
    await pythonLines(python.executable, ['-c', source, lock], team, pythonChildEnv(['SystemRoot', 'WINDIR', 'TEMP', 'TMP']), async line => {
      if (await line() !== 'locked') throw new Error();
      clearTeam(team, category);
    });
  } catch { throw conflict('Cannot safely clear the harness bus. Check for linked files or a busy team and retry.'); }
}

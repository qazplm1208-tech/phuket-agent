import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HARNESS_VERSION } from '../shared/constants.js';
import { AgentDb } from './db.js';
import { backendTest } from './test/api.js';
import { harnessPaths, jsonText } from './configFiles.js';
import { harnessStates } from './subagentHarnesses.js';
import { saveHarness, storedHarnessConfig } from './validation.js';
import { subagentHarnessIds, type HarnessBusSnapshot, type HarnessStatus, type HarnessWorklogResponse, type SubagentUsageResponse } from '../shared/types.js';
import { HARNESS_END } from './harnessRules.js';
import { renderHarnessRules, renderHarnessSkill, strictAntiChatterPreview } from './harnessTemplates.js';
import { renderSubagentRules } from './subagentTemplates.js';
const secret='opaque-default-credential', extra='opaque-extra-credential', providerKey='opaque-provider-credential';
const read = (file: string) => fs.readFileSync(file, 'utf8');
const write = (file: string, data: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
function noSecrets(value: unknown, ...others: string[]) {
  for (const key of [secret, extra, providerKey, ...others]) assert.ok(!JSON.stringify(value).includes(key), 'Public response disclosed a private field.');
}
function usageSnapshot(dir: string, kind: 'sessions' | 'workers', id: string, data: Record<string, unknown>) {
  const file = path.join(dir, kind, id + '.json'); write(file, jsonText({ [kind === 'sessions' ? 'session_id' : 'worker_id']: id, ...data })); return file;
}

backendTest('bundled harness completes a real Python MCP stdio handshake', async ({api, db}) => {
  db.set('subagent', { ...db.get('subagent'), baseUrl: 'https://offline.invalid/v1', model: 'handshake-check' });
  const result = await api('POST', 'harness/test', {});
  assert.equal(result.ok, true, result.error);
  assert.equal(result.serverVersion, HARNESS_VERSION); assert.equal(result.toolsCount, 10);
});

backendTest('hybrid Zone Lead and direct-worker rules, skill and prompt; CRLF budgets on every client', async ({api, db}, t) => {
  const long = '目录📁'.repeat(1000), model = 'x'.repeat(256);
  const input = { ...db.get('subagent'), model, notes: 'review', models: [model], customInstructions: long };
  const sub = { ...input, profiles: Array.from({length: 20}, (_,i) => ({ ...input, id: `role-${i}`, name: '审查', enabled: true, notes: '图'.repeat(200) })) };
  // Mix ordinary bound models/notes with oversized rows that cannot all fit in a compact catalog.
  sub.profiles[0] = { ...sub.profiles[0], id: 'review', model: 'review-model', models: [], notes: 'Review diffs' };
  sub.profiles[1] = { ...sub.profiles[1], id: 'setup', model: 'setup-model', models: [], notes: 'Configure hosts' };
  const profiles = sub.profiles.map(p => ({ ...p, isDefault: false }));
  const caps = (id: string) => id === 'windsurf' ? 1400 : id === 'cursor' ? 1740 : id === 'antigravity' ? Infinity : 1800;
  const bytes = (value: string) => Buffer.byteLength((value + '\n').replace(/\r?\n/g, '\r\n'));
  const subSizes = harnessStates(sub, 'python').map(({ id, rulesSnippet }) => {
    const rule = renderSubagentRules(sub, id);
    const opening = rule.split('\n').find(line => line && !line.startsWith('<!--') && !line.startsWith('#'))!;
    assert.match(opening, /^Delegate /);
    for (const term of ['implementation', 'scripts', 'installs', 'setup', 'builds', 'tests', 'gpt-astra-subagent', 'fallback']) assert.ok(opening.includes(term), term);
    assert.match(opening, /prefer phuket-harness|phuket-harness takes priority/);
    if (id === 'antigravity') assert.match(opening, /harness_spawn_agent.*harness_run_agent/);
    assert.match(rule, /上一层级/);
    assert.match(rule, /\nProfiles \(ID/);
    if (caps(id) === 1800) assert.match(rule, /review-model \/ Review diffs\nsetup .*setup-model \/ Configure hosts/);
    const n = bytes(rulesSnippet); // Includes Cursor's client-supplied MDC header.
    assert.ok(n <= caps(id), `${id}: ${n}`);
    return `${id}=${n}`;
  });
  t.diagnostic(`Subagent CRLF bytes: ${subSizes.join(', ')}`);
  for (const enableCategorySteward of [false, true]) {
    const saved: HarnessStatus = await api('PUT','harness',{ dispatchOnlyCoordinator: true, enableCategorySteward, crossCategoryBoardConflict: false,
      autoRecordWorklog: true, enableConflictBoard: true, strictAntiChatter: true, maxPeerMessagesPerTurn: 12, maxMessagesPerPair: 10,
      stewardProfileId: 'review', stewardModel: 'review-model', stewardRuntime: 'codex',
      modelRuntimes: { 'review-model': 'codex', 'setup-model': 'claude-code' }, teamInstructions: long });
    const config = saved.config;
    const skill = renderHarnessSkill(config,profiles), preview = strictAntiChatterPreview(config);
    assert.equal(preview,saved.strictPromptPreview);
    const rules = subagentHarnessIds.map(id => ({ id, rule: renderHarnessRules(config,id,profiles) }));
    for (const value of [skill, preview, strictAntiChatterPreview(config,true), ...rules.map(r => r.rule)]) {
      assert.match(value,/主代理可自由阅读和分析代码、架构与实现细节|Coordinator: freely read and analyze code, architecture & implementation details/);
      assert.match(value,/将代码修改、重构、命令执行和测试验证委派给具名专家|Delegate edits and checks to named experts/);
      assert.match(value,/用户明确要求主代理直接编辑代码|unless the user asks you to edit/);
      assert.doesNotMatch(value,/不得深究实现细节|不得分析|主代理仅派单|Dispatch goals\/tests/i);
      for (const term of ['team_id','conversation_title','harness_read_worklogs','STRICT ANTI-CHATTER','watch_categories','harness_set_conflict_catalog','harness_board_status','harness_spawn_agent','harness_run_agent']) assert.ok(value.includes(term), term);
      if (enableCategorySteward) {
        assert.match(value,/分区总管（Zone Lead）/); assert.match(value,/2-tier|两层/); assert.match(value,/3-tier|三层/);
        assert.match(value,/blockers directly to coordinator|直接上报主代理/); assert.match(value,/is_steward=true/);
      } else { assert.doesNotMatch(value,/is_steward=true/); assert.match(value,/coordinator|主代理/); }
    }
    const sizes = rules.map(({ id, rule }) => {
      const heading = '# 多代理编排（预览版） · phuket-harness\n';
      assert.ok(rule.includes(heading), id);
      const [gate, params] = rule.split(heading)[1].split('\n');
      assert.match(gate, /^(?:DEFAULT|默认必须).*harness_list_agents.*harness_spawn_agent.*harness_run_agent/);
      assert.match(gate, /scripts.*installs.*setup|脚本.*安装.*环境搭建/);
      assert.match(gate, /repo or not|未打开工作区/);
      assert.match(gate, /over single-subagent tools|单子代理工具.*优先使用 phuket-harness/);
      assert.match(gate, /Do not edit files or run mutating\/install\/build\/test commands|不得直接写入或编辑文件.*安装、构建、测试命令/);
      assert.match(params, /team_id.*conversation_title/);
      const cap = caps(id), n = bytes(rule);
      assert.ok(n <= cap, `${id}: ${n}`);
      const catalogAt = rule.indexOf('\nAllowed Harnesses: ');
      assert.ok(catalogAt > 0, `${id}: missing catalog`);
      const fixed = bytes(rule.slice(0, catalogAt) + '\n' + HARNESS_END);
      if (id === 'windsurf') assert.ok(fixed <= 1250, `Windsurf fixed body: ${fixed}`);
      if (cap === 1800) {
        assert.ok(cap - fixed >= 450, `${id}: only ${cap - fixed} bytes for catalog`);
        const catalog = rule.slice(catalogAt);
        for (const term of ['Models & Notes:', 'review=review-model [codex]', 'setup=setup-model [claude-code]', 'review: Review diffs', 'setup: Configure hosts']) assert.ok(catalog.includes(term), `${id}: ${term}`);
      }
      return `${id}=${n}`;
    });
    t.diagnostic(`Harness CRLF bytes (steward ${enableCategorySteward}): ${sizes.join(', ')}`);
  }
  const onDemand = { ...db.get('harness'), dispatchOnlyCoordinator: false };
  for (const compact of [false, true]) {
    const [gate] = strictAntiChatterPreview(onDemand, compact).split('\n');
    assert.match(gate, /^(?:On demand|按需编排)/);
    assert.match(gate, /code, scripts, installs, setup or verification|代码修改、脚本、软件安装、环境搭建或测试验证/);
    assert.doesNotMatch(gate, /Do not edit|不得直接写入/);
  }
});

backendTest('unified usage uses the newest session and worker IDs, attributes both sources, and excludes worker tokens', async ({ api, db, home }, t) => {
  const astraDir = process.env.PLUGIN_DATA = path.join(home, 'gpt-astra-subagent'), harnessDir = process.env.PHUKET_HARNESS_DATA = path.join(home, 'phuket-harness');
  const at = 1720000000;
  db.set('subagent', { ...db.get('subagent'), apiKey: secret }); process.env.ASTRA_API_KEY = extra;
  process.env.FIXTURE_API_KEY = providerKey; t.after(() => { delete process.env.FIXTURE_API_KEY; });
  const base = { model: 'shared-model', protocol: 'openai-responses', profile: 'analysis', input_history: ['private-history'], files_changed: ['private-path'], commands_run: ['private-command'] };
  const tags = { team_id: `conv-${secret}`, agent_id: `review-${extra}`, harness_type: 'astra-native' };
  usageSnapshot(astraDir, 'sessions', 'legacy', { ...base, turns: 2, total_input_tokens: 60, total_cached_tokens: 20, total_output_tokens: 10, total_reasoning_tokens: 2, updated_at: at + 2 });
  usageSnapshot(harnessDir, 'sessions', 'legacy', { ...base, model: 'stale-model', total_input_tokens: 99999, updated_at: at });
  usageSnapshot(astraDir, 'sessions', 'native', { ...base, model: 'stale-model', total_input_tokens: 99999, updated_at: at + 4 });
  usageSnapshot(harnessDir, 'sessions', 'native', { ...base, ...tags, cwd: `/project/${providerKey}`, turns: 3, total_input_tokens: 40, total_cached_tokens: 30, total_output_tokens: 12, total_reasoning_tokens: 3, updated_at: at + 4.0001 });
  usageSnapshot(harnessDir, 'sessions', 'tagged', { source: 'subagent', harness_type: 'invalid-runtime', model: 'small', protocol: 'openai-chat', turns: 1, total_input_tokens: 10, total_output_tokens: 8, total_reasoning_tokens: 1, updated_at: at + 1 });
  const recordedUsage = { input_tokens: 9000, cached_tokens: 6000, output_tokens: 999, reasoning_tokens: 30 };
  usageSnapshot(astraDir, 'workers', 'normal', { session_id: 'legacy', started_at: at, usage: recordedUsage });
  usageSnapshot(astraDir, 'workers', 'native-worker', { session_id: 'native', worker_name: 'stale-worker', started_at: at });
  usageSnapshot(harnessDir, 'workers', 'native-worker', { ...tags, session_id: 'native', worker_name: `runner ${providerKey} password="private key phrase"`, api_format: 'openai-responses', started_at: at + 2, result: { usage: recordedUsage, final_response: 'private-result' } });
  usageSnapshot(harnessDir, 'workers', 'cli', { team_id: 'conv-ui', agent_id: 'ui-reviewer', harness_type: 'claude-code', status: 'completed', started_at: at + 5, usage: null, result: { stdout: 'private-cli-output' } });
  const report = await api('GET', 'subagent/usage') as SubagentUsageResponse; noSecrets(report, 'private-history', 'private-path', 'private-command', 'private-result', 'private-cli-output', 'stale-model', 'stale-worker');
  assert.deepEqual(report.totals, { sessionCount: 3, turns: 6, inputTokens: 110, cachedTokens: 50, outputTokens: 30, reasoningTokens: 6, totalTokens: 140, cacheHitRatePct: 45.5 });
  assert.deepEqual(report.byModel, [
    { model: 'shared-model', protocol: 'openai-responses', sessionCount: 2, turns: 5, inputTokens: 100, cachedTokens: 50, outputTokens: 22, reasoningTokens: 5, totalTokens: 122, cacheHitRatePct: 50 },
    { model: 'small', protocol: 'openai-chat', sessionCount: 1, turns: 1, inputTokens: 10, cachedTokens: 0, outputTokens: 8, reasoningTokens: 1, totalTokens: 18, cacheHitRatePct: 0 },
  ]);
  assert.deepEqual(report.bySource, {
    subagent: { sessionCount: 2, turns: 3, inputTokens: 70, cachedTokens: 20, outputTokens: 18, reasoningTokens: 3, totalTokens: 88, cacheHitRatePct: 28.6 },
    harness: { sessionCount: 1, turns: 3, inputTokens: 40, cachedTokens: 30, outputTokens: 12, reasoningTokens: 3, totalTokens: 52, cacheHitRatePct: 75 },
  });
  assert.deepEqual(report.sessions.map(s => [s.sessionId, s.source, s.teamId, s.agentId, s.harnessType]), [
    ['native', 'harness', 'conv-[REDACTED]', 'review-[REDACTED]', 'astra-native'], ['legacy', 'subagent', null, null, null], ['tagged', 'subagent', null, null, null],
  ]);
  assert.deepEqual(report.workers.map(w => [w.workerId, w.source, w.teamId, w.agentId, w.harnessType]), [
    ['cli', 'harness', 'conv-ui', 'ui-reviewer', 'claude-code'], ['native-worker', 'harness', 'conv-[REDACTED]', 'review-[REDACTED]', 'astra-native'], ['normal', 'subagent', null, null, null],
  ]);
  assert.equal(report.workers[0].usage, null); assert.equal(report.workers[1].usage?.totalTokens, 9999); assert.equal(report.workers[1].workerName, 'runner [REDACTED] password=[REDACTED]');
});

backendTest('unified usage scans an overlapping canonical root once and distinguishes IDs before secret redaction', async ({ api, db, home }, t) => {
  const dir = process.env.PLUGIN_DATA = path.join(home, 'shared-root'); process.env.PHUKET_HARNESS_DATA = dir + path.sep + '.';
  usageSnapshot(dir, 'sessions', 'sk-first-session', { total_input_tokens: 100 });
  usageSnapshot(dir, 'sessions', 'sk-second-session', { source: 'harness', total_input_tokens: 25 });
  usageSnapshot(dir, 'workers', 'shared-worker', { source: 'harness', team_id: 'release', agent_id: 'build-reviewer', harness_type: 'codex' });
  const scan = t.mock.method(fsp, 'opendir'), report = await api('GET', 'subagent/usage') as SubagentUsageResponse;
  assert.deepEqual(scan.mock.calls.map(c => path.basename(String(c.arguments[0]))).sort(), ['sessions', 'workers']);
  noSecrets(report, 'sk-first-session', 'sk-second-session'); assert.deepEqual(report.sessions.map(s => s.sessionId), ['[REDACTED]', '[REDACTED]']);
  assert.equal(report.totals.sessionCount, 2); assert.equal(report.totals.totalTokens, 125); assert.equal(report.bySource?.subagent.totalTokens, 100); assert.equal(report.bySource?.harness.totalTokens, 25);
  assert.deepEqual(report.workers.map(w => [w.workerId, w.source, w.teamId, w.agentId, w.harnessType]), [['shared-worker', 'harness', 'release', 'build-reviewer', 'codex']]);
});

backendTest('modelRuntimes rejects unsafe or ambiguous keys and validates allowed runtimes after merging partial updates', async ({ api, db, home }, t) => {
  const initial = (await api('GET','harness')).config;
  assert.deepEqual(initial.modelRuntimes, {});
  for (const modelRuntimes of [null, [], { default: 'unknown-cli' }, { default: true }, { ccmax: 'claude-code', CCMax: 'codex' },
    ...['', 'invalid key', 'two\nlines', 'id\u007f', 'PHUKET_SWITCH_CUSTOM', '__proto__', 'constructor', 'prototype'].map(key => ({ [key]: 'codex' })),
    Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`org/m:${i}`, 'codex']))]) await api('PUT', 'harness', { modelRuntimes }, 400);
  assert.ok(saveHarness.safeParse({ modelRuntimes: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`org/m:${i}`, 'codex'])) }).success);
  const disallowed = { allowedRuntimes: ['astra-native'], modelRuntimes: { ccmax: 'claude-code' } };
  assert.ok(!saveHarness.safeParse(disallowed).success); assert.ok(!storedHarnessConfig.safeParse({ ...initial, ...disallowed }).success);
  const bindings = { CCMax: 'claude-code', 'org/review:latest': 'codex' };
  db.set('subagent', { ...db.get('subagent'), apiKey: secret });
  const saved: HarnessStatus = await api('PUT', 'harness', { allowedRuntimes: ['astra-native', 'claude-code', 'codex'], modelRuntimes: { ...bindings, [secret]: 'codex', 'sk-pasted-secret': 'codex' } });
  assert.deepEqual(saved.config.modelRuntimes, bindings); noSecrets(saved, 'sk-pasted-secret');
  const config = (await api('PUT', 'harness', { modelNotes: { CCMax: 'Review' } })).config;
  assert.deepEqual(config.modelRuntimes, bindings); const reopened = new AgentDb();
  try { assert.deepEqual(reopened.get('harness'), config); } finally { reopened.close(); }
  for (const patch of [{ allowedRuntimes: ['astra-native', 'claude-code'] }, { modelRuntimes: { CCMax: 'opencode' } }]) {
    const err = await api('PUT', 'harness', patch, 400); assert.match(err.error.message, /allowedRuntimes/);
    await api('POST', 'harness/preview-diff', { targets: ['codex'], ...patch }, 400);
    await api('POST', 'harness/apply', { targets: ['codex'], ...patch }, 400);
  }
  assert.deepEqual(db.get('harness'), config); assert.ok(!fs.existsSync(harnessPaths().runtimeConfig));
  const replacement = { 'org/review:latest': 'astra-native' };
  assert.deepEqual((await api('PUT', 'harness', { allowedRuntimes: ['astra-native'], modelRuntimes: replacement })).config.modelRuntimes, replacement);
  assert.deepEqual((await api('PUT', 'harness', { modelRuntimes: {} })).config.modelRuntimes, {});
});
backendTest('category board and latest 50 steward entries are isolated; category clear preserves every root and sibling artifact', async ({ api, db, home }, t) => {
  const data = process.env.PHUKET_HARNESS_DATA = path.join(home, 'steward-data'), team = path.join(data, 'bus', 'project'), base = 'harness/bus?teamId=project', at = 1730000000;
  const cat = (id: string) => path.join(team, 'categories', id), a = cat('cat-a'), b = cat('cat-b');
  const board = (dir: string, resource: string) => write(path.join(dir, 'board.json'), jsonText({ active_notices: {
    [resource]: { notice_id: 'claim', posted_at: at, holder_agent: 'build-reviewer', command_summary: `claim ${resource} ${secret}`, executed: false },
  } }));
  const kinds = ['dispatch_brief', 'delivery_report', 'blocker_escalation', 'steward_digest'];
  const entry = (category: string, i: number) => ({ id: `sf_${i}`, category, kind: kinds[i % 4], agent_id: 'build-reviewer', role_name: `Build ${extra}`,
    summary: `report ${i} ${secret} token="private token"`, created_at: at + i, payload: { prompt: 'private-prompt', result: 'private-result' } });
  const fixture = (dir: string, category: string, n: number) => {
    write(path.join(dir, 'meta.json'), jsonText({ category, steward_agent_id: `steward-${category}`, updated_at: at + 5 }));
    write(path.join(dir, 'steward_read_state.json'), jsonText({ [`steward-${category}`]: 'sf_0' }));
    write(path.join(dir, 'steward_feed.jsonl'), Array.from({ length: n }, (_, i) => JSON.stringify(entry(category, i))).reverse().join('\n') + '\n'); board(dir, `${category}-only`);
  };
  fixture(a, 'cat-a', 55); fixture(b, 'cat-b', 2); fs.mkdirSync(cat('cat-c')); fs.mkdirSync(cat('INVALID'));
  write(path.join(cat('cat-c'), 'meta.json'), jsonText({ category: 'cat-c', updated_at: at + 5 }));
  const siblingTeam = path.join(data, 'bus', 'other-project'), otherCat = path.join(siblingTeam, 'categories', 'cat-a'); fixture(otherCat, 'cat-a', 5);
  board(team, 'root-only'); board(cat('INVALID'), 'hidden-resource'); write(path.join(team, 'meta.json'), jsonText({ title: 'Project' }));
  write(path.join(team, 'roster.json'), jsonText({ reviewer: { agent_id: 'reviewer', mode: 'edit', harness_type: 'codex', status: 'running' } }));
  write(path.join(team, 'messages.jsonl'), ''); write(path.join(team, 'worklogs', 'build-reviewer.jsonl'), '');
  fs.appendFileSync(path.join(a, 'steward_feed.jsonl'), '{incomplete\n' + JSON.stringify({ ...entry('cat-b', 99), summary: 'foreign-category' }) + '\n' + JSON.stringify({ ...entry('cat-a', 99), kind: 'unknown' }) + '\n');
  process.env.ASTRA_API_KEY = secret; db.set('subagent', { ...db.get('subagent'), apiKey: extra });
  const getBus = (suffix = ''): Promise<HarnessBusSnapshot> => api('GET', base + suffix);
  const open = t.mock.method(fs, 'openSync');
  const rootView = await getBus('&category='); noSecrets(rootView, 'private-prompt', 'private-result', 'private token', 'hidden-resource', 'foreign-category');
  assert.deepEqual(rootView.categories, [
    { category: 'cat-a', stewardAgentId: 'steward-cat-a', activeNoticeCount: 1, feedCount: 55, blockerCount: 14, updatedAt: new Date((at + 54) * 1000).toISOString() },
    { category: 'cat-b', stewardAgentId: 'steward-cat-b', activeNoticeCount: 1, feedCount: 2, blockerCount: 0, updatedAt: new Date((at + 5) * 1000).toISOString() },
    { category: 'cat-c', stewardAgentId: null, activeNoticeCount: 0, feedCount: 0, blockerCount: 0, updatedAt: new Date((at + 5) * 1000).toISOString() },
  ]);
  assert.equal(rootView.category, ''); assert.deepEqual(rootView.stewardFeed, []); assert.deepEqual(rootView.board.activeNotices.map(n => n.resource), ['root-only']);
  assert.deepEqual(Object.fromEntries(rootView.conversations.map(c => [c.teamId, c.activeNoticeCount])), { project: 3, 'other-project': 1 });
  const scoped = await getBus('&category=cat-a'); assert.equal(scoped.category, 'cat-a'); assert.deepEqual(scoped.categories, rootView.categories);
  assert.deepEqual(scoped.board.activeNotices.map(n => n.commandSummary), ['claim cat-a-only [REDACTED]']); assert.deepEqual(scoped.peers, rootView.peers);
  assert.deepEqual(scoped.stewardFeed.map(f => f.id), Array.from({ length: 50 }, (_, i) => `sf_${54 - i}`));
  assert.deepEqual(scoped.stewardFeed[0], { id: 'sf_54', category: 'cat-a', kind: 'blocker_escalation', agentId: 'build-reviewer', roleName: 'Build [REDACTED]', summary: 'report 54 [REDACTED] token=[REDACTED]', createdAt: new Date((at + 54) * 1000).toISOString() });
  noSecrets(scoped, 'private token', 'private-prompt', 'private-result', 'cat-b-only', 'root-only', 'foreign-category', 'hidden-resource');
  assert.ok(!open.mock.calls.some(c => c.arguments[0] === path.join(otherCat, 'steward_feed.jsonl'))); open.mock.restore();
  const files = [path.join(team, 'roster.json'), path.join(team, 'worklogs', 'build-reviewer.jsonl'), path.join(team, 'messages.jsonl'), path.join(team, 'meta.json'), path.join(team, 'board.json'),
    ...[b, otherCat].flatMap(dir => fs.readdirSync(dir).map(name => path.join(dir, name)))];
  const before = files.map(read); write(path.join(a, 'keep.txt'), 'unrelated');
  await api('DELETE', base + '&category=cat-a', undefined, 204); assert.deepEqual(files.map(read), before); assert.deepEqual(fs.readdirSync(a), ['keep.txt']); assert.ok(fs.existsSync(path.join(team, '.bus.lock')));
  const empty = await getBus('&category=cat-a'); assert.deepEqual(empty.board.activeNotices, []); assert.deepEqual(empty.stewardFeed, []); assert.equal(empty.conversations.find(c => c.teamId === 'project')!.activeNoticeCount, 2);
  const remaining = await getBus('&category=cat-b'); assert.deepEqual(remaining.stewardFeed.map(f => f.category), ['cat-b', 'cat-b']);
  await api('DELETE', base, undefined, 204); assert.ok(!fs.existsSync(b)); assert.ok(!fs.existsSync(path.join(team, 'board.json'))); assert.equal(read(path.join(a, 'keep.txt')), 'unrelated');
  assert.equal(JSON.parse(read(path.join(team, 'roster.json'))).reviewer.status, 'running'); assert.ok(fs.existsSync(path.join(otherCat, 'steward_feed.jsonl'))); assert.ok(fs.existsSync(path.join(team, '.bus.lock')));
});

backendTest('board.watchCategories reflects only explicitly named sibling categories on the selected board', async ({ api, db, home }, t) => {
  const data = process.env.PHUKET_HARNESS_DATA = path.join(home, 'watched-boards'), team = path.join(data, 'bus', 'project');
  const file = (category: string) => path.join(team, ...(category ? ['categories', category] : []), 'board.json');
  const getBoard = async (category: string) => ((await api('GET', `harness/bus?teamId=project&category=${category}`)) as HarnessBusSnapshot).board;
  process.env.ASTRA_API_KEY = secret;
  write(file(''), jsonText({ watch_categories: ['cat-a', 'shared-db', 'cat-a'] }));
  write(file('cat-a'), jsonText({ watch_categories: ['cat-b', 'cat-a', 'cat-b', '', 'Bad', 'x', 'a'.repeat(49), '../private', 'bad--slug', false, null, { category: 'cat-c' }, secret, 'sk-pasted-key'] }));
  write(file('cat-b'), jsonText({ watch_categories: ['cat-c'], active_notices: { 'db:migrate': { notice_id: 'sibling-only', posted_at: 1730000000 } } }));
  write(file('cat-c'), jsonText({})); // An existing but unmentioned board is never implicitly added.
  assert.deepEqual((await getBoard('')).watchCategories, ['cat-a', 'shared-db']);
  const selected = await getBoard('cat-a'); assert.deepEqual(selected.watchCategories, ['cat-b']); assert.deepEqual(selected.activeNotices, []); noSecrets(selected, 'sk-pasted-key');
  assert.deepEqual((await getBoard('cat-b')).watchCategories, ['cat-c']);
  assert.deepEqual((await getBoard('cat-c')).watchCategories, []); // Pre-watch snapshot.
  write(file('cat-c'), jsonText({ watch_categories: 'cat-b' })); assert.deepEqual((await getBoard('cat-c')).watchCategories, []);
});

backendTest('conversation index redacts both teams, opens no sibling worklogs, and a locked clear only changes conv-auth', async ({ api, db, home }, t) => {
  const bus = path.join(process.env.PHUKET_HARNESS_DATA = path.join(home, 'conversations'), 'bus');
  const auth = 'conv-auth', ui = 'conv-ui', at = 1720000000, iso = (s: number) => new Date(s * 1000).toISOString();
  db.set('subagent', { ...db.get('subagent'), apiKey: secret }); process.env.ASTRA_API_KEY = extra;
  function create(id: string, title: string, agents: string[], messageCount: number, noticeCount: number, updated: number) {
    const file = (name: string) => path.join(bus, id, name);
    write(file('meta.json'), jsonText({ team_id: id, title: `${title} ${secret}`, workspace: `project/${extra}/${id}`, created_at: at, updated_at: updated, private_hint: 'omit-meta-hint' }));
    write(file('roster.json'), jsonText(Object.fromEntries(agents.map(agent_id => [agent_id, { agent_id, role_name: agent_id, harness_type: 'astra-native', mode: 'edit', status: 'idle', updated_at: updated + 100 }]))));
    write(file('messages.jsonl'), Array.from({ length: messageCount }, (_, i) => JSON.stringify({ id: `${id}-m${i}`, kind: 'handoff', from_agent: 'coordinator', to_agent: agents[0], body: `message-body-${id}`, created_at: updated + i })).join('\n') + '\n{partial');
    write(file('board.json'), jsonText({ active_notices: Object.fromEntries(Array.from({ length: noticeCount }, (_, i) => [`repo:${i}`, { notice_id: `${id}-n${i}`, holder_agent: agents[0], command_summary: `command-${id}`, posted_at: updated }])) }));
    write(file('read_state.json'), '{}');
    for (const agent_id of agents) write(file(`worklogs/${agent_id}.jsonl`), JSON.stringify({ id: 'round-1', round_number: 1, agent_id, role_name: agent_id, harness_type: 'astra-native', created_at: updated, how_implemented: `private-round-${id}` }));
  }
  create(auth, 'Authentication', ['auth-reviewer', 'api-reviewer'], 2, 1, at + 2);
  create(ui, 'Layout', ['layout-reviewer'], 1, 2, at + 5);
  const uiDir = path.join(bus, ui), authDir = path.join(bus, auth);
  const uiSnapshot = () => fs.readdirSync(uiDir, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(uiDir, name), stat = fs.lstatSync(file); return stat.isFile() ? [name, stat.mtimeMs, read(file)] : [name];
  });
  const before = uiSnapshot(), open = t.mock.method(fs, 'openSync');
  const snapshot: HarnessBusSnapshot = await api('GET', 'harness/bus?teamId=' + auth);
  assert.ok(!open.mock.calls.some(call => call.arguments[0] === path.join(uiDir, 'worklogs', 'layout-reviewer.jsonl'))); open.mock.restore();
  assert.equal(snapshot.teamId, auth); assert.deepEqual(snapshot.teams, [auth, ui]); assert.equal(snapshot.conversationTitle, 'Authentication [REDACTED]');
  assert.deepEqual(snapshot.conversations, [
    { teamId: ui, title: 'Layout [REDACTED]', workspace: `project/[REDACTED]/${ui}`, peerCount: 1, messageCount: 1, activeNoticeCount: 2, worklogAgentCount: 1, createdAt: iso(at), updatedAt: iso(at + 5) },
    { teamId: auth, title: 'Authentication [REDACTED]', workspace: `project/[REDACTED]/${auth}`, peerCount: 2, messageCount: 2, activeNoticeCount: 1, worklogAgentCount: 2, createdAt: iso(at), updatedAt: iso(at + 2) },
  ]);
  noSecrets(snapshot, 'omit-meta-hint', 'layout-reviewer', `message-body-${ui}`, `command-${ui}`, 'private-round-');
  assert.deepEqual(snapshot.peers.map(p => p.agentId).sort(), ['api-reviewer', 'auth-reviewer']); assert.deepEqual(snapshot.messages.map(m => m.id), [`${auth}-m0`, `${auth}-m1`]);
  assert.deepEqual(snapshot.board.activeNotices.map(n => n.noticeId), [`${auth}-n0`]); assert.deepEqual(snapshot.worklogAgents.map(a => a.agentId), ['api-reviewer', 'auth-reviewer']);
  await api('DELETE', 'harness/bus?teamId=' + auth, undefined, 204);
  assert.deepEqual(fs.readdirSync(authDir).sort(), ['.bus.lock', 'roster.json']); assert.deepEqual(JSON.parse(read(path.join(authDir, 'roster.json'))), {}); assert.deepEqual(uiSnapshot(), before);
  const cleared: HarnessBusSnapshot = await api('GET', 'harness/bus?teamId=' + auth);
  assert.equal(cleared.conversationTitle, auth); assert.deepEqual(cleared.conversations[0], snapshot.conversations[0]);
  assert.deepEqual(cleared.conversations[1], { teamId: auth, title: auth, workspace: '', peerCount: 0, messageCount: 0, activeNoticeCount: 0, worklogAgentCount: 0, createdAt: null, updatedAt: null });
});
backendTest('bus exposes only worklog metadata and redacted board DTOs; detail is explicitly single-agent, bounded and isolated by team', async ({ api, db, home }, t) => {
  const bus = path.join(process.env.PHUKET_HARNESS_DATA = path.join(home, 'coordination'), 'bus'), team = path.join(bus, 'release-team');
  const logs = path.join(team, 'worklogs'), review = 'schema-reviewer', docs = 'docs-writer', res = 'db:migrate';
  const url = 'harness/worklogs?teamId=release-team', teamUrl = 'harness/bus?teamId=release-team';
  db.set('subagent', { ...db.get('subagent'), apiKey: secret });
  process.env.ASTRA_API_KEY = extra;
  const when = 1720000000, iso = (s: number) => new Date(s * 1000).toISOString();
  const board = { potential_conflicts: [{ resource: res, description: `DB changes ${secret}`, match_keywords: ['migrate', extra], hidden: 'not-public' }],
    active_notices: { [res]: { notice_id: 'ntc-1', resource: res, holder_agent: review, holder_role: 'Reviewer', command_summary: `migrate --token ${secret}`, executed: true, posted_at: when } },
    queues: { [res]: [{ agent_id: docs, role_name: 'Writer', command_summary: 'apply docs migration', enqueued_at: when + 1 }], [secret]: [] },
    pending_turns: { 'repo:build': { agent_id: docs, role_name: 'Writer', notified_at: when + 2, command_summary: 'not-public' } },
    recent_events: [{ event: 'released', resource: res, agent_id: review, reason: 'done', outcome: `ok ${extra}`, created_at: when + 3, hidden: 'not-public' }] };
  write(path.join(team, 'board.json'), jsonText(board)); write(path.join(team, 'messages.jsonl'), '');
  const entry = (agent_id: string, round_number: number) => ({ id: `wl-${round_number}`, round_number, agent_id, role_name: `Role ${agent_id}`, harness_type: 'astra-native', workspace: home, model: 'astra',
    task_summary: `Only show ${agent_id} details`, how_implemented: `Implementation-${agent_id}-${round_number} ${secret} password="unknown pasted value"`, files_changed: ['schema.ts'],
    commands_run: [{ command: `test ${extra}`, exit_code: 0, raw_output: 'not-public' }, { command: 'inspect', exit_code: null }], status: 'completed', created_at: when + round_number, other: 'not-public' });
  const log = (id: string) => path.join(logs, id + '.jsonl');
  write(log(review), Array.from({ length: 13 }, (_, i) => JSON.stringify(entry(review, i + 1))).join('\r\n') + '\n{incomplete');
  write(log(docs), JSON.stringify(entry(docs, 1)) + '\n'); write(path.join(logs, 'notes.md'), 'preserve');
  const other = path.join(bus, 'other-team', 'worklogs', review + '.jsonl'); write(other, JSON.stringify(entry(review, 1)));
  const snapshot: HarnessBusSnapshot = await api('GET', teamUrl); noSecrets(snapshot, 'Implementation-', 'Only show', 'howImplemented', 'not-public', 'unknown pasted value');
  assert.deepEqual(snapshot.worklogAgents, [{ agentId: docs, roleName: 'Role ' + docs, roundsCount: 1, latestAt: iso(when + 1) }, { agentId: review, roleName: 'Role ' + review, roundsCount: 13, latestAt: iso(when + 13) }]);
  assert.deepEqual(snapshot.board.potentialConflicts, [{ resource: res, description: 'DB changes [REDACTED]', matchKeywords: ['migrate', '[REDACTED]'] }]);
  assert.deepEqual(snapshot.board.activeNotices, [{ noticeId: 'ntc-1', resource: res, holderAgent: review, holderRole: 'Reviewer', commandSummary: 'migrate --token [REDACTED]', executed: true, postedAt: iso(when) }]);
  assert.deepEqual(snapshot.board.queues[res], [{ agentId: docs, roleName: 'Writer', commandSummary: 'apply docs migration', enqueuedAt: iso(when + 1) }]);
  assert.deepEqual(snapshot.board.pendingTurns['repo:build'], { agentId: docs, roleName: 'Writer', notifiedAt: iso(when + 2) });
  assert.ok(snapshot.board.recentEvents[0].id); assert.equal(snapshot.board.recentEvents[0].detail, 'done: ok [REDACTED]'); assert.equal(snapshot.board.recentEvents[0].type, 'released');
  await api('GET', url, undefined, 400);
  for (const invalid of ['', 'all', '*', '../foo', 'docs/writer', '..\\foo', 'schema-reviewer,docs-writer', 'worker', 'con']) await api('GET', url + '&agentId=' + encodeURIComponent(invalid), undefined, 400);
  await api('GET', url + `&agentId=${docs}&agentId=${review}`, undefined, 400);
  for (const invalid of ['0', '51', '1.5', '', '10&limit=11']) await api('GET', url + `&agentId=${docs}&limit=${invalid}`, undefined, 400);
  const result: HarnessWorklogResponse = await api('GET', url + '&agentId=' + review); noSecrets(result, docs, 'unknown pasted value', 'not-public');
  assert.equal(result.totalRounds, 13); assert.deepEqual(result.entries.map(e => e.roundNumber), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  const one: HarnessWorklogResponse = await api('GET', url + `&agentId=${review}&limit=1`); assert.deepEqual(one.entries.map(e => e.roundNumber), [13]);
  assert.deepEqual(one.entries[0].commandsRun, [{ command: 'test [REDACTED]', exitCode: 0 }, { command: 'inspect', exitCode: null }]); assert.deepEqual(one.entries[0].filesChanged, ['schema.ts']);
  assert.deepEqual((await api('GET', url + '&agentId=missing-reviewer')).entries, []); assert.ok(!fs.existsSync(log('missing-reviewer')));
  // A selected read must not even open a sibling log; this one would fail the 4 MiB safety check.
  write(log(docs), 'x'.repeat(4 * 1024 * 1024 + 1)); assert.equal((await api('GET', url + '&agentId=' + review)).entries.length, 10);
  await api('GET', url + '&agentId=' + docs, undefined, 409);
  await api('DELETE', teamUrl, undefined, 204); assert.ok(fs.existsSync(path.join(team, '.bus.lock'))); assert.ok(!fs.existsSync(path.join(team, 'board.json')) && !fs.existsSync(path.join(team, 'messages.jsonl')));
  assert.deepEqual(fs.readdirSync(logs), ['notes.md']); assert.equal(read(other), JSON.stringify(entry(review, 1)));
  const cleared: HarnessBusSnapshot = await api('GET', teamUrl); assert.deepEqual(cleared.worklogAgents, []);
  assert.deepEqual(cleared.board, { watchCategories: [], potentialConflicts: [], activeNotices: [], queues: {}, pendingTurns: {}, recentEvents: [] });
});

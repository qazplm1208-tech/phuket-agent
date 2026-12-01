import type { HarnessAgentConfig, HarnessConfig, HarnessProfileSummary, SubagentHarnessId } from '../shared/types.js';
import { HARNESS_END, HARNESS_START } from './harnessRules.js';

const title = '多代理编排（预览版） · phuket-harness';
const block = (body: string) => `${HARNESS_START}\n${body}\n${HARNESS_END}`;
const length = (s: string) => s.replace(/\r?\n/g, '\r\n').length;

const bytes = (s: string) => Buffer.byteLength(s.replace(/\r?\n/g, '\r\n'));
const dispatchCalls = 'harness_run_agent/harness_spawn_agent', catalogCall = 'harness_set_conflict_catalog';
function zoneProtocol(c: HarnessConfig, compact: boolean) {
  if (!c.enableCategorySteward) return compact
    ? '2-tier: read code; confirm details/boundaries before edits, report blockers to coordinator. Own board + only named watch_categories.'
    : '轻量两层（主代理 → 执行子代理）：子代理读完代码后开工前先与上一层级核对细节再开工，未明确的实现细节和接口边界直接向主代理确认，阻塞直接上报主代理。本区保留独立冲突板，默认只查本区及主代理显式点名的 watch_categories。';
  const watchCalls = `${dispatchCalls}/${catalogCall}`;
  if (compact) return `分区总管（Zone Lead） optional by category. Align details pre-edit with lead, else coordinator. Light 2-tier: no lead; blockers directly to coordinator. Complex 3-tier: escalate to steward-<category> (is_steward=true); lead reviews briefs/deliveries, clears plans/contracts & watch_categories with coordinator. ${watchCalls}: own board + named siblings only.`;
  return `分区总管（Zone Lead）开启后，主代理仍按项目或 category 选择层级，可在同一会话混用。轻量分区用两层（主代理 → 执行子代理），不创建分区总管：读码后开工前先与上一层级核对细节再开工，接口、验收与冲突项直接向主代理核实，blocker 也直接上报主代理。复杂分区用三层（主代理 → 分区总管 → 执行子代理）：steward-<category>（is_steward=true）管理本区留言板，自动审阅派单与交付。执行者开工前向总管核对实现细节和边界，阻塞先报总管，再由总管汇总上报；主代理先向总管了解技术细节。总管推进关键方案或放行跨区契约前，先与主代理核对细节和 watch_categories。\n两层与三层都保留分区隔离的冲突板。默认只查本区；仅在主代理通过 ${watchCalls} 显式指定 watch_categories 时，加查点名的同级分区，绝不检查其他分区。`;
}
function disciplines(c: HarnessConfig, compact = false) {
  if (compact) {
    // The Zone Lead instructions already name the dispatch and catalog tools.
    const dispatch = c.enableCategorySteward ? '' : ` (${dispatchCalls})`, catalog = c.enableCategorySteward ? 'conflict_resources' : `${catalogCall}/conflict_resources`;
    return [
      `Coordinator: freely read and analyze code, architecture & implementation details to plan/review. Delegate edits and checks to named experts${dispatch}${c.dispatchOnlyCoordinator ? ' unless the user asks you to edit' : ' as needed'}.`,
      c.autoRecordWorklog ? 'Auto-log rounds. Docs only: harness_read_worklogs(agent_id="<single_id>"); never wake all.' : 'Worklogs off; read one agent on demand.',
      c.enableConflictBoard ? `Parallel: ${catalog}; harness_board_status. board_list/board_claim: busy=cancel,FIFO,other work until [BOARD TURN READY]; free=claim,run,then board_release.` : 'Board off; commands may overlap.',
      c.strictAntiChatter ? `STRICT ANTI-CHATTER: factual Q/A,handoff,blocker; path:symbol <=5 lines. No pings/thanks; correct errors only. ${c.maxPeerMessagesPerTurn}/turn,${c.maxMessagesPerPair}/pair.` : 'Factual checks only; no chatter.',
      zoneProtocol(c, true),
    ].filter(Boolean).join('\n');
  }
  const heading = (english: string) => `${english} / `;
  const analysis = '主代理可自由阅读和分析代码、架构与实现细节，拆分目标、核对接口契约与边界、制定验收标准并审查交付结果。';
  const dispatch = c.dispatchOnlyCoordinator
    ? `主代理分析规划，编码委派专家：${analysis}通过 harness_spawn_agent 或 harness_run_agent 将代码修改、重构、命令执行和测试验证委派给具名专家；只有用户明确要求主代理直接编辑代码时，才由主代理动手修改。`
    : `${analysis}可按需通过 harness_spawn_agent 或 harness_run_agent 将代码修改和验证委派给具名专家。`;
  const logs = c.autoRecordWorklog
    ? `${heading('Worklogs')}每轮实现记录：专家每轮自动记录具体做法，主代理日常派单不查日志。仅在交接文档、总结、发布说明需要时用 harness_read_worklogs(agent_id="<single_id>")，每次只查一个代理；严禁唤醒全队合写。`
    : 'Automatic worklogs off. Inspect existing rounds only on demand, one agent per harness_read_worklogs call.';
  const board = c.enableConflictBoard
    ? `${heading('Conflict board')}防冲突：并行派单前用 harness_set_conflict_catalog 或派单参数 conflict_resources 列全可能冲突的命令和资源。harness_board_status 查看状态。执行前必须 board_list / board_claim：被占用就立即取消本次执行，FIFO 排队，改做其他任务，等 [BOARD TURN READY] 通知；空闲则先发占用公告，仅执行完毕后才 board_release。`
    : 'Conflict board off; do not assume commands are serialized.';
  const peers = c.strictAntiChatter
    ? `STRICT ANTI-CHATTER / 严禁无效提问: read files, search symbols, inspect the bus and run permitted checks first. No greetings, acknowledgements, status pings, obvious questions or routine permission requests. Only a blocking contract_query, factual contract_answer, concrete handoff or hard blocker; cite exact paths and symbols in at most 5 bullet lines. Never reply to a handoff or contract_answer except to correct a factual error. Silence acknowledges a handoff, not pre-start approval. Limits: ${c.maxPeerMessagesPerTurn}/turn, ${c.maxMessagesPerPair}/pair (ceilings, not quotas).`
    : 'Strict message budgets off. Send only concrete technical questions, answers, handoffs or blockers.';
  return [dispatch, logs, board, `${peers} Auto-wake ${c.allowAutoWakePeer ? 'on' : 'off'}.`, zoneProtocol(c, false)].filter(Boolean).join('\n');
}
const compactTools = 'Chat-unique team_id/conversation_title on all calls. harness_list_agents: role agent_id, model/profile,cwd/workspace_mode; omit harness_type for modelRuntimes. Run watch_command then end turn; else harness_wait_agent/harness_agent_status. harness_list_bus before harness_send_peer_message.';
const tools = '每个主会话使用独有的描述性 team_id 和 conversation_title；本会话所有 harness_* 调用传同一对，隔离冲突板、消息总线和工作日志。harness_list_agents 查分组、模型说明、运行器。按任务动态命名 agent_id（禁 agent1/worker/test），无需预设。分配 model/profile、独立 cwd/workspace_mode；省略 harness_type 自动使用 modelRuntimes 中的模型或分组绑定。后台运行 watch_command 后立即结束本轮，禁轮询；无 watcher 才用 harness_wait_agent 或 harness_agent_status。先 harness_list_bus 再 harness_send_peer_message。';
export function strictAntiChatterPreview(c: HarnessConfig, compact = false) {
  return `${compact ? compactTools : tools}\n${disciplines(c, compact)}`;
}
function agentRow(a: HarnessAgentConfig, c: HarnessConfig) {
  return `${a.id} | ${a.roleName}: ${a.responsibility} | ${a.harnessType} | ${a.workspace || c.defaultWorkspace || '(task workspace)'} (${a.workspaceMode}, ${a.mode}) | ${a.profileId}/${a.model || '(profile model)'}`;
}
function roster(c: HarnessConfig, budget: number, measure = length) {
  const enabled = c.agents.filter(a => a.enabled), rows = enabled.map(a => agentRow(a, c));
  const full = ['\nEnabled agents:', ...rows].join('\n');
  if (!rows.length) return '';
  if (measure(full) <= budget) return full;
  // Keep complete rows/IDs; never truncate a path or role in a way that suggests different ownership.
  const more = '\nFull roster: harness_list_agents.';
  let result = '\nAgents:';
  for (const [i, row] of rows.entries()) {
    if (measure(`${result}\n${row}${more}`) > budget) {
      for (const a of enabled.slice(i)) {
        if (measure(`${result} ${a.id}${more}`) > budget) break;
        result += ' ' + a.id;
      }
      break;
    }
    result += '\n' + row;
  }
  return measure(result + more) <= budget ? result + more : '';
}
// Catalog labels are data, not marked rules. Never let a saved Subagent profile introduce new rule delimiters or lines.
const inline = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/PHUKET_SWITCH_/gi, 'Phuket Agent ');
function catalog(c: HarnessConfig, profiles: readonly HarnessProfileSummary[], budget: number, measure = length) {
  const header = `\nAllowed Harnesses: ${c.allowedRuntimes.join(', ')}${measure === bytes ? '' : ` (default: ${c.defaultRuntime})`}\nModels & Notes: `;
  const entries: string[] = [], hints = new Map<string, string>(), notes = new Map(Object.entries(c.modelNotes));
  const bindings = new Map(Object.entries(c.modelRuntimes).map(([id, rt]) => [id.toLowerCase(), rt]));
  const label = (id: string) => {
    const runtime = bindings.get(id.toLowerCase());
    return inline(id) + (runtime ? ` [${runtime}]` : '');
  };
  const boundExtras: string[] = [], extras: string[] = [];
  const fallback = 'harness_list_agents';
  let remaining = Math.min(1500, budget) - measure(header) - measure('; …'), omitted = false;
  const add = (s: string) => {
    const cost = measure(s) + (entries.length ? 2 : 0);
    if (cost <= remaining) { entries.push(s); remaining -= cost; } else omitted = true;
  };
  // Reserve the short catalog for each profile's primary model first; never truncate an identifier.
  for (const p of profiles) {
    const profile = label(p.id);
    add(`${profile}=${label(p.model)}`);
    const profileNote = notes.get(p.id) || p.notes;
    if (profileNote) hints.set(p.id, profileNote);
    for (const model of new Set([p.model, ...p.models])) {
      const hint = notes.get(model); if (hint) hints.set(model, hint);
      if (model !== p.model) (bindings.has(model.toLowerCase()) ? boundExtras : extras).push(`${profile}=${label(model)}`);
    }
  }
  // Surface explicit bindings on alternate models before spending the remaining space on free-form notes.
  boundExtras.forEach(add);
  for (const [id, hint] of hints) {
    const label = inline(id) + ': ', note = inline(hint), room = Math.min(80, remaining - measure(label) - 2);
    if (room < 4) { omitted = true; continue; }
    let excerpt = '';
    for (const ch of note) { if (measure(excerpt + ch) + measure('…') > room) break; excerpt += ch; }
    add(label + (measure(note) <= room ? note : excerpt + '…'));
  }
  extras.forEach(add);
  const out = header + (entries.length ? entries.join('; ') + (omitted ? '; …' : '') : fallback);
  if (measure(out) <= budget) return out;
  const short = `\nAllowed Harnesses: ${c.allowedRuntimes.join(', ')}. Models: ${fallback}.`;
  return measure(short) <= budget ? short : '';
}
const notes = (c: HarnessConfig) => c.teamInstructions?.trim() ? `\nTeam instructions: ${c.teamInstructions.trim()}` : '';
export function renderHarnessRules(c: HarnessConfig, id: SubagentHarnessId, profiles: readonly HarnessProfileSummary[] = []) {
  const frontmatter = id === 'cursor' ? '---\ndescription: Phuket Harness Preview\nalwaysApply: true\n---\n' : '';
  const compact = id !== 'antigravity', measure = compact ? bytes : length;
  const max = (id === 'antigravity' ? Infinity : id === 'windsurf' ? 1400 : id === 'cursor' ? 1740 : 1800) - measure(frontmatter + '\n');
  let body = `# ${title}\n${strictAntiChatterPreview(c, compact)}`;
  body += catalog(c, profiles, max - measure(block(body)), measure);
  body += roster(c, max - measure(block(body)), measure);
  const custom = notes(c);
  if (measure(block(body + custom)) <= max) body += custom;
  return frontmatter + block(body);
}
export function renderHarnessSkill(c: HarnessConfig, profiles: readonly HarnessProfileSummary[] = []) {
  return `---\nname: phuket-harness-preview\ndescription: Coordinate scoped workspace agents and resolve cross-agent contracts.\n---\n\n# ${title}\n\nAssign a clear deliverable, workspace, owned paths and verification steps to each agent. Readonly agents inspect only. Never put credentials in briefs or bus messages. Review the diff and command results before reporting completion.\n\n${strictAntiChatterPreview(c)}\n${catalog(c, profiles, Infinity)}${roster(c, Infinity)}${notes(c)}\n`;
}

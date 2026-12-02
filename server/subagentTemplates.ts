import { createHash } from 'node:crypto';
import type { SubagentConfig, SubagentHarnessId } from '../shared/types.js';
import { SUBAGENT_START, SUBAGENT_END } from './subagentRules.js';

const block = (s: string) => `${SUBAGENT_START}\n${s}\n${SUBAGENT_END}`;
const limit = (c: SubagentConfig) => c.maxContextTokens.toLocaleString('en-US');
const modelPolicy = (c: SubagentConfig) => c.allowModelOverride
  ? 'Free model selection: use astra_list_profiles to inspect cross-group profiles and selectable models. On astra_run_task or astra_spawn_worker, explicitly select a model with model="<slug>" and/or choose profile="<id>". A unique model automatically routes to its group. Omit both on continuation to keep the session connection. Spawn parallel workers across different groups, profiles and models with disjoint files and sessions. Watch them together with one background --wait-worker ID1 ID2 command.'
  : 'Model overrides are disabled. Use astra_list_profiles to inspect the catalog; omit profile and model when resuming, including sessions saved under a previous default.';
const delegation = 'Delegate execution and verification, including implementation, refactoring, scripts, software installs, environment setup, builds, tests and debugging, even without an open repo. When phuket-harness is active in the same session, prefer phuket-harness (harness_spawn_agent / harness_run_agent) by default. Use gpt-astra-subagent as fallback or when the user explicitly requests a single Astra worker.';
const alignment = '执行子代理先读代码。动代码前必须与上一层级（主代理）确认未明确的实现细节、边界和验收标准，核对好细节再开工，不得盲猜。';
const crlfBytes = (s: string) => Buffer.byteLength(s.replace(/\r?\n/g, '\r\n'));
function fitNotes(s: string, room: number) {
  const normalized = s.replace(/\r\n/g, '\n');
  let end = 0;
  for (const ch of normalized) {
    room -= ch === '\n' ? 2 : Buffer.byteLength(ch);
    if (room < 0) break;
    end += ch.length;
  }
  return normalized.slice(0, end).trimEnd();
}
const clip = (s: string, max: number) => s.length <= max ? s : s.slice(0, max - 3) + '...';
const label = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/PHUKET_SWITCH_SUBAGENT_/gi, '[marker]');
function profileCatalog(c: SubagentConfig, budget = Infinity) {
  const profiles = c.profiles.filter(p => p.enabled);
  if (!profiles.length) return '';
  const header = '\nProfiles (ID / group / protocol / models, default first / notes):';
  const rows = profiles.map(p => {
    const models = [p.model, ...p.models.filter(m => m !== p.model)];
    const group = [p.name, p.groupName].filter((s, i, a) => s && a.indexOf(s) === i).map(s => clip(label(s), 80)).join(': ');
    return `\n${p.id} / ${group} / ${p.protocol} / ${models.slice(0, 6).join(', ')}${models.length > 6 ? ', ...' : ''}${p.notes ? ` / ${label(p.notes)}` : ''}`;
  });
  if (crlfBytes(header + rows.join('')) <= budget) return header + rows.join('');
  const more = '\nFull catalog: astra_list_profiles.';
  let catalog = header;
  for (const row of rows) {
    if (crlfBytes(catalog + row + more) > budget) {
      // A full row can exceed Windsurf's entire budget. Keep complete remaining IDs when details won't fit.
      const remaining = profiles.slice(rows.indexOf(row)).map(p => p.id);
      const shown: string[] = [];
      for (const id of remaining) {
        if (crlfBytes(catalog + '\nIDs: ' + [...shown, id].join(', ') + more) > budget) break;
        shown.push(id);
      }
      if (shown.length) catalog += '\nIDs: ' + shown.join(', ');
      break;
    }
    catalog += row;
  }
  return crlfBytes(catalog + more) <= budget ? catalog + more : '';
}
const compactionPolicy = (c: SubagentConfig) => `Auto full compaction at ${c.compactTriggerPct}% (initial cap ${limit(c)}). Compact finished phases with astra_compact_session(session_id=..., mode="chunk", label=..., summary=...).${c.enableChunkCompaction ? ` Check compact_context(action="status"); freely adjust the session cap up to 1,000,000 with compact_context(action="set_limit", max_context_tokens=...). Use chunk mode early; keep ${c.compactKeepRecentGroups} recent groups.` : ' Model-initiated compaction is disabled.'}`;
const notes = (c: SubagentConfig) => c.customInstructions?.trim() ? `\n\n### Workspace instructions\n${c.customInstructions.trim()}` : '';

function nativeSettings(c: SubagentConfig) {
  return `Default model: ${c.model}. Protocol: ${c.protocol}. API base: ${c.baseUrl}.\nDefault mode: ${c.defaultMode}; reasoning_effort: ${c.reasoningEffort}; context cap: ${limit(c)} tokens. ${modelPolicy(c)}${profileCatalog(c)}`;
}
const nativeTools = `- astra_run_task: run a synchronous brief with task and absolute cwd. Reuse session_id. Workers run to completion by default: max_steps=0 is unlimited; pass a positive integer only for an intentional cap.
- astra_spawn_worker: name independent workers and give them disjoint files and sessions. Launch the returned watch_command as a background shell task (e.g. run_command with WaitMsBeforeAsync=500 or run_in_background=true), then end your turn immediately. Do not poll: the host will wake you with the complete JSON report.
- Only if the host has no background shell tool, use astra_wait_worker or astra_worker_status with the returned worker_id. A wait timeout does not cancel the worker.
- astra_list_sessions: filter by cwd to find up to 30 matching sessions, newest first. Check the estimated context and last measured input before resuming.
- astra_compact_session: use session_id and force=true for an early handoff. With all_over_limit=true and no ID, scan all sessions and compact only those strictly over the requested limit.`;

export function renderSubagentRules(c: SubagentConfig, id: SubagentHarnessId) {
  if (id === 'antigravity') return block(`# Planner and execution subagent workflow

${delegation} You are the planner and reviewer. Handle planning, user discussion and read-only inspection directly. Browser or image tasks belong to an appropriate specialist. If the configured executor is unavailable, report the failure instead of silently changing providers.

${nativeSettings(c)}

## Delegate and verify
${nativeTools}

${alignment}

Give the executor an absolute cwd, target files, constraints, acceptance criteria and exact build/test commands. It does not see your conversation. Set mode=readonly for an inspection: writes, edits and shell commands are blocked even though the tool schema stays stable. In edit mode run commands only for trusted local work; the shell is not an OS sandbox. Leave allow_outside_cwd=false unless the user explicitly authorizes a wider file scope.

Use one session for sequential work from planning to verification. After a restart or planner context reset, look up the active ID by cwd. Create fresh sessions only for unrelated work, an intentional reset or independent workers. Never run concurrent turns on the same session. Long history triggers a handoff that keeps the developer prefix, recent complete tool interactions and the sticky cache key. ${compactionPolicy(c)}

Review final_response, files_changed, commands_run (including exit codes), and the actual diff before reporting completion. Never put API keys in a brief, log excerpt or final report.${notes(c)}`);

  // Keep complete tool guidance before optional catalog rows and workspace instructions.
  // Cursor prepends 59 CRLF bytes of MDC front matter in subagentHarnesses; reserve the final newline too.
  const max = (id === 'windsurf' ? 1400 : id === 'cursor' ? 1740 - 59 : 1800) - 2;
  const selection = c.allowModelOverride
    ? 'astra_list_profiles: profile="<id>" or model="<slug>"; unique models route to group.'
    : 'Model overrides off. See astra_list_profiles.';
  const parallel = c.allowModelOverride ? ' across groups/models' : '';
  const brief = `Delegate implementation, scripts, installs, setup, builds and tests (repo or not). Active phuket-harness takes priority; use gpt-astra-subagent as fallback or for an explicit single-worker request.
astra_run_task/astra_spawn_worker: absolute cwd, scope, checks. Review diff/exits.
${alignment}
${selection} Default: ${clip(c.model, 48)} (${c.protocol}), ${c.defaultMode}/${c.reasoningEffort}. Resume session_id via astra_list_sessions(cwd=...); omit profile/model.
max_steps=0: unlimited. Parallel workers${parallel}: separate files/sessions. Background watch_command (one --wait-worker ID1 ID2); end turn, no polls. No background shell: astra_wait_worker/astra_worker_status.
Auto compact ${c.compactTriggerPct}%. Close phases: astra_compact_session(session_id=..., mode="chunk", label=..., summary=...). ${c.enableChunkCompaction ? 'compact_context(action="set_limit", max_context_tokens=...) up to 1,000,000.' : 'Model-initiated compaction disabled.'} Inspect in readonly.`;
  const catalog = profileCatalog(c, max - crlfBytes(block(brief)));
  const body = brief + catalog, remaining = Math.max(0, max - crlfBytes(block(body)));
  return block(body + fitNotes(notes(c), remaining));
}

export function renderSubagentSkill(c: SubagentConfig) {
  return `---\nname: gpt-astra-orchestrator\ndescription: >-\n  Plan, delegate and verify workspace tasks with ${c.model} via ${c.protocol}.\n---

# Subagent orchestration playbook

${delegation}

${nativeSettings(c)}

## Tools
${nativeTools}

${alignment}

## Example: implementation followed by review
1. Look up the workspace with astra_list_sessions(cwd=...). Review any matching session's model, api_format and last activity. Use the plugin session_id, not prompt_cache_key, on the next call.
2. Supply a self-contained task, target modules, required invariants, and the commands that establish success. A readonly audit cannot write or run commands. Keep permissions stable unless the task calls for a change.
3. For independent modules use the background watcher workflow above. Assign disjoint files, generated outputs and test databases. When the host wakes you, use the original integration session for the combined checks.
4. Compare final_response with files_changed and commands_run. Record what was verified and what remains open.

## Cache and maintenance
Responses uses the same sticky UUID in prompt_cache_key and the session_id HTTP header. It sends a developer item rather than replacing the endpoint's native instructions. Other adapters use their native wire formats; do not assume Responses headers or cache accounting on those protocols. Inspect usage.cache_hit_rate_pct for this turn and the session listing for cumulative hits.

${compactionPolicy(c)} Full compaction preserves the initial developer item and a tail of complete interactions, consolidates prior chunks, and uses a deterministic local handoff if the model is unavailable. Check compactions_this_turn and chunk_compactions_this_turn. A saved snapshot is backed up before replacement; the session ID and cache key survive.

## Troubleshooting
All harnesses default to ~/.gemini/antigravity/plugin_data/gpt-astra-subagent unless PLUGIN_DATA is supplied. Inspect logs/<session_id>.log for step usage, sessions/ for snapshots and session_backups/ for pre-compaction copies. Never publish snapshot or backup contents. A missing ASTRA_API_KEY must be fixed in the configured key store; do not paste it into the task. If another process is working on the session, wait before resuming.${notes(c)}\n`;
}

// Replace just the pristine template prefix from v1.2. User rules following it, and
// files that do not match the shipped text, remain subject to ordinary marker edits.
export function withoutLegacyNativeRules(src: string) {
  if (!src.replace(/^\uFEFF/, '').startsWith('# Gemini Planner + GPT-6.2-Astra Subagent Workflow')) return src;
  const prefix = /^(?:[^\n]*\n){33}[^\n]*(?:\n|$)/.exec(src)?.[0] ?? '';
  const normalized = prefix.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd();
  return createHash('sha256').update(normalized).digest('hex') === '051ba6136776fa0e1b3d1fdf4c60f25bd67bf85a67104c03667a847041b8ff0f' ? src.slice(prefix.length) : src;
}

import { SWARM_SERVER_NAME } from '../shared/constants.js';
import type { SwarmClientId, SwarmConfig } from '../shared/types.js';
import { SWARM_END, SWARM_START } from './swarmRules.js';

const block = (body: string) => `${SWARM_START}\n${body}\n${SWARM_END}`;
const crlfBytes = (s: string) => Buffer.byteLength(s.replace(/\r?\n/g, '\r\n'));
const inline = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/PHUKET_(?:SWARM|SWITCH)_/gi, 'Phuket ');
const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max - 3) + '...');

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

function catalog(c: SwarmConfig, budget: number): string {
  const enabled = c.profiles.filter(p => p.enabled);
  const runtimes = `Runtimes: ${c.allowedRuntimes.join(', ')} (default: ${c.defaultRuntime}, workspace: ${c.defaultWorkspaceMode}, mode: ${c.defaultMode}).`;
  if (!enabled.length) {
    const line = `\n${runtimes} Inspect profiles via swarm(action="models").`;
    return crlfBytes(line) <= budget ? line : '';
  }

  const bindings = new Map(Object.entries(c.modelRuntimes).map(([k, v]) => [k.toLowerCase(), v]));
  const notes = new Map(Object.entries(c.modelNotes));
  const tag = (id: string) => {
    const rt = bindings.get(id.toLowerCase());
    return inline(id) + (rt ? ` [${rt}]` : '');
  };

  const header = `\n${runtimes}\nModels & Profiles: `;
  const entries: string[] = [];
  const hints = new Map<string, string>();
  let remaining = Math.min(1400, budget) - crlfBytes(header) - crlfBytes('; ...');
  let omitted = false;

  const add = (s: string) => {
    const cost = crlfBytes(s) + (entries.length ? 2 : 0);
    if (cost <= remaining) {
      entries.push(s);
      remaining -= cost;
    } else {
      omitted = true;
    }
  };

  const ordered = [...enabled].sort((a, b) => (a.id === c.defaultProfileId ? -1 : b.id === c.defaultProfileId ? 1 : 0));
  for (const p of ordered) {
    const star = p.id === c.defaultProfileId ? '*' : '';
    add(`${star}${tag(p.id)}=${tag(p.model)}`);
    const pNote = notes.get(p.id) || p.notes;
    if (pNote) hints.set(p.id, pNote);
    for (const m of p.models) {
      const mNote = notes.get(m);
      if (mNote) hints.set(m, mNote);
    }
  }

  for (const [id, hint] of hints) {
    const prefix = `${inline(id)}: `;
    const text = inline(hint);
    const room = Math.min(72, remaining - crlfBytes(prefix) - 2);
    if (room < 6) {
      omitted = true;
      continue;
    }
    add(prefix + clip(text, room));
  }

  const out = header + (entries.length ? entries.join('; ') + (omitted ? '; ...' : '') : 'swarm(action="models")');
  if (crlfBytes(out) <= budget) return out;
  const fallback = `\n${runtimes}`;
  return crlfBytes(fallback) <= budget ? fallback : '';
}

export function swarmRulesPreview(c: SwarmConfig, compact = false): string {
  if (compact) {
    return [
      `# Phuket Swarm (${SWARM_SERVER_NAME})`,
      'DEFAULT to phuket-swarm for multi-file edits, builds, tests, installs, or parallel work. Coordinator stays lean: inspect, plan, and orchestrate via swarm + post_message + read_board + swarm_wait; delegate edits/builds/tests to named workers.',
      'Workflow: swarm(action="title") -> swarm(action="add", name, brief, model?, profile?, runtime?, workspace?, fork?, n?/tasks?) -> background watch_command (or swarm_wait) without polling -> verify -> swarm(action="kill", name) when finished.',
      'Use workspace="share" for parallel authors editing files, workspace="branch" for isolated clones, fork="<member>" for warm handoffs, and swarm(action="model") to hot-switch a waiting worker on quota/errors (never kill+add).',
      'Board discipline: concise factual posts only; @name wakes that member, @all only for swarm-wide decisions, end completed tasks with [done]. Never post API keys.',
    ].join('\n');
  }

  return [
    `# Phuket Swarm (${SWARM_SERVER_NAME})`,
    '默认优先使用 `phuket-swarm` 编排执行任务（代码修改、重构、脚本、构建、测试、环境部署与并行排查）。主代理（coordinator）保持精简，专注于阅读分析、拆解目标、制定计划与验收审查，将实现、构建与验证委派给具名 worker。纯问答与只读检查可直接完成。',
    '',
    '## 核心工具与协作流程',
    '- `swarm`: `title` 命名蜂群，`models` 查看可用分组/模型/运行器，`status` 查看成员状态，`plan` 更新目标与线程，`channel` 管理主题频道。',
    '- `swarm(action="add", name, brief, ...)`: 按职责命名 worker（如 `backend`、`verifier`，禁止 `all`/`coordinator`）。`brief` 公开可读，必须写清负责范围、禁触文件与完成标准；可用 `n` / `tasks` 批量分片，`fork` 继承已有成员上下文，`workspace: "share"` 为并行写代码提供独立工作树，`"branch"` 提供隔离分支，只读审查保持 `"inherit"`。',
    '- `post_message` / `read_board` / `swarm_wait`: 通过共享留言板异步协作。`@name` 精准唤醒对应成员，`@all` 仅用于全局规则或契约变更。优先使用后台 `watch_command` 或 `swarm_wait` 零开销等待，严禁轮询。',
    '- `swarm(action="model")` 在配额耗尽或报错时原地热切换 `waiting` 成员的模型并保留对话历史，不要 kill 后重建。任务落地并验收后再调用 `swarm(action="kill", name)` 清理 worker 及其隔离工作区。',
    '- 留言保持简洁客观：禁止寒暄、确认刷屏，交付完成时在 `@coordinator [done]` 后给出一句话结果与关键证据；严禁在消息或日志中泄露任何 API Key。',
  ].join('\n');
}

export function renderSwarmRules(c: SwarmConfig, id: SwarmClientId): string {
  const frontmatter = id === 'cursor' ? '---\ndescription: Phuket Swarm\nalwaysApply: true\n---\n' : '';
  const compact = id !== 'antigravity';
  const max = (id === 'antigravity' ? Infinity : id === 'windsurf' ? 1400 : id === 'cursor' ? 1740 : 1800) - crlfBytes(frontmatter + '\n');
  let body = swarmRulesPreview(c, compact);
  body += catalog(c, max - crlfBytes(block(body)));
  const custom = c.customInstructions?.trim() ? `\n\n### Custom Instructions\n${c.customInstructions.trim()}` : '';
  if (custom) {
    const room = Math.max(0, max - crlfBytes(block(body)));
    body += Number.isFinite(room) ? fitNotes(custom, room) : custom;
  }
  return frontmatter + block(body);
}

export function renderSwarmSkill(c: SwarmConfig): string {
  const custom = c.customInstructions?.trim() ? `\n\n## Custom Instructions\n${c.customInstructions.trim()}` : '';
  return `---
name: ${SWARM_SERVER_NAME}
description: >-
  Orchestrate multi-agent software engineering swarms across native and CLI runtimes with a shared message board.
---

${swarmRulesPreview(c, false)}
${catalog(c, Infinity)}

## Best Practices
1. Start non-trivial tasks with \`swarm(action="title", title="...")\` and optional \`swarm(action="plan", goal=..., threads=...)\`.
2. Give parallel file-editing workers \`workspace: "share"\` (git worktree) and disjoint file ownership so edits never collide.
3. Add a dedicated \`verifier\` worker (readonly or isolated check) to validate tests, builds, and diffs before reporting completion.
4. Workers may attach visual evidence on its own line as \`Screenshot: <absolute_path> | <short caption>\`, which renders directly in the Phuket Agent Swarm Hub.
5. Never paste credentials or raw tokens into briefs, board posts, or logs.${custom}
`;
}

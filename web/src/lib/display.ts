import { ChartNoAxesColumn, Layers3, Settings2, Workflow } from 'lucide-react';
import type { SubagentHarnessId, SubagentProtocol } from '../../../shared/types';

export const pages = [
  { path: '/', name: '子代理', icon: Layers3, detail: 'gpt-astra-subagent' },
  { path: '/harness', name: '多代理编排', icon: Workflow, detail: 'phuket-harness' },
  { path: '/usage', name: '用量', icon: ChartNoAxesColumn, detail: '本地用量账本' },
  { path: '/settings', name: '设置', icon: Settings2, detail: '环境与偏好' },
] as const;
export type Page = typeof pages[number]['path'];
export function readPage(): Page {
  const route = location.hash.startsWith('#/') ? location.hash.slice(1) : location.pathname.replace(/\/(?:index\.html)?$/, '') || '/';
  return pages.find(p => p.path === route)?.path ?? '/';
}
export function navigate(path: Page) {
  if (location.pathname === path && !location.hash) return;
  history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
export const protocols: Record<SubagentProtocol, string> = { 'openai-responses': 'OpenAI Responses', 'openai-chat': 'OpenAI Chat', 'anthropic-messages': 'Anthropic Messages' };
export const clients: Record<SubagentHarnessId, string> = { antigravity: 'Antigravity', 'claude-code': 'Claude Code / Desktop', codex: 'Codex', 'gemini-cli': 'Gemini CLI', 'deepseek-harness': 'DeepSeek Harness', opencode: 'OpenCode', cursor: 'Cursor', windsurf: 'Windsurf', cline: 'Cline' };
export const nf = new Intl.NumberFormat('zh-CN');
export const time = (s?: string | null) => s && Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
export const safe = (s: string) => s.replace(/\b(?:sk-[\w-]+|gh[pousr]_\w{12,}|github_pat_\w{12,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{8,})|\bBearer\s+[^\s,;"']+/gi, '[REDACTED]')
  .replace(/((?:api[_-]?key|authorization|password|secret|access[_-]?token)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1[REDACTED]');
export const mask = (key: string) => key ? (/\*{2,}|•{2,}|…/.test(key) ? key : '••••') : '无密钥';

import { ChartNoAxesColumn, Cpu, Network, Plug, Settings2 } from 'lucide-react';
import { SWARM_CLIENT_LABELS, SWARM_RUNTIME_LABELS } from '../../../shared/constants';
import type { SwarmClientId, SwarmMemberState, SwarmProtocol, SwarmRuntimeType, SwarmWorkspaceMode } from '../../../shared/types';

export const pages = [
  { path: '/', name: '蜂群工作台', icon: Network, detail: 'Swarm Hub · 实时协同与留言板' },
  { path: '/models', name: '模型与引擎', icon: Cpu, detail: 'Profiles · WebSocket · 运行器路由' },
  { path: '/deploy', name: '客户端部署', icon: Plug, detail: '9 客户端一键配置与旧版迁移' },
  { path: '/usage', name: '用量统计', icon: ChartNoAxesColumn, detail: 'Swarm 词元账本与缓存命中' },
  { path: '/settings', name: '设置与更新', icon: Settings2, detail: '外观主题 · Python 环境 · 静默更新' },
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

export const protocols: Record<SwarmProtocol, string> = {
  'openai-responses': 'OpenAI Responses',
  'openai-chat': 'OpenAI Chat',
  'anthropic-messages': 'Anthropic Messages',
  'gemini-native': 'Gemini Native',
};

export const clients: Record<SwarmClientId, string> = SWARM_CLIENT_LABELS;

export const runtimes: Record<SwarmRuntimeType, string> = SWARM_RUNTIME_LABELS;

export const runtimeFullNames: Record<SwarmRuntimeType, string> = {
  native: 'Phuket Native',
  codex: 'Codex CLI',
  'claude-code': 'Claude Code',
  'deepseek-harness': 'DeepSeek Harness (DSH)',
};

export const workspaceModes: Record<SwarmWorkspaceMode, string> = {
  inherit: '共享目录 · inherit',
  share: '隔离副本 · share',
  branch: '独立分支 · branch',
};

export const memberStates: Record<SwarmMemberState, { label: string; tone: '' | 'good' | 'amber' | 'bad'; pulse?: boolean }> = {
  working: { label: '运行中', tone: 'good', pulse: true },
  waiting: { label: '等待中', tone: 'amber' },
  stopped: { label: '已停止', tone: '' },
  killed: { label: '已终止', tone: 'bad' },
};

export const nf = new Intl.NumberFormat('zh-CN');
export const compactNf = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });

export const time = (s?: string | null) =>
  s && Number.isFinite(Date.parse(s))
    ? new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    : '—';

export const shortTime = (s?: string | null) =>
  s && Number.isFinite(Date.parse(s))
    ? new Date(s).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    : '—';

export function relativeTime(s?: string | null): string {
  if (!s) return '—';
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) return '—';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 10) return '刚刚';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return time(s);
}

export const safe = (s: string) =>
  s
    .replace(/\b(?:sk-[\w-]+|gh[pousr]_\w{12,}|github_pat_\w{12,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{8,})|\bBearer\s+[^\s,;"']+/gi, '[REDACTED]')
    .replace(/((?:api[_-]?key|authorization|password|secret|access[_-]?token)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1[REDACTED]');

export const mask = (key: string) => (key ? (/\*{2,}|•{2,}|…/.test(key) ? key : '••••') : '无密钥');

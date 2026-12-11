import { useState } from 'react';
import { ArrowRight, ChartNoAxesColumn, Check, Cpu, Network, Plug, Sparkles } from 'lucide-react';
import type { Page } from '../lib/display';
import { Btn, Modal, Notice } from './ui';

const chapters = [
  {
    title: '蜂群工作台 · Swarm Hub',
    icon: Network,
    path: '/' as Page,
    body: '全新原生蜂群协同工作台。左侧统一管理所有活跃与历史蜂群，右侧以「总览 + 实时留言板」双视图直观呈现 Goal 目标卡片、Threads 任务线程、成员实时状态与运行器分布，并支持在留言板中直接 @成员 或 #频道 实时对话。',
  },
  {
    title: '模型与引擎 · WebSocket 加速',
    icon: Cpu,
    path: '/models' as Page,
    body: '支持只读一键同步本机 Phuket Switch 分组，或手动配置多协议 Profile（OpenAI Responses / Chat / Anthropic / Gemini）。默认开启 OpenAI Responses WebSocket 持久连接与 1M 上下文分段压缩，并可为任意模型单独绑定 Native / Codex / Claude Code / DSH 运行器。',
  },
  {
    title: '9 客户端部署与旧版一键清理',
    icon: Plug,
    path: '/deploy' as Page,
    body: '一套 phuket-swarm MCP 覆盖 Antigravity、Claude Code、Codex、Gemini CLI、DeepSeek Harness (DSH)、Cursor、Windsurf、OpenCode 与 Cline 九大客户端，部署前提供脱敏 Diff 逐文件核对，并自动识别旧版插件提供一键清理迁移。',
  },
  {
    title: '用量统计与静默自动更新',
    icon: ChartNoAxesColumn,
    path: '/usage' as Page,
    body: '聚合统计 Swarm 实时会话词元消耗、缓存命中率与近 7 日趋势，同时只读兼容旧版历史归档账本。桌面端支持亮色 / 暗色自适应主题与后台静默更新。',
  },
] as const;

export type TutorialMode = 'welcome' | 'update' | 'manual';

export function TutorialModal({
  mode,
  version,
  dismiss,
  busy,
  error,
}: {
  mode: TutorialMode;
  version: string;
  dismiss: (path?: Page) => void;
  busy: boolean;
  error: string;
}) {
  const [active, setActive] = useState(0);
  const title =
    mode === 'welcome'
      ? '欢迎使用 Phuket Agent v2 · 蜂群工作台教程'
      : mode === 'update'
        ? `已更新至 v${version} · 全新 Swarm 架构亮点`
        : 'Phuket Agent · 使用教程';
  const chapter = chapters[active];

  return (
    <Modal
      title={title}
      focusTitle
      eyebrow={`PHUKET SWARM WORKBENCH  /  v${version}`}
      busy={busy}
      close={() => dismiss()}
      className="tutorial"
      footer={
        <Btn tone="primary" icon={Check} disabled={busy} onClick={() => dismiss()}>
          {mode === 'welcome' ? '开始使用' : '我知道了'}
        </Btn>
      }
    >
      {mode === 'update' && (
        <div className="highlight">
          <Sparkles size={19} aria-hidden />
          <div>
            <b>v2.0 新版亮点</b>
            <p>
              全新统一 <code>phuket-swarm</code> 蜂群引擎：原生共享留言板、成员热切模型、DeepSeek Harness (DSH) 完整支持，并自动保留您的已有分组与 API 密钥。
            </p>
          </div>
        </div>
      )}
      <div className="chapters">
        {chapters.map((c, i) => (
          <div className={'chapter' + (active === i ? ' open' : '')} key={c.title}>
            <button
              type="button"
              className="chapter-tab"
              aria-expanded={active === i}
              onClick={() => setActive(i)}
            >
              <span className="chapter-index">0{i + 1}</span>
              <c.icon size={17} aria-hidden />
              <b>{c.title}</b>
            </button>
            {i === active && (
              <div className="chapter-body">
                <p>{chapter.body}</p>
                <Btn icon={ArrowRight} size="sm" disabled={busy} onClick={() => dismiss(c.path)}>
                  前往此页
                </Btn>
              </div>
            )}
          </div>
        ))}
      </div>
      {error && <Notice error>{error}</Notice>}
    </Modal>
  );
}

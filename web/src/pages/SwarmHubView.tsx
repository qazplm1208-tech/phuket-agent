import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Camera,
  Cpu,
  FolderGit2,
  GitBranch,
  Hash,
  Layers,
  MessageSquare,
  Network,
  Plug,
  RefreshCw,
  Search,
  Send,
  Skull,
  Sparkles,
  Target,
  Trash2,
  Users,
} from 'lucide-react';
import type {
  SwarmBoardMessage,
  SwarmBoardSummary,
  SwarmMember,
  SwarmRuntimeType,
  SwarmScreenshot,
} from '../../../shared/types';
import { api, useAction, useLoad } from '../lib/api';
import {
  compactNf,
  memberStates,
  navigate,
  nf,
  relativeTime,
  runtimes,
  safe,
  shortTime,
  time,
} from '../lib/display';
import { Badge, Btn, Empty, IconBtn, Loading, Modal, Notice, Tabs } from '../components/ui';

type HubTab = 'overview' | 'board';
type MemberFilter = 'all' | 'working' | 'waiting' | 'ended';

function runtimeTone(rt: SwarmRuntimeType): '' | 'good' | 'blue' | 'violet' | 'amber' {
  if (rt === 'native') return 'good';
  if (rt === 'codex') return 'blue';
  if (rt === 'claude-code') return 'violet';
  return 'amber';
}

function messageSemanticTag(msg: SwarmBoardMessage): { label: string; tone: 'good' | 'bad' | 'blue' | 'violet' | 'amber'; cls: string } | null {
  const t = msg.text;
  if (msg.kind === 'done' || /\[done\]/i.test(t)) return { label: 'DONE', tone: 'good', cls: 'tag-done' };
  if (msg.kind === 'stall' || /\[stall\]/i.test(t)) return { label: 'STALL', tone: 'bad', cls: 'tag-stall' };
  if (/\[contract\]/i.test(t)) return { label: 'CONTRACT', tone: 'violet', cls: '' };
  if (msg.kind === 'brief' || /\[brief\]/i.test(t)) return { label: 'BRIEF', tone: 'blue', cls: '' };
  if (msg.kind === 'plan' || /\[plan\]/i.test(t)) return { label: 'PLAN', tone: 'amber', cls: '' };
  return null;
}

function renderRichText(text: string, hasScreenshots = false): ReactNode[] {
  const withoutShotLines = hasScreenshots
    ? text
        .split(/\r?\n/)
        .filter(line => !/^\s*Screenshot:\s*/i.test(line))
        .join('\n')
        .trim()
    : text;
  const cleaned = safe(withoutShotLines);
  const parts = cleaned.split(/(@#[a-z0-9][a-z0-9_-]{0,31}|@[a-z0-9][a-z0-9_-]{0,23}|#[a-z0-9][a-z0-9_-]{0,31})/gi);
  return parts.map((part, i) => {
    if (/^@#[a-z0-9]/i.test(part)) {
      return (
        <span className="channel-ref-pill" key={i}>
          {part}
        </span>
      );
    }
    if (/^@[a-z0-9]/i.test(part)) {
      return (
        <span className="mention-pill" key={i}>
          {part}
        </span>
      );
    }
    if (/^#[a-z0-9]/i.test(part)) {
      return (
        <span className="channel-ref-pill" key={i}>
          {part}
        </span>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

function memberTotalTokens(m: SwarmMember): number {
  return m.usage?.totalTokens ?? (m.usage?.inputTokens ?? 0) + (m.usage?.outputTokens ?? 0);
}

export function SwarmHubView({
  active,
  boards,
  loadingBoards,
  boardsError,
  reloadBoards,
  notify,
}: {
  active: boolean;
  boards: SwarmBoardSummary[];
  loadingBoards: boolean;
  boardsError?: string;
  reloadBoards: () => void;
  notify: (s: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [onlyActive, setOnlyActive] = useState(false);
  const [selectedId, setSelectedId] = useState<string>('');
  const [subTab, setSubTab] = useState<HubTab>('overview');
  const [channel, setChannel] = useState<string>('*');
  const [memberFilter, setMemberFilter] = useState<MemberFilter>('all');
  const [composerText, setComposerText] = useState('');
  const [composerChannel, setComposerChannel] = useState('main');
  const [killTarget, setKillTarget] = useState<SwarmMember | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SwarmBoardSummary | null>(null);
  const [lightbox, setLightbox] = useState<SwarmScreenshot | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const action = useAction();

  const filteredBoards = useMemo(() => {
    const q = search.trim().toLowerCase();
    return boards.filter(b => {
      if (onlyActive && b.workingCount === 0 && b.waitingCount === 0) return false;
      if (!q) return true;
      return (
        b.title.toLowerCase().includes(q) ||
        b.swarmId.toLowerCase().includes(q) ||
        b.workspace.toLowerCase().includes(q)
      );
    });
  }, [boards, search, onlyActive]);

  const effectiveId = useMemo(() => {
    if (selectedId && boards.some(b => b.swarmId === selectedId)) return selectedId;
    return filteredBoards[0]?.swarmId ?? boards[0]?.swarmId ?? '';
  }, [boards, filteredBoards, selectedId]);

  const detailKey = active && effectiveId ? `board:${effectiveId}:${channel}` : null;
  const boardLoad = useLoad(
    detailKey,
    s => api('GET /api/swarm/board', { swarmId: effectiveId, channel }, s),
    active ? 3000 : 0,
  );
  const snap = boardLoad.data;

  useEffect(() => {
    if (channel !== '*' && snap && !snap.channels.some(c => c.name === channel)) {
      setChannel('*');
    }
  }, [channel, snap]);

  useEffect(() => {
    if (snap && snap.channels.some(c => c.name === composerChannel)) return;
    setComposerChannel('main');
  }, [snap, composerChannel]);

  useEffect(() => {
    if (subTab === 'board' && snap?.messages.length) {
      streamEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [subTab, snap?.headSeq]);

  const summary = boards.find(b => b.swarmId === effectiveId);
  const members = snap?.members ?? [];
  const filteredMembers = useMemo(() => {
    if (memberFilter === 'all') return members;
    if (memberFilter === 'working') return members.filter(m => m.state === 'working');
    if (memberFilter === 'waiting') return members.filter(m => m.state === 'waiting');
    return members.filter(m => m.state === 'stopped' || m.state === 'killed');
  }, [members, memberFilter]);

  const totalSwarmTokens = useMemo(
    () => members.reduce((sum, m) => sum + memberTotalTokens(m), 0),
    [members],
  );
  const workingCount = members.filter(m => m.state === 'working').length;
  const waitingCount = members.filter(m => m.state === 'waiting').length;

  const activeChannelObj = snap?.channels.find(c => c.name === channel);

  function insertMention(tag: string) {
    setComposerText(prev => (prev && !prev.endsWith(' ') ? `${prev} ${tag} ` : `${prev}${tag} `));
  }

  function sendPost() {
    const text = composerText.trim();
    if (!effectiveId || !text) return;
    const targetChannel = composerChannel || 'main';
    void action.run('发送留言', async () => {
      await api('POST /api/swarm/board/post', {
        swarmId: effectiveId,
        text,
        channel: targetChannel,
      });
      setComposerText('');
      if (channel !== '*' && channel !== targetChannel) setChannel(targetChannel);
      boardLoad.reload();
      reloadBoards();
    });
  }

  function confirmKill() {
    if (!killTarget || !effectiveId) return;
    const target = killTarget;
    void action.run('终止成员', async () => {
      await api('POST /api/swarm/board/kill', { swarmId: effectiveId, name: target.name });
      setKillTarget(null);
      boardLoad.reload();
      reloadBoards();
      notify(`已终止成员 @${target.name}`);
    });
  }

  function confirmDeleteSwarm() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    void action.run('删除蜂群', async () => {
      await api('DELETE /api/swarm/board', { swarmId: target.swarmId });
      setDeleteTarget(null);
      if (selectedId === target.swarmId) setSelectedId('');
      reloadBoards();
      notify(`已移除蜂群 ${target.title || target.swarmId}`);
    });
  }

  if (!active) return null;

  return (
    <div className="swarm-hub" data-testid="swarm-hub">
      {/* Left Rail: Swarm List */}
      <aside className="swarm-rail" aria-label="蜂群列表">
        <div className="swarm-rail-head">
          <div className="swarm-rail-title">
            <h2>
              <Network size={15} className="accent" aria-hidden />
              蜂群列表
              <Badge>{boards.length}</Badge>
            </h2>
            <div className="row">
              <Badge tone="good" dot pulse>
                实时
              </Badge>
              <IconBtn
                icon={RefreshCw}
                label="刷新蜂群列表"
                disabled={loadingBoards}
                onClick={() => {
                  reloadBoards();
                  boardLoad.reload();
                }}
              />
            </div>
          </div>

          <div className="rail-search">
            <Search size={14} aria-hidden />
            <input
              aria-label="搜索蜂群"
              placeholder="搜索标题、ID 或目录…"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>

          <div className="row wrap">
            <button
              type="button"
              className="chip"
              aria-pressed={!onlyActive}
              onClick={() => setOnlyActive(false)}
            >
              全部 ({boards.length})
            </button>
            <button
              type="button"
              className="chip"
              aria-pressed={onlyActive}
              onClick={() => setOnlyActive(true)}
            >
              活跃 ({boards.filter(b => b.workingCount > 0 || b.waitingCount > 0).length})
            </button>
          </div>
        </div>

        <div className="swarm-list">
          {boardsError && <Notice error retry={reloadBoards}>{boardsError}</Notice>}
          {loadingBoards && !boards.length ? (
            <Loading label="读取蜂群列表…" />
          ) : filteredBoards.length ? (
            filteredBoards.map(b => {
              const isSelected = b.swarmId === effectiveId;
              return (
                <div
                  key={b.swarmId}
                  className={'swarm-item' + (isSelected ? ' active' : '')}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  onClick={() => {
                    setSelectedId(b.swarmId);
                    setChannel('*');
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedId(b.swarmId);
                      setChannel('*');
                    }
                  }}
                >
                  <div className="swarm-item-top">
                    <div>
                      <div className="swarm-item-title">{b.title || b.swarmId}</div>
                      <div className="swarm-item-id">{b.swarmId}</div>
                    </div>
                    <IconBtn
                      icon={Trash2}
                      label={`删除蜂群 ${b.title || b.swarmId}`}
                      onClick={e => {
                        e.stopPropagation();
                        setDeleteTarget(b);
                      }}
                    />
                  </div>
                  <div className="swarm-item-stats">
                    {b.workingCount > 0 && (
                      <span>
                        <i className="dot pulse" />
                        {b.workingCount} 运行
                      </span>
                    )}
                    {b.waitingCount > 0 && (
                      <span>
                        <i className="dot warn" />
                        {b.waitingCount} 等待
                      </span>
                    )}
                    <span>
                      <Users size={11} aria-hidden />
                      {b.memberCount} 成员
                    </span>
                    <span>
                      <MessageSquare size={11} aria-hidden />
                      {b.messageCount}
                    </span>
                  </div>
                  <div className="swarm-item-foot">
                    <span>#{b.latestSeq}</span>
                    <span>{relativeTime(b.updatedAt)}</span>
                  </div>
                </div>
              );
            })
          ) : (
            <Empty icon={Network}>{boards.length ? '没有匹配的蜂群' : '暂无活跃蜂群'}</Empty>
          )}
        </div>
      </aside>

      {/* Main Workspace */}
      <section className="swarm-stage" aria-label="蜂群详情工作区">
        {!effectiveId ? (
          <div className="quickstart-wrap">
            <div className="quickstart-hero">
              <div className="goal-eyebrow">
                <Sparkles size={14} aria-hidden />
                PHUKET SWARM WORKBENCH · v2.0
              </div>
              <h1>蜂群工作台已就绪</h1>
              <p className="goal-line">
                当您在 Antigravity、Claude Code、Codex、DeepSeek Harness (DSH) 等任意客户端启动一个 <code>phuket-swarm</code> 任务时，目标拆解、工作线程、实时成员状态、共享留言板与视觉截图将在此实时同步。
              </p>
              <div className="row wrap">
                <Btn tone="primary" icon={Cpu} onClick={() => navigate('/models')}>
                  配置模型与运行器
                </Btn>
                <Btn icon={Plug} onClick={() => navigate('/deploy')}>
                  部署到 9 大客户端
                </Btn>
              </div>
            </div>

            <div className="quickstart-steps">
              <div className="quickstart-step">
                <span className="quickstart-step-num">01 / CONNECT</span>
                <b>同步分组或填密钥</b>
                <small>在「模型与引擎」一键同步本机 Phuket Switch 分组，默认启用 WebSocket 低延迟通道。</small>
              </div>
              <div className="quickstart-step">
                <span className="quickstart-step-num">02 / DEPLOY</span>
                <b>一键部署客户端</b>
                <small>在「客户端部署」勾选常用 AI 工具完成 MCP 写入，并可一键清理旧版遗留插件。</small>
              </div>
              <div className="quickstart-step">
                <span className="quickstart-step-num">03 / SWARM</span>
                <b>并行协同交付</b>
                <small>主代理在留言板调度 Native / Codex / Claude / DSH 成员协同编码、验证并实时回报。</small>
              </div>
            </div>
          </div>
        ) : (
          <>
            <header className="swarm-stage-head">
              <div className="swarm-stage-title">
                <h1>
                  <span>{snap?.meta.title || summary?.title || effectiveId}</span>
                  <Badge>{effectiveId}</Badge>
                  {workingCount > 0 && (
                    <Badge tone="good" dot pulse>
                      {workingCount} 运行中
                    </Badge>
                  )}
                  {waitingCount > 0 && (
                    <Badge tone="amber" dot>
                      {waitingCount} 等待中
                    </Badge>
                  )}
                </h1>
                <div className="swarm-stage-meta">
                  {(snap?.meta.workspace || summary?.workspace) && (
                    <span className="row">
                      <FolderGit2 size={12} aria-hidden />
                      <code className="path">{snap?.meta.workspace || summary?.workspace}</code>
                    </span>
                  )}
                  <span>更新于 {time(snap?.meta.updatedAt || summary?.updatedAt)}</span>
                </div>
              </div>

              <div className="row wrap">
                <Tabs
                  segments
                  label="蜂群视图切换"
                  value={subTab}
                  change={setSubTab}
                  items={[
                    ['overview', `总览 (${members.length})`],
                    ['board', `留言板 (${snap?.headSeq ?? summary?.messageCount ?? 0})`],
                  ]}
                />
                <IconBtn
                  icon={RefreshCw}
                  label="刷新当前蜂群"
                  disabled={boardLoad.loading}
                  onClick={() => boardLoad.reload()}
                />
                {summary && (
                  <IconBtn
                    icon={Trash2}
                    label="删除当前蜂群"
                    onClick={() => setDeleteTarget(summary)}
                  />
                )}
              </div>
            </header>

            {action.error && <Notice error>{action.error}</Notice>}
            {boardLoad.error && <Notice error retry={boardLoad.reload}>{boardLoad.error}</Notice>}

            {!snap ? (
              <div className="swarm-stage-body">
                <Loading label="加载蜂群快照…" />
              </div>
            ) : subTab === 'overview' ? (
              <div className="swarm-stage-body">
                {/* Goal Hero Card */}
                <article className="goal-hero">
                  <div className="goal-eyebrow">
                    <Target size={13} aria-hidden />
                    SWARM GOAL · 协同目标
                  </div>
                  <h2>{snap.plan.goal?.title || snap.meta.title || effectiveId}</h2>
                  <p className="goal-line">
                    {snap.plan.goal?.line ||
                      '主代理正在通过共享留言板协调成员执行任务。调用 swarm(action="plan") 后将在此展示目标说明与成果线程。'}
                  </p>
                  <div className="goal-metrics">
                    <div className="goal-metric">
                      <small>活跃 / 总成员</small>
                      <b>
                        {workingCount} / {members.length}
                      </b>
                    </div>
                    <div className="goal-metric">
                      <small>等待中</small>
                      <b>{waitingCount}</b>
                    </div>
                    <div className="goal-metric">
                      <small>留言序号</small>
                      <b>#{snap.headSeq}</b>
                    </div>
                    <div className="goal-metric">
                      <small>频道数</small>
                      <b>{snap.channels.length}</b>
                    </div>
                    <div className="goal-metric">
                      <small>累计词元</small>
                      <b>{compactNf.format(totalSwarmTokens)}</b>
                    </div>
                  </div>
                </article>

                {/* Threads Cards */}
                {snap.plan.threads.length > 0 && (
                  <div className="panel-block">
                    <div className="panel-block-head">
                      <h3>
                        <Layers size={15} className="accent" aria-hidden />
                        成果线程 · Threads
                        <Badge>{snap.plan.threads.length}</Badge>
                      </h3>
                    </div>
                    <div className="threads-grid">
                      {snap.plan.threads.map(th => (
                        <article className="thread-card" key={th.id}>
                          <div className="thread-card-head">
                            <b>{th.title}</b>
                            <Badge>{th.id}</Badge>
                          </div>
                          {th.goal && <p className="thread-goal">{th.goal}</p>}
                          {th.tasks.length > 0 && (
                            <div className="thread-workers">
                              {th.tasks.map(taskName => {
                                const matched = members.find(
                                  m => m.name === taskName || m.name.startsWith(`${taskName}-`),
                                );
                                const st = matched ? memberStates[matched.state] : null;
                                const rawDesc = snap.plan.tasks[taskName] || '';
                                const shortDesc = rawDesc.length > 20 ? rawDesc.slice(0, 20) + '…' : rawDesc;
                                return (
                                  <Badge
                                    key={taskName}
                                    tone={st?.tone ?? ''}
                                    dot={!!st}
                                    pulse={st?.pulse}
                                  >
                                    @{taskName}
                                    {shortDesc ? ` · ${shortDesc}` : ''}
                                  </Badge>
                                );
                              })}
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  </div>
                )}

                {/* Member Roster Grid */}
                <div className="panel-block">
                  <div className="panel-block-head">
                    <h3>
                      <Users size={15} className="accent" aria-hidden />
                      成员花名册 · Member Roster
                      <Badge>{members.length}</Badge>
                    </h3>
                    <div className="row wrap">
                      {(
                        [
                          ['all', `全部 ${members.length}`],
                          ['working', `运行中 ${workingCount}`],
                          ['waiting', `等待中 ${waitingCount}`],
                          ['ended', `已结束 ${members.filter(m => m.state === 'stopped' || m.state === 'killed').length}`],
                        ] as const
                      ).map(([k, label]) => (
                        <button
                          type="button"
                          key={k}
                          className="chip"
                          aria-pressed={memberFilter === k}
                          onClick={() => setMemberFilter(k)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredMembers.length ? (
                    <div className="roster-grid">
                      {filteredMembers.map(m => {
                        const st = memberStates[m.state];
                        const tok = memberTotalTokens(m);
                        return (
                          <article className={`member-card state-${m.state}`} key={m.name}>
                            <div className="member-top">
                              <span className="member-name">@{m.name}</span>
                              <Badge tone={st.tone} dot pulse={st.pulse}>
                                {st.label}
                              </Badge>
                            </div>

                            <div className="member-pills">
                              <Badge>{m.model || 'default'}</Badge>
                              <Badge tone={runtimeTone(m.runtime)}>{runtimes[m.runtime] || m.runtime}</Badge>
                              <Badge>
                                <GitBranch size={10} aria-hidden />
                                {m.workspaceMode}
                              </Badge>
                              {m.forkedFrom && <Badge tone="violet">fork:{m.forkedFrom}</Badge>}
                              {m.channels
                                .filter(c => c !== 'main')
                                .map(c => (
                                  <Badge key={c}>#{c}</Badge>
                                ))}
                            </div>

                            {m.error ? (
                              <div className="member-activity error">{safe(m.error)}</div>
                            ) : m.parkedOn ? (
                              <div className="member-activity">等待事件：{m.parkedOn}</div>
                            ) : m.lastPostSeq > 0 ? (
                              <div className="member-activity">
                                最近发言 #{m.lastPostSeq} · 已读至 #{m.lastReadSeq}
                              </div>
                            ) : null}

                            <footer className="member-foot">
                              <span className="member-tokens" title={`输入 ${nf.format(m.usage?.inputTokens ?? 0)} / 输出 ${nf.format(m.usage?.outputTokens ?? 0)}`}>
                                <span>{compactNf.format(tok)} tok</span>
                                <span>·</span>
                                <span>{relativeTime(m.updatedAt || m.lastPostAt)}</span>
                              </span>
                              {m.state !== 'killed' && (
                                <Btn
                                  size="sm"
                                  tone="danger"
                                  icon={Skull}
                                  disabled={!!action.busy}
                                  onClick={() => setKillTarget(m)}
                                >
                                  Kill
                                </Btn>
                              )}
                            </footer>
                          </article>
                        );
                      })}
                    </div>
                  ) : (
                    <Empty icon={Users}>当前筛选下暂无成员</Empty>
                  )}
                </div>

                {/* Screenshot Timeline Strip */}
                {snap.screenshots.length > 0 && (
                  <div className="panel-block">
                    <div className="panel-block-head">
                      <h3>
                        <Camera size={15} className="accent" aria-hidden />
                        视觉验收时间线 · Screenshots
                        <Badge>{snap.screenshots.length}</Badge>
                      </h3>
                    </div>
                    <div className="shot-strip">
                      {snap.screenshots.map(shot => (
                        <button
                          type="button"
                          className="shot-card"
                          key={`${shot.seq}-${shot.index}`}
                          onClick={() => setLightbox(shot)}
                        >
                          <div className="shot-thumb">
                            {shot.available && shot.url ? (
                              <img src={shot.url} alt={shot.caption || `Screenshot #${shot.seq}`} loading="lazy" />
                            ) : (
                              <Camera size={22} className="muted" aria-hidden />
                            )}
                          </div>
                          <div className="shot-meta">
                            <b>{shot.caption || '视觉截图'}</b>
                            <small>
                              #{shot.seq} · @{shot.sender} · #{shot.channel}
                            </small>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* Live Message Board Sub-tab */
              <div className="board-shell">
                <div className="channel-bar" role="tablist" aria-label="留言板频道">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={channel === '*'}
                    className={'channel-pill' + (channel === '*' ? ' active' : '')}
                    onClick={() => setChannel('*')}
                  >
                    <Hash size={12} aria-hidden />
                    全部频道
                    <span className="channel-count">{snap.headSeq}</span>
                  </button>
                  {snap.channels.map(ch => (
                    <button
                      type="button"
                      role="tab"
                      key={ch.name}
                      aria-selected={channel === ch.name}
                      className={'channel-pill' + (channel === ch.name ? ' active' : '')}
                      title={ch.topic || `#${ch.name}`}
                      onClick={() => {
                        setChannel(ch.name);
                        setComposerChannel(ch.name);
                      }}
                    >
                      <Hash size={12} aria-hidden />
                      {ch.name}
                      <span className="channel-count">{ch.messageCount}</span>
                    </button>
                  ))}
                  {activeChannelObj?.topic && <span className="channel-topic">{activeChannelObj.topic}</span>}
                </div>

                <div className="board-stream" aria-label="留言板消息流">
                  {snap.messages.length ? (
                    snap.messages.map(msg => {
                      const tag = messageSemanticTag(msg);
                      const isUser = msg.sender === 'user' || msg.sender === 'desktop';
                      const isCoord = msg.sender === 'coordinator';
                      return (
                        <article
                          key={msg.seq}
                          className={[
                            'msg-card',
                            isCoord ? 'from-coordinator' : isUser ? 'from-user' : '',
                            tag?.cls ?? '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        >
                          <header className="msg-head">
                            <div className="msg-sender">
                              <span className="msg-seq">#{msg.seq}</span>
                              <span className={'msg-avatar' + (isUser ? ' user' : '')} aria-hidden>
                                {msg.sender.slice(0, 1).toUpperCase()}
                              </span>
                              <span className="msg-name">@{msg.sender}</span>
                              <Badge>#{msg.channel}</Badge>
                              {tag && <Badge tone={tag.tone}>{tag.label}</Badge>}
                            </div>
                            <span className="msg-time">{shortTime(msg.ts)}</span>
                          </header>
                          <div className="msg-body">{renderRichText(msg.text, msg.screenshots.length > 0)}</div>
                          {msg.screenshots.length > 0 && (
                            <div className="msg-shots">
                              {msg.screenshots.map(shot => (
                                <button
                                  type="button"
                                  className="msg-shot-btn"
                                  key={`${shot.seq}-${shot.index}`}
                                  onClick={() => setLightbox(shot)}
                                >
                                  {shot.available && shot.url ? (
                                    <img src={shot.url} alt={shot.caption || '截图'} />
                                  ) : (
                                    <Camera size={16} aria-hidden />
                                  )}
                                  <span>{shot.caption || shot.path}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </article>
                      );
                    })
                  ) : (
                    <Empty icon={MessageSquare}>当前频道暂无留言</Empty>
                  )}
                  <div ref={streamEndRef} />
                </div>

                {/* Live Composer Bar */}
                <form
                  className="composer"
                  onSubmit={e => {
                    e.preventDefault();
                    sendPost();
                  }}
                >
                  <div className="composer-tools">
                    <select
                      aria-label="发帖目标频道"
                      className="composer-channel"
                      value={composerChannel}
                      onChange={e => setComposerChannel(e.target.value)}
                    >
                      {snap.channels.map(ch => (
                        <option key={ch.name} value={ch.name}>
                          #{ch.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="composer-mention-btn"
                      onClick={() => insertMention('@all')}
                    >
                      @all
                    </button>
                    <button
                      type="button"
                      className="composer-mention-btn"
                      onClick={() => insertMention('@coordinator')}
                    >
                      @coordinator
                    </button>
                    {members
                      .filter(m => m.state !== 'killed')
                      .slice(0, 8)
                      .map(m => (
                        <button
                          type="button"
                          key={m.name}
                          className="composer-mention-btn"
                          onClick={() => insertMention(`@${m.name}`)}
                        >
                          @{m.name}
                        </button>
                      ))}
                  </div>
                  <div className="composer-row">
                    <textarea
                      aria-label="向留言板发送消息"
                      placeholder={`向 #${composerChannel} 留言，支持 @成员 唤醒，Ctrl+Enter 发送…`}
                      value={composerText}
                      disabled={!!action.busy}
                      onChange={e => setComposerText(e.target.value)}
                      onKeyDown={e => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                          e.preventDefault();
                          sendPost();
                        }
                      }}
                    />
                    <Btn
                      tone="primary"
                      icon={Send}
                      type="submit"
                      disabled={!!action.busy || !composerText.trim()}
                    >
                      发送
                    </Btn>
                  </div>
                </form>
              </div>
            )}
          </>
        )}
      </section>

      {/* Kill Member Confirmation */}
      {killTarget && (
        <Modal
          title={`终止成员 @${killTarget.name}？`}
          eyebrow={`SWARM / ${effectiveId}`}
          close={() => setKillTarget(null)}
          busy={!!action.busy}
          footer={
            <>
              <Btn onClick={() => setKillTarget(null)} disabled={!!action.busy}>
                取消
              </Btn>
              <Btn tone="danger" icon={Skull} disabled={!!action.busy} onClick={confirmKill}>
                确认终止
              </Btn>
            </>
          }
        >
          <p>
            终止后 <code>@{killTarget.name}</code> 将永久标记为 <code>killed</code> 且无法唤醒，其独立托管的工作区副本也将随流程清理。
          </p>
        </Modal>
      )}

      {/* Delete Swarm Confirmation */}
      {deleteTarget && (
        <Modal
          title="删除此蜂群记录？"
          eyebrow={deleteTarget.swarmId}
          close={() => setDeleteTarget(null)}
          busy={!!action.busy}
          footer={
            <>
              <Btn onClick={() => setDeleteTarget(null)} disabled={!!action.busy}>
                取消
              </Btn>
              <Btn tone="danger" icon={Trash2} disabled={!!action.busy} onClick={confirmDeleteSwarm}>
                确认删除
              </Btn>
            </>
          }
        >
          <p>
            将永久移除蜂群 <b>{deleteTarget.title || deleteTarget.swarmId}</b> 的留言板、花名册与会话目录，操作不可撤销。
          </p>
        </Modal>
      )}

      {/* Screenshot Lightbox */}
      {lightbox && (
        <Modal
          title={lightbox.caption || `截图 #${lightbox.seq}`}
          eyebrow={`#${lightbox.seq} · @${lightbox.sender} · #${lightbox.channel}`}
          close={() => setLightbox(null)}
          className="lightbox-modal"
          footer={<Btn onClick={() => setLightbox(null)}>关闭</Btn>}
        >
          {lightbox.available && lightbox.url ? (
            <img className="lightbox-img" src={lightbox.url} alt={lightbox.caption || '截图预览'} />
          ) : (
            <Empty icon={Camera}>截图文件不可用或已移动</Empty>
          )}
          <div className="path">{lightbox.path}</div>
        </Modal>
      )}
    </div>
  );
}

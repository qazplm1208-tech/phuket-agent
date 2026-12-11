import { useMemo, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChartNoAxesColumn,
  Flame,
  Network,
  RefreshCw,
  Search,
} from 'lucide-react';
import type { SwarmSessionUsage, SwarmUsageSource } from '../../../shared/types';
import { api, useLoad } from '../lib/api';
import { compactNf, nf, protocols, runtimes, time } from '../lib/display';
import { Badge, Btn, Empty, Loading, Notice, PageHead, Section, Tabs } from '../components/ui';

const sourceTabs = [
  ['all', '全部'],
  ['swarm', 'Swarm'],
  ['legacy', '历史归档'],
] as const;

type SourceFilter = typeof sourceTabs[number][0];

function summarize(rows: SwarmSessionUsage[]) {
  const swarms = new Set<string>();
  let input = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  let total = 0;
  let turns = 0;
  for (const s of rows) {
    input += s.inputTokens;
    cached += s.cachedTokens;
    output += s.outputTokens;
    reasoning += s.reasoningTokens;
    total += s.totalTokens;
    turns += s.turns;
    if (s.swarmId) swarms.add(s.swarmId);
  }
  return {
    input,
    cached,
    output,
    reasoning,
    total,
    turns,
    sessions: rows.length,
    swarms: swarms.size,
  };
}

const pct = (n: number, d: number) => (d ? Math.min(100, (100 * n) / d) : 0).toFixed(1) + '%';

function DailyChart({ rows }: { rows: SwarmSessionUsage[] }) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const t = new Date();
    t.setDate(t.getDate() - 6 + i);
    return {
      key: t.toLocaleDateString('sv-SE'),
      label: `${t.getMonth() + 1}/${t.getDate()}`,
      swarm: 0,
      legacy: 0,
    };
  });
  for (const s of rows) {
    const day = s.updatedAt && days.find(d => d.key === new Date(s.updatedAt!).toLocaleDateString('sv-SE'));
    if (day) day[s.source] += s.totalTokens;
  }
  const peak = Math.max(...days.map(d => d.swarm + d.legacy));
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, peak / 2)));
  const step = Math.max(1, Math.ceil(peak / (2 * unit))) * unit;
  const ceiling = 2 * step;
  const baseline = 106;
  const plotHeight = 90;

  return (
    <div className="plot">
      <div className="plot-head">
        <span>近 7 日词元趋势</span>
        <div className="legend">
          <span>
            <i />
            Swarm
          </span>
          <span>
            <i />
            历史归档
          </span>
        </div>
      </div>
      <div className="plot-body">
        <div className="y-axis" aria-hidden="true">
          {[ceiling, step, 0].map(t => (
            <span key={t}>{compactNf.format(t)}</span>
          ))}
        </div>
        <div className="plot-area">
          <svg
            width="100%"
            height="136"
            role="img"
            aria-label={
              peak
                ? `最近七日词元消耗趋势，纵轴 0 至 ${nf.format(ceiling)}`
                : '最近七日：暂无用量记录'
            }
          >
            <g className="grid-lines">
              {[ceiling, step, 0].map(t => {
                const y = baseline - (plotHeight * t) / ceiling;
                return <line key={t} x1="0" x2="100%" y1={y} y2={y} />;
              })}
            </g>
            {days.map((d, i) => {
              const a = (d.swarm * plotHeight) / ceiling;
              const b = (d.legacy * plotHeight) / ceiling;
              const x = `${(i + 0.3) * (100 / 7)}%`;
              return (
                <g key={d.key}>
                  <title>
                    {d.key} · Swarm {nf.format(d.swarm)} · 历史归档 {nf.format(d.legacy)}
                  </title>
                  <rect className="bar-swarm" x={x} y={baseline - a} width="5.4%" height={a} rx="2" />
                  <rect className="bar-legacy" x={x} y={baseline - a - b} width="5.4%" height={b} rx="2" />
                  <text x={`${(i + 0.5) * (100 / 7)}%`} y="128" textAnchor="middle">
                    {d.label}
                  </text>
                </g>
              );
            })}
          </svg>
          {!peak && (
            <span className="plot-empty" aria-hidden="true">
              暂无近 7 日用量记录
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export function UsageView() {
  const load = useLoad('swarm-usage', s => api('GET /api/swarm/usage', undefined, s), 30000);
  const [source, setSource] = useState<SourceFilter>('all');
  const [query, setQuery] = useState('');

  const filteredBySource = useMemo(
    () => (load.data?.sessions ?? []).filter(s => source === 'all' || s.source === (source as SwarmUsageSource)),
    [load.data, source],
  );

  const totals = useMemo(() => summarize(filteredBySource), [filteredBySource]);

  const modelBreakdown = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        model: string;
        protocol: SwarmSessionUsage['protocol'];
        input: number;
        cached: number;
        output: number;
        total: number;
        sessions: number;
      }
    >();
    for (const s of filteredBySource) {
      const key = `${s.model}|${s.protocol ?? ''}`;
      const cur = map.get(key) ?? {
        key,
        model: s.model || 'unknown',
        protocol: s.protocol,
        input: 0,
        cached: 0,
        output: 0,
        total: 0,
        sessions: 0,
      };
      cur.input += s.inputTokens;
      cur.cached += s.cachedTokens;
      cur.output += s.outputTokens;
      cur.total += s.totalTokens;
      cur.sessions += 1;
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.total - a.total);
  }, [filteredBySource]);

  const maxModelTotal = Math.max(1, modelBreakdown[0]?.total ?? 1);

  const visibleSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return filteredBySource;
    return filteredBySource.filter(s =>
      [s.swarmTitle, s.swarmId, s.memberName, s.model, s.profile, s.sessionId, s.cwd]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(q)),
    );
  }, [filteredBySource, query]);

  return (
    <div className="page">
      <PageHead
        title="用量统计"
        detail="Swarm Token Ledger & Legacy Archive"
        icon={ChartNoAxesColumn}
        action={
          <div className="row wrap">
            <Tabs segments label="用量来源" items={sourceTabs} value={source} change={setSource} />
            <Btn icon={RefreshCw} aria-label="刷新用量" disabled={load.loading} onClick={load.reload}>
              刷新
            </Btn>
          </div>
        }
      />

      {load.error && <Notice error retry={load.reload}>{load.error}</Notice>}

      {!load.data ? (
        !load.error && <Loading />
      ) : (
        <>
          {/* KPI Strip */}
          <div className="kpis">
            <div className="kpi-card">
              <div className="kpi-head">
                <span>总输入词元</span>
                <ArrowDownToLine size={14} aria-hidden />
              </div>
              <strong data-testid="kpi-input">{nf.format(totals.input)}</strong>
              <small>含缓存命中 {nf.format(totals.cached)}</small>
            </div>
            <div className="kpi-card">
              <div className="kpi-head">
                <span>缓存命中率</span>
                <Flame size={14} className="accent" aria-hidden />
              </div>
              <strong data-testid="kpi-cache">{pct(totals.cached, totals.input)}</strong>
              <small>累计总词元 {nf.format(totals.total)}</small>
            </div>
            <div className="kpi-card">
              <div className="kpi-head">
                <span>总输出词元</span>
                <ArrowUpFromLine size={14} aria-hidden />
              </div>
              <strong data-testid="kpi-output">{nf.format(totals.output)}</strong>
              <small>含推理词元 {nf.format(totals.reasoning)}</small>
            </div>
            <div className="kpi-card">
              <div className="kpi-head">
                <span>活跃蜂群 / 会话数</span>
                <Network size={14} aria-hidden />
              </div>
              <strong data-testid="kpi-sessions">
                {nf.format(totals.swarms)} / {nf.format(totals.sessions)}
              </strong>
              <small>累计交互 {nf.format(totals.turns)} 轮</small>
            </div>
          </div>

          {/* Daily Trend */}
          <Section
            title="每日用量趋势"
            sub="按会话最后活跃日期统计累计词元消耗。"
            action={<Badge>更新于 {time(load.data.updatedAt)}</Badge>}
          >
            <DailyChart rows={filteredBySource} />
          </Section>

          {/* Per-Model Breakdown Bars */}
          <Section title="模型用量分布" sub="按模型与协议统计总词元占比与提示词缓存命中率。">
            {modelBreakdown.length ? (
              <div className="model-bars">
                {modelBreakdown.map(m => {
                  const widthPct = Math.max(2, Math.round((m.total / maxModelTotal) * 100));
                  const cachePct = m.total > 0 ? Math.min(widthPct, Math.round((m.cached / maxModelTotal) * 100)) : 0;
                  return (
                    <div className="model-bar-row" key={m.key}>
                      <div className="model-bar-top">
                        <div className="row wrap">
                          <code className="bound-slug">{m.model}</code>
                          {m.protocol && <Badge>{protocols[m.protocol] || m.protocol}</Badge>}
                          <small>{m.sessions} 个会话</small>
                        </div>
                        <div className="row wrap tabular">
                          <small>
                            输入 {compactNf.format(m.input)} · 输出 {compactNf.format(m.output)} · 缓存 {pct(m.cached, m.input)}
                          </small>
                          <b>{nf.format(m.total)}</b>
                        </div>
                      </div>
                      <svg className="model-bar-track" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
                        <rect className="model-bar-bg" x="0" y="0" width="100" height="8" />
                        <rect className="model-bar-fill" x="0" y="0" width={widthPct} height="8" />
                        {cachePct > 0 && <rect className="model-bar-cache" x="0" y="0" width={cachePct} height="8" />}
                      </svg>
                    </div>
                  );
                })}
              </div>
            ) : (
              <Empty>暂无模型用量记录</Empty>
            )}
          </Section>

          {/* Searchable Session Table */}
          <Section
            title="会话明细账本"
            sub={`显示 ${visibleSessions.length} / ${filteredBySource.length} 条记录`}
            action={
              <div className="rail-search">
                <Search size={14} aria-hidden />
                <input
                  aria-label="搜索会话明细"
                  placeholder="搜索蜂群、成员、模型…"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                />
              </div>
            }
          >
            {visibleSessions.length ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>来源 / 蜂群</th>
                      <th>成员 / 会话</th>
                      <th>模型</th>
                      <th className="num">轮次</th>
                      <th className="num">输入</th>
                      <th className="num">输出</th>
                      <th className="num">缓存命中</th>
                      <th className="num">最近活跃</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleSessions.map(s => (
                      <tr key={`${s.source}:${s.swarmId ?? ''}:${s.sessionId}`}>
                        <td>
                          <div className="row wrap">
                            <Badge tone={s.source === 'swarm' ? 'good' : ''}>
                              {s.source === 'swarm' ? 'Swarm' : '归档'}
                            </Badge>
                            <span>{s.swarmTitle || s.swarmId || '历史会话'}</span>
                          </div>
                        </td>
                        <td>
                          <code>{s.memberName ? `@${s.memberName}` : s.sessionId}</code>
                          {s.runtime && (
                            <>
                              {' '}
                              <Badge>{runtimes[s.runtime] || s.runtime}</Badge>
                            </>
                          )}
                        </td>
                        <td>
                          <code>{s.model}</code>
                        </td>
                        <td className="num">{nf.format(s.turns)}</td>
                        <td className="num">{nf.format(s.inputTokens)}</td>
                        <td className="num">{nf.format(s.outputTokens)}</td>
                        <td className="num">{pct(s.cachedTokens, s.inputTokens)}</td>
                        <td className="num">{time(s.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>没有匹配的会话记录</Empty>
            )}
          </Section>
        </>
      )}
    </div>
  );
}

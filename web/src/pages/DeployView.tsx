import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileDiff,
  FileText,
  PackageMinus,
  PackagePlus,
  Plug,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { SWARM_VERSION } from '../../../shared/constants';
import type {
  SwarmClientId,
  SwarmClientState,
  SwarmDiffPreview,
  SwarmStatus,
} from '../../../shared/types';
import { api, useAction } from '../lib/api';
import { clients, safe } from '../lib/display';
import { DiffModal } from '../components/DiffModal';
import { Badge, Btn, IconBtn, Modal, Notice, PageHead, Section, Toggle } from '../components/ui';

export function DeployView({
  active,
  status,
  accept,
  notify,
}: {
  active: boolean;
  status: SwarmStatus;
  accept: (s: SwarmStatus) => void;
  notify: (s: string) => void;
}) {
  const [targets, setTargets] = useState<SwarmClientId[]>(() =>
    status.clients.filter(c => status.config.targets[c.id] || c.installed).map(c => c.id),
  );
  const [writeRules, setWriteRules] = useState(status.config.writeRules);
  useEffect(() => {
    setWriteRules(status.config.writeRules);
  }, [status.config.writeRules]);
  const [diff, setDiff] = useState<{ preview: SwarmDiffPreview; apply: boolean } | null>(null);
  const [snippetClient, setSnippetClient] = useState<SwarmClientState | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removeRules, setRemoveRules] = useState(true);
  const [confirmLegacy, setConfirmLegacy] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const action = useAction();
  const busy = !!action.busy;

  const legacyClients = status.clients.filter(c => c.legacyHarnessInstalled || c.legacySubagentInstalled);
  const installedCount = status.clients.filter(c => c.installed).length;
  const detectedCount = status.clients.filter(c => c.detected).length;

  function toggleTarget(id: SwarmClientId, checked: boolean) {
    setTargets(prev => (checked ? [...new Set([...prev, id])] : prev.filter(item => item !== id)));
  }

  function selectDetected() {
    setTargets(status.clients.filter(c => c.detected || c.installed).map(c => c.id));
  }

  function selectAll() {
    setTargets(status.clients.map(c => c.id));
  }

  function clearSelection() {
    setTargets([]);
  }

  function openDiff(willApply: boolean) {
    void action.run('生成部署差异', async () => {
      const preview = await api('POST /api/swarm/preview-diff', { targets, writeRules });
      setDiff({ preview, apply: willApply });
    });
  }

  function confirmApply() {
    void action.run('部署到客户端', async () => {
      const res = await api('POST /api/swarm/apply', { targets, writeRules });
      accept(res.status);
      setTargets(res.status.clients.filter(c => c.installed || res.status.config.targets[c.id]).map(c => c.id));
      setDiff(null);
      notify(`Swarm 部署完成 · ${res.system.changedPaths.length} 个文件已更新`);
    });
  }

  function executeRemove() {
    setConfirmRemove(false);
    void action.run('卸载客户端', async () => {
      const res = await api('POST /api/swarm/remove', { targets, removeRules });
      accept(res.status);
      setTargets([]);
      notify(`已从所选客户端卸载 phuket-swarm`);
    });
  }

  function executeCleanupLegacy() {
    setConfirmLegacy(false);
    void action.run('清理旧版插件', async () => {
      const res = await api('POST /api/swarm/cleanup-legacy', { removeRules: true });
      accept(res.status);
      notify(
        res.removedClients.length
          ? `已清理 ${res.removedClients.length} 个客户端的旧版插件（${res.removedPlugins.join(' / ')}）`
          : '旧版插件已全部清理完成',
      );
    });
  }

  function copySnippet(key: string, text: string) {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey(k => (k === key ? '' : k)), 1800);
        notify('已复制到剪贴板');
      })
      .catch(() => notify('复制失败，请手动选中复制'));
  }

  if (!active) return null;

  return (
    <div className="page">
      <PageHead
        title="客户端部署"
        detail={`9-Client MCP Deployer & Legacy Migration  /  phuket-swarm v${SWARM_VERSION}`}
        icon={Plug}
        badge={
          <Badge tone={installedCount > 0 ? 'good' : ''} dot>
            {installedCount} / {status.clients.length} 已部署
          </Badge>
        }
        action={
          <div className="row wrap">
            <Btn icon={FileDiff} disabled={busy || !targets.length} onClick={() => openDiff(false)}>
              预览差异
            </Btn>
            <Btn icon={PackagePlus} tone="primary" disabled={busy || !targets.length} onClick={() => openDiff(true)}>
              部署到客户端 ({targets.length})
            </Btn>
          </div>
        }
      />

      {action.error && !diff && <Notice error>{action.error}</Notice>}

      {/* Legacy Migration Banner */}
      {status.hasLegacyInstalled || legacyClients.length > 0 ? (
        <section className="legacy-banner" aria-label="旧版插件迁移提醒" data-testid="legacy-banner">
          <div className="legacy-banner-info">
            <span className="legacy-banner-icon">
              <AlertTriangle size={19} aria-hidden />
            </span>
            <div>
              <h2>检测到旧版 v1 插件（phuket-harness / gpt-astra-subagent）</h2>
              <p>
                以下客户端仍存在旧版 MCP 条目或规则块：
                <b> {legacyClients.map(c => clients[c.id]).join('、') || '本机客户端'}</b>。
                v2.0 已将其全面整合为统一的 <code>phuket-swarm</code>，建议一键清理以避免重复工具冲突（清理前会自动创建配置备份）。
              </p>
            </div>
          </div>
          <Btn
            tone="amber"
            icon={Trash2}
            disabled={busy}
            onClick={() => setConfirmLegacy(true)}
          >
            清理旧版插件
          </Btn>
        </section>
      ) : (
        <div className="notice" data-testid="legacy-clean">
          <CheckCircle2 size={16} aria-hidden />
          <span>未检测到旧版 phuket-harness 或 gpt-astra-subagent 残留配置，客户端环境整洁。</span>
        </div>
      )}

      {/* 9-Client Deployment Grid */}
      <Section
        title="9 客户端部署矩阵"
        sub={`已识别 ${detectedCount} 个本机客户端（含 DeepSeek Harness ~/.dsh/cordis.patch.yml 完整保留写入）。部署前均支持脱敏 Diff 核对。`}
        action={
          <div className="row wrap">
            <Btn size="sm" onClick={selectDetected} disabled={busy}>
              勾选已检测 ({detectedCount})
            </Btn>
            <Btn size="sm" onClick={selectAll} disabled={busy}>
              全选
            </Btn>
            <Btn size="sm" tone="ghost" onClick={clearSelection} disabled={busy || !targets.length}>
              清空
            </Btn>
          </div>
        }
      >
        <div className="client-grid">
          {status.clients.map(c => {
            const checked = targets.includes(c.id);
            const hasLegacy = c.legacyHarnessInstalled || c.legacySubagentInstalled;
            return (
              <article
                className={'client-card' + (checked ? ' selected' : '')}
                key={c.id}
                data-client-id={c.id}
              >
                <div className="client-card-top">
                  <label className="client-card-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={e => toggleTarget(c.id, e.target.checked)}
                    />
                    <span>
                      <b>{clients[c.id]}</b>
                      <small className="path client-path" title={c.mcpPath}>{c.mcpPath}</small>
                    </span>
                  </label>
                  <IconBtn
                    icon={FileText}
                    label={`${clients[c.id]} 配置与规则片段`}
                    onClick={() => setSnippetClient(c)}
                  />
                </div>

                <div className="client-card-pills">
                  <Badge tone={c.installed ? 'good' : c.detected ? 'blue' : ''} dot>
                    {c.installed ? '已部署 Swarm' : c.detected ? '已检测' : '未检测'}
                  </Badge>
                  {c.supportsRules && (
                    <Badge tone={c.rulesInstalled ? 'good' : ''}>
                      {c.rulesInstalled ? '规则已写入' : '支持规则'}
                    </Badge>
                  )}
                  {c.id === 'deepseek-harness' && <Badge tone="runtime">DSH YAML</Badge>}
                  {hasLegacy && (
                    <Badge tone="amber">
                      含旧版 {[c.legacyHarnessInstalled && 'harness', c.legacySubagentInstalled && 'subagent'].filter(Boolean).join('+')}
                    </Badge>
                  )}
                </div>

                <footer className="client-card-foot">
                  <small className="muted">
                    {c.installedVersion ? `v${c.installedVersion}` : c.notes[0] || 'MCP stdio · phuket-swarm'}
                  </small>
                  <Btn size="sm" tone="ghost" icon={FileText} onClick={() => setSnippetClient(c)}>
                    查看片段
                  </Btn>
                </footer>
              </article>
            );
          })}
        </div>

        <div className="inset">
          <Toggle
            label="同步写入 Swarm 协作规则与 Skill"
            checked={writeRules}
            disabled={busy}
            change={setWriteRules}
            hint="向支持规则文件的客户端（Antigravity、Claude Code、Codex、Gemini CLI、DeepSeek Harness 等）写入简洁的 Swarm 协同规范。"
          />
        </div>

        <div className="actions">
          <Btn
            icon={PackageMinus}
            tone="ghost"
            disabled={
              busy ||
              !status.clients.some(c => targets.includes(c.id) && (c.installed || c.rulesInstalled))
            }
            onClick={() => {
              setRemoveRules(true);
              setConfirmRemove(true);
            }}
          >
            卸载所选
          </Btn>
          <span className="spacer" />
          <Btn icon={FileDiff} disabled={busy || !targets.length} onClick={() => openDiff(false)}>
            预览差异
          </Btn>
          <Btn
            icon={PackagePlus}
            tone="primary"
            disabled={busy || !targets.length}
            onClick={() => openDiff(true)}
          >
            部署到客户端
          </Btn>
        </div>
      </Section>

      {/* Rules Preview */}
      {status.rulesPreview && (
        <Section
          title="托管 Swarm 规则预览"
          sub="将作为标记块安全写入支持的客户端规则文件中，不会破坏您现有的其他规则。"
          action={
            <Btn
              size="sm"
              icon={copiedKey === 'rules-preview' ? Check : Copy}
              onClick={() => copySnippet('rules-preview', status.rulesPreview)}
            >
              {copiedKey === 'rules-preview' ? '已复制' : '复制规则'}
            </Btn>
          }
        >
          <pre>{safe(status.rulesPreview)}</pre>
        </Section>
      )}

      {/* Diff Modal */}
      {diff && (
        <DiffModal
          {...diff.preview}
          apply={diff.apply ? confirmApply : undefined}
          close={() => setDiff(null)}
          busy={busy}
          error={action.error}
        />
      )}

      {/* Client Snippet Modal */}
      {snippetClient && (
        <Modal
          title={`${clients[snippetClient.id]} · 配置与规则片段`}
          eyebrow={snippetClient.id}
          close={() => setSnippetClient(null)}
          footer={<Btn onClick={() => setSnippetClient(null)}>关闭</Btn>}
        >
          <div className="stack">
            <div className="spread">
              <h3>MCP 配置片段</h3>
              <Btn
                size="sm"
                icon={copiedKey === 'mcp' ? Check : Copy}
                onClick={() => copySnippet('mcp', safe(snippetClient.snippet))}
              >
                {copiedKey === 'mcp' ? '已复制' : '复制配置'}
              </Btn>
            </div>
            <code className="path">{snippetClient.mcpPath}</code>
            <pre>{safe(snippetClient.snippet)}</pre>

            {snippetClient.rulesPath && (
              <>
                <div className="spread">
                  <h3>规则 / Skill 片段</h3>
                  {snippetClient.rulesSnippet && (
                    <Btn
                      size="sm"
                      icon={copiedKey === 'rules' ? Check : Copy}
                      onClick={() => copySnippet('rules', safe(snippetClient.rulesSnippet))}
                    >
                      {copiedKey === 'rules' ? '已复制' : '复制规则'}
                    </Btn>
                  )}
                </div>
                <code className="path">{snippetClient.rulesPath}</code>
                <pre>{safe(snippetClient.rulesSnippet) || '此客户端暂无额外规则片段。'}</pre>
              </>
            )}

            {snippetClient.notes.map((n, i) => (
              <small key={i}>{safe(n)}</small>
            ))}
          </div>
        </Modal>
      )}

      {/* Confirm Uninstall Modal */}
      {confirmRemove && (
        <Modal
          title="卸载所选目标的 Swarm 配置？"
          close={() => setConfirmRemove(false)}
          footer={
            <>
              <Btn onClick={() => setConfirmRemove(false)}>取消</Btn>
              <Btn tone="danger" onClick={executeRemove}>
                确认卸载
              </Btn>
            </>
          }
        >
          <p>{targets.map(t => clients[t]).join('、')}</p>
          <label className="check">
            <input
              type="checkbox"
              checked={removeRules}
              onChange={e => setRemoveRules(e.target.checked)}
            />
            同时移除托管的 Swarm 规则块
          </label>
        </Modal>
      )}

      {/* Confirm Legacy Cleanup Modal */}
      {confirmLegacy && (
        <Modal
          title="一键清理旧版插件？"
          eyebrow="v1 -> v2 MIGRATION"
          close={() => setConfirmLegacy(false)}
          footer={
            <>
              <Btn onClick={() => setConfirmLegacy(false)}>取消</Btn>
              <Btn tone="primary" icon={Sparkles} onClick={executeCleanupLegacy}>
                确认清理
              </Btn>
            </>
          }
        >
          <p>
            将从所有已检测客户端中安全移除旧版 <code>phuket-harness</code> 与{' '}
            <code>gpt-astra-subagent</code> 的 MCP 条目、插件目录与托管规则块，不会影响新的{' '}
            <code>phuket-swarm</code> 配置与已保存的 API 密钥。
          </p>
        </Modal>
      )}
    </div>
  );
}

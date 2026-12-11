import { useEffect, useState } from 'react';
import { BookOpen, Download, Laptop, Moon, RefreshCw, RotateCw, Save, Settings2, Sun } from 'lucide-react';
import type { AppSettings, LocalSwitchStatus, SwarmStatus } from '../../../shared/types';
import { api, useAction } from '../lib/api';
import { time } from '../lib/display';
import { Badge, Btn, Field, Notice, PageHead, Section, Toggle } from '../components/ui';

interface Props {
  settings: AppSettings;
  save: (v: Partial<AppSettings>) => Promise<void>;
  local?: LocalSwitchStatus;
  swarm?: SwarmStatus;
  acceptSwarm: (s: SwarmStatus) => void;
  refreshGroups: () => void;
  refreshSwarm: () => void;
  loadingGroups: boolean;
  loadingSwarm: boolean;
  tutorial: () => void;
  update?: DesktopUpdate;
  version: string;
  notify: (s: string) => void;
}

export function SettingsView({
  settings,
  save,
  local,
  swarm,
  acceptSwarm,
  refreshGroups,
  refreshSwarm,
  loadingGroups,
  loadingSwarm,
  tutorial,
  update,
  version,
  notify,
}: Props) {
  const desktop = window.phuketDesktop;
  const action = useAction();
  const busy = !!action.busy;
  const python = swarm?.python;
  const [pythonOverride, setPythonOverride] = useState(swarm?.config.pythonPath ?? '');
  useEffect(() => {
    setPythonOverride(swarm?.config.pythonPath ?? '');
  }, [swarm?.config.pythonPath]);
  const pythonDirty = pythonOverride.trim() !== (swarm?.config.pythonPath ?? '').trim();

  const state = update?.status ?? 'idle';
  const updateLabels = {
    idle: '尚未检查',
    checking: '检查中',
    'not-available': '已是最新版',
    available: '有新版本',
    downloading: '下载中',
    downloaded: '待安装',
    error: '检查失败',
  };
  const latest = update?.latestVersion ? ` v${update.latestVersion}` : '';
  const percent = update?.progress?.percent ?? 0;
  const updateStatus =
    state === 'downloaded'
      ? `新版本${latest} 已在后台准备就绪${settings.autoSilentUpdate ? '（退出应用时自动静默安装）' : ''}`
      : state === 'downloading'
        ? `${(update?.silent ?? settings.autoSilentUpdate) ? '正在后台静默下载' : '正在下载'}${latest}（${percent}%）`
        : `${updateLabels[state]}${latest}`;
  const linkOnly = update?.mode !== 'nsis';

  function savePythonPath() {
    void action.run('保存 Python 路径', async () => {
      const next = await api('PUT /api/swarm', { pythonPath: pythonOverride.trim() });
      acceptSwarm(next);
      setPythonOverride(next.config.pythonPath ?? '');
      notify('Python 路径已更新并重新检测');
    });
  }

  return (
    <div className="page">
      <PageHead
        title="设置与更新"
        icon={Settings2}
        detail="Theme, Python 3.10+ Environment & Silent Auto-Update"
      />
      {action.error && <Notice error>{action.error}</Notice>}

      <Section title="外观与引导">
        <div className="pref-row">
          <b>界面主题</b>
          <div className="segments" role="group" aria-label="主题">
            {(
              [
                ['system', '跟随系统', Laptop],
                ['light', '亮色', Sun],
                ['dark', '暗色', Moon],
              ] as const
            ).map(([v, label, Icon]) => (
              <button
                type="button"
                key={v}
                aria-pressed={settings.theme === v}
                disabled={busy}
                onClick={() => void action.run('保存主题', () => save({ theme: v }))}
              >
                <Icon size={14} aria-hidden />
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="pref-row">
          <div>
            <b>Phuket Swarm v2.0 交互教程</b>
            <small className="muted">随时回顾蜂群工作台、WebSocket 引擎与 9 客户端部署流程。</small>
          </div>
          <Btn icon={BookOpen} onClick={tutorial}>
            打开使用教程
          </Btn>
        </div>
      </Section>

      <Section
        title="Python 3.10+ 运行环境"
        sub="phuket-swarm MCP 引擎完全基于 Python 3.10+ 标准库运行（-I -S -B），零第三方依赖。"
        action={
          <Btn icon={RefreshCw} disabled={loadingSwarm} aria-label="重新检测 Python" onClick={refreshSwarm}>
            重新检测
          </Btn>
        }
      >
        <div className="row wrap">
          <Badge dot tone={python?.meetsMinimum ? 'good' : 'amber'}>
            {python?.meetsMinimum ? `Python ${python.version} 就绪` : '待配置 Python 3.10+'}
          </Badge>
          {python?.executable && <code className="path">{python.executable}</code>}
        </div>
        <dl className="facts">
          <div>
            <dt>解释器路径</dt>
            <dd>
              <code>{python?.executable || '未找到解释器'}</code>
            </dd>
          </div>
          <div>
            <dt>最低版本要求</dt>
            <dd>Python 3.10（推荐 3.11 / 3.13）</dd>
          </div>
          <div>
            <dt>Swarm 脚本</dt>
            <dd>
              <code>{swarm?.runtimeScriptPath || '—'}</code>
            </dd>
          </div>
        </dl>
        <div className="fields">
          <Field label="自定义 Python 路径（选填，留空自动探测）">
            <input
              className="mono"
              value={pythonOverride}
              placeholder="例如 C:\Python313\python.exe"
              onChange={e => setPythonOverride(e.target.value)}
            />
          </Field>
          <div className="actions">
            <Btn icon={Save} disabled={busy || !pythonDirty} onClick={savePythonPath}>
              应用并重新检测
            </Btn>
          </div>
        </div>
        {python?.error && <Notice amber>{python.error}</Notice>}
      </Section>

      <Section
        title="本机 Phuket Switch 只读探测"
        action={
          <Btn icon={RefreshCw} disabled={loadingGroups} aria-label="重新检测本机分组" onClick={refreshGroups}>
            重新检测
          </Btn>
        }
      >
        <div className="row wrap">
          <Badge dot tone={local?.error ? 'amber' : local?.installed ? 'good' : ''}>
            {!local
              ? '检测中'
              : local.error
                ? '读取异常'
                : local.installed
                  ? '已识别 Phuket Switch'
                  : '独立端点模式'}
          </Badge>
          <span className="muted">{local?.groups.length ?? 0} 个可用分组</span>
        </div>
        <dl className="facts">
          <div>
            <dt>数据库路径</dt>
            <dd>
              <code>{local?.dbPath || '未检测到可读数据库'}</code>
            </dd>
          </div>
          <div>
            <dt>访问策略</dt>
            <dd>仅以只读方式探测分组元数据与引用，绝不修改原数据库或密钥。</dd>
          </div>
        </dl>
        {local?.error && <Notice error>{local.error}</Notice>}
      </Section>

      <Section title="静默自动更新" id="updates" action={<Badge>v{version}</Badge>}>
        <Toggle
          name="autoCheckUpdates"
          label="启动时自动检查更新"
          checked={settings.autoCheckUpdates}
          disabled={busy}
          change={v => void action.run('保存设置', () => save({ autoCheckUpdates: v }))}
        />
        <Toggle
          name="autoSilentUpdate"
          label="后台静默更新"
          checked={settings.autoSilentUpdate ?? true}
          disabled={busy}
          change={v => void action.run('保存设置', () => save({ autoSilentUpdate: v }))}
          hint={
            linkOnly
              ? 'macOS 与便携版会自动静默检测新版本并提示下载；Windows 安装版支持全自动静默下载与退出安装。'
              : '检测到新版本后在后台自动静默下载并校验，退出应用时静默安装，绝不打断当前蜂群任务。'
          }
        />
        <div className="pref-row wrap">
          <div>
            {desktop ? <b>{updateStatus}</b> : <span className="pref-hint">请在桌面应用中检查更新</span>}
            {update?.checkedAt && <small>上次检查 {time(update.checkedAt)}</small>}
          </div>
          <div className="row wrap">
            <Btn
              icon={RefreshCw}
              disabled={!desktop || busy || ['checking', 'downloading', 'downloaded'].includes(state)}
              onClick={() =>
                void action.run('检查更新', async () => {
                  await desktop!.updater.check();
                })
              }
            >
              检查更新
            </Btn>
            {desktop &&
              state === 'available' &&
              (update?.mode === 'nsis' || update?.downloadUrl || update?.releaseUrl) && (
                <Btn
                  icon={Download}
                  disabled={busy}
                  onClick={() =>
                    void action.run('下载更新', async () => {
                      if (update.mode === 'nsis') await desktop.updater.download();
                      else await desktop.openExternal((update.downloadUrl || update.releaseUrl)!);
                    })
                  }
                >
                  下载更新
                </Btn>
              )}
            {desktop && state === 'downloaded' && (
              <Btn
                tone="primary"
                icon={RotateCw}
                disabled={busy}
                onClick={() =>
                  void action.run('安装更新', async () => {
                    await desktop.updater.install();
                  })
                }
              >
                立即静默重启安装
              </Btn>
            )}
          </div>
        </div>
        {state === 'downloading' && <progress aria-label="更新下载进度" max={100} value={percent} />}
        {update?.error && <Notice error>{update.error}</Notice>}
        {update?.releaseNotes && (
          <details className="disclosure">
            <summary>版本说明</summary>
            <div className="disclosure-body">
              <pre>{update.releaseNotes}</pre>
            </div>
          </details>
        )}
      </Section>

      <Section title="本地数据目录">
        <dl className="facts">
          <div>
            <dt>Swarm 状态目录</dt>
            <dd>
              <code>{swarm?.stateDir ?? '—'}</code>
            </dd>
          </div>
          <div>
            <dt>配置数据库</dt>
            <dd>
              <code>phuket-agent.db</code>
            </dd>
          </div>
        </dl>
      </Section>
    </div>
  );
}

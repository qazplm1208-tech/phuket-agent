import { useEffect, useState } from 'react';
import { Copy, Minus, Moon, Search, Square, Sun, X } from 'lucide-react';
import type { LocalSwitchStatus, SwarmPythonInfo } from '../../../shared/types';
import { navigate } from '../lib/display';
import { IconBtn } from './ui';

export function Titlebar({
  status,
  python,
  activeSwarms,
  workingMembers,
  dark,
  theme,
  palette,
  groups,
}: {
  status?: LocalSwitchStatus;
  python?: SwarmPythonInfo;
  activeSwarms: number;
  workingMembers: number;
  dark: boolean;
  theme: () => void;
  palette: () => void;
  groups: () => void;
}) {
  const desktop = window.phuketDesktop;
  const win = desktop?.platform === 'win32';
  const mac = desktop?.platform === 'darwin';
  const [max, setMax] = useState(false);

  useEffect(() => {
    if (!win || !desktop) return;
    let alive = true;
    void desktop.isMaximized().then(v => alive && setMax(v)).catch(() => {});
    const off = desktop.onMaximizeChange(setMax);
    return () => {
      alive = false;
      off();
    };
  }, [desktop, win]);

  return (
    <header className="titlebar" aria-label="全局状态">
      <div className="status-strip">
        {workingMembers > 0 && (
          <button
            type="button"
            className="status-pill live-pill"
            onClick={() => navigate('/')}
            title="前往蜂群工作台查看活跃任务"
          >
            <i className="dot pulse" />
            <span>
              {activeSwarms} 个活跃蜂群 · {workingMembers} 运行中
            </span>
          </button>
        )}
        <button
          type="button"
          className="status-pill"
          onClick={groups}
          title={status?.error ? '读取异常 · 点击重试' : '重新识别本机 Phuket Switch 分组'}
        >
          <i className={'dot ' + (status?.error ? 'warn' : status?.installed ? 'live' : '')} />
          <span data-testid="switch-status">
            {!status
              ? '检测本机分组…'
              : status.installed
                ? `已识别 Phuket Switch · ${status.groups.length} 个分组`
                : '独立端点模式'}
          </span>
        </button>
        <button
          type="button"
          className="status-pill"
          onClick={() => navigate('/settings')}
          title="查看 Python 运行环境"
        >
          <i className={'dot ' + (python?.meetsMinimum ? 'live' : 'warn')} />
          <span>{!python ? '检测 Python…' : python.meetsMinimum ? `Python ${python.version} 就绪` : '待配置 Python'}</span>
        </button>
      </div>

      <div className="window-tools">
        <button
          type="button"
          className="jump-trigger"
          onClick={palette}
          title="快速跳转"
          aria-label="快速跳转"
        >
          <Search size={14} aria-hidden />
          <kbd>{mac ? '⌘ K' : 'Ctrl+K'}</kbd>
        </button>
        <IconBtn icon={dark ? Sun : Moon} label={dark ? '切换至亮色' : '切换至暗色'} onClick={theme} />
        {win && desktop && (
          <div className="win-controls">
            <IconBtn label="最小化" icon={Minus} onClick={() => void desktop.minimize()} />
            <IconBtn
              label={max ? '还原窗口' : '最大化'}
              icon={max ? Copy : Square}
              onClick={() => void desktop.toggleMaximize()}
            />
            <IconBtn className="win-close" label="关闭窗口" icon={X} onClick={() => void desktop.close()} />
          </div>
        )}
      </div>
    </header>
  );
}

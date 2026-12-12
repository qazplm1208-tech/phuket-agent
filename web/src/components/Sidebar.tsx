import { BookOpen, HardDrive } from 'lucide-react';
import { navigate, pages, type Page } from '../lib/display';
import { Badge } from './ui';

export function Sidebar({
  page,
  version,
  update,
  tutorial,
  workingCount,
  hasLegacy,
}: {
  page: Page;
  version: string;
  update?: DesktopUpdate;
  tutorial: () => void;
  workingCount: number;
  hasLegacy: boolean;
}) {
  const updates = ['available', 'downloading', 'downloaded'].includes(update?.status ?? '');
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 36 36" width="30" height="30" focusable="false">
            <path
              className="brand-glyph-primary"
              d="m6.5 24 8.6-15 4.8 8.3-3.2 5.6-1.7-3-2.4 4.1Zm12.5 3 6.7-11.6 4.4 7.6-2.3 4Z"
            />
            <path
              className="brand-glyph-secondary"
              d="m21.4 14.7 2.8-4.8 2.4 4.1-2.8 4.8Z"
            />
          </svg>
        </span>
        <div className="brand-text">
          <b>Phuket Agent</b>
          <span className="brand-sub">Swarm Workbench</span>
        </div>
      </div>

      <div className="nav-label">工作台</div>
      <nav aria-label="主导航">
        {pages.map(({ path, name, icon: Icon }) => (
          <a
            href={path}
            key={path}
            title={name}
            aria-label={name}
            aria-current={page === path ? 'page' : undefined}
            onClick={e => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                navigate(path);
              }
            }}
          >
            <Icon size={17} aria-hidden />
            <span className="nav-name">{name}</span>
            {path === '/' && workingCount > 0 && (
              <span className="nav-meta">
                <Badge tone="good" dot pulse>
                  {workingCount}
                </Badge>
              </span>
            )}
            {path === '/deploy' && hasLegacy && (
              <span className="nav-meta" title="检测到旧版插件可一键清理">
                <Badge tone="amber">清理</Badge>
              </span>
            )}
          </a>
        ))}
      </nav>

      <footer>
        <button type="button" className="tutorial-link" onClick={tutorial}>
          <BookOpen size={16} aria-hidden />
          <span>使用教程</span>
        </button>
        <div className="sidebar-version">
          <span>
            <HardDrive size={13} aria-hidden />
            本机服务
          </span>
          <button
            type="button"
            onClick={() => navigate('/settings')}
            title={updates ? '查看可用更新' : '版本与更新'}
          >
            {update?.status === 'downloaded' && update.latestVersion ? (
              <Badge tone="good">v{update.latestVersion} 就绪</Badge>
            ) : (
              <>
                v{version}
                {updates && <i className="dot live" aria-label="有可用更新" />}
              </>
            )}
          </button>
        </div>
      </footer>
    </aside>
  );
}

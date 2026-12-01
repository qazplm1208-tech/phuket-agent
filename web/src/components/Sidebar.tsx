import { BookOpen, HardDrive } from 'lucide-react';
import brand from '../assets/agent.svg';
import { navigate, pages, type Page } from '../lib/display';
import { Badge } from './ui';

export function Sidebar({ page, version, update, tutorial }: { page: Page; version: string; update?: DesktopUpdate; tutorial: () => void }) {
  const updates = ['available','downloading','downloaded'].includes(update?.status ?? '');
  return <aside className="sidebar"><div className="brand"><img src={brand} alt=""/><b>Phuket Agent</b></div>
    <div className="nav-label">工作台</div><nav aria-label="主导航">{pages.map(({ path, name, icon: Icon }) => <a href={path} onClick={e => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); navigate(path); } }} key={path} title={name} aria-label={name} aria-current={page === path ? 'page' : undefined}>
      <Icon size={17}/><span className="nav-name">{name}</span>{path === '/harness' && <Badge tone="amber">预览版</Badge>}</a>)}</nav>
    <footer><button type="button" className="tutorial-link" onClick={tutorial}><BookOpen size={16}/>使用教程</button>
      <div className="sidebar-version"><span><HardDrive size={13}/>本机工作台</span><button type="button" onClick={() => navigate('/settings')} title={updates ? '查看可用更新' : '版本与更新'}>{update?.status === 'downloaded' && update.latestVersion ? <Badge tone="good">v{update.latestVersion} 就绪</Badge> : <>v{version}{updates && <i className="dot live" aria-label="有可用更新"/>}</>}</button></div>
    </footer></aside>;
}

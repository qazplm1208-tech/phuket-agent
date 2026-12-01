import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, SubagentStatus } from '../../shared/types';
import { APP_VERSION } from '../../shared/constants';
import { api, message, useAction, useLoad } from './lib/api';
import { navigate, pages, readPage, type Page } from './lib/display';
import { Sidebar } from './components/Sidebar';
import { Titlebar } from './components/Titlebar';
import { JumpModal } from './components/JumpModal';
import { TutorialModal, type TutorialMode } from './components/TutorialModal';
import { Loading, Notice, Toast } from './components/ui';
import { SubagentView } from './pages/SubagentView';
import { HarnessView } from './pages/HarnessView';
import { UsageView } from './pages/UsageView';
import { SettingsView } from './pages/SettingsView';

export function App() {
  const [page, setPage] = useState<Page>(readPage), [visitedHarness, visitHarness] = useState(page === '/harness');
  const health = useLoad('health', async s => {
    const [health, installed] = await Promise.all([api('GET /api/health', undefined, s), window.phuketDesktop?.getVersion().catch(() => undefined)]);
    return { ...health, version: installed || health.version };
  });
  const prefs = useLoad('prefs', s => api('GET /api/settings', undefined, s));
  const local = useLoad('local', s => api('GET /api/switch/status', undefined, s), 60000);
  const sub = useLoad('sub', s => api('GET /api/subagent', undefined, s), 120000);
  const harness = useLoad(visitedHarness || page === '/harness' ? 'harness' : null, s => api('GET /api/harness', undefined, s));
  const [tutorial, setTutorial] = useState<TutorialMode | null>(null), [palette, setPalette] = useState(false), [overview, showOverview] = useState(0);
  const [update, setUpdate] = useState<DesktopUpdate>(), [toast, notify] = useState('');
  const [systemDark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const theme = prefs.data?.theme ?? 'system', dark = theme === 'system' ? systemDark : theme === 'dark';
  const version = health.data?.version ?? APP_VERSION, checked = useRef(''), action = useAction(), scroll = useRef<HTMLElement>(null);
  useEffect(() => {
    const route = () => {
      const p = readPage();
      // Static directory requests end in a slash; keep one canonical history entry.
      if (location.pathname !== p || location.hash) history.replaceState(null, '', p);
      setPage(p); if (p === '/harness') visitHarness(true);
    };
    route(); window.addEventListener('popstate', route); window.addEventListener('hashchange', route);
    return () => { window.removeEventListener('popstate', route); window.removeEventListener('hashchange', route); };
  }, []);
  useEffect(() => { scroll.current?.scrollTo(0,0); document.title = `${pages.find(p => p.path === page)?.name} · Phuket Agent`; }, [page]);
  useEffect(() => { const q = matchMedia('(prefers-color-scheme: dark)'), fn = () => setDark(q.matches); q.addEventListener('change', fn); return () => q.removeEventListener('change', fn); }, []);
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; void window.phuketDesktop?.setTheme(dark ? 'dark' : 'light').catch(() => {}); }, [dark]);
  useEffect(() => {
    const desktop = window.phuketDesktop; if (!desktop) return; let alive = true, received = false;
    const off = desktop.updater.onStateChange(s => { received = true; setUpdate(s); });
    void desktop.updater.getState().then(s => { if (alive && !received) setUpdate(s); }).catch(() => { if (alive) notify('无法读取桌面更新状态'); });
    const tray = desktop.onTrayChange(topic => { if (topic === 'updates') navigate('/settings'); });
    return () => { alive = false; off(); tray(); };
  }, []);
  useEffect(() => {
    if (!prefs.data || !health.data || checked.current === version) return;
    // The service is authoritative: another installation may share this browser's storage.
    checked.current = version; const seen = prefs.data.seenTutorialVersion;
    if (seen !== version) { setPalette(false); setTutorial(seen ? 'update' : 'welcome'); }
  }, [prefs.data, health.data, version]);
  useEffect(() => { const fn = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!e.repeat && (!document.querySelector('dialog[open]') || palette)) setPalette(!palette); } }; window.addEventListener('keydown', fn); return () => window.removeEventListener('keydown', fn); }, [palette]);
  useEffect(() => { if (toast) { const id = setTimeout(() => notify(''), 4000); return () => clearTimeout(id); } }, [toast]);
  const save = useCallback(async (v: Partial<AppSettings>) => {
    const s = await api('PUT /api/settings', v);
    prefs.accept(s);
    if (v.autoCheckUpdates !== undefined || v.autoSilentUpdate !== undefined) {
      await window.phuketDesktop?.updater?.syncPreferences?.({ autoCheckUpdates: s.autoCheckUpdates, autoSilentUpdate: s.autoSilentUpdate });
    }
  }, [prefs.accept]);
  function dismiss(path?: Page) { void action.run('保存教程状态', async () => {
    if (prefs.data?.seenTutorialVersion !== version) await save({ seenTutorialVersion: version });
    try { localStorage.setItem('phuket-agent.seenTutorialVersion', version); } catch { /* Server persistence still applies. */ }
    setTutorial(null); if (path) { if (path === '/') showOverview(n => n+1); navigate(path); }
  }); }
  function acceptSub(s: SubagentStatus) { sub.accept(s); if (visitedHarness) harness.reload(); }
  const openTutorial = () => { action.clearError(); setTutorial('manual'); };
  return <div className={'shell' + (window.phuketDesktop?.platform === 'darwin' ? ' mac' : '')}><Sidebar page={page} version={version} update={update} tutorial={openTutorial}/>
    <Titlebar status={local.data} python={sub.data?.python} dark={dark} theme={() => void save({ theme: dark ? 'light' : 'dark' }).catch(e => notify(message(e)))} palette={() => setPalette(true)} groups={() => { local.reload(); showOverview(n => n+1); navigate('/'); scroll.current?.scrollTo(0,0); }}/>
    <main ref={scroll} className="main"><div className="page"><div className="breadcrumb">工作台<span>/</span><b>{pages.find(p => p.path === page)?.name}</b></div>
      {[prefs,health,sub,local].map((r,i) => r.error && <Notice key={i} error retry={r.reload}>{r.error}</Notice>)}
      <div hidden={page !== '/'}>{sub.data ? <SubagentView active={page === '/'} status={sub.data} local={local.data} accept={acceptSub} refresh={local.reload} notify={notify} overview={overview}/> : !sub.error && <Loading/>}</div>
      {(visitedHarness || page === '/harness') && <div hidden={page !== '/harness'}>{harness.error && <Notice error retry={harness.reload}>{harness.error}</Notice>}{harness.data ? <HarnessView status={harness.data} local={local.data} active={page === '/harness'} accept={harness.accept} notify={notify}/> : !harness.error && <Loading/>}</div>}
      {page === '/usage' && <UsageView/>}{page === '/settings' && (prefs.data ? <SettingsView settings={prefs.data} save={save} local={local.data} sub={sub.data} refreshGroups={local.reload} refreshPython={sub.reload} loadingGroups={local.loading} loadingPython={sub.loading} version={version} update={update} tutorial={openTutorial}/> : !prefs.error && <Loading/>)}
    </div></main><Toast text={toast} clear={() => notify('')}/>{tutorial && <TutorialModal mode={tutorial} version={version} dismiss={dismiss} busy={!!action.busy} error={action.error}/>} {palette && !tutorial && <JumpModal close={() => setPalette(false)}/>}</div>;
}

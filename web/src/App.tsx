import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_VERSION } from '../../shared/constants';
import type { AppSettings, SwarmStatus } from '../../shared/types';
import { api, message, useAction, useLoad } from './lib/api';
import { navigate, pages, readPage, type Page } from './lib/display';
import { JumpModal } from './components/JumpModal';
import { Sidebar } from './components/Sidebar';
import { Titlebar } from './components/Titlebar';
import { TutorialModal, type TutorialMode } from './components/TutorialModal';
import { Loading, Notice, Toast } from './components/ui';
import { DeployView } from './pages/DeployView';
import { ModelsView } from './pages/ModelsView';
import { SettingsView } from './pages/SettingsView';
import { SwarmHubView } from './pages/SwarmHubView';
import { UsageView } from './pages/UsageView';

export function App() {
  const [page, setPage] = useState<Page>(readPage);

  const health = useLoad('health', async s => {
    const [h, installed] = await Promise.all([
      api('GET /api/health', undefined, s),
      window.phuketDesktop?.getVersion().catch(() => undefined),
    ]);
    return { ...h, version: installed || h.version };
  });

  const prefs = useLoad('prefs', s => api('GET /api/settings', undefined, s));
  const local = useLoad('local', s => api('GET /api/switch/status', undefined, s), 60000);
  const swarm = useLoad('swarm', s => api('GET /api/swarm', undefined, s), 120000);
  const boards = useLoad('swarm-boards', s => api('GET /api/swarm/boards', undefined, s), page === '/' ? 4000 : 15000);

  const [tutorial, setTutorial] = useState<TutorialMode | null>(null);
  const [palette, setPalette] = useState(false);
  const [update, setUpdate] = useState<DesktopUpdate>();
  const [toast, notify] = useState('');
  const [systemDark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);

  const theme = prefs.data?.theme ?? 'system';
  const dark = theme === 'system' ? systemDark : theme === 'dark';
  const version = health.data?.version ?? APP_VERSION;
  const checked = useRef('');
  const startupRefreshed = useRef(false);
  const action = useAction();
  const scroll = useRef<HTMLElement>(null);

  const swarmList = boards.data?.swarms ?? [];
  const activeSwarms = swarmList.filter(b => b.workingCount > 0).length;
  const workingMembers = swarmList.reduce((acc, b) => acc + b.workingCount, 0);

  useEffect(() => {
    const route = () => {
      const p = readPage();
      if (location.pathname !== p || location.hash) history.replaceState(null, '', p);
      setPage(p);
    };
    route();
    window.addEventListener('popstate', route);
    window.addEventListener('hashchange', route);
    return () => {
      window.removeEventListener('popstate', route);
      window.removeEventListener('hashchange', route);
    };
  }, []);

  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
    document.title = `${pages.find(p => p.path === page)?.name ?? '蜂群工作台'} · Phuket Agent`;
  }, [page]);

  useEffect(() => {
    const q = matchMedia('(prefers-color-scheme: dark)');
    const fn = () => setDark(q.matches);
    q.addEventListener('change', fn);
    return () => q.removeEventListener('change', fn);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    void window.phuketDesktop?.setTheme(dark ? 'dark' : 'light').catch(() => {});
  }, [dark]);

  useEffect(() => {
    const desktop = window.phuketDesktop;
    if (!desktop) return;
    let alive = true;
    let received = false;
    const off = desktop.updater.onStateChange(s => {
      received = true;
      setUpdate(s);
    });
    void desktop.updater
      .getState()
      .then(s => {
        if (alive && !received) setUpdate(s);
      })
      .catch(() => {
        if (alive) notify('无法读取桌面更新状态');
      });
    const tray = desktop.onTrayChange(topic => {
      if (topic === 'updates') navigate('/settings');
    });
    return () => {
      alive = false;
      off();
      tray();
    };
  }, []);

  useEffect(() => {
    if (!prefs.data || !health.data || checked.current === version) return;
    checked.current = version;
    const seen = prefs.data.seenTutorialVersion;
    if (seen !== version) {
      setPalette(false);
      setTutorial(seen ? 'update' : 'welcome');
    }
  }, [prefs.data, health.data, version]);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!e.repeat && (!document.querySelector('dialog[open]') || palette)) {
          setPalette(!palette);
        }
      }
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [palette]);

  useEffect(() => {
    if (toast) {
      const id = setTimeout(() => notify(''), 4000);
      return () => clearTimeout(id);
    }
  }, [toast]);

  useEffect(() => {
    if (startupRefreshed.current) return;
    startupRefreshed.current = true;
    void api('POST /api/swarm/refresh-models', {})
      .then(res => {
        if (res.updatedCount > 0) {
          swarm.accept(res.status);
          local.reload();
          if (res.addedModels.length > 0) {
            const preview = res.addedModels.slice(0, 2).join('、');
            const suffix = res.addedModels.length > 2 ? ' 等' : '';
            notify(`已刷新模型列表（新增 ${preview}${suffix}）`);
          } else {
            notify(`已刷新模型列表（更新 ${res.updatedCount} 个分组）`);
          }
        }
      })
      .catch(() => {
        /* Silent on startup when offline or upstream is unreachable. */
      });
  }, []);

  const save = useCallback(
    async (v: Partial<AppSettings>) => {
      const s = await api('PUT /api/settings', v);
      prefs.accept(s);
      if (v.autoCheckUpdates !== undefined || v.autoSilentUpdate !== undefined) {
        await window.phuketDesktop?.updater?.syncPreferences?.({
          autoCheckUpdates: s.autoCheckUpdates,
          autoSilentUpdate: s.autoSilentUpdate,
        });
      }
    },
    [prefs.accept],
  );

  function dismiss(path?: Page) {
    void action.run('保存教程状态', async () => {
      if (prefs.data?.seenTutorialVersion !== version) {
        await save({ seenTutorialVersion: version });
      }
      try {
        localStorage.setItem('phuket-agent.seenTutorialVersion', version);
      } catch {
        /* Server persistence still applies. */
      }
      setTutorial(null);
      if (path) navigate(path);
    });
  }

  const acceptSwarm = useCallback((s: SwarmStatus) => swarm.accept(s), [swarm.accept]);
  const openTutorial = () => {
    action.clearError();
    setTutorial('manual');
  };

  return (
    <div className={'shell' + (window.phuketDesktop?.platform === 'darwin' ? ' mac' : '')}>
      <Sidebar
        page={page}
        version={version}
        update={update}
        tutorial={openTutorial}
        workingCount={workingMembers}
        hasLegacy={!!swarm.data?.hasLegacyInstalled}
      />

      <Titlebar
        status={local.data}
        python={swarm.data?.python}
        activeSwarms={activeSwarms}
        workingMembers={workingMembers}
        dark={dark}
        theme={() => void save({ theme: dark ? 'light' : 'dark' }).catch(e => notify(message(e)))}
        palette={() => setPalette(true)}
        groups={() => {
          local.reload();
          navigate('/models');
          scroll.current?.scrollTo(0, 0);
        }}
      />

      <main ref={scroll} className={'main' + (page === '/' ? ' hub-mode' : '')}>
        {page !== '/' && (
          <div className="page-notices">
            {[prefs, health, swarm, local].map(
              (r, i) =>
                r.error && (
                  <div className="page" key={i}>
                    <Notice error retry={r.reload}>
                      {r.error}
                    </Notice>
                  </div>
                ),
            )}
          </div>
        )}

        <SwarmHubView
          active={page === '/'}
          boards={swarmList}
          loadingBoards={boards.loading}
          boardsError={boards.error}
          reloadBoards={boards.reload}
          notify={notify}
        />

        {page === '/models' &&
          (swarm.data ? (
            <ModelsView
              active
              status={swarm.data}
              local={local.data}
              accept={acceptSwarm}
              refreshGroups={local.reload}
              notify={notify}
            />
          ) : (
            !swarm.error && (
              <div className="page">
                <Loading />
              </div>
            )
          ))}

        {page === '/deploy' &&
          (swarm.data ? (
            <DeployView active status={swarm.data} accept={acceptSwarm} notify={notify} />
          ) : (
            !swarm.error && (
              <div className="page">
                <Loading />
              </div>
            )
          ))}

        {page === '/usage' && <UsageView />}

        {page === '/settings' &&
          (prefs.data ? (
            <SettingsView
              settings={prefs.data}
              save={save}
              local={local.data}
              swarm={swarm.data}
              acceptSwarm={acceptSwarm}
              refreshGroups={local.reload}
              refreshSwarm={swarm.reload}
              loadingGroups={local.loading}
              loadingSwarm={swarm.loading}
              version={version}
              update={update}
              tutorial={openTutorial}
              notify={notify}
            />
          ) : (
            !prefs.error && (
              <div className="page">
                <Loading />
              </div>
            )
          ))}
      </main>

      <Toast text={toast} clear={() => notify('')} />
      {tutorial && (
        <TutorialModal
          mode={tutorial}
          version={version}
          dismiss={dismiss}
          busy={!!action.busy}
          error={action.error}
        />
      )}
      {palette && !tutorial && <JumpModal close={() => setPalette(false)} />}
    </div>
  );
}

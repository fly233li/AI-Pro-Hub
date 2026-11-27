import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { HubSnapshot } from '@aihub/shared';
import { api, errorText, type HubSettingsData } from './api';
import { FirstRunWizard } from './FirstRunWizard';
import { Badge, Icon, type IconName } from './components';
import { AgentsPage } from './pages/AgentsPage';
import { AuditPage } from './pages/AuditPage';
import { OverviewPage } from './pages/OverviewPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ScanPage } from './pages/ScanPage';
import { SettingsPage } from './pages/SettingsPage';
import { TicketsPage } from './pages/TicketsPage';

type PageKey = 'overview' | 'projects' | 'audit' | 'tickets' | 'agents' | 'scan' | 'settings';

const NAV: Array<{ key: PageKey; label: string; icon: IconName }> = [
  { key: 'overview', label: '总览', icon: 'overview' },
  { key: 'projects', label: '项目', icon: 'projects' },
  { key: 'audit', label: '审计', icon: 'audit' },
  { key: 'tickets', label: '工单', icon: 'tickets' },
  { key: 'agents', label: '智能体与 MCP', icon: 'agents' },
  { key: 'scan', label: '扫描导入', icon: 'scan' },
  { key: 'settings', label: '设置', icon: 'settings' },
];

const PAGE_TITLES: Record<PageKey, string> = {
  overview: '总览',
  projects: '项目',
  audit: '增量审计',
  tickets: '工单',
  agents: '智能体与 MCP',
  scan: '扫描导入',
  settings: '设置',
};

export function App(): ReactNode {
  const [page, setPage] = useState<PageKey>('overview');
  const [projectSlug, setProjectSlug] = useState<string | null>(null);
  const [auditSlug, setAuditSlug] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);
  const [hubRoot, setHubRoot] = useState('');
  const [hubInfo, setHubInfo] = useState<HubSnapshot | null>(null);
  const [version, setVersion] = useState('');
  const [wizardOpen, setWizardOpen] = useState(false);

  const notify = useCallback((message: string, tone: 'ok' | 'error' = 'ok') => {
    setToast({ message, tone });
    window.setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => {
    void api.appInfo().then((info) => setVersion(info.version)).catch(() => undefined);
    void api
      .hubInfo()
      .then((hub) => {
        setHubInfo(hub);
        if (hub.initialized) setHubRoot(hub.root);
      })
      .catch(() => undefined);
    void api
      .settingsGet()
      .then((settings: HubSettingsData) => {
        if (!settings.firstRunWizardDone) setWizardOpen(true);
      })
      .catch(() => undefined);
  }, []);

  const closeWizard = useCallback((options: { done: boolean }) => {
    setWizardOpen(false);
    if (options.done) {
      void api.settingsSet({ firstRunWizardDone: true }).catch(() => undefined);
    }
    void api
      .hubInfo()
      .then((hub) => {
        setHubInfo(hub);
        if (hub.initialized) setHubRoot(hub.root);
      })
      .catch(() => undefined);
  }, []);

  const navigateFromWizard = useCallback((target: 'scan' | 'projects' | 'overview') => {
    setPage(target);
    if (target !== 'projects') setProjectSlug(null);
  }, []);

  useEffect(
    () =>
      window.aihub.onGotoPage((payload) => {
        const target = payload.page === 'project' ? 'projects' : payload.page;
        if (['overview', 'projects', 'audit', 'tickets', 'agents', 'scan', 'settings'].includes(target)) {
          setPage(target as PageKey);
        }
        if (payload.page === 'project' && payload.action !== null) setProjectSlug(payload.action);
        if (payload.page === 'audit' && payload.action !== null) setAuditSlug(payload.action);
      }),
    [],
  );

  const openProject = useCallback((slug: string) => {
    setProjectSlug(slug);
    setPage('projects');
  }, []);

  let content: ReactNode;
  switch (page) {
    case 'overview':
      content = <OverviewPage notify={notify} onOpenProject={openProject} />;
      break;
    case 'projects':
      content = <ProjectsPage notify={notify} initialSlug={projectSlug} />;
      break;
    case 'audit':
      content = <AuditPage notify={notify} initialSlug={auditSlug} />;
      break;
    case 'tickets':
      content = <TicketsPage notify={notify} />;
      break;
    case 'agents':
      content = <AgentsPage notify={notify} />;
      break;
    case 'scan':
      content = <ScanPage notify={notify} />;
      break;
    case 'settings':
      content = <SettingsPage notify={notify} />;
      break;
    default:
      content = null;
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">AI</div>
          <div>
            <div className="brand-name">AI-Pro Hub</div>
            <div className="brand-sub">AI 项目中枢</div>
          </div>
        </div>
        <nav className="nav">
          {NAV.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`nav-item${page === item.key ? ' active' : ''}`}
              onClick={() => {
                setPage(item.key);
                if (item.key !== 'projects') setProjectSlug(null);
              }}
            >
              <span className="nav-icon">
                <Icon name={item.icon} size={16} />
              </span>
              {item.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div>{version !== '' ? `v${version}` : 'AI-Pro Hub'}</div>
          <div title={hubRoot}>{hubRoot !== '' ? hubRoot : '中枢未初始化'}</div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar-title">{PAGE_TITLES[page]}</div>
          <div className="topbar-meta">
            <Badge tone="green">本地优先</Badge>
            <span>智能体产出 · 统一护照 · 增量审计</span>
          </div>
        </header>
        <main className="content">{content}</main>
      </div>
      {toast !== null ? <div className={`toast${toast.tone === 'error' ? ' error' : ''}`}>{toast.message}</div> : null}
      <FirstRunWizard open={wizardOpen} hub={hubInfo} notify={notify} onClose={closeWizard} onNavigate={navigateFromWizard} />
    </div>
  );
}

void errorText;

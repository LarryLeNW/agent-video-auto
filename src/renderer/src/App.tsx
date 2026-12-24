import { useMemo } from 'react';
import { JobsProvider, ToastProvider, usePersistentState, useJobs } from './api';
import { AccountsPage } from './pages/AccountsPage';
import { CharactersPage } from './pages/CharactersPage';
import { FlowPage } from './pages/FlowPage';
import { JobsPage } from './pages/JobsPage';
import { LibraryPage } from './pages/LibraryPage';
import { SettingsPage } from './pages/SettingsPage';
import { UpscalePage } from './pages/UpscalePage';

const TABS = [
  ['characters', 'Nhân vật'],
  ['scripts', 'Thư viện kịch bản'],
  ['prompts', 'Thư viện prompt'],
  ['presets', 'Phong cách & Mood'],
  ['flow', 'Tạo Flow'],
  ['accounts', 'Tài khoản'],
  ['upscale', 'Upscale video'],
  ['jobs', 'Hàng đợi'],
  ['settings', 'Cài đặt'],
] as const;
type Tab = (typeof TABS)[number][0];

export function App() {
  return (
    <ToastProvider>
      <JobsProvider>
        <Shell />
      </JobsProvider>
    </ToastProvider>
  );
}

function Shell() {
  const [savedTab, setTab] = usePersistentState<Tab>('app.tab', 'characters');
  const tab: Tab = TABS.some(([id]) => id === savedTab) ? savedTab : 'characters';
  const [flowProject, setFlowProject] = usePersistentState('flow.project', '');
  const [presetKind, setPresetKind] = usePersistentState<'style' | 'mood'>('presets.kind', 'style');
  const openFlow = (project: string) => {
    setFlowProject(project);
    setTab('flow');
  };

  const page = (() => {
    switch (tab) {
      case 'presets':
        return (
          <LibraryPage
            key={presetKind}
            kind={presetKind}
            kindSwitch={
              <div className="segmented">
                <button className={presetKind === 'style' ? 'active' : ''} onClick={() => setPresetKind('style')}>
                  Phong cách
                </button>
                <button className={presetKind === 'mood' ? 'active' : ''} onClick={() => setPresetKind('mood')}>
                  Mood
                </button>
              </div>
            }
          />
        );
      case 'characters':
        return <CharactersPage />;
      case 'scripts':
        return <LibraryPage kind="script" onImported={openFlow} />;
      case 'prompts':
        return <LibraryPage kind="prompt" />;
      case 'flow':
        return <FlowPage project={flowProject} onProjectChange={setFlowProject} />;
      case 'accounts':
        return <AccountsPage />;
      case 'upscale':
        return <UpscalePage />;
      case 'jobs':
        return <JobsPage />;
      case 'settings':
        return <SettingsPage />;
      default:
        return null;
    }
  })();

  return (
    <div className="app">
      <nav className="tabs">
        {TABS.map(([id, label]) => (
          <button key={id} className={id === tab ? 'active' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>
      <main>{page}</main>
      <StatusBar />
    </div>
  );
}

function StatusBar() {
  const jobs = useJobs();
  const counts = useMemo(() => {
    const c = { queued: 0, active: 0, done: 0, failed: 0 };
    for (const j of jobs.values()) {
      if (j.status === 'queued') c.queued++;
      else if (j.status === 'done') c.done++;
      else if (j.status === 'failed') c.failed++;
      else if (j.status !== 'cancelled') c.active++;
    }
    return c;
  }, [jobs]);
  return (
    <footer className="statusbar">
      <span>Đang chạy: <b className="blue">{counts.active}</b></span>
      <span>Chờ: <b>{counts.queued}</b></span>
      <span>Xong: <b className="green">{counts.done}</b></span>
      <span>Lỗi: <b className="red">{counts.failed}</b></span>
    </footer>
  );
}

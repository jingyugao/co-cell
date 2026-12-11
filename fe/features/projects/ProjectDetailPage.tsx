import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ProjectSummary, SessionSummary } from '../../../protocol/types';
import type { ProjectArchiveRequest } from '../../../protocol/project-lifecycle';
import { projectDisplayName } from '../../../util/project-types';
import { canEnterProject, canReadArchivedWslProject, isCellboxProject, projectRuntimeType } from '../../../util/project-sandbox';
import { ApiError, errorMessage } from '../../lib/api';
import { ResumeRequestError } from '../../lib/project-resume';
import ArchiveViewer from '../archives/ArchiveViewer';
import type { ProjectFileSelection } from '../workspace-files/WorkspaceFileView';
import ProjectConfigurationPanel, { type ProjectAgentOption } from './ProjectConfigurationPanel';
import ProjectEnvironmentPanel, { ProjectEnvironmentRecords, projectEnvironmentState,
  type ProjectEnvironmentCallbacks, type RunProjectAction, type UnconfirmedMutation, type ViewProjectBackup } from './ProjectEnvironmentPanel';
import { formatProjectBackupDate, ProjectStatusBadges } from './ProjectStatusBadges';
import ProjectToolGrants from './ProjectToolGrants';
import ProjectLifecyclePanel from './ProjectLifecyclePanel';
import type { ProjectResumeTimeline, ProjectUpdate } from './useProjects';
import './ProjectsPage.css';

const detailTabs = ['概览', '会话', '配置', '备份与记录'] as const;
type DetailTab = typeof detailTabs[number];

type Props = ProjectEnvironmentCallbacks & {
  project: ProjectSummary;
  sessions: readonly SessionSummary[];
  agents: readonly ProjectAgentOption[];
  resumeTimeline?: ProjectResumeTimeline;
  onRefresh: () => Promise<unknown>;
  onUpdate: (id: string, values: ProjectUpdate) => Promise<ProjectSummary>;
  onDelete: (id: string) => Promise<void>;
  onArchiveProject: (id: string, options?: ProjectArchiveRequest) => Promise<ProjectSummary>;
  onRestoreProject: (id: string, imageVersionId?: string) => Promise<ProjectSummary>;
  onOpenProject: (id: string) => void;
  onOpenSession: (id: string) => void;
  onOpenDefects?: (id: string) => void;
  onOpenFile?: (file: ProjectFileSelection) => void;
  onViewBackup?: ViewProjectBackup;
  onMenu?: () => void;
  onBack: () => void;
};

type BackupSelection = Parameters<ViewProjectBackup>;

function ProjectArchiveDialog({ selection, onClose }: { selection: BackupSelection; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.focus();
  }, []);
  return <div ref={dialog} className="project-detail-archive-dialog" role="dialog" aria-modal="true" aria-label="备份文件" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    if (event.key !== 'Tab') return;
    const buttons = dialog.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    if (!buttons?.length) return;
    const first = buttons[0], last = buttons[buttons.length - 1];
    if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
    if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
  }}>
    <ArchiveViewer archiveKey={selection[0]} versionId={selection[1]} archiveMeta={selection[2]} onClose={onClose} />
  </div>;
}

// A project change starts a new detail view and discards state tied to the previous project.
export default function ProjectDetailPage(props: Props) {
  return <ProjectDetail key={props.project.id} {...props} />;
}

function ProjectDetail(props: Props) {
  const { project, agents, resumeTimeline, onOpenProject, onOpenSession, onOpenDefects, onOpenFile, onMenu, onBack,
    onRefresh, onUpdate, onDelete, onCreateSandbox, onRestoreSandbox } = props;
  const tabs = projectRuntimeType(project) === 'wsl' ? detailTabs.slice(0, 3) : detailTabs;
  const tabId = useId();
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const [selectedTab, setSelectedTab] = useState<DetailTab>(tabs[0]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState('');
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedMutation>();
  const [showToolGrants, setShowToolGrants] = useState(false);
  const [selectedBackup, setSelectedBackup] = useState<BackupSelection>();
  const backupTrigger = useRef<HTMLElement | undefined>(undefined);
  const [copyStatus, setCopyStatus] = useState('');
  const environment = projectEnvironmentState(project, unconfirmed);
  const sessions = props.sessions.filter(session => session.projectId === project.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const activeSession = sessions.find(session => session.id === project.activeSessionId);
  const recentSession = sessions[0];
  const name = projectDisplayName(project);
  const requirementUrl = project.requirementUrl && /^https?:\/\//i.test(project.requirementUrl) ? project.requirementUrl : undefined;
  const displayEnvironment = { project, environment, callbacks: props, busy, run };

  async function run(label: string, request: () => Promise<unknown>, kind: Parameters<RunProjectAction>[2] = 'project') {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await request();
      if (kind === 'read') setUnconfirmed(undefined);
    } catch (err) {
      const unknown = kind !== 'read' && (err instanceof ResumeRequestError ? err.outcome === 'unknown'
        : !(err instanceof ApiError) || err.code === 'UNKNOWN_OUTCOME' || err.code === 'TRANSPORT');
      if (unknown) setUnconfirmed(kind);
      setError(unknown ? `${label}结果待确认，请刷新项目状态。` : `${label}失败：${errorMessage(err)}`);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function activateTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = tabs.length - 1;
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index + last) % tabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setSelectedTab(tabs[next]);
    tabButtons.current[next]?.focus();
  }

  const viewBackup: ViewProjectBackup = props.onViewBackup ?? ((...selection) => {
    backupTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setSelectedBackup(selection);
  });

  function closeBackup() {
    setSelectedBackup(undefined);
    requestAnimationFrame(() => backupTrigger.current?.focus());
  }

  async function copyProjectId() {
    try { await navigator.clipboard.writeText(project.id); setCopyStatus('已复制完整 ID'); }
    catch { setCopyStatus(`复制失败，完整 ID：${project.id}`); }
  }

  const panels = [
    <>
      <section className="project-detail-card" aria-label="项目目标与状态">
        <h2>项目目标与状态</h2>
        <ProjectStatusBadges project={project} />
        {requirementUrl ? <a className="project-requirement" href={requirementUrl} target="_blank" rel="noopener noreferrer">
          飞书需求 <span>{requirementUrl}</span>
        </a> : project.type === 2 && <p>飞书需求待绑定</p>}
        {project.requirementStatus && <dl className="project-detail-fields">
          <div><dt>飞书项目状态</dt><dd>{project.requirementStatus}</dd></div>
        </dl>}
        <div className="project-detail-actions">
          {environment.active && isCellboxProject(project) && onOpenFile && <button type="button" className="secondary-button"
            title="打开 PROJECT_STATUS.md" onClick={() => onOpenFile({
              projectId: project.id, workingDirectory: project.workingDirectory,
              path: `${project.workingDirectory.replace(/\/+$/, '')}/PROJECT_STATUS.md`,
            })}>项目进展</button>}
        </div>
      </section>
      <ProjectLifecyclePanel project={project} environment={environment} busy={busy} run={run} onUpdate={onUpdate}
        onArchiveProject={props.onArchiveProject} onRestoreProject={props.onRestoreProject} />
      <section className="project-detail-card" aria-label="当前任务与近期活动">
        <h2>当前任务与近期活动</h2>
        <dl className="project-detail-fields">
          <div><dt>当前任务</dt><dd>{activeSession?.title || (environment.hasTask ? '任务执行中' : '当前没有执行中的任务')}</dd></div>
          <div><dt>项目更新</dt><dd><time dateTime={project.updatedAt}>{formatProjectBackupDate(project.updatedAt)}</time></dd></div>
          {recentSession && <div><dt>最近更新的会话</dt><dd>{recentSession.title} · <time dateTime={recentSession.updatedAt}>{formatProjectBackupDate(recentSession.updatedAt)}</time></dd></div>}
        </dl>
      </section>
      <ProjectEnvironmentPanel {...displayEnvironment} />
    </>,
    <section className="project-detail-card" aria-label="项目会话">
      <h2>项目会话</h2>
      {environment.active && project.type === 2 && requirementUrl && onOpenDefects && <div className="project-detail-actions">
        <button type="button" className="secondary-button" onClick={() => onOpenDefects(project.id)}>缺陷列表</button>
      </div>}
      {sessions.length > 0 ? <ul className="project-detail-list">
        {sessions.map(session => <li key={session.id}>
          {environment.active || canReadArchivedWslProject(project) ? <button type="button" className="archive-version-link" disabled={environment.projectUnconfirmed && !session.archivedAt}
            onClick={() => onOpenSession(session.id)}>{session.title}</button>
            : <strong>{session.title}</strong>}
          <span>{session.archivedAt ? '已归档' : '使用中'}</span>
          <time dateTime={session.updatedAt}>{formatProjectBackupDate(session.updatedAt)}</time>
        </li>)}
      </ul> : <p>暂无会话</p>}
    </section>,
    <ProjectConfigurationPanel project={project} agents={agents} environment={environment} busy={busy} run={run}
      onUpdate={onUpdate} onDelete={onDelete} onEditToolGrants={() => setShowToolGrants(true)}
      onCreateSandbox={onCreateSandbox} onRestoreSandbox={onRestoreSandbox} />,
    <ProjectEnvironmentRecords {...displayEnvironment} resumeTimeline={resumeTimeline} onViewBackup={viewBackup} />,
  ];

  return <main className="main-pane project-detail-page">
    <div className="projects-scroll project-detail-scroll" inert={Boolean(selectedBackup)}>
      <div className="project-detail-content">
        <header className="project-detail-heading">
          <div className="project-detail-actions">
            {onMenu && <button type="button" className="secondary-button mobile-only" onClick={onMenu}>打开导航</button>}
            <button type="button" className="secondary-button" onClick={onBack}>返回项目列表</button>
          </div>
          <h1>{name}</h1>
          <div className="project-detail-header-actions">
            <button type="button" className="archive-version-link" title={project.id} aria-label={`复制项目完整 ID ${project.id}`}
              onClick={() => void copyProjectId()}>项目 ID <code>{project.id.slice(0, 8)}</code></button>
            {copyStatus && <span role="status">{copyStatus}</span>}
            <div className="project-detail-actions">
              <button type="button" className="secondary-button" disabled={busy} onClick={() => void run('刷新状态', onRefresh, 'read')}>刷新状态</button>
              {canEnterProject(project) && <button type="button" className="primary-button"
                disabled={environment.projectUnconfirmed} onClick={() => onOpenProject(project.id)}>进入项目</button>}
            </div>
          </div>
        </header>
        <div className="project-detail-tabs" role="tablist" aria-label="项目详情">
          {tabs.map((tab, index) => <button type="button" key={tab} role="tab" id={`${tabId}-tab-${index}`}
            ref={node => { tabButtons.current[index] = node; }} aria-controls={`${tabId}-panel-${index}`}
            aria-selected={selectedTab === tab} tabIndex={selectedTab === tab ? 0 : -1}
            onKeyDown={event => activateTab(event, index)} onClick={() => setSelectedTab(tab)}>{tab}</button>)}
        </div>
        {busy && <p className="project-detail-feedback" role="status">处理中…</p>}
        {error && <p className="project-error project-detail-feedback" role="alert">{error}</p>}
        {tabs.map((tab, index) => <section key={tab} id={`${tabId}-panel-${index}`} className="project-detail-tab-panel"
          role="tabpanel" aria-labelledby={`${tabId}-tab-${index}`} hidden={selectedTab !== tab} tabIndex={0}>
          {panels[index]}
        </section>)}
      </div>
    </div>
    {showToolGrants && <ProjectToolGrants projectId={project.id} name={name} onClose={() => setShowToolGrants(false)} />}
    {selectedBackup && <ProjectArchiveDialog selection={selectedBackup} onClose={closeBackup} />}
  </main>;
}

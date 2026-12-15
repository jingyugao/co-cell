import { useConversationScroll } from './features/chat/useConversationScroll';
import { ProjectDefects } from './features/projects/ProjectDefects';
import { projectDefectsPath, type DefectReference } from '../protocol/defect-types';
import ImagesPage from './features/images/ImagesPage';
import HarnessPage from './features/harness/HarnessPage';
import BillingRail from './features/chat/LazyBillingRail';
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import type { AgentProfile } from '../protocol/agent-profile-types';
import type { AgentKind, AppConfig, ProjectSummary, Session, SessionActivityEntry, SessionSummary, Settings } from '../protocol/types';
import { useProjects } from './features/projects/useProjects';
import { useProjectEntry } from './features/projects/useProjectEntry';
import './features/projects/ProjectEntry.css';
import { useSessionStream } from './features/chat/useSessionStream';
import { useNativeSession } from './features/chat/useNativeSession';
import { useConversationActivity } from './features/chat/useConversationActivity';
import { sessionActivity } from '../util/session-activity';
import { usePromptDraft } from './features/chat/usePromptDraft';
import { requirementPrompt } from './features/projects/requirement-prompt';
import ModelPicker from './features/chat/ModelPicker';
import { DEFAULT_MODEL } from '../util/models';
import { projectDisplayName } from '../util/project-types';
import { Icon, Mark } from './components/Icon';
import { api, ApiError, errorMessage as message } from './lib/api';
import { completePageLoad, markPageLoad, pageLoadFailure, setPageLoadSession } from './lib/page-load';
import { readRoute, resolveSelection, routeUrl, type Page, type Selection } from './lib/navigation';
import ConversationHistory from './features/chat/ConversationHistory';
import ClaudeBackgroundTasks from './features/chat/ClaudeBackgroundTasks';
import CopyTerminalResumeCommand, { terminalResumeCommand } from './features/chat/CopyTerminalResumeCommand';
import type { FileSelection } from './features/chat/Markdown';
import { SubagentHistoryButton, useSubagentConversations } from './features/chat/SubagentConversations';
import SettingsModal from './features/chat/SettingsModal';
import NativeConversationImport from './features/chat/NativeConversationImport';
import { effectiveSettings, permissionModeLabels } from './features/chat/settings';
import { normalizePermissionMode, type PermissionMode } from '../protocol/permission-modes';
import SandboxManager from './features/sandboxes/SandboxManager';
import ProjectsPage from './features/projects/ProjectsPage';
import ProjectDetailPage from './features/projects/ProjectDetailPage';
import ResumeTimeline from './features/projects/ResumeTimeline';
import ProjectPicker from './features/projects/ProjectPicker';
import { canAutoResumeProject, canEnterProject, canReadArchivedWslProject, isCellboxProject, isProjectSandboxReady, isWslExecutionUnavailable } from '../util/project-sandbox';
import { WslEnvironmentPanel } from './features/projects/ProjectEnvironmentPanel';
import { projectSandboxActions } from '../util/project-sandbox-actions';
import AgentManagement from './features/shared-files/AgentManagement';
import SkillsPage from './features/skills/SkillsPage';
import ConnectionsPage from './features/connections/ConnectionsPage';
import type { DraftAggregate } from './features/connections/DraftGuard';
import ArchiveViewer from './features/archives/ArchiveViewer';
import { WorkspaceFileView, type ProjectFileSelection } from './features/workspace-files/WorkspaceFileView';
import { useMobileViewport } from './features/chat/useMobileViewport';
import './workspace-navigation.css';
import './features/chat/MobileChat.css';
import WatchView from './features/chat/WatchView';
import MemoryPage from './features/memory/MemoryPage';
import KnowledgePage from './features/knowledge/KnowledgePage';
import ReportsPage from './features/reports/ReportsPage';
import FavoritesPage from './features/workspace-files/FavoritesPage';

const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
const basename = (path: string) => path.replace(/[\\/]$/, '').split(/[\\/]/).pop() || '工作目录';
type ArchivableSession = { archivedAt: string | null };
const isArchived = (value: ArchivableSession) => Boolean(value.archivedAt);
const archivedAt = (value: ArchivableSession) => value.archivedAt || '';
const dateTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '—';
const turnPrompt = (session: Session | null) => session?.turns.at(-1)?.prompt || '继续';

const taskCoordinatorSuggestion = {
  icon: 'code' as const,
  title: '任务协调者',
  description: '拆解和分派任务，跟踪进度，汇报结果与阻塞。',
  text: `你是本项目的协调者，负责理解我的目标、拆解和分派任务、跟踪进度，并向我汇报结果、阻塞和需要我决定的事项。

具体编码、调试和验证交给 Codex worker；你只负责协调、进度记录和交接，不要亲自完成这些执行工作。

收到任务后：
1. 先了解项目当前状态、已有会话和进行中的工作，接续现有任务，避免重复派单。
2. 给 worker 明确任务目标、修改范围和验收标准。
3. 跟踪执行结果，不要只转发消息；确认结果后再向我汇报。
4. 在完成、遇到阻塞、需要我决定或达到关键里程碑时主动汇报。
5. 如果已有项目协调者，不要擅自接任或重复安排工作。

汇报时按“当前结果、正在进行、阻塞或等待、下一步”组织，保持简洁。

如果我还没有给出具体任务，只询问我需要协调什么；不要检查环境、派单或开始其他工作。`,
};

async function submitIdentifiedTurn(sessionId: string, prompt: string, images: string[], agentKind: AgentKind) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ prompt, images })));
  const fingerprint = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  const storageKey = agentKind === 'claude-code' ? `cocell-claude-submissions:${sessionId}` : `cocell-host-submissions:${sessionId}`;
  let pending: Record<string, string> = {};
  try { pending = JSON.parse(sessionStorage.getItem(storageKey) || '{}'); } catch { /* A fresh ID remains safe. */ }
  const clientRequestId = pending[fingerprint] || crypto.randomUUID();
  pending[fingerprint] = clientRequestId;
  sessionStorage.setItem(storageKey, JSON.stringify(pending));
  try {
    const result = await api(`/api/sessions/${sessionId}/turns`, {
      method: 'POST', body: JSON.stringify({ prompt, images, clientRequestId }),
    });
    delete pending[fingerprint];
    sessionStorage.setItem(storageKey, JSON.stringify(pending));
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status && error.status < 500 && error.status !== 408 && error.status !== 409
      && error.code !== 'UNKNOWN_OUTCOME') {
      delete pending[fingerprint];
      sessionStorage.setItem(storageKey, JSON.stringify(pending));
    }
    throw error;
  }
}
function ConversationList({ onActivity, items, archivedItems, selected, liveSession, projectName, emptyMessage, busy, menuOpen, onMenuOpen, onSelect, onArchive }: {
  onActivity: (batch: SessionActivityEntry[]) => void;
  items: SessionSummary[];
  archivedItems?: SessionSummary[];
  selected: string | null;
  liveSession: Session | null;
  projectName?: (projectId: string | undefined) => string | undefined;
  emptyMessage: string;
  busy: boolean;
  menuOpen: string | null;
  onMenuOpen: (id: string | null) => void;
  onSelect: (id: string) => void;
  onArchive: (id: string) => void;
}) {
  const { list, activities } = useConversationActivity(items, archivedItems, onActivity);
  const link = (item: SessionSummary, archived = false) => {
    const label = projectName ? `${item.title} · ${projectName(item.projectId) ?? '未关联项目'}` : item.title;
    const text = label + (!archived && item.agentKind === 'claude-code' ? ' · Claude Code' : '');
    const remote = activities.get(item.id);
    const live = liveSession?.id === item.id ? sessionActivity(liveSession) : undefined;
    const status = live?.status ?? (remote?.status !== 'unknown' ? remote?.status : undefined) ?? item.status;
    const pending = !archived && (live?.hasPendingInput ?? remote?.hasPendingInput);
    const indicator = pending ? 'pending' : status === 'running' ? 'running' : status === 'completed' ? 'completed' : undefined;
    const description = indicator && { pending: '有待审批表单', running: '进行中', completed: '已完成' }[indicator];

    return <button type="button" data-session-id={item.id} disabled={busy}
      className={`session-link${archived ? ' archived' : ''}${archived && selected === item.id ? ' active' : ''}`}
      onClick={() => onSelect(item.id)} title={description ? `${label} · ${description}` : label} aria-description={description}>
      <Icon name="chat" size={15} />
      <span>{text}</span>
      {indicator && <span className={`session-activity ${indicator}`} aria-hidden="true">
        {indicator === 'running' ? <span className="spinner" /> : <Icon name={indicator === 'pending' ? 'form' : 'check'} size={14} />}
      </span>}
    </button>;
  };

  return <nav ref={list} className="session-list" aria-label="对话列表">
    {items.map(item => <div key={item.id} className={`session-row ${selected === item.id ? 'active' : ''}`}>
      {link(item)}
      <div className="session-menu-wrap">
        <button disabled={busy} className="session-menu-btn" aria-label="会话操作"
          onClick={event => { event.stopPropagation(); onMenuOpen(menuOpen === item.id ? null : item.id); }}>
          <svg width="12" height="12" viewBox="0 0 16 16"><circle cx="8" cy="3" r="1.5" fill="currentColor"/><circle cx="8" cy="8" r="1.5" fill="currentColor"/><circle cx="8" cy="13" r="1.5" fill="currentColor"/></svg>
        </button>
        {menuOpen === item.id && <>
          <button className="session-menu-backdrop" onClick={() => onMenuOpen(null)} />
          <div className="session-menu-dropdown">
            <button disabled={busy} className="session-menu-item" onClick={() => { onMenuOpen(null); onArchive(item.id); }}>归档会话</button>
          </div>
        </>}
      </div>
    </div>)}
    {!items.length && <p className="empty-history">{emptyMessage}</p>}
    {archivedItems && archivedItems.length > 0 && <details className="archived-sessions">
      <summary>已归档 <span>{archivedItems.length}</span></summary>
      {archivedItems.map(item => <div key={item.id}>{link(item, true)}</div>)}
    </details>}
  </nav>;
}

function WslProjectWorkspace({ project, onMenu, onManage }: {
  project: ProjectSummary;
  onMenu: () => void;
  onManage: () => void;
}) {
  return <main className="main-pane project-detail-page">
    <header className="topbar">
      <button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}><Icon name="menu" /></button>
      <div className="breadcrumbs"><strong>项目工作区</strong></div>
      <button type="button" className="secondary-button" onClick={onManage}>项目详情</button>
    </header>
    <div className="projects-scroll project-detail-scroll"><div className="project-detail-content">
      <header className="project-detail-heading"><h1>{projectDisplayName(project)}</h1></header>
      <WslEnvironmentPanel project={project} />
    </div></div>
  </main>;
}

function ProjectManagement({ id, project, loading, managed, refreshProject, ...props }:
  Omit<ComponentProps<typeof ProjectDetailPage>, 'project' | 'agents' | 'onRefresh'> & {
    id: string;
    managed: boolean;
    project: ProjectSummary | null;
    loading: boolean;
    refreshProject: (id: string, signal?: AbortSignal) => Promise<ProjectSummary>;
  }) {
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [read, setRead] = useState<{ missing?: boolean; error?: string }>();
  const controller = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    const signal = controller.current?.signal;
    try {
      await refreshProject(id, signal);
      setRead({});
    } catch (error) {
      if (!signal?.aborted && error instanceof ApiError && error.status === 404) setRead({ missing: true });
      else throw error;
    }
  }, [id, refreshProject]);
  function readInitialProject() {
    setRead(undefined);
    const signal = controller.current?.signal;
    void refresh().catch(error => { if (!signal?.aborted) setRead({ error: message(error) }); });
  }
  useEffect(() => {
    if (loading) return;
    const request = new AbortController();
    controller.current = request;
    void refresh().catch(error => { if (!request.signal.aborted) setRead({ error: message(error) }); });
    if (managed) void api<AgentProfile[]>('/api/agents', { signal: request.signal })
      .then(agents => { if (!request.signal.aborted) setAgents(agents); })
      .catch(() => {}); // Project inspection still works without the Agent catalog.
    return () => request.abort();
  }, [loading, managed, refresh]);

  if (read && !read.missing && !read.error && project && !project.removedAt) {
    return <ProjectDetailPage {...props} project={project} agents={agents} onRefresh={refresh} />;
  }
  return <main className="main-pane project-detail-page">
    <div className="projects-scroll"><div className="project-detail-content">
      <div className="project-detail-actions">
        {props.onMenu && <button type="button" className="secondary-button mobile-only" onClick={props.onMenu}>打开导航</button>}
        <button type="button" className="secondary-button" onClick={props.onBack}>返回项目列表</button>
      </div>
      <h1>项目详情</h1>
      {!read ? <p role="status">正在读取项目…</p>
        : read.error ? <>
          <p role="alert">读取项目失败：{read.error}</p>
          <button type="button" className="secondary-button" onClick={readInitialProject}>刷新状态</button>
        </> : <p role="alert">项目不存在或已删除。</p>}
    </div></div>
  </main>;
}

export default function App() {
  const shell = useMobileViewport();
  const [conversationDetailsOpen, setConversationDetailsOpen] = useState(false);
  const watchMode = new URLSearchParams(window.location.search).get('watch') === '1';
  const [page, setPage] = useState<Page>(() => readRoute().page);
  const [projectManage, setProjectManage] = useState(() => Boolean(readRoute().projectManage));
  const currentPage = useRef(page); currentPage.current = page;
  const currentUrl = useRef(window.location.pathname + window.location.search + window.location.hash);
  const filesDirty = useRef(false);
  const knowledgeDirty = useRef(false);
  const connectionsDraft = useRef<DraftAggregate>({ dirty: false, busy: false });
  const updateFilesDirty = useCallback((dirty: boolean) => { filesDirty.current = dirty; }, []);
  const updateKnowledgeDirty = useCallback((dirty: boolean) => { knowledgeDirty.current = dirty; }, []);
  const updateConnectionsDraft = useCallback((status: DraftAggregate) => { connectionsDraft.current = status; }, []);
  const allowNavigation = (next: Page) => {
    if ((currentPage.current === 'connections' || currentPage.current === 'api-resources') && next !== currentPage.current) {
      const status = connectionsDraft.current;
      if (status.busy) { window.alert('正在读取或保存，请稍候再离开。'); return false; }
      if (status.dirty) {
        if (!window.confirm('连接与工具设置有未保存的修改，确定放弃并离开？')) return false;
        connectionsDraft.current = { dirty: false, busy: false };
      }
    }
    if (currentPage.current === 'files' && next !== 'files' && filesDirty.current) {
      if (!window.confirm('Agent 配置有未保存的修改，确定放弃并离开？')) return false;
      filesDirty.current = false;
    }
    if (currentPage.current === 'knowledge' && next !== 'knowledge' && knowledgeDirty.current) {
      if (!window.confirm('知识提示词有未保存的修改，确定放弃并离开？')) return false;
      knowledgeDirty.current = false;
    }
    return true;
  };
  function navigate(next: Page, target?: Selection, replace = false, manage = false) {
    if (!allowNavigation(next)) return false;
    const selection = target ?? { sessionId: selected, projectId: selectedProject };
    const url = routeUrl(next, selection, '', manage);
    if (url !== currentUrl.current) window.history[replace ? 'replaceState' : 'pushState'](null, '', url);
    currentUrl.current = url;
    if (target) applySelection(target);
    currentPage.current = next;
    setPage(next); setProjectManage(manage); setSidebar(false); return true;
  }

  const [archiveDetail, setArchiveDetail] = useState<{ key: string; versionId?: string;
    meta: { sizeBytes?: number; bytesAdded?: number; createdAt: string } | null } | null>(null);

  const [baseConfig, setConfig] = useState<AppConfig | null>(null);
  const [modelRefresh, setModelRefresh] = useState(0);
  const [projectConfig, setProjectConfig] = useState<{ scope: string; config: AppConfig } | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const { projects, hasProjectIndex, resumeTimelines, wakingProjects, ensureProjectAwake, refreshProjects, refreshProject, enterProject, createProject, updateProject, deleteProject, createSandbox, restoreSandbox, releaseSandbox, resumeSandbox, checkpointSandbox, upgradeHarness, backupSandbox, archiveProject, restoreProject } = useProjects();
  const [selectedProject, setSelectedProject] = useState<string | null>(() => readRoute().explicit ? readRoute().projectId : localStorage.getItem('codex-project'));
  const [selected, setSelected] = useState<string | null>(() => readRoute().explicit ? readRoute().sessionId : localStorage.getItem('codex-session'));
  const archivedProjectAccess = useRef<string | null>(null);
  const [billingSelection, setBillingSelection] = useState<{ blockId: string; turnId: string; itemIds?: string[] } | null>(null);
  const [showBilling, setShowBilling] = useState(false);
  useEffect(() => { setBillingSelection(null); setConversationDetailsOpen(false); setShowBilling(false); }, [selected, selectedProject]);
  const [draftSettings, setDraftSettings] = useState<Settings | null>(null);
  const [draftAgentKind, setDraftAgentKind] = useState<AgentKind>('codex');
  const [draftPermissionModes, setDraftPermissionModes] = useState<Partial<Record<AgentKind, PermissionMode>>>({});
  useEffect(() => { setDraftPermissionModes({}); }, [selected, selectedProject]);
  const [claudeDraftModel, setClaudeDraftModel] = useState<{ model: string; modelEntryId: string } | null>(null);
  const [claudeDraftEffort, setClaudeDraftEffort] = useState<Settings['claudeEffort']>('default');
  const [attachments, setAttachments] = useState<{ path: string; name: string }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const scopedBootstrap = useRef(false);
  const bootstrapProject = useRef<ProjectSummary | null>(null);
  const [sidebar, setSidebar] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importNotice, setImportNotice] = useState('');
  useEffect(() => {
    if (!importNotice) return;
    const timer = window.setTimeout(() => setImportNotice(''), 5000);
    return () => window.clearTimeout(timer);
  }, [importNotice]);
  const [nativeImportOpen, setNativeImportOpen] = useState(false);
  const [openFile, setOpenFile] = useState<ProjectFileSelection | null>(null);
  const [sessionMenuOpen, setSessionMenuOpen] = useState<string | null>(null);
  const [conversationScope, setConversationScope] = useState<'recent' | 'project'>('recent');
  const [notifications, setNotifications] = useState<{ id: string; type: string; title: string; body: string; sessionId: string }[]>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifDot, setNotifDot] = useState(false);
  useEffect(() => {
    const poll = async () => {
      try { const data = await api<{ id: string; type: string; title: string; body: string; sessionId: string }[]>('/api/notifications'); setNotifications(data); setNotifDot(data.length > 0 && data[0].id !== localStorage.getItem('codex-last-notif')); }
      catch { /* ignore */ }
    };
    poll();
    const timer = setInterval(poll, 10_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!openFile) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpenFile(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [openFile]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const activeId = useRef(selected); activeId.current = selected;
  const activeProjectId = useRef(selectedProject); activeProjectId.current = selectedProject;
  const updateActivity = useCallback((batch: Pick<SessionActivityEntry, 'sessionId' | 'updatedAt'>[]) => {
    const times = new Map(batch.map(entry => [entry.sessionId, entry.updatedAt]));
    setSessions(current => {
      let changed = false;
      const next = current.map(item => {
        const updatedAt = times.get(item.id);
        if (!updatedAt || updatedAt <= item.updatedAt) return item;
        changed = true;
        return { ...item, updatedAt };
      });
      return changed ? next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : current;
    });
  }, []);
  const refreshSessions = useCallback(async () => {
    setSessions(await api<SessionSummary[]>('/api/sessions'));
  }, []);
  // Session mutations and runtime state also change project counts/status.
  const refreshWorkspace = useCallback(async () => {
    const [, projects] = await Promise.all([refreshSessions(), refreshProjects()]);
    return projects;
  }, [refreshSessions, refreshProjects]);
  const project = projects.find(item => item.id === selectedProject) ?? null;
  const wslExecutionUnavailable = project ? isWslExecutionUnavailable(project) : false;
  const hostProject = project?.hostExecution === 'connector';
  const connectorSession = hostProject || project?.centralRuntime === true;
  const modelBoxId = project?.sandbox?.creation ? undefined : project?.sandbox?.id;
  const modelScope = project ? JSON.stringify([project.id, project.centralRuntime, modelRefresh, modelBoxId ?? project.agentProfileId, project.sandbox?.status, project.sandbox?.generation,
    project.hostRuntime?.generation, project.hostRuntime?.engines, project.hostRuntime?.status]) : '';
  const modelProjectId = project?.id;
  const config = modelScope && projectConfig?.scope === modelScope ? projectConfig.config : baseConfig;
  const modelConfigPending = Boolean(modelScope && projectConfig?.scope !== modelScope);
  useEffect(() => {
    if (!modelProjectId || page !== 'chat' || wslExecutionUnavailable) return;
    const controller = new AbortController();
    void api<AppConfig>(`/api/config?projectId=${encodeURIComponent(modelProjectId)}`, { signal: controller.signal })
      .then(config => { if (!controller.signal.aborted) setProjectConfig({ scope: modelScope, config }); })
      .catch(error => { if (!controller.signal.aborted) setError(message(error)); });
    return () => controller.abort();
  }, [modelProjectId, modelScope, page, wslExecutionUnavailable]);

  const selectedSummary = sessions.find(item => item.id === selected);
  const [defectSource, setDefectSource] = useState<{ sessionId: string; reference: DefectReference } | null>(null);
  const defectProjectId = project?.type === 2 && project.requirementUrl ? project.id : null;
  useEffect(() => {
    if (!defectProjectId || !selected || page !== 'chat') return;
    const controller = new AbortController();
    api<DefectReference | null>(`${projectDefectsPath(defectProjectId)}/sessions/${encodeURIComponent(selected)}`,
      { signal: controller.signal }).then(reference => {
      if (!controller.signal.aborted) setDefectSource(reference ? { sessionId: selected, reference } : null);
    }).catch(() => {});
    return () => controller.abort();
  }, [defectProjectId, page, selected]);
  const defectReference = defectSource?.sessionId === selected ? defectSource?.reference : undefined;
  const managed = Boolean(baseConfig?.sandbox?.enabled);
  const projectReadOnly = Boolean(project && !managed && !project.workspaceId) || wslExecutionUnavailable || Boolean(project && !canEnterProject(project));
  const projectDeleting = project?.status === 'deleting';
  const entryProjectId = !loading && page === 'chat' && project && canEnterProject(project) ? project.id : null;
  const entry = useProjectEntry(entryProjectId, entryProjectId ?? '', enterProject, bootstrapProject.current);
  const [resumingProject, setResumingProject] = useState<string | null>(null);
  const sandboxView = managed && project ? projectSandboxActions(project) : null;
  const canResumeProject = Boolean(project && !projectReadOnly && !project.activeSessionId && sandboxView?.actions.some(action => action.id === 'resume'));
  useEffect(() => {
    if (!entryProjectId || sandboxView?.state !== 'processing') return;
    const controller = new AbortController();
    let reading = false;
    const timer = window.setInterval(() => {
      if (reading) return;
      reading = true;
      void enterProject(entryProjectId, controller.signal).catch(error => {
        if (!controller.signal.aborted) setError(message(error));
      }).finally(() => { reading = false; });
    }, 3_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [entryProjectId, sandboxView?.state, enterProject]);
  async function resumeCurrentProject() {
    if (!project || !canResumeProject || resumingProject) return;
    const id = project.id;
    setResumingProject(id);
    setError('');
    try { await resumeSandbox(id); }
    catch (error) { if (activeProjectId.current === id) setError(message(error)); }
    finally { setResumingProject(null); }
  }
  const historyReady = !project || (isProjectSandboxReady(project) && !entry.pending);
  const centralCodexError = project?.centralRuntime && !modelConfigPending && config?.codexModelError;
  const codexAvailable = config?.capabilities.codex !== false || Boolean(centralCodexError);
  const claudeAvailable = Boolean(config?.capabilities.claudeCode);
  const agentKind = selected ? selectedSummary?.agentKind ?? 'codex'
    : claudeAvailable && (!codexAvailable || draftAgentKind === 'claude-code') ? 'claude-code' : 'codex';
  const nativeTransport = !connectorSession && config?.capabilities.nativeWebSocket;
  const nativeEnabled = Boolean(nativeTransport && agentKind === 'codex' && selectedSummary?.settings.executionMode === 'sandbox');
  const nativeConnectEnabled = nativeEnabled && page === 'chat' && !sessions.find(item => item.id === selected)?.archivedAt && !projectReadOnly;
  const nativeHistoryManaged = nativeConnectEnabled && historyReady;
  const { session, setSession, connected: streamConnected, loadOlder, loadingOlder, loadingHistory } = useSessionStream({
    selected, enabled: !loading, historyReady, native: nativeEnabled, nativeHistoryManaged,
    pagedHistory: connectorSession || (agentKind === 'claude-code' && selectedSummary?.settings.executionMode === 'sandbox'),
    onState: async () => { await refreshWorkspace(); }, onError: setError,
  });
  const listedTitle = nativeEnabled ? sessions.find(item => item.id === selected)?.title : undefined;
  const resumeCommand = session?.id === selected ? terminalResumeCommand(project, session) : undefined;
  const boundHostClaude = hostProject && session?.agentKind === 'claude-code' && Boolean(session.threadId);
  const claudeTerminal = boundHostClaude ? session?.claudeTerminal : undefined;
  const claudeTerminalBlocked = boundHostClaude && (session?.historyError || claudeTerminal?.status !== 'idle');
  const terminateExternal = claudeTerminal?.status === 'occupied' ? claudeTerminal.terminateExternal : undefined;
  const sessionId = session?.id;
  const sessionTitle = session?.title;
  useEffect(() => {
    if (!sessionId || sessionId !== selected || listedTitle === undefined || sessionTitle === listedTitle) return;
    setSession(current => current?.id === selected && current.title !== listedTitle
      ? { ...current, title: listedTitle } : current);
  }, [listedTitle, selected, sessionId, sessionTitle, setSession]);
  const fileProjectId = session?.projectId;
  const fileWorkingDirectory = session?.settings.workingDirectory;
  const openConversationFile = useCallback((file: FileSelection) => {
    if (fileProjectId && fileWorkingDirectory !== undefined) {
      setOpenFile({ ...file, projectId: fileProjectId, workingDirectory: fileWorkingDirectory });
    }
  }, [fileProjectId, fileWorkingDirectory]);
  const native = useNativeSession({ selected, enabled: !loading && nativeConnectEnabled && historyReady, session, setSession, onError: setError });
  const connected = nativeEnabled ? native.connected : streamConnected;
  const liveListSession = session?.id === selected && !session.historyError && session.status !== 'unknown'
    && (connected || !selectedSummary?.threadId) ? session : null;
  useEffect(() => {
    if (session?.id && session.updatedAt) updateActivity([{ sessionId: session.id, updatedAt: session.updatedAt }]);
  }, [session?.id, session?.updatedAt, updateActivity]);
  const onUserInputAnswered = useCallback((updated: Session) => {
    setSession(current => current?.id === updated.id ? updated : current);
  }, [setSession]);
  const { prompt, setPrompt, setSessionDraft, moveToSession } = usePromptDraft(
    selected ? `session:${selected}` : `project:${selectedProject ?? ''}:new`,
  );
  const validCodexDraft = draftSettings && (!config?.modelOptions || config.modelOptions.some(option =>
    option.id === draftSettings.modelEntryId && option.model === draftSettings.model));
  const baseSettings = !project?.centralRuntime && config && draftSettings && !validCodexDraft
    ? { ...draftSettings, model: config.defaults.model, modelEntryId: config.defaults.modelEntryId }
    : draftSettings || config?.defaults;
  const validClaudeDraft = claudeDraftModel && config?.claudeModelOptions?.some(option => option.id === claudeDraftModel.modelEntryId);
  const storedSettings = session?.settings || (baseSettings && project ? { ...baseSettings, executionMode: project.executionMode, workingDirectory: project.workingDirectory, networkAccessEnabled: draftSettings?.networkAccessEnabled ?? true } : baseSettings);
  const centralCodex = project?.centralRuntime && agentKind === 'codex';
  const codexOptions = centralCodex ? (modelConfigPending ? [] : config?.modelOptions ?? []) : config?.modelOptions;
  const legacyId = storedSettings?.modelEntryId;
  const legacyChoices = centralCodex && (!legacyId || legacyId === 'agent-codex' || /^native-codex-[0-9a-f]{64}$/.test(legacyId))
    ? codexOptions?.filter(option => option.model === storedSettings?.model && (legacyId !== 'agent-codex' || option.channelId === 'agent'))
    : undefined;
  const settings = storedSettings && effectiveSettings({
    ...storedSettings,
    ...(legacyChoices?.length === 1 && { modelEntryId: legacyChoices[0].id }),
    ...(!selected && { permissionMode: storedSettings.executionMode === 'sandbox'
      || hostProject && agentKind === 'claude-code' && config?.capabilities.claudePermissionModes
      ? draftPermissionModes[agentKind] : undefined }),
    ...(!selected && agentKind === 'claude-code' && {
      ...((validClaudeDraft ? claudeDraftModel : null) ?? config?.claudeDefaults ?? { model: '', modelEntryId: undefined }),
      claudeEffort: claudeDraftEffort,
    }),
  });
  const modelUnavailable = centralCodex && (modelConfigPending || Boolean(centralCodexError) || !codexOptions?.some(option =>
    option.id === settings?.modelEntryId && option.model === settings.model));
  function refreshRejectedModel(err: unknown, id = selected) {
    if (!centralCodex || !selectionCurrent(id) || !(err instanceof ApiError)
      || !['CODEX_MODEL_UNAVAILABLE', 'CODEX_MODELS_UNAVAILABLE'].includes(err.code ?? '')) return false;
    // Keep the submitted default as a draft so a refreshed default cannot replace it.
    if (!id && settings) setDraftSettings(settings);
    setModelRefresh(value => value + 1);
    return true;
  }
  const permissionLabel = permissionModeLabels[normalizePermissionMode(settings?.permissionMode, agentKind) ?? 'default'];
  const executionAccessLabel = settings?.executionMode === 'sandbox' ? 'Sandbox · ' + permissionLabel
    : hostProject ? agentKind === 'claude-code' && config?.capabilities.claudePermissionModes ? 'WSL · ' + permissionLabel : 'WSL'
      : settings?.sandboxMode === 'read-only' ? '只读沙箱' : settings?.sandboxMode === 'workspace-write' ? '工作区可写' : '完全访问';
  const visibleSessions = selectedProject ? sessions.filter(item => item.projectId === selectedProject) : [];
  const activeSessions = visibleSessions.filter(item => !isArchived(item));
  const archivedSessions = visibleSessions.filter(isArchived).sort((left, right) => Date.parse(archivedAt(right)) - Date.parse(archivedAt(left)));
  const recentSessions = sessions.filter(item => !isArchived(item) && projects.some(project => project.id === item.projectId
    && project.name.trim().toLowerCase() !== 'system'
    && (project.status ?? (project.archivedAt ? 'archived' : 'active')) === 'active'))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 50);
  const projectName = (id: string | undefined) => {
    const owner = projects.find(item => item.id === id && !item.archivedAt);
    return owner ? projectDisplayName(owner) : undefined;
  };
  const systemManagement = page === 'harness' || page === 'images' || page === 'sandboxes' || page === 'connections' || page === 'api-resources' || page === 'skills' || page === 'files' || page === 'favorites' || page === 'memory' || page === 'knowledge' || page === 'reports';
  const needsProject = !session && !project;
  const sandboxNotReady = Boolean(managed && project && !isProjectSandboxReady(project));
  const waking = Boolean(project && (wakingProjects.includes(project.id) || (project.sandboxOperation?.kind === 'resume' && project.sandboxOperation.status === 'running')));
  const sandboxBlocked = sandboxNotReady && !waking && !(project && canAutoResumeProject(project));
  const environmentPending = sandboxNotReady && (waking || resumingProject === project?.id || sandboxView?.state === 'processing' || !entry.error && entry.pending);
  const running = session?.status === 'running';
  const lastTaskNotification = session?.agentKind === 'claude-code'
    ? session.turns.filter(turn => turn.turnOrigin === 'task_notification').at(-1) : undefined;
  const taskRevision = JSON.stringify([streamConnected, session?.status, lastTaskNotification?.id, lastTaskNotification?.completedAt]);
  const subagentSessionId = page === 'chat' && !watchMode && session?.id === selected
    && session?.threadId ? session.id : null;
  const subagentHistory = useSubagentConversations(subagentSessionId, running, !sandboxNotReady);
  // Native failed turns are execution history rather than user-visible chat.
  // `clientFailure` is injected below only for this browser page's failed POST.
  const conversationTurns = session?.turns ?? [];
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => markPageLoad('shellPaintMs'));
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (loading || !selected || session?.id !== selected || loadingHistory || !historyReady
      || (nativeHistoryManaged && !native.connected && !conversationTurns.length)) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        markPageLoad('historyPaintMs', selected);
        if (!nativeConnectEnabled || native.connected) completePageLoad(selected);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, selected, session?.id, loadingHistory, historyReady, nativeHistoryManaged, nativeConnectEnabled, native.connected, conversationTurns.length]);
  const archivedSession = Boolean((session ?? selectedSummary)?.archivedAt);
  const claudeReattachUnavailable = archivedSession ? '会话已归档，请取消归档后再接回网页'
    : projectReadOnly ? '项目当前只读，暂时无法接回网页'
    : busy ? '正在处理会话操作，请稍候'
    : running ? '会话运行中，暂时无法接回网页'
    : !terminateExternal || session?.historyError ? '请在本机退出此会话，再回到网页继续' : undefined;
  const sandbox = settings?.executionMode === 'sandbox';
  const localReadOnly = Boolean(settings && !hostProject && (!managed || !sandbox) && (project || selected));
  function applySelection(target: Selection) {
    if (target.sessionId !== activeId.current || target.projectId !== activeProjectId.current) {
      setImportNotice('');
      setSession(null); setDraftSettings(null); setClaudeDraftModel(null); setClaudeDraftEffort('default'); setAttachments([]); setOpenFile(null);
    }
    activeId.current = target.sessionId; activeProjectId.current = target.projectId;
    setSelected(target.sessionId); setSelectedProject(target.projectId); setError('');
  }
  useEffect(() => {
    const update = async () => {
      const url = window.location.pathname + window.location.search + window.location.hash;
      if (url === currentUrl.current) return;
      const route = readRoute();
      if (!allowNavigation(route.page)) { window.history.replaceState(null, '', currentUrl.current); return; }
      currentUrl.current = url; currentPage.current = route.page; setPage(route.page); setSidebar(false);
      if (loading) return; // Bootstrap resolves the latest URL after loading project/session records.
      setProjectManage(Boolean(route.projectManage));
      let projectList = projects;
      if (!route.projectManage && !hasProjectIndex) {
        try { projectList = await refreshProjects(); }
        catch (error) { if (currentUrl.current === url) setError(message(error)); return; }
        if (currentUrl.current !== url || window.location.pathname + window.location.search + window.location.hash !== url) return;
      }
      const target = resolveSelection(route, sessions, projectList);
      applySelection(target); setError(target.error ?? '');
      if (target.error && route.page === 'chat') navigate('projects', { sessionId: null, projectId: null }, true);
      if (!target.error) {
        const canonical = routeUrl(route.page, target, route.hashSearch, route.projectManage);
        window.history.replaceState(null, '', canonical); currentUrl.current = canonical;
      }
    };
    window.addEventListener('popstate', update); window.addEventListener('hashchange', update);
    return () => { window.removeEventListener('popstate', update); window.removeEventListener('hashchange', update); };
  }, [loading, sessions, projects, hasProjectIndex, refreshProjects]);
  useEffect(() => {
    if (selectedProject) localStorage.setItem('codex-project', selectedProject); else localStorage.removeItem('codex-project');
  }, [selectedProject]);
  useEffect(() => {
    // A background chat still holds a WebSocket. Refresh its project status so
    // completion in another tab disables the connection and its reconnect loop.
    let reading = false, alive = true;
    const refresh = () => {
      if (reading || (document.hidden && !nativeConnectEnabled)) return;
      reading = true;
      void (async () => {
        const latest = await refreshWorkspace();
        const current = latest.find(project => project.id === activeProjectId.current);
        if (alive && nativeConnectEnabled && current && canEnterProject(current)) await native.renewLease();
      })().catch(() => {}).finally(() => { reading = false; });
    };
    const onVisible = () => { if (!document.hidden) refresh(); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    const timer = setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [refreshWorkspace, nativeConnectEnabled, native.renewLease]);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    let scopedRoute: string | undefined;
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const foregroundUrl = document.visibilityState === 'visible' && !('wasDiscarded' in document && document.wasDiscarded)
      && (navigation?.type === 'navigate' || navigation?.type === 'reload') ? window.location.href : null;
    scopedBootstrap.current = false;
    markPageLoad('bootstrapStartedMs');
    const configRequest = api<AppConfig>('/api/config', { signal: controller.signal });
    const sessionsRequest = api<SessionSummary[]>('/api/sessions', { signal: controller.signal });
    const projectRequest = sessionsRequest.then(async list => {
      const route = readRoute();
      const savedSessionId = !route.explicit ? localStorage.getItem('codex-session') : null;
      const preferredSession = list.find(item => item.id === (route.sessionId ?? savedSessionId));
      const projectId = route.projectId ?? preferredSession?.projectId
        ?? (!route.explicit ? localStorage.getItem('codex-project') : null);
      if (route.page === 'chat' && !route.invalid && projectId) {
        try {
          const project = await enterProject(projectId, controller.signal);
          // Validate the target without waiting for unrelated Sandbox observations.
          // A changed URL or an invalid saved project still uses full selection.
          if ((route.explicit || canEnterProject(project)) && JSON.stringify(readRoute()) === JSON.stringify(route)) {
            scopedBootstrap.current = true;
            bootstrapProject.current = project;
            scopedRoute = JSON.stringify(route);
            return [project];
          }
        } catch (error) { if (controller.signal.aborted) throw error; }
      }
      return refreshProjects();
    });
    Promise.all([configRequest, sessionsRequest, projectRequest]).then(async ([nextConfig, list, projectList]) => {
      if (!alive) return;
      if (scopedRoute && scopedRoute !== JSON.stringify(readRoute())) {
        scopedBootstrap.current = false;
        bootstrapProject.current = null;
        projectList = await refreshProjects();
      }
      if (!alive) return; setConfig(nextConfig); setSessions(list); setError('');
      const route = readRoute();
      const target = resolveSelection(route, list, projectList);
      setPageLoadSession(target.sessionId);
      markPageLoad('bootstrapReadyMs');
      applySelection(target); setError(target.error ?? '');
      const nextPage = !target.projectId && route.page === 'chat' ? 'projects' : route.page;
      currentPage.current = nextPage; setPage(nextPage); setProjectManage(Boolean(route.projectManage));
      if (!target.error) {
        // Check the original link before a saved selection at "/" becomes a project URL.
        if (foregroundUrl === window.location.href && document.visibilityState === 'visible' && route.explicit && route.page === 'chat') {
          const project = projectList.find(item => item.id === target.projectId);
          const session = list.find(item => item.id === target.sessionId);
          if (project && canAutoResumeProject(project) && !session?.archivedAt) wakeOnActivity(project);
        }
        const url = routeUrl(nextPage, target, route.hashSearch, route.projectManage);
        window.history.replaceState(null, '', url); currentUrl.current = url;
      }
    }).catch(err => { if (alive) { pageLoadFailure('bootstrap', 'failed'); setError(message(err)); } }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; controller.abort(); };
  }, []);
  useEffect(() => {
    if (loading || entry.pending || !scopedBootstrap.current) return;
    scopedBootstrap.current = false;
    void refreshProjects().catch(() => {});
  }, [loading, entry.pending, refreshProjects]);
  const canPage = Boolean(session?.historyNextCursor && session.hasMore !== false);
  const { scrollArea, followOutput, onScroll, loadOlderTurns, failed: olderFailed } =
    useConversationScroll(`${page}/${selected}`, !!session?.turns.length && session.id === selected, canPage && !loadingOlder, loadOlder);
  useEffect(() => { if (!loading && page === 'chat' && !window.matchMedia('(pointer: coarse)').matches) textarea.current?.focus(); }, [loading, page, selectedProject, selected]);
  useEffect(() => { if (textarea.current) { textarea.current.style.height = 'auto'; textarea.current.style.height = `${Math.min(textarea.current.scrollHeight, 180)}px`; } }, [prompt]);
  function wakeOnActivity(target: ProjectSummary | undefined) {
    if (!target || !isCellboxProject(target) || !target.sandbox || target.sandbox.creation || !canEnterProject(target)) return;
    const joining = target.sandboxOperation?.kind === 'resume' && target.sandboxOperation.status === 'running';
    if (!isProjectSandboxReady(target) && !canAutoResumeProject(target) && !joining && target.sandbox.status !== 'unknown') return;
    void ensureProjectAwake(target.id).catch(error => {
      if (currentPage.current === 'chat' && activeProjectId.current === target.id) setError(message(error));
    });
  }
  const lastTypingWake = useRef('');
  function editPrompt(value: string) {
    setPrompt(value);
    // Waking the Box refreshes the catalog. Preserve the model shown when typing began.
    if (value.trim() && !selected && centralCodex && !modelConfigPending && !draftSettings && settings?.model)
      setDraftSettings(settings);
    if (!value.trim() || !project || archivedSession || projectReadOnly || localReadOnly) return;
    const box = project.sandbox;
    if (!box || sandboxBlocked || waking) return;
    const key = JSON.stringify([project.id, selected, box.id, box.status, box.generation, box.pausedAt]);
    if (lastTypingWake.current === key) return;
    lastTypingWake.current = key;
    wakeOnActivity(project);
  }
  function selectSession(id: string | null, wake = true) {
    const projectId = id ? sessions.find(item => item.id === id)?.projectId ?? selectedProject : selectedProject;
    const target = projects.find(item => item.id === projectId);
    if (target && !canEnterProject(target) && !canReadArchivedWslProject(target) && archivedProjectAccess.current !== target.id) {
      setError('项目未处于使用中状态，请先在项目管理中恢复。');
      navigate('projects', { projectId: null, sessionId: null });
      return;
    }
    const chosen = sessions.find(item => item.id === id);
    if (navigate('chat', { sessionId: id, projectId }) && wake && !chosen?.archivedAt) wakeOnActivity(target);
  }
  function openProject(id: string, allowArchived = false) {
    const target = projects.find(item => item.id === id);
    const status = target?.status ?? (target?.archivedAt ? 'archived' : 'active');
    if (target && status !== 'active' && !canReadArchivedWslProject(target) && !(allowArchived && status === 'archived')) {
      setError('项目未处于使用中状态，请先在项目管理中恢复。');
      navigate('projects', { projectId: null, sessionId: null });
      return;
    }
    archivedProjectAccess.current = target?.status === 'archived' ? id : null;
    if (navigate('chat', { projectId: id, sessionId: null })) wakeOnActivity(target);
  }
  function openDefects(projectId: string) {
    navigate('defects', { projectId, sessionId: null });
  }

  function returnToChat() {
    const target = projects.find(item => item.id === selectedProject);
    if (target && !canEnterProject(target) && !canReadArchivedWslProject(target) && archivedProjectAccess.current !== target.id) {
      const active = projects.find(canEnterProject);
      navigate('chat', { projectId: active?.id ?? null, sessionId: null });
      return;
    }
    navigate('chat');
  }
  function selectionCurrent(sessionId = selected) {
    return currentPage.current === 'chat' && activeProjectId.current === selectedProject && activeId.current === sessionId;
  }
  async function ensureSession(): Promise<Session> {
    if (project?.executionMode === 'sandbox') await ensureProjectAwake(project.id);
    if (!selectionCurrent()) throw new Error('已离开当前会话');
    if (session?.id === selected) return session;
    if (selected) return api<Session>(`/api/sessions/${encodeURIComponent(selected)}`);
    if (!project) throw new Error('请先创建或选择一个项目');
    if (projectReadOnly) throw new Error('项目当前只读，不能创建会话。');
    if (modelConfigPending) throw new Error('项目 Agent 配置尚未加载');
    if (!codexAvailable && !claudeAvailable) throw new Error('请先为项目 Agent 配置执行引擎');
    const createKey = `cocell-host-session-create:${project.id}:${agentKind}`;
    const clientRequestId = connectorSession ? sessionStorage.getItem(createKey) || crypto.randomUUID() : undefined;
    if (clientRequestId) sessionStorage.setItem(createKey, clientRequestId);
    const created = await api<Session>('/api/sessions', { method: 'POST', body: JSON.stringify({ projectId: project.id, agentKind, settings, ...(clientRequestId && { clientRequestId }) }) });
    if (clientRequestId) sessionStorage.removeItem(createKey);
    if (selectionCurrent()) {
      moveToSession(created.id);
      navigate(currentPage.current, { sessionId: created.id, projectId: project.id }, true); setSession(created);
    }
    await refreshWorkspace(); return created;
  }
  async function send() {
    if (!prompt.trim() || modelUnavailable || busy || claudeTerminalBlocked || archivedSession || projectReadOnly || localReadOnly || needsProject || sandboxBlocked || (!selected && (modelConfigPending || !codexAvailable && !claudeAvailable)) || !config || (selected && !selectedSummary && !session)) return;
    const submittedPrompt = prompt.trim();
    const submittedImages = attachments.map(attachment => attachment.path);
    let target: Session | null = null;
    setBusy(true); setError('');
    try {
      target = await ensureSession();
      if (!selectionCurrent(target.id)) return;
      if (nativeTransport && target.agentKind !== 'claude-code' && target.settings.executionMode === 'sandbox') {
        await native.waitUntilConnected(target.id);
        if (!selectionCurrent(target.id)) return;
        await native.send(submittedPrompt, submittedImages);
      } else if (target.agentKind === 'claude-code' || connectorSession) await submitIdentifiedTurn(target.id, submittedPrompt, submittedImages, target.agentKind ?? 'codex');
      else await api(`/api/sessions/${target.id}/turns`, { method: 'POST', body: JSON.stringify({ prompt: submittedPrompt, images: submittedImages }) });
      setSessionDraft(target.id, '');
      if (selectionCurrent(target.id)) { setAttachments([]); }
      await refreshWorkspace();
    } catch (err) {
      if (!selectionCurrent(target?.id ?? selected)) return;
      const reason = message(err);
      if (refreshRejectedModel(err, target?.id ?? selected)) {
        setError('消息未发送。请确认模型后再发送。');
        return;
      }
      if (hostProject && target?.agentKind === 'claude-code' && err instanceof ApiError
        && (err.code === 'SESSION_ACTIVE' || err.code === 'ACTIVITY_UNKNOWN')) {
        setError(reason);
        return;
      }
      // Keep the submission visible in browser memory when the response is lost or
      // rejected; the server outcome may be uncertain until history is refreshed.
      if (target && !(nativeTransport && target.agentKind !== 'claude-code' && target.settings.executionMode === 'sandbox')) {
        const failedAt = new Date().toISOString();
        const failedId = `client-failure-${crypto.randomUUID()}`;
        setSession(current => {
          const base = current?.id === target!.id ? current : target!;
          if (base.turns.some(turn => turn.id === failedId)) return base;
          return { ...base, turns: [...base.turns, {
            id: failedId, clientFailure: true, prompt: submittedPrompt, images: submittedImages,
            status: 'failed', items: [], error: reason, startedAt: failedAt, completedAt: failedAt,
          }] };
        });
      }
      setError(reason);
    } finally { setBusy(false); }
  }
  async function stop() { if (!session || (projectReadOnly && !projectDeleting)) return; setBusy(true); try { if (nativeEnabled && !projectDeleting) await native.stop(); else await api(`/api/sessions/${session.id}/stop`, { method: 'POST' }); } catch (err) { setError(message(err)); } finally { setBusy(false); } }
  async function reattachClaude() {
    if (!session || !terminateExternal || claudeReattachUnavailable) return;
    if (!window.confirm('结束正在使用此会话的本机 Claude 进程，并在网页继续？')) return;
    const id = session.id;
    setBusy(true); setError('');
    try {
      const result = await api<Pick<Session, 'claudeTerminal'>>(`/api/sessions/${id}/claude-reattach`, {
        method: 'POST', body: JSON.stringify({ terminateExternal }),
      });
      if (selectionCurrent(id)) setSession(current => current?.id === id ? { ...current, ...result } : current);
    } catch (err) { if (selectionCurrent(id)) setError(message(err)); }
    finally { setBusy(false); }
  }
  async function watchContinue(prompt = '继续') {
    if (!session || modelUnavailable || busy || claudeTerminalBlocked || archivedSession || projectReadOnly || localReadOnly) return;
    setBusy(true); setError('');
    try {
      if (project?.executionMode === 'sandbox') await ensureProjectAwake(project.id);
      if (!selectionCurrent()) return;
      if (nativeEnabled) {
        await native.waitUntilConnected(session.id);
        if (selectionCurrent()) await native.send(prompt, []);
      }
      else if (session.agentKind === 'claude-code' || connectorSession) await submitIdentifiedTurn(session.id, prompt, [], session.agentKind ?? 'codex');
      else await api(`/api/sessions/${session.id}/turns`, { method: 'POST', body: JSON.stringify({ prompt, images: [] }) });
      await refreshWorkspace();
    }
    catch (err) { refreshRejectedModel(err); setError(message(err)); } finally { setBusy(false); }
  }
  const answerNativeInput = useCallback(async (request: import('../protocol/user-input-types').UserInputRequest, _answer: string, answers: string[]) => {
    if (!nativeEnabled || projectReadOnly) throw new Error('项目当前只读，不能提交会话回答。');
    if (request.id.startsWith('request_user_input:')) await native.waitUntilConnected();
    await native.answer(request.id, request.questions, answers);
  }, [nativeEnabled, projectReadOnly, native.waitUntilConnected, native.answer]);
  async function patchSession(id: string, body: { settings?: Partial<Settings>; title?: string }) {
    try {
      return await api<Session>(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    } catch (err) {
      refreshRejectedModel(err, id);
      throw err;
    }
  }
  async function updateSessionSettings(patch: Partial<Settings>) {
    if (!settings || busy || running || archivedSession || projectReadOnly || localReadOnly || (selected && !session)) throw new Error('当前无法修改会话设置，请等待会话就绪。');
    setBusy(true);
    try {
      if (session) {
        const id = session.id;
        const updated = await patchSession(id, { settings: patch });
        if (activeId.current === id) setSession(updated);
        if (nativeTransport && updated.agentKind !== 'claude-code' && updated.settings.executionMode === 'sandbox') { await native.waitUntilConnected(); await native.refreshConnection(); }
      } else if (agentKind === 'claude-code') {
        if (patch.model && patch.modelEntryId) setClaudeDraftModel({ model: patch.model, modelEntryId: patch.modelEntryId });
        if (patch.claudeEffort !== undefined) setClaudeDraftEffort(patch.claudeEffort);
      } else setDraftSettings({ ...settings, ...patch });
      if (centralCodex && patch.model) setError('');
    } finally { setBusy(false); }
  }
  const uploadDisabled = connectorSession || busy || running || archivedSession || projectReadOnly || localReadOnly || needsProject || sandboxBlocked || (!selected && (modelConfigPending || !codexAvailable && !claudeAvailable)) || !config || Boolean(selected && !selectedSummary && !session);

  function transferImages(event: React.ClipboardEvent | React.DragEvent) {
    const data = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
    const files = data.files.length ? Array.from(data.files)
      : Array.from(data.items, item => item.getAsFile()).filter((file): file is File => file !== null);
    const images = files.filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    void upload(images);
  }

  async function upload(files: File[]) {
    if (!files.length || uploadDisabled) return;
    if (files.some(file => file.type.startsWith('image/') && !imageTypes.includes(file.type))) { setError('仅支持 PNG、JPEG 和 WebP 图片'); return; }
    if (files.length + attachments.length > 5) { setError('每条消息最多添加 5 张图片。'); return; }
    if (files.some(file => file.size === 0 || file.size > 10 * 1024 * 1024)) { setError('图片大小须在 1 字节到 10 MB 之间。'); return; }
    setBusy(true); setError('');
    let targetId = selected;
    try {
      const current = await ensureSession();
      targetId = current.id;
      const uploaded: { path: string; name: string }[] = [];
      for (const file of files) {
        if (!selectionCurrent(targetId)) return;
        const data = new FormData();
        data.append('image', file);
        uploaded.push(await api<{ path: string; name: string }>(`/api/sessions/${current.id}/images`, { method: 'POST', body: data }));
      }
      if (selectionCurrent(targetId)) setAttachments(prev => [...prev, ...uploaded]);
    }
    catch (err) { if (selectionCurrent(targetId)) setError(message(err)); } finally { setBusy(false); if (fileInput.current) fileInput.current.value = ''; }
  }
  async function saveSettings(next: Settings, title: string) {
    if (projectDeleting) throw new Error('项目正在删除，不能修改设置。');
    const { permissionMode, ...otherSettings } = next;
    if (session) {
      const patch = session.agentKind === 'claude-code'
        ? permissionMode !== session.settings.permissionMode ? { permissionMode } : undefined
        : next;
      const updated = await patchSession(session.id, { settings: patch, title: title.trim() || session.title });
      if (activeId.current === session.id) {
        setSession(updated);
        if (nativeConnectEnabled && historyReady && !loading) {
          await native.waitUntilConnected(session.id);
          await native.refreshConnection();
        }
      }
    } else {
      setDraftPermissionModes(current => ({ ...current, [agentKind]: permissionMode }));
      if (agentKind === 'codex') setDraftSettings(otherSettings);
    }
    if (centralCodex && next.model) setError('');
    await refreshWorkspace(); setSettingsOpen(false);
  }
  async function deleteSession() {
    if (!session || running || projectReadOnly) return; setBusy(true); try { await api(`/api/sessions/${session.id}`, { method: 'DELETE' }); selectSession(null, false); await refreshWorkspace(); setSettingsOpen(false); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  async function archiveSessionById(id: string) {
    if (projectReadOnly) return;
    setBusy(true); setError('');
    try { await api(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) }); await refreshWorkspace(); }
    catch (err) { setError(`归档会话失败：${message(err)}`); }
    finally { setBusy(false); }
  }
  async function changeSessionArchived() {
    if (!session || running || busy || projectReadOnly) return;
    const archived = isArchived(session);
    setBusy(true); setError('');
    try {
      const updated = await api<Session>(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ archived: !archived }) });
      if (activeId.current === session.id) setSession(updated);
      await refreshWorkspace();
    } catch (err) { setError(`${archived ? '取消归档' : '归档'}会话失败：${message(err)}`); }
    finally { setBusy(false); }
  }
  const contextUsage = session?.contextUsage;
  const suggestions = [
    ...(project?.requirementUrl
      ? [{ icon: 'code' as const, title: '阅读需求并产出技术方案', description: '阅读飞书需求，结合业务模块和实际代码整理技术方案。', text: requirementPrompt(project) }]
      : sandbox ? [] : [{ icon: 'code' as const, title: '了解这个项目', text: '阅读当前项目，介绍目录结构、技术栈和核心流程。' }]),
    taskCoordinatorSuggestion,
    ...(sandbox
      ? [{ icon: 'folder' as const, title: '查看工作区', text: '查看当前 Sandbox 工作目录的文件，并介绍已有项目；如果目录为空，告诉我。' }]
      : [
        { icon: 'terminal' as const, title: '检查代码质量', text: '检查当前项目的代码，找出潜在 bug，说明原因并提出修复建议。' },
        { icon: 'branch' as const, title: '梳理当前改动', text: '查看当前 Git 改动，总结修改内容，并检查是否有遗漏。' },
      ]),
  ];

  if (watchMode && page === 'chat' && !wslExecutionUnavailable) return <WatchView session={session} onSessionUpdate={setSession} onNativeAnswer={nativeEnabled && !projectReadOnly ? answerNativeInput : undefined} projectName={project ? projectDisplayName(project) : undefined} busy={busy} modelUnavailable={modelUnavailable} readOnly={projectReadOnly} allowStopWhileReadOnly={projectDeleting} onStop={() => void stop()} onRetry={() => void watchContinue(turnPrompt(session))} onOpenPhone={() => { const url = routeUrl('chat', { sessionId: selected, projectId: selectedProject }); window.location.assign(url); }} />;
  return <div className={`app-shell${page === 'chat' ? ' chat-shell' : ''}`} ref={shell}>
    {sidebar && <button className="sidebar-backdrop" aria-label="关闭导航" onClick={() => setSidebar(false)} />}
    <aside className={`sidebar ${sidebar ? 'open' : ''}`}>
      <div className="brand"><Mark small /><strong>CoCell</strong><span className="demo-tag">WEB</span><button className="icon-button mobile-only" onClick={() => setSidebar(false)} aria-label="关闭导航"><Icon name="close" /></button></div>
      <div className="workspace-switcher" role="tablist" aria-label="工作区域"><button role="tab" aria-selected={!systemManagement} className={!systemManagement ? 'selected' : ''} onClick={() => navigate('chat')}>工作台</button><button role="tab" aria-selected={systemManagement} className={systemManagement ? 'selected' : ''} onClick={() => navigate(managed ? 'sandboxes' : 'favorites')}>系统管理</button></div>
      {!systemManagement ? <><button className="new-session" disabled={busy || projectDeleting || wslExecutionUnavailable || Boolean(project && !managed && !project.workspaceId)} onClick={() => project ? selectSession(null) : navigate('projects')}><Icon name="plus" />新建会话<span>↗</span></button><div className="sidebar-label">当前项目</div><ProjectPicker projects={projects} selected={selectedProject} onSelect={openProject} /><button className={`sandbox-nav ${page === 'projects' ? 'active' : ''}`} aria-current={page === 'projects' ? 'page' : undefined} onClick={() => navigate('projects')}><Icon name="folder" />项目管理</button><div className="conversation-tabs" role="tablist" aria-label="对话范围"><button role="tab" aria-selected={conversationScope === 'recent'} className={conversationScope === 'recent' ? 'selected' : ''} onClick={() => setConversationScope('recent')}>最近对话</button><button role="tab" aria-selected={conversationScope === 'project'} className={conversationScope === 'project' ? 'selected' : ''} onClick={() => setConversationScope('project')}>项目会话</button></div><ConversationList onActivity={updateActivity} items={conversationScope === 'recent' ? recentSessions : activeSessions} archivedItems={conversationScope === 'project' ? archivedSessions : undefined} selected={selected} liveSession={liveListSession} projectName={conversationScope === 'recent' ? projectName : undefined} emptyMessage={conversationScope === 'recent' ? '还没有最近对话。' : project ? '此项目还没有会话。' : '请先选择项目。'} busy={busy || projectDeleting} menuOpen={sessionMenuOpen} onMenuOpen={setSessionMenuOpen} onSelect={selectSession} onArchive={id => void archiveSessionById(id)} /></> : <><div className="sidebar-label">系统管理</div>{managed && <><button className={`sandbox-nav ${page === 'sandboxes' ? 'active' : ''}`} aria-current={page === 'sandboxes' ? 'page' : undefined} onClick={() => navigate('sandboxes')}><Icon name="panel" />沙箱管理</button><button className={`sandbox-nav ${page === 'images' ? 'active' : ''}`} aria-current={page === 'images' ? 'page' : undefined} onClick={() => navigate('images')}><Icon name="branch" />镜像管理</button><button className={`sandbox-nav ${page === 'harness' ? 'active' : ''}`} aria-current={page === 'harness' ? 'page' : undefined} onClick={() => navigate('harness')}><Icon name="code" />Harness 管理</button><button className={`sandbox-nav ${page === 'connections' ? 'active' : ''}`} aria-current={page === 'connections' ? 'page' : undefined} onClick={() => navigate('connections')}><Icon name="globe" />连接与凭据</button><button className={`sandbox-nav ${page === 'api-resources' ? 'active' : ''}`} aria-current={page === 'api-resources' ? 'page' : undefined} onClick={() => navigate('api-resources')}><Icon name="globe" />API 资源</button><button className={`sandbox-nav ${page === 'skills' ? 'active' : ''}`} aria-current={page === 'skills' ? 'page' : undefined} onClick={() => navigate('skills')}><Icon name="folder" />Skill 管理</button><button className={`sandbox-nav ${page === 'files' ? 'active' : ''}`} aria-current={page === 'files' ? 'page' : undefined} onClick={() => navigate('files')}><Icon name="code" />Agent 管理</button></>}<button className={`sandbox-nav ${page === 'favorites' ? 'active' : ''}`} aria-current={page === 'favorites' ? 'page' : undefined} onClick={() => navigate('favorites')}><Icon name="bookmark" />收藏文件</button>{managed && <><button className={`sandbox-nav ${page === 'memory' ? 'active' : ''}`} aria-current={page === 'memory' ? 'page' : undefined} onClick={() => navigate('memory')}><Icon name="chat" />记忆</button></>}<button className={`sandbox-nav ${page === 'knowledge' ? 'active' : ''}`} aria-current={page === 'knowledge' ? 'page' : undefined} onClick={() => navigate('knowledge')}><Icon name="folder" />知识库</button>{managed && <><button className={`sandbox-nav ${page === 'reports' ? 'active' : ''}`} aria-current={page === 'reports' ? 'page' : undefined} onClick={() => { navigate('reports'); setSidebar(false); }}><Icon name="chat" />工作报告</button></>}</>}
      <div className="sidebar-footer"><button type="button" onClick={() => {
        const unsaved = filesDirty.current || knowledgeDirty.current || connectionsDraft.current.dirty || attachments.length > 0;
        if (unsaved && !window.confirm('有未保存的修改或已添加的图片，刷新可能丢失这些内容。确定刷新页面？')) return;
        window.location.reload();
      }}><Icon name="refresh" size={16} />刷新页面</button><div className="runtime-label"><span className={config ? 'connection-dot' : 'offline-dot'} />{config ? `CoCell Agent · ${config.codexVersion}` : '正在连接服务'}<span>TS</span></div></div>
    </aside>
    {page === 'reports' ? <ReportsPage onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} /> : page === 'knowledge' ? <KnowledgePage onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} onDirtyChange={updateKnowledgeDirty} /> : page === 'favorites' ? <FavoritesPage onMenu={() => setSidebar(true)} onOpenFile={favorite => {
      setOpenFile({ path: favorite.path, projectId: favorite.projectId, workingDirectory: favorite.workingDirectory });
    }} /> : page === 'memory' ? <MemoryPage onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} /> : page === 'images' ? <ImagesPage onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} /> : page === 'harness' ? <HarnessPage onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} /> : (page === 'connections' || page === 'api-resources') ? <ConnectionsPage resourcePage={page === 'api-resources'} onResourcePage={show => navigate(show ? 'api-resources' : 'connections')} onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} onStatusChange={updateConnectionsDraft} /> : page === 'skills' ? <SkillsPage onMenu={() => setSidebar(true)} /> : page === 'files' ? <AgentManagement projects={projects} onMenu={() => setSidebar(true)} onDirtyChange={updateFilesDirty} /> : page === 'defects' && project && defectProjectId ? <ProjectDefects key={project.id} project={project}
      onBack={() => navigate('chat', { projectId: project.id, sessionId: null })} onMenu={() => setSidebar(true)}
      onOpenSession={async id => {
        await refreshWorkspace();
        if (currentPage.current === 'defects' && activeProjectId.current === project.id)
          navigate('chat', { projectId: project.id, sessionId: id });
      }} /> : page === 'projects' && projectManage && selectedProject ? <ProjectManagement managed={managed} key={selectedProject} id={selectedProject}
        project={project} loading={loading} refreshProject={refreshProject} sessions={sessions} resumeTimeline={resumeTimelines[selectedProject]}
        onUpdate={updateProject} onDelete={deleteProject} onCreateSandbox={createSandbox} onRestoreSandbox={restoreSandbox}
        onReleaseSandbox={releaseSandbox} onResumeSandbox={resumeSandbox} onCheckpointSandbox={checkpointSandbox}
        onUpgradeHarness={upgradeHarness} onBackupSandbox={backupSandbox} onArchiveProject={archiveProject} onRestoreProject={restoreProject}
        onOpenProject={openProject} onOpenSession={selectSession} onOpenDefects={openDefects} onOpenFile={setOpenFile}
        onMenu={() => setSidebar(true)} onBack={() => navigate('projects', { sessionId: null, projectId: null })} />
      : page === 'projects' || page === 'defects' ? <ProjectsPage projects={projects} resumeTimelines={resumeTimelines} config={config} loading={loading} onRefresh={refreshProjects} onCreate={createProject} onUpdate={updateProject} onDelete={deleteProject} onCreateSandbox={createSandbox} onRestoreSandbox={restoreSandbox} onRestoreProject={restoreProject} onReleaseSandbox={releaseSandbox} onResumeSandbox={resumeSandbox} onCheckpointSandbox={checkpointSandbox} onUpgradeHarness={upgradeHarness} onBackupSandbox={backupSandbox} onArchiveProject={archiveProject} onOpenProject={id => openProject(id, true)}
        onManageProject={id => navigate('projects', { sessionId: null, projectId: id }, false, true)} onOpenDefects={openDefects} onViewBackup={(key, versionId, meta) => setArchiveDetail({ key, versionId, meta })} onMenu={() => setSidebar(true)} onBack={returnToChat} /> : page === 'sandboxes' ? <SandboxManager config={config} onOpenProject={openProject} onOpenSession={selectSession} onMenu={() => setSidebar(true)} onBack={() => navigate('chat')} />
      : project && wslExecutionUnavailable ? <WslProjectWorkspace project={project} onMenu={() => setSidebar(true)}
        onManage={() => navigate('projects', { sessionId: null, projectId: project.id }, false, true)} />
      : <main className='main-pane'>
	      <header className='topbar'><button className='icon-button mobile-only' aria-label='打开导航' onClick={() => setSidebar(true)}><Icon name='menu' /></button><div className='breadcrumbs'><span title={project ? projectDisplayName(project) : undefined}>{project ? projectDisplayName(project) : (settings ? basename(settings.workingDirectory) : 'CoCell')}</span><span className='slash'>/</span><strong>{session?.title || '新建会话'}</strong></div><div className='topbar-actions'>
        {session && resumeCommand && <CopyTerminalResumeCommand key={'terminal-resume:' + session.id + ':' + session.threadId} command={resumeCommand}
          onError={() => { if (selectionCurrent(session.id)) setError('复制终端恢复命令失败，请检查剪贴板权限后重试。'); }} />}
        {session?.id === selected && session?.agentKind === 'claude-code' &&
          <ClaudeBackgroundTasks key={'background:' + session.id} sessionId={session.id} revision={taskRevision} />}
        {subagentSessionId && session && <SubagentHistoryButton key={subagentSessionId} sessionId={subagentSessionId}
          history={subagentHistory} ready={!sandboxNotReady}
          projectId={session.settings.executionMode === 'sandbox' ? session.projectId : undefined}
          workingDirectory={session.settings.workingDirectory} onOpenFile={openConversationFile} />}
        {project?.hostExecution === 'connector' && <button type="button" className="secondary-button" disabled={projectReadOnly || modelConfigPending || !codexAvailable && !claudeAvailable} onClick={() => setNativeImportOpen(true)}>导入对话</button>}{defectProjectId && <button type="button" className="icon-button mobile-only" aria-label={defectReference ? '返回缺陷列表' : '缺陷列表'} onClick={() => openDefects(defectProjectId)}><Icon name="form" /></button>}{project?.executionMode === 'sandbox' && <button className='icon-button project-status-shortcut' aria-label='项目进展' title='打开 PROJECT_STATUS.md' disabled={projectDeleting} onClick={() => setOpenFile({ projectId: project.id, workingDirectory: project.workingDirectory, path: `${project.workingDirectory.replace(/\/+$/, '')}/PROJECT_STATUS.md` })}><Icon name='folder' size={16} /><span>项目进展</span></button>}<button className={`icon-button mobile-only ${conversationDetailsOpen ? 'pressed' : ''}`} aria-label='对话详情' aria-expanded={conversationDetailsOpen} aria-controls='conversation-details' onClick={() => setConversationDetailsOpen(!conversationDetailsOpen)}><Icon name='panel' /></button>{agentKind !== 'claude-code' && <button className={'icon-button ' + (showBilling ? 'pressed' : '')} aria-label='费用估算' aria-expanded={showBilling} disabled={!session} onClick={() => setShowBilling(!showBilling)}><svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'><path d='M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6'/></svg></button>}<div className='notif-bell-wrapper'><button className='icon-button notif-bell' aria-label='消息通知' onClick={() => { setNotifOpen(!notifOpen); if (notifDot && notifications.length > 0) { localStorage.setItem('codex-last-notif', notifications[0].id); setNotifDot(false); } }}>{notifDot && <span className='notif-dot' />}<svg width='18' height='18' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'><path d='M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9'/><path d='M10.3 21a1.94 1.94 0 0 0 3.4 0'/></svg></button>{notifOpen && <><button className='session-menu-backdrop' onClick={() => setNotifOpen(false)} /><div className='notif-dropdown'><div className='notif-dropdown-header'>消息通知</div><div className='notif-dropdown-body'>{notifications.length === 0 ? <p className='notif-empty'>暂无消息</p> : notifications.slice(0, 20).map(n => <button key={n.id} className='notif-item' onClick={() => { setNotifOpen(false); selectSession(n.sessionId); }}><span className={'notif-type-badge ' + ('turn')}>{n.type === 'turn_completed' ? '完成' : n.type === 'turn_failed' ? '失败' : '停止'}</span><span className='notif-title'>{n.title}</span><span className='notif-body'>{n.body}</span></button>)}</div></div></>}</div></div></header>
      {error && <div className="error-banner" role="alert"><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="关闭错误"><Icon name="close" size={15} /></button></div>}
      {session?.historyError && <div className="error-banner" role="status">{session.historyError}</div>}
      {(modelUnavailable && !modelConfigPending || project?.centralRuntime && modelConfigPending && error) && <div className="error-banner" role="alert">
        <span>{modelConfigPending ? '项目模型配置尚未加载' : centralCodexError ? centralCodexError.error : settings?.model ? '当前模型不可用，请重新选择模型' : '请选择 Codex 模型'}</span>
        <button type="button" onClick={() => { setError(''); setModelRefresh(value => value + 1); }}>刷新模型</button>
      </div>}
      {subagentHistory.error && !sandboxNotReady && <div className="error-banner" role="status">子代理对话暂时无法加载，正在自动重试。</div>}
      <div id="conversation-details" className={`conversation-details${conversationDetailsOpen ? ' open' : ''}`}>
      {project && <div className="project-context"><strong>{projectDisplayName(project)}</strong>{project.archivedAt && <span>已归档 · 仅从已归档页签进入</span>}<span>共享项目工作区 · 独立会话上下文</span>{project.requirementUrl ? <><a href={project.requirementUrl} target="_blank" rel="noopener noreferrer">飞书需求 ↗</a>{defectReference && <a href={defectReference.url} target="_blank" rel="noopener noreferrer">缺陷 #{defectReference.id} ↗</a>}{defectProjectId && <button type="button" className="secondary-button" onClick={() => openDefects(defectProjectId)}>{defectReference ? '返回缺陷列表' : '缺陷列表'}</button>}{project.requirementStatus && <span className="project-context-status">飞书项目：{project.requirementStatus}</span>}</> : <span>未关联飞书需求</span>}</div>}
      {session && <div className="session-context"><span>对话开始于 <time dateTime={session.startedAt}>{dateTime(session.startedAt)}</time></span>{isArchived(session) && <span>归档于 <time dateTime={archivedAt(session)}>{dateTime(archivedAt(session))}</time></span>}</div>}
      <div className="mobile-conversation-settings mobile-only"><button onClick={() => setSettingsOpen(true)} disabled={!settings || busy || projectDeleting}><Icon name="settings" size={16} />对话设置</button><span>{contextUsage ? `上下文 ${contextUsage.inputTokens.toLocaleString()} tokens` : '上下文将在首次模型响应后显示'}</span></div>
      </div>
      {projectDeleting && <div className="session-archive-notice" role="status">项目正在删除，当前项目已锁定为只读。</div>}
      {importNotice && <div className="project-run-note" role="status">{importNotice}</div>}
      {archivedSession && <div className="session-archive-notice" role="status">此会话已归档。如需继续工作，请先取消归档。</div>}
      {project?.hostExecution === 'connector' && project.hostRuntime?.status !== 'online' && <div className="project-run-note" role="status">Connector {project.hostRuntime?.status === 'revoked' ? '已撤销' : '离线'}，原生历史与执行暂不可用。</div>}
      {localReadOnly && <div className="project-run-note" role="status">当前会话只读。请在已登记的 Host 工作区{managed && '或 Sandbox 项目'}中创建会话。<button onClick={() => navigate('projects')}>打开项目管理 ↗</button></div>}
      {needsProject && <div className="project-run-note">先创建或选择项目，再开始新的会话。<button onClick={() => navigate('projects')}>打开项目管理 ↗</button></div>}
      <div className="content-layout">{session && showBilling && <button className="billing-backdrop mobile-only" aria-label="关闭费用估算" onClick={() => setShowBilling(false)} />}{session && showBilling && <BillingRail sessionId={session.id} turns={conversationTurns} selectedBlockId={billingSelection?.blockId} onSelectBlock={(blockId, turnId, itemIds) => {
        const targetId = blockId.endsWith(':input') ? itemIds?.at(-1) : itemIds?.[0];
        setBillingSelection({ blockId, turnId, itemIds: targetId ? [targetId] : [] });
        followOutput.current = false;
        const target = document.getElementById(`turn-${turnId}-item-${targetId}`);
        const card = target?.querySelector<HTMLDetailsElement>('details.tool-card') ?? target?.closest('details');
        if (card) card.open = true;
        target?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      }} />}<section className="conversation">
        <div className="conversation-scroll" ref={scrollArea} onScroll={onScroll} style={{ overflowAnchor: 'none' }}>
          <div className="conversation-content">
          {canPage && <div className="history-pager"><button disabled={loadingOlder} onClick={() => void loadOlderTurns()}>{loadingOlder ? '加载中…' : olderFailed ? '加载失败，重试' : '加载更早消息'}</button></div>}
          {(!conversationTurns.length && loadingHistory || (nativeHistoryManaged && !native.connected && !conversationTurns.length)) && (session?.threadId || nativeHistoryManaged) ? <div className="history-loading" role="status">正在加载历史消息…</div> : !conversationTurns.length ? <div className="welcome"><div className="welcome-eyebrow"><span className="connection-dot" />YOUR WORKSPACE, WITH AN AGENT</div><Mark /><h1>一起，把想法变成代码。</h1><p>{sandbox ? <>CoCell 在独立的 Sandbox 环境中阅读、编写和运行代码。<br />本项目的会话共享文件和已安装工具，可以继续已有工作或克隆仓库。</> : <>让 CoCell 阅读项目、编写代码、执行代码。<br />从一个任务开始，所有进展都在这里。</>}</p><div className="suggestions">{suggestions.map(item => <button key={item.title} onClick={() => { editPrompt(item.text); textarea.current?.focus(); }}><Icon name={item.icon} size={20} /><strong>{item.title}</strong><span>{"description" in item ? item.description : item.text}</span><span className="suggestion-arrow">↗</span></button>)}</div></div> : session && <ConversationHistory session={session} latestProgress={project?.coordinator?.latestProgress} billingSelection={billingSelection} projectReadOnly={projectReadOnly} subagents={subagentHistory.agents} onUserInputAnswered={onUserInputAnswered} onNativeAnswer={nativeEnabled && !projectReadOnly ? answerNativeInput : undefined} onOpenFile={openConversationFile} />}
        {nativeEnabled && native.queuedSubmissions.length > 0 && <section className="user-input-card" aria-label="待执行消息">
          <header><strong>待执行消息</strong><span>{native.queuedSubmissions.length}</span></header>
          <ol>{native.queuedSubmissions.map(item => <li key={item.id}>
            <p>{item.input.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n')}</p>
            {item.input.filter(part => part.type === 'localImage' || part.type === 'image').map((part, index) => <span key={index}>附件 {part.path ? basename(part.path) : index + 1}</span>)}
          </li>)}</ol>
        </section>}
        </div>
        </div>
        <div className="composer-area">{claudeTerminalBlocked && <div className="project-entry-status" role="status">
          <strong>{session?.historyError ? 'Claude 原生历史暂不可用'
            : claudeTerminal?.status === 'occupied' ? '本机终端正在使用这个会话' : '无法确认 Claude 终端占用状态'}</strong>
          {claudeReattachUnavailable ? <span>{claudeReattachUnavailable}</span>
            : <button type="button" onClick={() => void reattachClaude()}>结束本机 Claude 进程并接回网页</button>}
        </div>}{sandboxNotReady && <div className={`project-entry-status${entry.error ? ' is-error' : ''}`} role="status" aria-live="polite">
          {environmentPending ? <><span className="spinner" aria-hidden="true" /><span>{project?.sandboxOperation?.kind === 'resume' || project?.sandbox?.status === 'paused' ? '正在恢复环境' : '正在准备环境'}，可以先输入任务…</span></>
            : <><span>{project && canAutoResumeProject(project) ? '环境已暂停，输入任务时会自动恢复。' : entry.error || '环境暂不可用，请重新读取状态。'}</span>{canResumeProject && <button disabled={entry.pending || Boolean(resumingProject)} onClick={() => void resumeCurrentProject()}>恢复运行</button>}<button onClick={entry.retry}>重新读取状态</button><button onClick={() => navigate('projects')}>项目管理</button></>}
        </div>}{project && <ResumeTimeline timeline={resumeTimelines[project.id]} />}<div className={`composer ${running ? 'is-running' : ''}`}
          onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
          onDrop={transferImages}
        >{attachments.length > 0 && <div className="attachments">{attachments.map((item, index) => <span key={item.path}><Icon name="attach" size={13} />{item.name}<button aria-label={`移除 ${item.name}`} onClick={() => setAttachments(items => items.filter((_, i) => i !== index))}><Icon name="close" size={12} /></button></span>)}</div>}<textarea ref={textarea} onPaste={transferImages} disabled={busy || archivedSession || projectReadOnly || localReadOnly} aria-label="任务描述" placeholder={archivedSession ? '会话已归档，取消归档后可继续对话…' : running ? '追加消息到当前任务…' : '描述任务，或提出一个问题…'} value={prompt} rows={1} onChange={event => editPrompt(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && (!window.matchMedia('(pointer: coarse)').matches || event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }} /><div className="composer-toolbar"><div className="composer-options"><input ref={fileInput} type="file" accept={imageTypes.join(',')} multiple hidden onChange={event => void upload(Array.from(event.target.files ?? []))} /><button className="icon-button" aria-label="添加图片" title={connectorSession ? "此会话暂仅支持文字" : "添加图片"} disabled={uploadDisabled} onClick={() => fileInput.current?.click()}><Icon name="plus" size={20} /></button>{(claudeAvailable || agentKind === 'claude-code') && <label className="agent-picker"><select aria-label="执行引擎" value={agentKind} disabled={Boolean(selected) || busy || archivedSession || projectReadOnly || localReadOnly} onChange={event => setDraftAgentKind(event.target.value as AgentKind)}>{(codexAvailable || agentKind === 'codex') && <option value="codex">Codex</option>}{(claudeAvailable || agentKind === 'claude-code') && <option value="claude-code">Claude Code</option>}</select></label>}{agentKind === 'codex' ? <ModelPicker key={selected || selectedProject || "new"} strict={centralCodex} model={settings?.model || (centralCodex ? '' : DEFAULT_MODEL)} modelEntryId={settings?.modelEntryId} modelOptions={codexOptions} effort={settings?.modelReasoningEffort || "medium"} models={config?.models} defaults={config?.defaults} fastMode={settings?.fastMode || false} disabled={!settings || modelConfigPending || busy || running || archivedSession || projectReadOnly || localReadOnly || Boolean(selected && !session)} onSettingsChange={updateSessionSettings} /> : <ModelPicker key={selected || selectedProject || "new-claude"} model={settings?.model || ''} modelEntryId={settings?.modelEntryId} modelOptions={config?.claudeModelOptions ?? []} isClaude effort={settings?.modelReasoningEffort || "medium"} claudeEffort={settings?.claudeEffort} defaults={config?.claudeDefaults && settings ? { ...settings, ...config.claudeDefaults, claudeEffort: "default" } : undefined} disabled={!settings || modelConfigPending || busy || running || archivedSession || projectReadOnly || localReadOnly || Boolean(selected && !session)} onSettingsChange={updateSessionSettings} />}</div><button className="send-button" aria-label={running ? '追加消息' : '发送任务'} title={running ? '追加消息 (Enter)' : '发送任务 (Enter)'} disabled={busy || Boolean(modelUnavailable || claudeTerminalBlocked) || archivedSession || projectReadOnly || localReadOnly || needsProject || sandboxBlocked || (!selected && (modelConfigPending || !codexAvailable && !claudeAvailable)) || !config || !prompt.trim() || Boolean(selected && !selectedSummary && !session)} onClick={() => void send()}>{busy ? <span className="spinner" /> : <Icon name="arrow" size={20} />}</button>{running && <button className="send-button stop-button" aria-label="停止任务" title="停止任务" disabled={busy || (projectReadOnly && !projectDeleting)} onClick={() => void stop()}><Icon name="stop" size={18} /></button>}</div></div><div className="composer-meta"><button onClick={() => setSettingsOpen(true)} disabled={!settings || busy || projectDeleting}><Icon name="folder" size={12} /><span>{settings ? basename(settings.workingDirectory) : '工作目录'}</span><span className="meta-dot">·</span><span>{executionAccessLabel}</span></button><span title="最近一次已完成模型请求的输入 token 数；下一次模型响应后更新。">{contextUsage ? `上下文 ${contextUsage.inputTokens.toLocaleString()} tokens${contextUsage.cachedInputTokens !== undefined ? ` · 缓存 ${contextUsage.cachedInputTokens.toLocaleString()}` : ''}` : '上下文将在首次模型响应后显示'}</span></div></div>
      </section></div>
    </main>}
    {archiveDetail && <ArchiveViewer archiveKey={archiveDetail.key} versionId={archiveDetail.versionId} archiveMeta={archiveDetail.meta} onClose={() => setArchiveDetail(null)} />}
    {openFile && <WorkspaceFileView file={openFile} onOpenFile={setOpenFile} onClose={() => setOpenFile(null)} />}
    {nativeImportOpen && project?.hostExecution === 'connector' && <NativeConversationImport key={project.id} project={project} engines={[...(codexAvailable ? ['codex' as const] : []), ...(claudeAvailable ? ['claude-code' as const] : [])]} onClose={() => setNativeImportOpen(false)} onImported={async (first, complete, existing) => {
      await refreshWorkspace();
      if (!complete || activeProjectId.current !== project.id) return;
      if (!navigate('chat', { projectId: project.id, sessionId: first.id })) return;
      if (existing) setImportNotice(`已在项目 ${projectDisplayName(project)} 的会话 ${first.title} 中打开`);
      else setSession(first);
      setNativeImportOpen(false);
    }} />}
    {settingsOpen && settings && !projectDeleting && <SettingsModal agentKind={agentKind} project={project} readOnly={projectReadOnly || archivedSession || Boolean(selected && !session) || Boolean(centralCodex && modelConfigPending)} settings={settings} session={session} config={config} onClose={() => setSettingsOpen(false)} onSave={saveSettings} onDelete={deleteSession} />}
  </div>;
}

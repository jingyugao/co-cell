import type { PairingCodeGrant } from '../../../protocol/runtime-connector';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import { api, ApiError } from '../../lib/api';
import { ResumeRequestError } from '../../lib/project-resume';
import { routeUrl } from '../../lib/navigation';
import ImagePicker from '../images/ImagePicker';
import { useEffect, useRef, useState } from 'react';
import type { AppConfig, ProjectSummary, ProjectType } from '../../../protocol/types';
import { projectDisplayName } from '../../../util/project-types';
import { canEnterProject } from '../../../util/project-sandbox';
import type { ProjectValues, ProjectUpdate, ProjectResumeTimeline as ResumeTimelineState } from './useProjects';
import { groupArchivedProjectsByWeek } from './project-groups';
import { ProjectListRow } from './ProjectListRow';
import { formatProjectBackupDate, hostConnectionLabel } from './ProjectStatusBadges';
import { projectLifecycleStatus, projectPrimaryAction, type ProjectPrimaryAction } from './project-primary-action';
import './ProjectsPage.css';

type Props = {
  projects: ProjectSummary[];
  resumeTimelines?: Record<string, ResumeTimelineState>;
  config: AppConfig | null;
  loading: boolean;
  onRefresh: () => Promise<unknown>;
  onCreate: (values: ProjectValues) => Promise<ProjectSummary>;
  onUpdate: (id: string, values: ProjectUpdate) => Promise<ProjectSummary>;
  onDelete: (id: string) => Promise<void>;
  onCreateSandbox: (id: string) => Promise<ProjectSummary>;
  onRestoreSandbox: (id: string, imageVersionId?: string) => Promise<ProjectSummary>;
  onRestoreProject: (id: string, imageVersionId?: string) => Promise<ProjectSummary>;
  onReleaseSandbox: (id: string) => Promise<ProjectSummary>;
  onResumeSandbox: (id: string) => Promise<ProjectSummary>;
  onUpgradeHarness: (id: string) => Promise<ProjectSummary>;
  onBackupSandbox: (id: string) => Promise<ProjectSummary>;
  onCheckpointSandbox: (id: string) => Promise<ProjectSummary>;
  onArchiveProject: (id: string, options?: { useExistingBackup?: boolean }) => Promise<ProjectSummary>;
  onOpenProject: (id: string) => void;
  onManageProject?: (id: string) => void;
  onOpenDefects?: (id: string) => void;
  onViewBackup?: (archiveKey: string, versionId: string | undefined,
    meta: { sizeBytes?: number; bytesAdded?: number; createdAt: string }) => void;
  onMenu: () => void;
  onBack: () => void;
  /** Used by the archive route and component tests; the product default is active. */
  initialView?: 'active' | 'completed' | 'archived';
};

const DAY = 24 * 60 * 60 * 1000;
const duration = (value: number | undefined, fallback: string) => value == null ? fallback : value % DAY === 0 ? `${value / DAY} 天` : value % (60 * 60 * 1000) === 0 ? `${value / (60 * 60 * 1000)} 小时` : fallback;

function compareProjectsByCreation(a: ProjectSummary, b: ProjectSummary) {
  const aCreatedAt = Date.parse(a.createdAt);
  const bCreatedAt = Date.parse(b.createdAt);
  const aTimestamp = Number.isFinite(aCreatedAt) ? aCreatedAt : Number.NEGATIVE_INFINITY;
  const bTimestamp = Number.isFinite(bCreatedAt) ? bCreatedAt : Number.NEGATIVE_INFINITY;
  if (aTimestamp !== bTimestamp) return aTimestamp > bTimestamp ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function ProjectForm({ agents, busy, onSubmit, onCancel }: {
  agents: AgentProfile[];
  busy: boolean;
  onSubmit: (values: ProjectValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [agentId, setAgentId] = useState('default');
  const [image, setImage] = useState<{ imageId: string; imageVersionId: string }>();
  const [type, setType] = useState<ProjectType>(1);
  const [error, setError] = useState('');
  const feishu = type === 2;
  const automaticName = feishu;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  return <form className="project-form" aria-label="创建项目" onKeyDown={event => {
    if (event.key === 'Escape' && !busy) { event.preventDefault(); onCancel(); }
  }} onSubmit={async event => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!feishu && !trimmedName) { setError('请输入项目名称。'); input.current?.focus(); return; }
    if (feishu && !url.trim()) { setError('飞书项目必须绑定飞书需求。'); return; }
    if (feishu && url.trim()) {
      try { const parsed = new URL(url.trim()); if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error(); }
      catch { setError('请输入有效的 HTTP 或 HTTPS 需求链接。'); return; }
    }
    setError('');
    try { await onSubmit({ name: automaticName ? '' : trimmedName, requirementUrl: feishu ? url.trim() : null, type, ...(agentId !== 'default' ? {agentProfileId:agentId} : {}), ...image }); }
    catch (err) { setError(err instanceof Error ? err.message : '保存失败，请重试。'); }
  }}>
    <label>项目类型<select value={type} disabled={busy} onChange={event => { const next = Number(event.target.value) as ProjectType; setType(next); if (next === 3 && !name.trim()) setName('本周项目'); }}><option value={1}>普通项目</option><option value={2}>飞书项目</option><option value={3}>本周项目</option></select></label>
    <label>项目名称<input ref={input} required={!automaticName} maxLength={100} value={automaticName ? '' : name} disabled={busy || automaticName} placeholder={automaticName ? '自动使用飞书需求名称' : type === 3 ? '例如：本周重点事项' : '例如：订单系统改造'} onChange={event => setName(event.target.value)} /></label>
    {feishu && <label>飞书需求链接<input type="url" required maxLength={4096} value={url} disabled={busy} placeholder="https://…" onChange={event => setUrl(event.target.value)} /></label>}
    <label>项目 Agent<select value={agentId} disabled={busy} onChange={e=>setAgentId(e.target.value)}>
      {agents.length ? agents.map(a=><option key={a.id} value={a.id}>{a.name}{a.release ? ` · ${a.release.digest.slice(0, 19)}` : ''}</option>) : <option value="default">默认 Agent</option>}
    </select></label>
    <ImagePicker disabled={busy} onChange={setImage} />
    <p className="project-form-hint">飞书项目自动读取需求名称；本周项目按周归类，已存在时会提示。创建后立即进入项目，可以先输入任务，环境会在后台准备。</p>
    {error && <p className="project-error" role="alert">{error}</p>}
    <div className="project-form-actions"><button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>取消</button><button type="submit" className="primary-button" disabled={busy}>{busy ? automaticName ? '正在读取飞书需求并创建…' : '创建中…' : '创建项目'}</button></div>
  </form>;
}

function DeletingProjectRow({ project, onRetry }: { project: ProjectSummary; onRetry: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const operation = project.sandboxOperation?.kind === 'delete' ? project.sandboxOperation : undefined;
  const detail = operation?.status === 'running' ? operation.phase
    : operation?.status === 'failed' ? operation.error || '删除失败，可以重试。'
      : operation?.status === 'unknown' ? operation.error || '删除结果待确认，可以重试。'
        : '正在删除项目…';
  return <div className="project-deleting-row" aria-label={`${projectDisplayName(project)}，删除中`}>
    <div><strong>{projectDisplayName(project)}</strong><span role={operation?.status === 'failed' ? 'alert' : 'status'}>{detail}</span></div>
    <button className="secondary-button" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await onRetry(project.id); } catch { /* The refreshed project row displays the delete failure. */ }
      finally { setBusy(false); }
    }}>{busy ? '重试中…' : '重试删除'}</button>
  </div>;
}

function ManagedProjectRow({ project, agents, detailsOpen, onOpenDetails, onOpenProject, onManageProject, onOpenDefects,
  onRefresh, onUpdate, onDelete, onResumeSandbox, onCreateSandbox, onRestoreSandbox, onRestoreProject, onStatus }: Pick<Props,
  'onOpenProject' | 'onManageProject' | 'onOpenDefects' | 'onRefresh' | 'onUpdate' | 'onDelete' | 'onResumeSandbox' | 'onCreateSandbox' | 'onRestoreSandbox' | 'onRestoreProject'> & {
  project: ProjectSummary;
  agents: AgentProfile[];
  detailsOpen: boolean;
  onOpenDetails: (id: string) => void;
  onStatus: (name: string, status: 'active' | 'completed') => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const { id, name, latestBackup } = project;
  const status = projectLifecycleStatus(project);
  const action = projectPrimaryAction(project);
  const canOpen = !project.removedAt && canEnterProject(project);
  const deletion = project.sandboxOperation?.kind === 'delete' ? project.sandboxOperation : undefined;
  const deletionError = deletion?.status === 'failed' || deletion?.status === 'unknown' ? deletion.error : undefined;

  async function run(label: string, operation: () => Promise<unknown>, changesBox = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (err) {
      const unknown = changesBox && (err instanceof ResumeRequestError ? err.outcome === 'unknown'
        : !(err instanceof ApiError) || err.code === 'UNKNOWN_OUTCOME' || err.code === 'TRANSPORT');
      setError(unknown ? `${label}结果待确认，请刷新项目状态。`
        : `${label}失败：${err instanceof Error ? err.message : '请重试。'}`);
    }
    finally { pending.current = false; setBusy(false); }
  }

  function changeStatus(next: 'active' | 'completed') {
    return run(next === 'active' ? '恢复使用中' : '标记完成', async () => {
      await onUpdate(id, { status: next });
      onStatus(name, next);
    });
  }

  function primaryAction(selected: Exclude<ProjectPrimaryAction, 'open' | 'review'>) {
    if (pending.current || selected !== action) return;
    switch (selected) {
      case 'resume':
        void run('恢复运行', () => onResumeSandbox(id), true);
        break;
      case 'create':
        void run(project.sandbox?.creation ? '重试创建' : '新建 Sandbox', () => onCreateSandbox(id), true);
        break;
      case 'restore':
        if (!latestBackup) return;
        if (!window.confirm(`将使用 ${formatProjectBackupDate(latestBackup.createdAt)} 的最新备份恢复项目。该时间之后未备份的文件和对话上下文可能无法恢复。恢复会创建新的 Sandbox 和新的挂载盘，原挂载盘保留；服务进程需要重新启动。`)) return;
        if (status === 'archived') void run('恢复项目', () => onRestoreProject(id), true);
        else void run('从备份恢复', () => onRestoreSandbox(id), true);
        break;
      case 'reactivate':
        void changeStatus('active');
        break;
    }
  }

  function deleteCompletedProject() {
    if (status !== 'completed' || pending.current) return;
    if (!window.confirm('删除后项目会从列表移除。系统会先将工作区磁盘数据备份到 S3，备份成功后才清理 Sandbox、挂载盘、会话和项目。运行中的 Sandbox 会先暂停。删除不会使用旧备份兜底；如果当前环境无法生成最新备份（例如已释放环境），删除会失败并保留项目。确认删除？')) return;
    void run('删除项目', () => onDelete(id));
  }

  const details = detailsOpen ? <>
    {onManageProject && <a className="secondary-button" href={routeUrl('projects', { projectId: id, sessionId: null }, '', true)}
      onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onManageProject(id);
      }}>项目详情</a>}
    {canOpen && action !== 'open' && <button type="button" className="secondary-button" onClick={() => onOpenProject(id)}>进入项目</button>}
    <button type="button" className="secondary-button" disabled={busy} onClick={() => void run('刷新状态', onRefresh)}>刷新状态</button>
    {canOpen && project.type === 2 && project.requirementUrl && onOpenDefects &&
      <button type="button" className="secondary-button" onClick={() => onOpenDefects(id)}>缺陷列表</button>}
    {canOpen && <button type="button" className="secondary-button" disabled={busy} onClick={() => void changeStatus('completed')}>标记已完成</button>}
    {status === 'completed' && <button type="button" className="secondary-button" disabled={busy} onClick={deleteCompletedProject}>删除</button>}
  </> : undefined;

  return <ProjectListRow project={project} agents={agents} busy={busy} error={error || deletionError} details={details}
    onOpenWorkspace={onOpenProject} onOpenDetails={onOpenDetails} onPrimaryAction={primaryAction} />;
}

export default function ProjectsPage({ projects, config, loading, onRefresh, onCreate, onUpdate, onDelete,
  onCreateSandbox, onRestoreSandbox, onRestoreProject, onResumeSandbox, onOpenProject, onManageProject, onOpenDefects, onMenu, onBack,
  initialView = 'active' }: Props) {
  const canCreate = config?.sandbox?.enabled === true;
  const [grant, setGrant] = useState<PairingCodeGrant>();
  useEffect(() => {
    if (!grant) return;
    const timer = window.setTimeout(() => setGrant(undefined), Math.max(0, Date.parse(grant.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [grant]);
  const [creating, setCreating] = useState(false);
  const [agents,setAgents] = useState<AgentProfile[]>([]);
  useEffect(() => {
    if (!canCreate) return;
    const controller = new AbortController();
    void api<AgentProfile[]>('/api/agents', { signal: controller.signal })
      .then(setAgents)
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Agent 列表读取失败'); });
    return () => controller.abort();
  }, [canCreate]);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<'active' | 'completed' | 'archived'>(initialView);
  const [detailsId, setDetailsId] = useState<string>();
  const [message, setMessage] = useState('');
  const activeTab = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState('');
  const createButton = useRef<HTMLButtonElement>(null);
  const isDeleting = (project: ProjectSummary) => project.status === 'deleting';
  const deletingProjects = projects.filter(isDeleting);
  const visibleDeletingProjects = deletingProjects.filter(project => `${project.id} ${project.name} ${project.requirementUrl ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  const activeCount = projects.filter(project => projectLifecycleStatus(project) === 'active').length;
  const completedCount = projects.filter(project => projectLifecycleStatus(project) === 'completed').length;
  const archivedCount = projects.filter(project => projectLifecycleStatus(project) === 'archived').length;
  const inView = projects.filter(project => projectLifecycleStatus(project) === view);
  const visible = inView.filter(project => `${project.id} ${project.name} ${project.requirementUrl ?? ''} ${project.sandbox?.id ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  if (view === 'active') visible.sort(compareProjectsByCreation);
  const archivedGroups = view === 'archived' ? groupArchivedProjectsByWeek(visible) : [];
  const stopCreating = () => { setCreating(false); setTimeout(() => createButton.current?.focus(), 0); };
  useEffect(() => {
    if (!canCreate || !projects.some(project => isDeleting(project) || project.sandboxOperation?.status === 'running' || project.sandboxBackup?.status === 'running' || project.sandbox?.status === 'starting')) return;
    const timer = window.setInterval(() => { void onRefresh().catch(err => setError(err instanceof Error ? err.message : '状态读取失败，请刷新重试。')); }, 3_000);
    return () => window.clearInterval(timer);
  }, [canCreate, projects, onRefresh]);
  const row = (project: ProjectSummary) => project.workspaceId
    ? <article key={project.id} className="project-list-row" aria-label={project.name}>
      <div className="project-list-identity"><h2>{project.name}</h2><code>{project.workingDirectory}</code></div>
      <div className="project-list-meta"><strong>WSL</strong><span>{project.hostRuntime?.name}</span>
        <span>{hostConnectionLabel(project)}</span>
        {projectLifecycleStatus(project) === 'archived' && <span>已归档 · Workspace 保留只读绑定</span>}</div>
      <div className="project-list-actions">
        {onManageProject && <a className="secondary-button" href={routeUrl('projects', { projectId: project.id, sessionId: null }, '', true)}
          onClick={event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onManageProject(project.id);
          }}>项目详情</a>}
        {canEnterProject(project) && <button type="button" className="primary-button" onClick={() => onOpenProject(project.id)}>进入项目</button>}
      </div>
    </article>
    : !canCreate ? <article key={project.id} className="project-list-row">
      <div className="project-list-identity"><h2>{project.name}</h2><code>{project.workingDirectory}</code></div>
      <div className="project-list-meta">{project.sandbox?.id} · 只读</div>
      <button type="button" className="secondary-button" onClick={() => onOpenProject(project.id)}>查看会话</button>
    </article>
    : <ManagedProjectRow key={project.id} project={project} agents={agents}
    detailsOpen={detailsId === project.id} onOpenDetails={id => setDetailsId(current => current === id ? undefined : id)}
    onOpenProject={onOpenProject} onManageProject={onManageProject} onOpenDefects={onOpenDefects} onRefresh={onRefresh} onUpdate={onUpdate}
    onDelete={onDelete} onResumeSandbox={onResumeSandbox} onCreateSandbox={onCreateSandbox} onRestoreSandbox={onRestoreSandbox} onRestoreProject={onRestoreProject}
    onStatus={(name, status) => {
      setDetailsId(undefined);
      setMessage(status === 'completed' ? `「${name}」已标记为已完成。` : `「${name}」已恢复为使用中。`);
      activeTab.current?.focus();
    }} />;

  const empty = <div className="projects-empty"><span aria-hidden="true">▱</span><h2>{query.trim() && inView.length ? '没有匹配的项目' : view === 'archived' ? '还没有归档项目' : view === 'completed' ? '还没有已完成项目' : projects.length ? '暂无使用中的项目' : '从一个项目开始'}</h2><p>{query.trim() && inView.length ? '试试其他项目名称、项目 ID、需求链接或 Sandbox ID。' : view === 'archived' ? '归档项目按周显示。Cellbox 项目可从备份恢复。' : view === 'completed' ? '已完成项目不能继续对话；恢复为使用中后才可继续。' : !canCreate ? '登记 WSL 工作区后，在这里选择项目。' : '先创建项目，再开启会话。飞书需求可以稍后关联。'}</p>{view === 'active' && !inView.length && canCreate && !creating && <button className="primary-button" onClick={() => setCreating(true)}>{projects.length ? '创建项目' : '创建第一个项目'}</button>}</div>;

  return <main className="main-pane projects-page">
    <header className="topbar"><button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}>☰</button><div className="breadcrumbs"><span>工作空间</span><span className="slash">/</span><strong>项目</strong></div><button className="secondary-button" onClick={onBack}>返回对话</button></header>
    <div className="projects-scroll"><div className="projects-heading"><div><span className="projects-eyebrow">PROJECT WORKSPACE</span><h1>项目</h1>{canCreate && <p>Cellbox 项目标记为已完成满 {duration(config?.sandbox?.archivedReclaimAfterMs, '1 天')} 后系统会尝试归档；恢复时使用最新成功备份创建环境。</p>}</div>{canCreate && <button ref={createButton} className="primary-button" disabled={!canCreate || creating} onClick={() => setCreating(true)}>＋ 创建项目</button>}</div>
      {!config ? <p className="project-notice" role="status">正在读取项目配置…</p> : !canCreate && <div className="project-notice">
        首次配对时在 WSL 设置 <code>COCELL_PAIRING_CODE</code>，在工作区运行 <code>cocell register . --server {window.location.origin}</code>，再运行 <code>cocell up</code>。已有 Sandbox 记录仅供查看。
        {grant ? <p role="status">一次性配对码 <code>{grant.code}</code>，有效至 {new Date(grant.expiresAt).toLocaleTimeString()}。请仅交给可信的 Connector。</p>
          : <button type="button" className="secondary-button" disabled={busy} onClick={async () => {
            setBusy(true);
            setError('');
            try { setGrant(await api<PairingCodeGrant>('/api/runtimes/pairing-codes', { method: 'POST' })); }
            catch (err) { setError(err instanceof Error ? err.message : '生成配对码失败'); }
            finally { setBusy(false); }
          }}>生成配对码</button>}
      </div>}
      {error && <p className="project-error project-page-error" role="alert">{error}</p>}
      {message && <p className="project-message" role="status">{message}</p>}
      {creating && canCreate && <section className="project-create-panel"><h2>创建项目</h2><ProjectForm agents={agents} busy={busy} onCancel={stopCreating} onSubmit={async values => {
        setBusy(true);
        try { const project = await onCreate(values); setCreating(false); onOpenProject(project.id); }
        finally { setBusy(false); }
      }} /></section>}
      <div className="projects-toolbar"><div className="project-tabs" role="group" aria-label="项目状态"><button ref={activeTab} className={view === 'active' ? 'selected' : ''} aria-pressed={view === 'active'} onClick={() => setView('active')}>使用中 <span>{activeCount}</span></button><button className={view === 'completed' ? 'selected' : ''} aria-pressed={view === 'completed'} onClick={() => setView('completed')}>已完成 <span>{completedCount}</span></button><button className={view === 'archived' ? 'selected' : ''} aria-pressed={view === 'archived'} onClick={() => setView('archived')}>归档 <span>{archivedCount}</span></button></div><div><input aria-label="搜索项目" placeholder="搜索名称、项目 ID 或 Sandbox" value={query} onChange={event => setQuery(event.target.value)} /><button className="secondary-button" disabled={loading} onClick={async () => { setError(''); try { await onRefresh(); } catch (err) { setError(err instanceof Error ? err.message : '刷新失败，请重试。'); } }}>{loading ? '刷新中…' : '刷新'}</button></div></div>
      {deletingProjects.length > 0 && <section className="project-deleting-section" aria-label="删除中项目"><h2>删除中 <span>{deletingProjects.length}</span></h2>{visibleDeletingProjects.length ? visibleDeletingProjects.map(project => <DeletingProjectRow key={project.id} project={project} onRetry={onDelete} />) : <p className="project-deleting-empty">没有匹配的删除中项目。</p>}</section>}
      <p className="projects-archive-hint">{view === 'archived' ? '按归档日期每周一组。Cellbox 项目恢复时会创建新的 Sandbox。' : view === 'completed' ? '已完成项目必须恢复为使用中，才能继续对话。' : '可在项目详情中完成或归档项目。'}</p>
      {!projects.length && loading ? <section className="project-list" aria-busy="true"><div className="projects-empty" role="status"><span className="spinner" /> 正在读取项目…</div></section>
        : !visible.length ? <section className="project-list">{empty}</section>
        : view === 'archived' ? <div className="project-week-groups" aria-label="已归档项目列表">{archivedGroups.map(group => <section className="project-week-group" key={group.key}><h2>{group.label}<span>{group.projects.length}</span></h2><div className="project-list">{group.projects.map(row)}</div></section>)}</div>
        : <section className="project-list" aria-label={`${view === 'completed' ? '已完成' : '使用中'}项目列表`}>{visible.map(row)}</section>}
    </div>
  </main>;
}

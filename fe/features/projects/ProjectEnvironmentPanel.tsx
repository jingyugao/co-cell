import type { ProjectSandboxOperation, ProjectSummary } from '../../../protocol/types';
import { projectSandboxActions } from '../../../util/project-sandbox-actions';
import { isWslExecutionUnavailable, projectRuntimeType } from '../../../util/project-sandbox';
import { formatProjectBackupDate, hostConnectionLabel, runtimeLabels, wslExecutionNotice } from './ProjectStatusBadges';
import { projectLifecycleStatus } from './project-primary-action';
import ResumeTimeline from './ResumeTimeline';
import type { ProjectResumeTimeline } from './useProjects';

type ProjectMutation = (id: string) => Promise<ProjectSummary>;
export type ProjectEnvironmentCallbacks = {
  onCreateSandbox: ProjectMutation;
  onRestoreSandbox: (id: string, imageVersionId?: string) => Promise<ProjectSummary>;
  onReleaseSandbox: ProjectMutation;
  onResumeSandbox: ProjectMutation;
  onCheckpointSandbox: ProjectMutation;
  onUpgradeHarness: ProjectMutation;
  onBackupSandbox: ProjectMutation;
};

export type UnconfirmedMutation = 'project' | 'backup';
export type RunProjectAction = (label: string, request: () => Promise<unknown>, kind?: UnconfirmedMutation | 'read') => Promise<void>;

export function projectEnvironmentState(project: ProjectSummary, unconfirmed?: UnconfirmedMutation) {
  const status = projectLifecycleStatus(project);
  const available = !project.removedAt && status !== 'deleting';
  const active = available && status === 'active';
  const archived = available && status === 'archived';
  const completed = available && status === 'completed';
  const { state, label, actions: sandboxActions } = projectSandboxActions(project);
  const operation = project.sandboxOperation;
  const backup = project.sandboxBackup ?? (operation?.kind === 'backup' ? operation : undefined);
  const projectUnconfirmed = unconfirmed === 'project' || (operation?.kind !== 'backup' && operation?.status === 'unknown');
  const projectPending = projectUnconfirmed || state === 'processing';
  const backupPending = unconfirmed === 'backup' || backup?.status === 'running' || backup?.status === 'unknown';
  const hasTask = Boolean(project.activeSessionId);
  const cleanupSource = Boolean(project.archiveCleanupSourceId);
  const actions = sandboxActions.filter(action => action.id !== 'refresh' && (
    active || (completed && (action.id === 'checkpoint' || action.id === 'backup'))
  ) && !(action.id === 'restore' && project.sandbox?.creation)).map(action => ({
    ...action,
    disabledReason: action.disabledReason
      ?? (projectPending ? '请刷新状态后再操作' : undefined)
      ?? (cleanupSource ? '请先完成归档清理' : undefined)
      ?? (hasTask && action.id !== 'upgradeHarness' ? '任务执行中' : undefined)
      ?? (action.id === 'backup' && backupPending ? '请确认当前磁盘备份结果' : undefined),
  }));
  return { active, archived, completed, state, label, actions, projectPending, projectUnconfirmed, backupPending, hasTask };
}

type EnvironmentProps = {
  project: ProjectSummary;
  environment: ReturnType<typeof projectEnvironmentState>;
  callbacks: ProjectEnvironmentCallbacks;
  busy: boolean;
  run: RunProjectAction;
};

export function WslEnvironmentPanel({ project }: { project: ProjectSummary }) {
  const binding = project.workspaceBindingStatus === 'unbound' ? '已解绑'
    : projectLifecycleStatus(project) === 'active' ? '已绑定' : '已绑定（只读）';
  return <section className="project-detail-card" aria-label="运行环境">
    <h2>运行环境</h2>
    <dl className="project-detail-fields">
      <div><dt>类型</dt><dd>WSL</dd></div>
      {project.workspaceId && <>
        {project.hostRuntime?.name && <div><dt>Connector</dt><dd>{project.hostRuntime.name}</dd></div>}
        <div><dt>Connector 连接状态</dt><dd>{hostConnectionLabel(project)}</dd></div>
        <div><dt>Workspace 授权</dt><dd>{binding}</dd></div>
      </>}
      <div><dt>工作目录</dt><dd><code>{project.workingDirectory}</code></dd></div>
    </dl>
    {isWslExecutionUnavailable(project) && <p role="status">{wslExecutionNotice(project)}</p>}
  </section>;
}

export default function ProjectEnvironmentPanel({ project, environment, callbacks, busy, run }: EnvironmentProps) {
  const runtimeType = projectRuntimeType(project);
  if (runtimeType === 'wsl') return <WslEnvironmentPanel project={project} />;
  const { state, label, actions } = environment;
  const mounts = project.sandbox?.mounts ?? project.sandboxMounts ?? [];
  const handlers = {
    checkpoint: callbacks.onCheckpointSandbox, resume: callbacks.onResumeSandbox,
    upgradeHarness: callbacks.onUpgradeHarness, release: callbacks.onReleaseSandbox,
  };
  return <section className="project-detail-card" aria-label="运行环境">
    <h2>运行环境</h2>
    <dl className="project-detail-fields">
      <div><dt>类型</dt><dd>{runtimeLabels[runtimeType]}</dd></div>
      <div><dt>状态</dt><dd>{label}</dd></div>
      {project.sandbox && <div><dt>Sandbox ID</dt><dd><code>{project.sandbox.id}</code></dd></div>}
    </dl>
    {mounts.length > 0 && <><h3>挂载盘</h3><ul className="project-detail-list">
      {mounts.map(mount => <li key={`${mount.volumeId}:${mount.mountPath}`}>
        <code>{mount.mountPath}</code><span>{mount.volumeId}</span>{mount.readOnly && <span>只读</span>}
      </li>)}
    </ul></>}
    <div className="project-detail-actions">
      {actions.map(action => {
        const id = action.id;
        if (id !== 'checkpoint' && id !== 'resume' && id !== 'release' && id !== 'upgradeHarness') return null;
        return <button type="button" className="secondary-button" key={id} title={action.disabledReason}
          disabled={busy || Boolean(action.disabledReason)} onClick={() => {
            if (id === 'release' && !window.confirm('释放运行环境会结束其中的进程并停止 Sandbox。本次操作会保留项目、会话和挂载盘，不主动清除 Cellbox 元数据；之后可新建 Sandbox 并复用挂载盘。确认释放运行环境？')) return;
            void run(action.label, () => handlers[id](project.id));
          }}>{action.label}</button>;
      })}
    </div>
    {environment.active && state === 'paused' && <p>Checkpoint 只暂停环境，磁盘备份需单独操作。恢复运行会继续当前环境。</p>}
    {state === 'unknown' && <p>运行环境状态待确认。请刷新状态后决定下一步。</p>}
  </section>;
}

const operationLabels: Record<ProjectSandboxOperation['kind'], string> = {
  rebuild: '重建环境', create: '创建 Sandbox', checkpoint: 'Checkpoint', backup: '备份', restore: '恢复环境',
  resume: '恢复运行', release: '释放运行环境', refresh: '升级 Harness', archive: '归档', delete: '删除项目',
};
const lifecycleLabels = { completed: '标记已完成', archived: '归档项目', restored: '恢复项目', released: '释放运行环境' };
const operationStatus = { running: '进行中', succeeded: '已完成', unknown: '结果未知', failed: '失败' };
type ArchiveVersion = NonNullable<ProjectSummary['archiveVersions']>[number];
export type ViewProjectBackup = (key: string, versionId: string | undefined,
  meta: Pick<ArchiveVersion, 'createdAt' | 'sizeBytes' | 'bytesAdded'>) => void;

export function ProjectEnvironmentRecords({ project, environment, callbacks, busy, run, resumeTimeline, onViewBackup }: EnvironmentProps & {
  resumeTimeline?: ProjectResumeTimeline;
  onViewBackup: ViewProjectBackup;
}) {
  const { actions, archived } = environment;
  const { sandboxBackup, sandboxOperation: operation, latestBackup, archiveVersions = [] } = project;
  const backupAction = actions.find(action => action.id === 'backup');
  const legacyBackup = operation?.kind === 'backup' ? operation : undefined;
  const backupCatalogError = sandboxBackup?.catalogError ?? legacyBackup?.catalogError;
  const retentionError = sandboxBackup?.retentionError ?? legacyBackup?.retentionError;
  const currentBackup = sandboxBackup ?? legacyBackup;
  const checkpointBackupFailure = !currentBackup && environment.state === 'paused'
    && operation?.kind === 'checkpoint' && operation.status === 'failed';
  const backupFailed = currentBackup?.status === 'failed' || checkpointBackupFailure;
  const backupLabel = backupFailed && environment.state !== 'released' ? '重试磁盘备份' : '磁盘备份';
  const canViewBackup = !environment.completed && !project.removedAt && projectLifecycleStatus(project) !== 'deleting';
  const history = [...(project.lifecycleHistory ?? [])].sort((a, b) => b.at.localeCompare(a.at));

  return <>
    <section className="project-detail-card" aria-label="备份">
      <h2>备份</h2>
      {project.backupPolicy?.enabled && <p>每个磁盘保留最近 {project.backupPolicy.keepLast} 版</p>}
      {archiveVersions.length > 0 ? <ul className="project-detail-list">
        {archiveVersions.map(version => {
          const browsable = version.browsable !== false && version.storageType !== 'cellbox-volume';
          return <li key={version.id}>
            {browsable && canViewBackup ? <button type="button" className="archive-version-link"
              onClick={() => onViewBackup(archiveVersions[0].id, version.id, {
                createdAt: version.createdAt, sizeBytes: version.sizeBytes, bytesAdded: version.bytesAdded,
              })}>{version.label}</button> : <strong>{version.label}</strong>}
            <time dateTime={version.createdAt}>{formatProjectBackupDate(version.createdAt)}</time>
            {version.sizeBytes !== undefined && <span>{version.sizeBytes.toLocaleString('zh-CN')} B</span>}
            {version.bytesAdded !== undefined && <span>新增 {version.bytesAdded.toLocaleString('zh-CN')} B</span>}
            {!browsable && <span>暂不支持文件浏览</span>}
          </li>;
        })}
      </ul> : latestBackup ? <p>最新备份 <time dateTime={latestBackup.createdAt}>{formatProjectBackupDate(latestBackup.createdAt)}</time></p> : <p>暂无备份</p>}
      <div className="project-detail-actions">
        {backupAction && <button type="button" className="secondary-button" disabled={busy || Boolean(backupAction.disabledReason)}
          title={backupAction.disabledReason} onClick={() => void run(backupLabel, () => callbacks.onBackupSandbox(project.id), 'backup')}>{backupLabel}</button>}
      </div>
      {backupAction?.disabledReason && <p>{backupAction.disabledReason}</p>}
    </section>
    <section className="project-detail-card" aria-label="操作记录">
      <h2>操作记录</h2>
      <ResumeTimeline timeline={resumeTimeline} />
      {operation && !(operation.kind === 'resume' && resumeTimeline) && operation.kind !== 'backup' && !checkpointBackupFailure &&
        <div className="project-detail-operation" role={operation.status === 'failed' ? 'alert' : 'status'}>
          <strong>{operationLabels[operation.kind]} · {operationStatus[operation.status]}</strong>
          {operation.status === 'running' && <span>{operation.phase}</span>}
          {operation.errorCode && <code>{operation.errorCode}</code>}
          {operation.error && <span>{operation.error}</span>}
          <time dateTime={operation.updatedAt}>{formatProjectBackupDate(operation.updatedAt)}</time>
        </div>}
      {currentBackup?.status === 'running' && <p role="status">磁盘备份 · {currentBackup.phase || '进行中'}</p>}
      {currentBackup?.status === 'unknown' && <p role="status">磁盘备份结果未知。{currentBackup.error}</p>}
      {backupFailed && <p role="alert">磁盘备份失败。{currentBackup?.error || operation?.error}</p>}
      {backupCatalogError && <p role="status">磁盘备份已完成，但目录刷新失败。{backupCatalogError} 可稍后刷新项目状态。</p>}
      {retentionError && <p role="alert">备份已完成，但旧快照清理失败。{retentionError}</p>}
      {project.backupPolicyError && <p role="alert">无法读取磁盘备份保留策略。{project.backupPolicyError}</p>}
      {archived && operation?.kind === 'archive' && operation.cleanupError
        ? <p role="status">已归档，环境清理待重试。{operation.cleanupError}</p>
        : (project.archiveCleanupSourceId || project.pendingSandboxCleanup?.some(item => item.id !== project.sandbox?.id)
          || Boolean(project.pendingVolumeCleanup?.length)) && <p role="status">旧环境待清理，请检查资源状态后决定是否再次清理。</p>}
      {history.length > 0 ? <ul className="project-detail-list">
        {history.map(item => <li key={item.id}>
          <strong>{lifecycleLabels[item.action]}</strong><time dateTime={item.at}>{formatProjectBackupDate(item.at)}</time>
          {item.sandboxId && <code>{item.sandboxId}</code>}
        </li>)}
      </ul> : !operation && !currentBackup && !resumeTimeline && <p>暂无操作记录</p>}
    </section>
  </>;
}

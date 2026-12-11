import type { ProjectArchiveRequest } from '../../../protocol/project-lifecycle';
import type { ProjectSummary } from '../../../protocol/types';
import { projectRuntimeType } from '../../../util/project-sandbox';
import { ProjectRestoreControls } from './ProjectConfigurationPanel';
import type { projectEnvironmentState, RunProjectAction } from './ProjectEnvironmentPanel';
import { formatProjectBackupDate } from './ProjectStatusBadges';
import type { ProjectUpdate } from './useProjects';

type Environment = ReturnType<typeof projectEnvironmentState>;

export function projectLifecycleActions(project: ProjectSummary, environment: Environment) {
  const type = projectRuntimeType(project);
  const { active, completed, archived, state, projectPending, backupPending, hasTask } = environment;
  const available = active || completed;
  const statusChange: 'active' | 'completed' | undefined = available ? (completed ? 'active' : 'completed') : undefined;
  const operation = project.sandboxOperation;
  const archiveRetry = operation?.kind === 'archive' && operation.status === 'failed';
  const cleanup = Boolean(project.archiveCleanupSourceId || archived && (archiveRetry || operation?.cleanupError
    || project.pendingSandboxCleanup?.length || project.pendingVolumeCleanup?.length));
  const hasDiskSource = Boolean(project.sandbox || project.sandboxMounts?.length);
  const canCapture = hasDiskSource && (state === 'paused' || !project.sandbox || project.sandbox.phase === 'failed');
  const archiveAllowed = !projectPending && !backupPending && !hasTask && !project.sandbox?.creation;
  const archive = type === 'wsl' && available
    ? { label: '归档项目', allowed: !projectPending && !hasTask }
    : type === 'cellbox' && (available || cleanup && archived)
      ? { label: cleanup ? '重试清理' : archiveRetry ? '重试归档' : '手动归档',
        allowed: archiveAllowed && (cleanup || canCapture),
        disabledReason: !cleanup && !canCapture ? '请先暂停后归档，或明确选择使用已有备份' : undefined }
      : undefined;
  const useExistingBackup = type === 'cellbox' && available && !cleanup && Boolean(project.latestBackup) && archiveAllowed;
  const restore = type === 'cellbox' && archived && !cleanup && Boolean(project.latestBackup) && !project.sandbox?.creation;
  return { type, statusChange, cleanup, archive, useExistingBackup, restore, hasDiskSource };
}

export default function ProjectLifecyclePanel({ project, environment, busy, run, onUpdate, onArchiveProject, onRestoreProject }: {
  project: ProjectSummary;
  environment: Environment;
  busy: boolean;
  run: RunProjectAction;
  onUpdate: (id: string, values: ProjectUpdate) => Promise<ProjectSummary>;
  onArchiveProject: (id: string, options?: ProjectArchiveRequest) => Promise<ProjectSummary>;
  onRestoreProject: (id: string, imageVersionId?: string) => Promise<ProjectSummary>;
}) {
  const { type, statusChange, cleanup, archive, useExistingBackup, restore, hasDiskSource } =
    projectLifecycleActions(project, environment);
  const { latestBackup } = project;

  function submitArchive(existing = false) {
    if (busy || (existing ? !useExistingBackup || !latestBackup : !archive?.allowed)) return;
    const message = type === 'wsl'
      ? '归档只修改项目状态，保留 Workspace 授权、Host 目录和原生对话，不删除或备份文件。确认归档？'
      : cleanup
        ? '项目已归档。将继续清理 Sandbox 和缓存，不会重新备份磁盘。确认重试清理？'
        : existing && latestBackup
          ? `将使用 ${formatProjectBackupDate(latestBackup.createdAt)} 的已有备份归档；该时间之后未备份的数据不会保存。归档会删除 Sandbox，其运行进程将结束。确认归档？`
          : '将备份已暂停的工作区并归档项目，再尝试清理环境。当前不支持跳过 Checkpoint 直接归档运行中的磁盘。确认归档？';
    if (window.confirm(message)) void run(cleanup ? '清理归档环境' : '归档',
      () => onArchiveProject(project.id, existing ? { useExistingBackup: true } : {}));
  }

  return <section className="project-detail-card" aria-label="项目操作">
    <h2>项目操作</h2>
    <div className="project-detail-actions">
      {statusChange && <button type="button" className="secondary-button" disabled={busy || environment.projectPending}
        onClick={() => void run(statusChange === 'active' ? '恢复使用中' : '标记完成', () => onUpdate(project.id, { status: statusChange }))}>
        {statusChange === 'active' ? '恢复使用中' : '标记已完成'}
      </button>}
      {archive && <button type="button" className="secondary-button" disabled={busy || !archive.allowed}
        title={archive.disabledReason} onClick={() => submitArchive()}>{archive.label}</button>}
      {useExistingBackup && <button type="button" className="secondary-button" disabled={busy}
        onClick={() => submitArchive(true)}>使用已有备份归档</button>}
    </div>
    {restore && <ProjectRestoreControls key={project.imageSelection?.imageId ?? ''} project={project} label="恢复项目"
      disabled={busy || environment.projectPending || environment.backupPending || environment.hasTask}
      onRestore={version => void run('恢复项目', () => onRestoreProject(project.id, version))} />}
    {type === 'cellbox' && environment.archived && (cleanup ? <p>请先完成归档清理。</p> : !latestBackup && <p>暂无可恢复备份</p>)}
    {type === 'cellbox' && archive && !cleanup && !hasDiskSource && !latestBackup && <p>当前没有 Sandbox，也没有成功备份，暂时无法归档。</p>}
    {type === 'wsl' && environment.archived && project.workspaceId && <p>项目仅归档记录，Workspace 保持绑定和只读，Host 目录与原生对话均保留。</p>}
  </section>;
}

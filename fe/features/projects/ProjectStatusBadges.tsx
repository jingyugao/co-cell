import type { ProjectStatus, ProjectSummary } from '../../../protocol/types';
import { projectSandboxActionConfig, projectSandboxViewState } from '../../../util/project-sandbox-actions';
import { projectLifecycleStatus } from './project-primary-action';
import { isCellboxProject, isWslExecutionUnavailable, projectRuntimeType } from '../../../util/project-sandbox';

const lifecycleLabels: Record<ProjectStatus, string> = {
  active: '进行中',
  completed: '已完成',
  archived: '已归档',
  deleting: '删除中',
};

export function hostConnectionLabel(project: ProjectSummary) {
  const status = project.hostRuntime?.status;
  return status ? { online: '在线', offline: '离线', revoked: '已撤销' }[status] : '状态未知';
}

export const runtimeLabels = { cellbox: 'Cellbox', wsl: 'WSL', local: '本地' } as const;

export function wslExecutionNotice(project: ProjectSummary) {
  return project.workspaceId ? '当前 Connector 尚未支持 Agent 执行，可查看项目信息和连接状态。' : '此 WSL 项目的 Agent 执行服务未配置。';
}

export function formatProjectBackupDate(value: string) {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }) : '—';
}

export function ProjectStatusBadges({ project }: { project: ProjectSummary }) {
  const status = projectLifecycleStatus(project);
  const runtimeType = projectRuntimeType(project);
  const runtime = projectSandboxViewState(project);
  const executionUnavailable = isWslExecutionUnavailable(project);
  const activeTask = Boolean(project.activeSessionId);
  const operation = project.sandboxOperation;
  const legacyBackupRun = operation?.kind === 'backup' ? operation : undefined;
  const backupRun = project.sandboxBackup ?? legacyBackupRun;
  const catalogError = backupRun?.catalogError ?? legacyBackupRun?.catalogError;
  const recordedBackup = project.latestBackup?.createdAt;
  const listedBackup = project.archiveVersions?.[0]?.createdAt;
  const latest = recordedBackup && Number.isFinite(Date.parse(recordedBackup)) ? recordedBackup : listedBackup;
  const elapsed = latest ? Date.now() - Date.parse(latest) : NaN;
  const absoluteDate = latest ? formatProjectBackupDate(latest) : '';
  const relativeDate = elapsed >= 0 && elapsed < 3_600_000 ? `${Math.floor(elapsed / 60_000)} 分前` : absoluteDate;
  const backupStatus = backupRun?.status === 'running' ? '备份中'
    : backupRun?.status === 'unknown' ? '备份状态未知'
      : catalogError ? '备份目录待刷新'
        : backupRun?.status === 'failed' ? '备份失败'
          : backupRun?.retentionError ? '备份清理待重试'
            : backupRun?.status === 'succeeded' && !latest ? '备份已完成' : undefined;

  return <div className="project-status-badges">
    <span className={`project-state-badge ${status === 'active' ? 'positive' : ''}`} title="项目状态">{lifecycleLabels[status]}</span>
    <span className="project-state-badge" title="运行环境类型">{runtimeLabels[runtimeType]}</span>
    {!executionUnavailable && <span className={`project-state-badge ${activeTask ? 'positive' : ''}`} title="任务状态">{activeTask ? '执行中' : '空闲'}</span>}
    {runtimeType === 'wsl' && project.workspaceId && <span className="project-state-badge" title="Connector 连接状态">{hostConnectionLabel(project)}</span>}
    {runtimeType !== 'wsl' && <span className="project-state-badge" title="运行环境状态">{projectSandboxActionConfig[runtime].label}</span>}
    {isCellboxProject(project) && <span className="project-state-badge project-backup-summary">
      {latest && <span>最新备份 <time dateTime={latest} title={absoluteDate}>{relativeDate}</time></span>}
      {backupStatus && <span>{backupStatus}</span>}
      {!latest && !backupStatus && '暂无备份'}
    </span>}
  </div>;
}

import type { Project, ProjectRuntimeType, ProjectSummary } from '../protocol/types.js';

export function projectRuntimeType(project: Project): ProjectRuntimeType {
  if (project.workspaceId) return 'wsl';
  return project.runtimeType ?? (project.executionMode === 'sandbox' ? 'cellbox' : 'local');
}

export function isCellboxProject(project: Project): boolean {
  return projectRuntimeType(project) === 'cellbox';
}

export function isWslExecutionUnavailable(project: ProjectSummary): boolean {
  return projectRuntimeType(project) === 'wsl'
    && project.hostExecution !== 'connector';
}

export function isProjectSandboxReady(project: ProjectSummary): boolean {
  if (!isCellboxProject(project)) return true;
  return project.sandbox?.status === 'ready';
}

export function canEnterProject(project: ProjectSummary): boolean {
  // Opening a workspace and drafting do not require a running sandbox.
  // Execution continues to use isProjectSandboxReady and the server gate.
  return !project.removedAt && (project.status ?? (project.archivedAt ? 'archived' : 'active')) === 'active';
}

export function canReadArchivedWslProject(project: ProjectSummary): boolean {
  return Boolean(!project.removedAt && project.workspaceId && project.workspaceBindingStatus !== 'unbound'
    && (project.status ?? (project.archivedAt ? 'archived' : 'active')) === 'archived');
}

/** Only a confirmed pause on the bound Box can start an automatic resume. */
export function canAutoResumeProject(project: ProjectSummary): boolean {
  const box = project.sandbox;
  const operation = project.sandboxOperation;
  if (!canEnterProject(project) || !isCellboxProject(project) || box?.status !== 'paused'
      || box.creation || box.operationId || (box.phase && box.phase !== 'suspended')) return false;
  if (operation?.kind === 'resume' && operation.status === 'failed') return false;
  return operation?.kind === 'backup' || (operation?.status !== 'running' && operation?.status !== 'unknown');
}

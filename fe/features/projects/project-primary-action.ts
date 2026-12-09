import type { ProjectSummary } from '../../../protocol/types';
import { projectSandboxActions } from '../../../util/project-sandbox-actions';

export type ProjectPrimaryAction = 'open' | 'resume' | 'create' | 'restore' | 'review' | 'reactivate';

export function projectLifecycleStatus(project: ProjectSummary) {
  return project.status ?? (project.archivedAt ? 'archived' : 'active');
}

export function projectPrimaryAction(project: ProjectSummary): ProjectPrimaryAction {
  const status = projectLifecycleStatus(project);
  if (status === 'deleting' || project.removedAt) return 'review';
  if (status === 'completed') return 'reactivate';

  const { state, actions } = projectSandboxActions(project);
  if (state === 'processing' || state === 'unknown') return 'review';
  if (status === 'active' && (state === 'running' || state === 'local') && !project.sandbox?.creation) return 'open';
  if (project.activeSessionId || project.archiveCleanupSourceId) return 'review';

  const allows = (id: 'resume' | 'create' | 'restore') => actions.some(action => action.id === id && !action.disabledReason);
  const canRestore = !project.sandbox?.creation && allows('restore');
  if (status === 'archived') return canRestore ? 'restore' : 'review';
  if (project.sandbox?.creation) return allows('create') ? 'create' : 'review';
  if (allows('resume')) return 'resume';
  // A fresh Box can reuse the retained workspace disk without reverting its files.
  if (canRestore && !project.sandboxMounts?.length) return 'restore';
  if (allows('create')) return 'create';
  return canRestore ? 'restore' : 'review';
}

import type { ProjectOverview } from '../../protocol/project-overview.js';
import type { Project, SessionSummary } from '../../protocol/types.js';

export function projectOverview(project: Project, sessions: SessionSummary[]): ProjectOverview {
  const state = project.coordinator;
  return {
    id: project.id, name: project.name, status: project.status ?? 'active',
    workingDirectory: project.workingDirectory, runtimeType: project.runtimeType,
    ...(state?.coordinatorSessionId ? { coordinatorSessionId: state.coordinatorSessionId, generation: state.generation } : {}),
    ...(state?.handoff ? { handoff: state.handoff } : {}),
    ...(state?.latestProgress ? { latestProgress: state.latestProgress } : {}),
    sessions: sessions.filter(session => session.projectId === project.id).map(session => ({
      id: session.id, title: session.title, agentKind: session.agentKind ?? 'codex',
      status: session.status, archivedAt: session.archivedAt,
    })),
  };
}

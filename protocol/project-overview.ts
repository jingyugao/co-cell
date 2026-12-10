import type { AgentKind, ProjectStatus, SessionStatus } from './types.js';

/** Project coordination summary and existing sessions. */
export interface ProjectOverview {
  id: string;
  name: string;
  status: ProjectStatus;
  workingDirectory: string;
  runtimeType?: 'wsl' | 'cellbox' | 'local';
  coordinatorSessionId?: string;
  generation?: number;
  handoff?: import('./project-coordinator.js').CoordinatorHandoff;
  latestProgress?: import('./project-coordinator.js').CoordinatorProgress;
  sessions: Array<{ id: string; title: string; agentKind: AgentKind; status: SessionStatus; archivedAt: string | null }>;
}

import type { AgentKind, ProjectStatus, SessionStatus } from './types.js';

/** A read-only project and its existing sessions; this does not infer a coordinator. */
export interface ProjectOverview {
  id: string;
  name: string;
  status: ProjectStatus;
  workingDirectory: string;
  runtimeType?: 'wsl' | 'cellbox' | 'local';
  sessions: Array<{ id: string; title: string; agentKind: AgentKind; status: SessionStatus; archivedAt: string | null }>;
}

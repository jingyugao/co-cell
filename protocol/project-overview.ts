import type { HostRuntimeSummary } from './runtime-connector.js';
import type { CoordinatorHandoff, CoordinatorProgress, ProjectMessage } from './project-coordinator.js';
import type { SandboxState } from './sandbox-types.js';
import type { AgentKind, ProjectRuntimeType, ProjectStatus, SessionStatus } from './types.js';

export type ProjectAttentionReason = 'blocked' | 'waiting_user' | 'reported_blocker' | 'queued_delivery_error' | 'delivery_unknown' | 'box_failed';

/** Project coordination summary. Request includeSessions=true for the legacy session summaries. */
export interface ProjectOverview {
  id: string;
  name: string;
  status: ProjectStatus;
  workingDirectory: string;
  runtimeType: ProjectRuntimeType;
  runtime: {
    status: SandboxState['status'] | HostRuntimeSummary['status'] | 'failed';
    sandboxId?: string;
    phase?: string;
    observedAt?: string;
    lastSeenAt?: string | null;
  };
  activity: string;
  lastActivityAt: string | null;
  sessionCount: number;
  sessionCounts: Record<'running' | 'idle' | 'unknown', number>;
  coordinatorSessionId: string | null;
  generation: number;
  handoff?: CoordinatorHandoff;
  latestProgress: CoordinatorProgress | null;
  delivery: Record<ProjectMessage['status'], number>;
  needsAttention: boolean;
  attentionReasons: ProjectAttentionReason[];
  sessions?: Array<{ id: string; threadId: string | null; title: string; agentKind: AgentKind; status: SessionStatus; archivedAt: string | null }>;
}

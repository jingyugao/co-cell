import type { HostRuntimeSummary } from './runtime-connector.js';
import type { CoordinatorHandoff, CoordinatorProgress, ProjectMessage } from './project-coordinator.js';
import type { SandboxState } from './sandbox-types.js';
import type { AgentKind, ProjectRuntimeType, ProjectStatus, SessionStatus } from './types.js';

export type ProjectAttentionReason = 'blocked' | 'waiting_user' | 'reported_blocker' | 'queued_delivery_error' | 'delivery_unknown' | 'box_failed';
export type ProjectActivitySource = 'native_turn' | 'stored_turn' | 'session_metadata' | 'coordinator_progress' | 'delivery' | 'not_observed';
/** Coverage of the latest page across bound native threads. A project with no bound threads has complete coverage. */
export type ProjectHistoryCoverage = 'complete' | 'partial' | 'unavailable' | 'not_observed';

export interface ProjectWorker {
  sessionId: string;
  threadId: string | null;
  turnId?: string;
  status: SessionStatus;
  activityAt?: string;
}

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
  /** Compatibility alias for lastKnownActivityAt. */
  lastActivityAt: string | null;
  lastKnownActivityAt: string | null;
  activitySource: ProjectActivitySource;
  /** Most recent successful native history read in this request, if any. */
  observedAt: string | null;
  historyCoverage: ProjectHistoryCoverage;
  sessionCount: number;
  sessionCounts: Record<'running' | 'idle' | 'unknown', number>;
  /** Running workers among the bound sessions below. */
  activeWorkerCount: number;
  /** Project participants, pending request senders, and sessions with stored running work. */
  workers: ProjectWorker[];
  /** Project messages that do not yet have a correlated coordinator report. */
  pendingRequests: Array<Pick<ProjectMessage, 'requestId' | 'status' | 'sourceSessionId'>>;
  coordinatorSessionId: string | null;
  generation: number;
  handoff?: CoordinatorHandoff;
  latestProgress: CoordinatorProgress | null;
  delivery: Record<ProjectMessage['status'], number>;
  needsAttention: boolean;
  attentionReasons: ProjectAttentionReason[];
  sessions?: Array<{ id: string; threadId: string | null; title: string; agentKind: AgentKind; status: SessionStatus; archivedAt: string | null }>;
}

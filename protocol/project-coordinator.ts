export interface CoordinatorProgress {
  sessionId: string;
  generation: number;
  summary: string;
  activity: string;
  blockers: string[];
  requestId?: string;
  reportedAt: string;
}
export interface CoordinatorHandoff {
  handoffId: string;
  targetSessionId: string;
  documentRef: string;
  generation: number;
}
export interface CoordinatorBinding {
  coordinatorSessionId: string | null;
  generation: number;
  handoff?: CoordinatorHandoff;
}
export interface ProjectMessage {
  messageId: string;
  requestId: string;
  message: string;
  kind: 'message' | 'handoff' | 'takeover' | 'initialize';
  status: 'queued' | 'submitting' | 'accepted' | 'unknown';
  createdAt: string;
  sessionId?: string;
  sourceSessionId?: string;
  generation?: number;
  turnId?: string;
  turnReady?: true;
  /** Completion flag on older takeover messages. */
  takeoverReady?: true;
  error?: string;
}
export interface ProjectRequestResult {
  requestId: string;
  found: boolean;
  messages: ProjectMessage[];
  reports: CoordinatorProgress[];
}
export interface ProjectCoordinatorState {
  coordinatorSessionId?: string;
  generation: number;
  handoff?: CoordinatorHandoff;
  latestProgress?: CoordinatorProgress;
  reports: CoordinatorProgress[];
  messages: ProjectMessage[];
  participants: Array<{ sessionId: string; joinedAt: string; inboxStart: string }>;
}
export interface CoordinatorActor {
  sessionId: string;
  generation: number;
}

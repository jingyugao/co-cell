import type { ProjectActivitySource, ProjectAttentionReason, ProjectOverview, ProjectWorker } from '../../protocol/project-overview.js';
import type { HostRuntimeSummary } from '../../protocol/runtime-connector.js';
import type { SandboxState } from '../../protocol/sandbox-types.js';
import type { Project, Session, Turn } from '../../protocol/types.js';
import { projectRuntimeType } from '../../util/project-sandbox.js';
import { currentForegroundTurn } from '../../util/session-activity.js';

export interface OverviewHistoryObservation {
  at: string | undefined;
  status: Session['status'];
  observedAt: string;
}

export type WorkerActivity = Omit<ProjectWorker, 'sessionId'>;

export function projectWork(project: Project, sessions: Session[]) {
  const coordinator = project.coordinator;
  const replied = new Set(coordinator?.reports.map(report => report.requestId));
  const pendingRequests: ProjectOverview['pendingRequests'] = [];
  const coordinators = new Set([coordinator?.coordinatorSessionId, coordinator?.handoff?.targetSessionId]);
  const participants = new Set(coordinator?.participants.map(participant => participant.sessionId));
  for (const message of coordinator?.messages ?? []) {
    if (message.kind !== 'message') {
      coordinators.add(message.sessionId);
    } else if (!replied.has(message.requestId)) {
      const { requestId, status, sourceSessionId } = message;
      pendingRequests.push({ requestId, status, sourceSessionId });
      if (sourceSessionId) participants.add(sourceSessionId);
    }
  }
  const workerIds = new Set(sessions.filter(session => coordinator && !session.archivedAt && !coordinators.has(session.id)
    && (participants.has(session.id) || session.status === 'running' || session.turns.some(turn => turn.status === 'running')))
    .map(session => session.id));
  return { workerIds, pendingRequests };
}

export function latestTurnActivityAt(turns: Turn[]): string | undefined {
  let latestAt: string | undefined;
  let latest = -Infinity;
  for (const { startedAt, completedAt, itemTimestamps } of turns) {
    for (const timestamp of [startedAt, completedAt, ...Object.values(itemTimestamps ?? {})]) {
      const time = Date.parse(timestamp ?? '');
      if (time > latest) {
        latestAt = timestamp;
        latest = time;
      }
    }
  }
  return latestAt;
}

export function projectOverview(project: Project, sessions: Session[], options: {
  includeSessions: boolean;
  history: ReadonlyMap<string, OverviewHistoryObservation | null>;
  work: ReturnType<typeof projectWork>;
  workerActivity: ReadonlyMap<string, WorkerActivity>;
  box?: SandboxState;
  host?: HostRuntimeSummary;
}): ProjectOverview {
  const state = project.coordinator;
  const latestProgress = state?.latestProgress ?? null;
  const sessionCounts = { running: 0, idle: 0, unknown: 0 };
  const delivery = { queued: 0, submitting: 0, accepted: 0, unknown: 0 };
  const attentionReasons: ProjectAttentionReason[] = [];
  let lastKnownActivityAt: string | null = null;
  let activitySource: ProjectActivitySource = 'not_observed';
  let lastActivity = -Infinity;
  const recordActivity = (value: string | undefined, source: ProjectActivitySource) => {
    if (!value) return;
    const time = Date.parse(value);
    if (time > lastActivity) {
      lastKnownActivityAt = value;
      activitySource = source;
      lastActivity = time;
    }
  };
  recordActivity(latestProgress?.reportedAt, 'coordinator_progress');
  let boundThreads = 0;
  let observedThreads = 0;
  let historyFailed = false;
  let observedAt: string | null = null;
  const workers: ProjectWorker[] = [];
  let activeWorkerCount = 0;
  const { workerIds, pendingRequests } = options.work;
  const { box, host } = options;
  const runtimeUnavailable = box?.status === 'paused' || box?.status === 'unavailable' || host?.status === 'offline';
  const sessionSummaries: ProjectOverview['sessions'] = options.includeSessions ? [] : undefined;
  for (const session of sessions) {
    const native = options.history.get(session.id);
    if (session.threadId && (project.workspaceId || project.sandbox || session.settings.executionMode === 'sandbox')) boundThreads++;
    if (native === null) historyFailed = true;
    if (native) {
      observedThreads++;
      if (!observedAt || native.observedAt > observedAt) observedAt = native.observedAt;
    }
    const storedAt = latestTurnActivityAt(session.turns);
    const observedWorker = options.workerActivity.get(session.id);
    const useNative = native && (!storedAt || native.at && Date.parse(native.at) >= Date.parse(storedAt));
    let status = useNative ? native.status : session.status;
    if (workerIds.has(session.id)) {
      const storedTurn = currentForegroundTurn(session.turns);
      const workerStatus = observedWorker?.status ?? (useNative ? status : storedTurn?.status ?? status);
      status = runtimeUnavailable && workerStatus === 'running' ? 'unknown' : workerStatus;
      const turnId = observedWorker?.turnId ?? (storedTurn && storedTurn.status === status ? storedTurn.id : undefined);
      const activityAt = observedWorker?.activityAt ?? native?.at ?? storedAt;
      workers.push({ sessionId: session.id, threadId: observedWorker ? observedWorker.threadId : session.threadId, status, turnId, activityAt });
      if (status === 'running') activeWorkerCount++;
    }
    sessionSummaries?.push({ id: session.id, threadId: session.threadId, title: session.title,
      agentKind: session.agentKind ?? 'codex', status, archivedAt: session.archivedAt });
    if (session.archivedAt) sessionCounts.idle++;
    else if (status === 'running' || status === 'unknown') sessionCounts[status]++;
    else sessionCounts.idle++;
    recordActivity(native?.at, 'native_turn');
    recordActivity(observedWorker?.activityAt, 'native_turn');
    recordActivity(storedAt, 'stored_turn');
    if (!native?.at && !storedAt) recordActivity(session.updatedAt, 'session_metadata');
  }
  let queuedError = false;
  for (const message of state?.messages ?? []) {
    delivery[message.status]++;
    if (message.status === 'queued' && message.error) queuedError = true;
    recordActivity(message.createdAt, 'delivery');
  }
  const reportedActivity = latestProgress?.activity.trim().toLowerCase();
  if (reportedActivity === 'blocked' || reportedActivity === 'waiting_user') attentionReasons.push(reportedActivity);
  else if (latestProgress?.blockers.some(blocker => blocker.trim())) attentionReasons.push('reported_blocker');
  if (queuedError) attentionReasons.push('queued_delivery_error');
  if (delivery.unknown) attentionReasons.push('delivery_unknown');

  const boxFailed = box?.phase === 'failed' && box.status !== 'unknown';
  if (boxFailed) attentionReasons.push('box_failed');
  const runtime: ProjectOverview['runtime'] = project.sandbox ? {
    sandboxId: project.sandbox.id, status: boxFailed ? 'failed' : box?.status ?? 'unknown',
    phase: box?.phase, observedAt: box?.observedAt,
  } : host ? { status: host.status, lastSeenAt: host.lastSeenAt } : { status: 'unknown' };
  const historyUnavailable = historyFailed || ['offline', 'paused', 'unavailable', 'failed'].includes(runtime.status);
  const historyCoverage = observedThreads === boundThreads ? 'complete'
    : observedThreads ? 'partial' : historyUnavailable ? 'unavailable' : 'not_observed';

  return {
    id: project.id, name: project.name, status: project.status ?? (project.archivedAt ? 'archived' : 'active'),
    workingDirectory: project.workingDirectory, runtimeType: projectRuntimeType(project), runtime,
    activity: latestProgress?.activity ?? (sessionCounts.running ? 'running'
      : delivery.submitting ? 'submitting' : delivery.queued ? 'queued' : 'not_observed'),
    lastActivityAt: lastKnownActivityAt, lastKnownActivityAt, activitySource, observedAt, historyCoverage,
    sessionCount: sessions.length, sessionCounts, activeWorkerCount, workers, pendingRequests,
    coordinatorSessionId: state?.coordinatorSessionId ?? null, generation: state?.generation ?? 0,
    ...(state?.handoff ? { handoff: state.handoff } : {}),
    latestProgress, delivery, needsAttention: attentionReasons.length > 0, attentionReasons,
    ...(sessionSummaries ? { sessions: sessionSummaries } : {}),
  };
}

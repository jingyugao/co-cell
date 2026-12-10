import type { ProjectAttentionReason, ProjectOverview } from '../../protocol/project-overview.js';
import type { HostRuntimeSummary } from '../../protocol/runtime-connector.js';
import type { SandboxState } from '../../protocol/sandbox-types.js';
import type { Project, Session, Turn } from '../../protocol/types.js';
import { projectRuntimeType } from '../../util/project-sandbox.js';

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
  nativeActivity: ReadonlyMap<string, { at: string; status: Session['status'] }>;
  box?: SandboxState;
  host?: HostRuntimeSummary;
}): ProjectOverview {
  const state = project.coordinator;
  const latestProgress = state?.latestProgress ?? null;
  const sessionCounts = { running: 0, idle: 0, unknown: 0 };
  const delivery = { queued: 0, submitting: 0, accepted: 0, unknown: 0 };
  const attentionReasons: ProjectAttentionReason[] = [];
  let lastActivityAt = latestProgress?.reportedAt ?? null;
  let lastActivity = lastActivityAt ? Date.parse(lastActivityAt) : -Infinity;
  const recordActivity = (value?: string) => {
    if (!value) return;
    const time = Date.parse(value);
    if (time > lastActivity) {
      lastActivityAt = value;
      lastActivity = time;
    }
  };
  const sessionSummaries: ProjectOverview['sessions'] = options.includeSessions ? [] : undefined;
  for (const session of sessions) {
    const native = options.nativeActivity.get(session.id);
    const storedAt = latestTurnActivityAt(session.turns);
    const status = native && (!storedAt || Date.parse(native.at) >= Date.parse(storedAt)) ? native.status : session.status;
    sessionSummaries?.push({ id: session.id, threadId: session.threadId, title: session.title,
      agentKind: session.agentKind ?? 'codex', status, archivedAt: session.archivedAt });
    if (session.archivedAt) sessionCounts.idle++;
    else if (status === 'running' || status === 'unknown') sessionCounts[status]++;
    else sessionCounts.idle++;
    recordActivity(native?.at);
    recordActivity(storedAt ?? (native ? undefined : session.updatedAt));
  }
  let queuedError = false;
  for (const message of state?.messages ?? []) {
    delivery[message.status]++;
    if (message.status === 'queued' && message.error) queuedError = true;
    recordActivity(message.createdAt);
  }
  const reportedActivity = latestProgress?.activity.trim().toLowerCase();
  if (reportedActivity === 'blocked' || reportedActivity === 'waiting_user') attentionReasons.push(reportedActivity);
  else if (latestProgress?.blockers.some(blocker => blocker.trim())) attentionReasons.push('reported_blocker');
  if (queuedError) attentionReasons.push('queued_delivery_error');
  if (delivery.unknown) attentionReasons.push('delivery_unknown');

  const { box, host } = options;
  const boxFailed = box?.phase === 'failed' && box.status !== 'unknown';
  if (boxFailed) attentionReasons.push('box_failed');
  const runtime: ProjectOverview['runtime'] = project.sandbox ? {
    sandboxId: project.sandbox.id, status: boxFailed ? 'failed' : box?.status ?? 'unknown',
    phase: box?.phase, observedAt: box?.observedAt,
  } : host ? { status: host.status, lastSeenAt: host.lastSeenAt } : { status: 'unknown' };

  return {
    id: project.id, name: project.name, status: project.status ?? (project.archivedAt ? 'archived' : 'active'),
    workingDirectory: project.workingDirectory, runtimeType: projectRuntimeType(project), runtime,
    activity: latestProgress?.activity ?? (sessionCounts.running ? 'running'
      : delivery.submitting ? 'submitting' : delivery.queued ? 'queued' : 'not_observed'),
    lastActivityAt, sessionCount: sessions.length, sessionCounts,
    coordinatorSessionId: state?.coordinatorSessionId ?? null, generation: state?.generation ?? 0,
    ...(state?.handoff ? { handoff: state.handoff } : {}),
    latestProgress, delivery, needsAttention: attentionReasons.length > 0, attentionReasons,
    ...(sessionSummaries ? { sessions: sessionSummaries } : {}),
  };
}

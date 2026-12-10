import { z } from 'zod';

export const claudeBackgroundTaskId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,95}$/i);
export const claudeBackgroundLogQuery = z.strictObject({ cursor: z.string().min(1).max(128).optional() });
export type ClaudeBackgroundLogRequest = { taskId: string; cursor?: string };

const task = z.object({
  id: claudeBackgroundTaskId,
  sessionId: z.string().uuid().optional(),
  name: z.string().max(512).optional(),
  action: z.string().max(512).optional(),
  summary: z.string().max(512).optional(),
  status: z.enum(['running', 'waiting', 'completed', 'failed', 'stopped', 'cancelled', 'unknown']),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  lastActivityAt: z.iso.datetime({ offset: true }).optional(),
});

export const claudeBackgroundTasks = z.object({
  status: z.enum(['available', 'unavailable']),
  historyUnavailable: z.boolean().optional(),
  tasks: z.array(task).max(40),
});
export type ClaudeBackgroundTasks = z.infer<typeof claudeBackgroundTasks>;
export type ClaudeBackgroundTask = z.infer<typeof task>;

export const claudeBackgroundLog = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), text: z.string().max(16 * 1024 + 4), cursor: z.string().min(1).max(128),
    reset: z.boolean(), hasMore: z.boolean().optional() }),
  z.object({ status: z.enum(['missing', 'unavailable']) }),
]);
export type ClaudeBackgroundLog = z.infer<typeof claudeBackgroundLog>;

export function claudeBackgroundPath(sessionId: string, log?: ClaudeBackgroundLogRequest, nativeId?: string | null) {
  const query = new URLSearchParams();
  if (nativeId) query.set('nativeId', nativeId);
  if (log?.cursor) query.set('cursor', log.cursor);
  return '/sessions/' + encodeURIComponent(sessionId) + '/background-tasks' +
    (log ? '/' + encodeURIComponent(log.taskId) + '/logs' : '') + (query.size ? '?' + query : '');
}

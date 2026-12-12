import type { Hono } from 'hono';
import { z } from 'zod';
import { HttpError } from '../../util/errors.js';
import { streamSSE } from 'hono/streaming';
import { claudeEffortLevels, SESSION_ACTIVITY_BATCH_LIMIT, type AppConfig, type Session, type StreamMessage, type SubmitTurnResponse } from '../../protocol/types.js';
import type { SessionManager } from './manager.js';
import { claudeReattach } from '../../protocol/runtime-connector.js';
import { claudeBackgroundLogQuery, claudeBackgroundTaskId } from '../../protocol/claude-background-tasks.js';
import { normalizePermissionMode } from '../../protocol/permission-modes.js';

// ACP v1 includes older running turns before its exclusive paging anchor.
export function historyWindow(session: Session, limit = 20): Session {
  let cursor = session.historyNextCursor;
  if (cursor === undefined) {
    // Local read-only transcripts have no upstream pagination.
    if (session.settings.executionMode !== 'local' || !session.turns.length || session.historyError) return session;
    cursor = session.turns.length > limit ? 'before:' + session.turns[session.turns.length - limit].id : null;
  }
  const anchor = cursor?.startsWith('before:') ? cursor.slice(7) : undefined;
  const start = anchor ? session.turns.findIndex(turn => turn.id === anchor || turn.nativeTurnId === anchor) : 0;
  const extraRunningTurns = start > 0 ? session.turns.slice(0, start).filter(turn => turn.status === 'running')
    : session.extraRunningTurns ?? [];
  return { ...session, historyNextCursor: cursor, turns: start > 0 ? session.turns.slice(start) : session.turns, hasMore: !!cursor, extraRunningTurns };
}

const settingsSchema = z.object({
  executionMode: z.enum(['local', 'sandbox']),
  workingDirectory: z.string().trim().min(1).max(4096),
  model: z.string().trim().max(200),
  modelEntryId: z.string().trim().min(1).max(100),
  modelReasoningEffort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']),
  claudeEffort: z.enum(claudeEffortLevels),
  permissionMode: z.unknown().transform(value => normalizePermissionMode(value)),
  collaborationMode: z.enum(['default', 'plan']),
  fastMode: z.boolean(),
  sandboxMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  webSearchMode: z.enum(['disabled', 'cached', 'live']),
  networkAccessEnabled: z.boolean(),
}).partial().strict();

export function installSessionsRoutes(app: Hono, manager: SessionManager, config: AppConfig) {
  const requireAllowedExecution = (mode: string | undefined, projectId?: string) => {
    if (config.sandbox?.enabled && mode !== 'sandbox' && !(mode === 'local' && manager.registeredHostEnabled(projectId)))
      throw new HttpError(403, '已启用容器执行，本机会话仅供查看历史；请在 Sandbox 项目中创建会话');
  };
  const requireSessionExecution = async (id: string, mode?: string) => {
    const session = await manager.readMetadata(id);
    requireAllowedExecution(session.settings.executionMode, session.projectId);
    if (mode) requireAllowedExecution(mode, session.projectId);
  };
  app.get('/api/sessions', async c => {
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.listStored());
  });
  app.post('/api/sessions', async c => {
    const input = z.object({
      projectId: z.string().uuid().optional(), agentKind: z.enum(['codex', 'claude-code']).optional(), settings: settingsSchema.optional(), title: z.string().trim().min(1).max(100).optional(), clientRequestId: z.uuid().optional(),
    }).strict().parse(await c.req.json());
    // Use the project's execution mode when the request omits it.
    const project = input.projectId ? manager.getProject(input.projectId) : undefined;
    requireAllowedExecution(project?.executionMode ?? input.settings?.executionMode ?? config.defaults.executionMode, project?.id);
    if (input.settings?.executionMode) requireAllowedExecution(input.settings.executionMode, project?.id);
    return c.json(await manager.create(input), 201);
  });
  app.get('/api/sessions/activity', async c => {
    const ids = z.array(z.string().min(1).max(36)).min(1).max(SESSION_ACTIVITY_BATCH_LIMIT).parse(c.req.queries('id'));
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.readActivities(ids, c.req.raw.signal));
  });
  app.get('/api/sessions/:id', async c => {
    c.header('Cache-Control', 'no-store');
    const limit = z.coerce.number().int().min(1).max(20).default(20).parse(c.req.query('limit'));
    return c.json(historyWindow(await manager.read(c.req.param('id'), c.req.raw.signal, limit), limit));
  });
  app.get('/api/sessions/:id/subagents', async c => c.json(await manager.subagents(c.req.param('id'))));
  app.get('/api/sessions/:id/background-tasks', async c => {
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.backgroundTasks(c.req.param('id'), c.req.raw.signal));
  });
  app.get('/api/sessions/:id/background-tasks/:taskId/logs', async c => {
    const taskId = claudeBackgroundTaskId.parse(c.req.param('taskId'));
    const { cursor } = claudeBackgroundLogQuery.parse(c.req.query());
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.backgroundTasks(c.req.param('id'), c.req.raw.signal, { taskId, cursor }));
  });
  app.get('/api/sessions/:id/compaction', async c => {
    const input = z.object({ itemId: z.string().min(1).max(191).optional(), segment: z.coerce.number().int().positive().optional(),
      threadId: z.string().uuid().optional() }).strict().refine(value => Boolean(value.itemId) !== Boolean(value.segment), '指定一个压缩事件或段号')
      .parse(c.req.query());
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.compaction(c.req.param('id'), { itemId: input.itemId, segment: input.segment }, input.threadId, c.req.raw.signal));
  });
  app.get('/api/sessions/:id/turns', async c => {
    const cursor = z.string().min(1).max(4096).parse(c.req.query('cursor'));
    return c.json(await manager.olderTurns(c.req.param('id'), cursor, c.req.raw.signal));
  });
  app.get('/api/sessions/:id/billing', async c => c.json(await manager.billing(c.req.param('id'))));
  app.post('/api/sessions/:id/connection', async c => {
    await requireSessionExecution(c.req.param('id'));
    return c.json(await manager.nativeConnection(c.req.param('id'), c.req.raw.signal));
  });
  app.post('/api/sessions/:id/thread', async c => {
    const { threadId } = z.object({ threadId: z.string().min(1).max(191) }).strict().parse(await c.req.json());
    await requireSessionExecution(c.req.param('id'));
    return c.json(await manager.bindNativeThread(c.req.param('id'), threadId));
  });
  app.patch('/api/sessions/:id', async c => {
    const input = z.object({ title: z.string().trim().min(1).max(100).optional(), settings: settingsSchema.optional(), archived: z.boolean().optional() }).strict().parse(await c.req.json());
    await requireSessionExecution(c.req.param('id'), input.settings?.executionMode);
    return c.json(await manager.update(c.req.param('id'), input));
  });
  app.delete('/api/sessions/:id', async c => {
    await manager.delete(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/sessions/:id/turns', async c => {
    const input = z.object({ prompt: z.string().trim().min(1).max(200_000), images: z.array(z.string().max(4096)).max(5).default([]), clientRequestId: z.string().uuid().optional() }).strict().parse(await c.req.json());
    await requireSessionExecution(c.req.param('id'));
    const turnId = await manager.startTurn(c.req.param('id'), input.prompt, input.images, input.clientRequestId);
    return c.json({ turnId } satisfies SubmitTurnResponse, 202);
  });
  app.post('/api/sessions/:id/stop', async c => {
    await manager.stop(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/sessions/:id/claude-reattach', async c => {
    const { terminateExternal } = claudeReattach.parse(await c.req.json());
    await requireSessionExecution(c.req.param('id'));
    return c.json(await manager.reattachClaude(c.req.param('id'), terminateExternal));
  });
  app.post('/api/sessions/:id/turns/:turnId/user-input/:requestId', async c => {
    const { answer, answers } = z.object({ answer: z.string().trim().min(1).max(20_000), answers: z.array(z.string().trim().min(1).max(20_000)).min(1).max(10).optional() }).strict().parse(await c.req.json());
    await requireSessionExecution(c.req.param('id'));
    return c.json(await manager.answerUserInput(c.req.param('id'), c.req.param('turnId'), c.req.param('requestId'), answer, answers));
  });
  app.get('/api/sessions/:id/events', async c => {
    const id = c.req.param('id');
    await manager.readMetadata(id);
    return streamSSE(c, async stream => {
      let queue: Promise<void> = Promise.resolve();
      let closed = false;
      let finish!: () => void;
      const disconnected = new Promise<void>(resolve => { finish = resolve; });
      const send = (message: StreamMessage) => {
        queue = queue.then(async () => {
          if (closed) return;
          if (!closed) await stream.writeSSE({ data: JSON.stringify('session' in message ? { ...message, session: historyWindow(message.session) } : message) });
        }).catch(() => { closed = true; finish(); });
      };
      const unsubscribe = manager.subscribe(id, send);
      const heartbeat = setInterval(() => {
        queue = queue.then(async () => {
          if (!closed) await stream.write(': heartbeat\n\n');
        }).catch(() => { closed = true; finish(); });
      }, 15_000);
      const abort = () => { closed = true; finish(); };
      const signal = c.req.raw.signal;
      stream.onAbort(abort);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      try { await disconnected; }
      finally { signal.removeEventListener('abort', abort); clearInterval(heartbeat); unsubscribe(); }
    });
  });
  app.post('/api/sessions/:id/images', async c => {
    await requireSessionExecution(c.req.param('id'));
    const form = await c.req.formData();
    const image = form.get('image');
    if (!(image instanceof File)) throw new HttpError(400, '请选择图片文件');
    if (image.size > 10 * 1024 * 1024 || image.size === 0) throw new HttpError(400, '图片大小须在 1 字节到 10 MB 之间');
    const bytes = new Uint8Array(await image.arrayBuffer());
    const header = Buffer.from(bytes);
    const extension = header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'png'
      : header[0] === 255 && header[1] === 216 && header[2] === 255 ? 'jpg'
      : header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP' ? 'webp'
      : null;
    if (!extension) throw new HttpError(400, '仅支持 PNG、JPEG 和 WebP 图片');
    const path = await manager.uploadImage(c.req.param('id'), bytes, extension);
    return c.json({ path, name: image.name }, 201);
  });
}

import type { Hono } from 'hono';
import { z } from 'zod';
import { HttpError } from '../../util/errors.js';
import { streamSSE } from 'hono/streaming';
import { claudeEffortLevels, SESSION_ACTIVITY_BATCH_LIMIT, type AppConfig, type StreamMessage, type SubmitTurnResponse } from '../../protocol/types.js';
import type { SessionManager } from './manager.js';

const settingsSchema = z.object({
  executionMode: z.enum(['local', 'sandbox']),
  workingDirectory: z.string().trim().min(1).max(4096),
  model: z.string().trim().max(200),
  modelEntryId: z.string().trim().min(1).max(100),
  modelReasoningEffort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']),
  claudeEffort: z.enum(claudeEffortLevels),
  collaborationMode: z.enum(['default', 'plan']),
  fastMode: z.boolean(),
  sandboxMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  webSearchMode: z.enum(['disabled', 'cached', 'live']),
  networkAccessEnabled: z.boolean(),
}).partial().strict();

export function installSessionsRoutes(app: Hono, manager: SessionManager, config: AppConfig) {
  const requireAllowedExecution = (mode: string | undefined) => {
    if (config.sandbox?.enabled && mode !== 'sandbox') throw new HttpError(403, '已启用容器执行，本机会话仅供查看历史；请在 Sandbox 项目中创建会话');
  };
  app.use('/api/sessions/:id/*', async (c, next) => {
    if (!['GET', 'HEAD'].includes(c.req.method) && !c.req.path.endsWith('/connection')
      && (await manager.readMetadata(c.req.param('id')!)).managedBy) throw new HttpError(409, '此会话由工作台管理，请从工作台操作');
    await next();
  });
  app.use('/api/sessions/:id', async (c, next) => {
    if (['DELETE', 'PATCH'].includes(c.req.method) && (await manager.readMetadata(c.req.param('id')!)).managedBy)
      throw new HttpError(409, '此会话由工作台管理，请从工作台操作');
    await next();
  });
  app.get('/api/sessions', async c => {
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.listStored());
  });
  app.post('/api/sessions', async c => {
    const input = z.object({
      projectId: z.string().uuid().optional(), agentKind: z.enum(['codex', 'claude-code']).optional(), settings: settingsSchema.optional(), threadId: z.string().uuid().optional(), title: z.string().trim().min(1).max(100).optional(),
    }).strict().parse(await c.req.json());
    // Mirror the manager's effective mode, including omitted settings and legacy
    // project defaults, before it can create or resume a host Codex thread.
    const project = input.projectId ? manager.getProject(input.projectId) : undefined;
    requireAllowedExecution(project?.executionMode ?? input.settings?.executionMode ?? config.defaults.executionMode);
    if (input.settings?.executionMode) requireAllowedExecution(input.settings.executionMode);
    return c.json(await manager.create(input), 201);
  });
  app.get('/api/sessions/activity', async c => {
    const ids = z.array(z.string().min(1).max(36)).min(1).max(SESSION_ACTIVITY_BATCH_LIMIT).parse(c.req.queries('id'));
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.readActivities(ids, c.req.raw.signal));
  });
  app.get('/api/sessions/:id', async c => {
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.read(c.req.param('id')));
  });
  app.get('/api/sessions/:id/subagents', async c => c.json(await manager.subagents(c.req.param('id'))));
  app.get('/api/sessions/:id/compaction', async c => {
    const input = z.object({ itemId: z.string().min(1).max(191).optional(), segment: z.coerce.number().int().positive().optional(),
      threadId: z.string().uuid().optional() }).strict().refine(value => Boolean(value.itemId) !== Boolean(value.segment), '指定一个压缩事件或段号')
      .parse(c.req.query());
    c.header('Cache-Control', 'no-store');
    return c.json(await manager.compaction(c.req.param('id'), { itemId: input.itemId, segment: input.segment }, input.threadId, c.req.raw.signal));
  });
  app.get('/api/sessions/:id/turns', async c => {
    const cursor = z.string().min(1).max(4096).parse(c.req.query('cursor'));
    return c.json(await manager.olderTurns(c.req.param('id'), cursor));
  });
  app.get('/api/sessions/:id/billing', async c => c.json(await manager.billing(c.req.param('id'))));
  app.post('/api/sessions/:id/connection', async c => {
    requireAllowedExecution((await manager.readMetadata(c.req.param('id'))).settings.executionMode);
    return c.json(await manager.nativeConnection(c.req.param('id'), c.req.raw.signal));
  });
  app.post('/api/sessions/:id/thread', async c => {
    const { threadId } = z.object({ threadId: z.string().min(1).max(191) }).strict().parse(await c.req.json());
    requireAllowedExecution((await manager.readMetadata(c.req.param('id'))).settings.executionMode);
    if (await manager.isWorkflowThread(threadId)) throw new HttpError(409, '线程由工作台管理');
    return c.json(await manager.bindNativeThread(c.req.param('id'), threadId));
  });
  app.patch('/api/sessions/:id', async c => {
    const input = z.object({ title: z.string().trim().min(1).max(100).optional(), settings: settingsSchema.optional(), archived: z.boolean().optional() }).strict().parse(await c.req.json());
    requireAllowedExecution((await manager.readMetadata(c.req.param('id'))).settings.executionMode);
    if (input.settings?.executionMode) requireAllowedExecution(input.settings.executionMode);
    return c.json(await manager.update(c.req.param('id'), input));
  });
  app.delete('/api/sessions/:id', async c => {
    await manager.delete(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/sessions/:id/turns', async c => {
    const input = z.object({ prompt: z.string().trim().min(1).max(200_000), images: z.array(z.string().max(4096)).max(5).default([]), clientRequestId: z.string().uuid().optional() }).strict().parse(await c.req.json());
    requireAllowedExecution((await manager.readMetadata(c.req.param('id'))).settings.executionMode);
    const turnId = await manager.startTurn(c.req.param('id'), input.prompt, input.images, input.clientRequestId);
    return c.json({ turnId } satisfies SubmitTurnResponse, 202);
  });
  app.post('/api/sessions/:id/stop', async c => {
    await manager.stop(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/sessions/:id/turns/:turnId/user-input/:requestId', async c => {
    const { answer, answers } = z.object({ answer: z.string().trim().min(1).max(20_000), answers: z.array(z.string().trim().min(1).max(20_000)).min(1).max(10).optional() }).strict().parse(await c.req.json());
    requireAllowedExecution((await manager.readMetadata(c.req.param('id'))).settings.executionMode);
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
          if (!closed) await stream.writeSSE({ data: JSON.stringify(message) });
        }).catch(() => { closed = true; finish(); });
      };
      const unsubscribe = manager.subscribe(id, send);
      const heartbeat = setInterval(() => {
        queue = queue.then(async () => {
          if (!closed) await stream.write(': heartbeat\n\n');
        }).catch(() => { closed = true; finish(); });
      }, 15_000);
      stream.onAbort(() => { closed = true; finish(); });
      try { await disconnected; } finally { clearInterval(heartbeat); unsubscribe(); }
    });
  });
  app.post('/api/sessions/:id/images', async c => {
    requireAllowedExecution((await manager.readMetadata(c.req.param('id'))).settings.executionMode);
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

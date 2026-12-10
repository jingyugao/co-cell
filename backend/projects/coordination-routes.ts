import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { HttpError } from '../../util/errors.js';
import type { ProjectCoordinator } from './coordinator.js';

type SandboxScope = { Bindings: { projectId: string }; Variables: { sessionId: string } };
const sandboxPath = '/proxy/_cocell/project';
const sessionId = z.string().uuid();
const generation = z.number().int().positive();
const caller = z.strictObject({ sessionId, generation });

export function projectCoordinationRoutes(coordinator: ProjectCoordinator, sandbox = false) {
  const app = new Hono<SandboxScope>();
  const base = '/api/projects/:id';
  const projectId = (c: Context<SandboxScope>) => {
    const id = c.req.param('id')!;
    if (sandbox && id !== c.env.projectId) throw new HttpError(403, 'Sandbox 只能访问所属项目');
    return id;
  };
  const checkCaller = (c: Context<SandboxScope>, id: string) => {
    if (sandbox && id !== c.get('sessionId')) throw new HttpError(400, '请求中的 Session 与调用 Session 不一致');
  };
  if (sandbox) {
    // The resource proxy supplies the project binding. The header selects a logical Session within it.
    app.use('/api/projects/*', async (c, next) => {
      if (c.req.header('origin')) throw new HttpError(403, '不允许跨站请求');
      const id = sessionId.safeParse(c.req.header('x-cocell-session-id'));
      if (!id.success) throw new HttpError(400, '缺少有效的调用 Session ID，请显式指定 --session');
      await coordinator.requireSandboxSession(c.env.projectId, id.data);
      c.set('sessionId', id.data);
      c.header('Cache-Control', 'no-store');
      await next();
    });
    app.use('/api/projects/*', bodyLimit({ maxSize: 2 * 1024 * 1024 }));
    app.get('/api/projects', async c => {
      const { id, name, status, runtimeType, workingDirectory } = await coordinator.overview(c.env.projectId);
      return c.json([{ id, name, status, runtimeType, workingDirectory }]);
    });
    app.get('/api/projects/overview', async c => {
      if (c.req.queries('id')?.some(id => id !== c.env.projectId)) throw new HttpError(403, 'Sandbox 只能访问所属项目');
      return c.json([await coordinator.overview(c.env.projectId)]);
    });
  } else {
    app.post(base + '/coordinator', async c => {
      const input = z.strictObject({ sessionId }).parse(await c.req.json());
      const state = await coordinator.assign(projectId(c), input.sessionId);
      return c.json({ coordinatorSessionId: state.coordinatorSessionId, generation: state.generation });
    });
  }
  app.post(base + '/join', async c => {
    const input = z.strictObject({ sessionId }).parse(await c.req.json());
    checkCaller(c, input.sessionId);
    return c.json(await coordinator.join(projectId(c), input.sessionId));
  });
  app.post(base + '/messages', async c => {
    const input = z.strictObject({ message: z.string().trim().min(1).max(200_000), requestId: z.string().uuid().optional(), messageId: z.string().uuid().optional() }).parse(await c.req.json());
    const requestId = input.requestId ?? input.messageId ?? randomUUID();
    return c.json(await coordinator.send(projectId(c), input.message, requestId, input.messageId ?? requestId,
      sandbox ? c.get('sessionId') : undefined), 202);
  });
  app.get('/api/projects/:id/messages/:requestId', async c =>
    c.json(await coordinator.result(projectId(c), c.req.param('requestId'))));
  app.post(base + '/report', async c => {
    const input = caller.extend({ summary: z.string().trim().min(1).max(20000), activity: z.string().trim().min(1).max(2000), blockers: z.array(z.string().max(2000)).max(50), requestId: z.string().uuid().optional() }).parse(await c.req.json());
    const { sessionId: id, generation: version, ...report } = input;
    checkCaller(c, id);
    return c.json(await coordinator.report(projectId(c), id, version, report));
  });
  const handoff = z.strictObject({ targetSessionId: sessionId, documentRef: z.string().trim().min(1).max(4096) });
  app.post(base + '/handoff', async c => {
    const body = await c.req.json();
    if (sandbox) {
      const { targetSessionId, documentRef, generation: version } = handoff.extend({ generation }).parse(body);
      return c.json(await coordinator.handoff(projectId(c), targetSessionId, documentRef, { sessionId: c.get('sessionId'), generation: version }));
    }
    const { targetSessionId, documentRef } = handoff.parse(body);
    return c.json(await coordinator.handoff(projectId(c), targetSessionId, documentRef));
  });
  app.post(base + '/handoff/complete', async c => {
    const input = caller.extend({ handoffId: z.string().uuid() }).parse(await c.req.json());
    checkCaller(c, input.sessionId);
    const state = await coordinator.complete(projectId(c), input.sessionId, input.generation, input.handoffId);
    return c.json({ coordinatorSessionId: state.coordinatorSessionId, generation: state.generation });
  });
  app.post(base + '/coordinator/resume', async c => {
    const actor = sandbox ? { sessionId: c.get('sessionId'), generation: generation.parse((await c.req.json())?.generation) } : undefined;
    const state = await coordinator.resume(projectId(c), actor);
    return c.json({ coordinatorSessionId: state.coordinatorSessionId, generation: state.generation });
  });
  return app;
}

export function sandboxProjectHandler(coordinator: ProjectCoordinator) {
  const app = new Hono<SandboxScope>();
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status as 400);
    if (error instanceof z.ZodError) return c.json({ error: error.issues.map(issue => issue.message).join(', ') }, 400);
    if (error instanceof SyntaxError) return c.json({ error: '请求 JSON 格式错误' }, 400);
    console.error('Sandbox project request failed:', error.message);
    return c.json({ error: '服务器处理失败，请查看服务端日志' }, 500);
  });
  app.route(sandboxPath, projectCoordinationRoutes(coordinator, true));
  return (projectId: string, request: IncomingMessage, response: ServerResponse) =>
    getRequestListener(raw => app.fetch(raw, { projectId }), { overrideGlobalObjects: false })(request, response);
}

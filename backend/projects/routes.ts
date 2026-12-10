import type { AgentProfiles } from '../shared-files/agent-profiles.js';
import { randomUUID } from 'node:crypto';
import type { AgentRuntime } from '../shared-files/agent-runtime.js';
import type { ImageCatalog } from '../images/service.js';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { HttpError } from '../../util/errors.js';
import type { SessionManager } from '../sessions/manager.js';
import { workspaceFileResponse } from '../workspaces/http-files.js';
import { applicationCookies, applicationSetCookie, previewLocation } from './preview-policy.js';
import { serviceHost } from './service-host.js';
import { PROJECT_OPERATION_WAIT_MS, type HarnessUpgradeRequest, type ProjectSummary } from '../../protocol/types.js';
import { resumeStream } from './resume-stream.js';
import type { HostRuntimeStore } from '../host-runtimes/store.js';
import { cellboxProjectRegistration } from '../../protocol/runtime-connector.js';
import type { ProjectArchiveRequest, ProjectRestoreRequest } from '../../protocol/project-lifecycle.js';

const projectArchiveRequest = z.strictObject({ useExistingBackup: z.boolean().optional() }) satisfies z.ZodType<ProjectArchiveRequest>;
const projectRestoreRequest = z.strictObject({ imageVersionId: z.string().min(1).max(256).optional() }) satisfies z.ZodType<ProjectRestoreRequest>;

type ProjectRoutesManager = Pick<SessionManager, 'listProjects' | 'listProjectsWithArchives' | 'listStored' | 'getProject' | 'readProject' | 'enterProject' | 'createProject' | 'updateProject' | 'deleteProject' | 'preview' | 'projectService' | 'projectCoordinator' | 'projectFileResponse' | 'createProjectSandbox' | 'restoreProjectSandbox' | 'restoreArchivedProject' | 'rebuildProjectSandbox' | 'resumeProjectSandbox' | 'ensureProjectAwake' | 'releaseProjectSandbox' | 'checkpointProjectSandbox' | 'archiveProjectNow' | 'backupProjectNow' | 'refreshProjectSandboxRuntime'>;

function projectOperationResponse(c: Context, project: Awaited<ReturnType<ProjectRoutesManager['enterProject']>>) {
  return c.json(project, 200);
}

async function optionalJson(c: Context): Promise<unknown> {
  const body = await c.req.text();
  try { return body ? JSON.parse(body) : {}; }
  catch { throw new HttpError(400, '请求 JSON 无效'); }
}

export async function proxyProjectService(manager: Pick<SessionManager, 'projectService'>, projectId: string, port: number,
  path: string, request: Request, prefix: string, isolatedOrigin = false): Promise<Response> {
  const requestHeaders = new Headers(request.headers);
  const cookie = isolatedOrigin ? applicationCookies(requestHeaders.get('cookie')) : undefined;
  if (cookie) requestHeaders.set('cookie', cookie); else requestHeaders.delete('cookie');
  const response = await manager.projectService(projectId, port, path, new Request(request, { headers: requestHeaders }));
  const headers = new Headers(response.headers);
  const location = headers.get('location');
  if (location) headers.set('location', previewLocation(location, port, path, prefix));
  headers.delete('set-cookie');
  if (isolatedOrigin) for (const raw of response.headers.getSetCookie()) {
    const cookie = applicationSetCookie(raw);
    if (cookie) headers.append('set-cookie', cookie);
  }
  headers.set('Cache-Control', 'no-store');
  if (!isolatedOrigin) headers.set('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups');
  headers.set('Referrer-Policy', isolatedOrigin ? 'same-origin' : 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function installProjectsRoutes(app: Hono, manager: ProjectRoutesManager,
  previewHosts?: { publicUrl: string; token: string }, images?: ImageCatalog, agents?: AgentProfiles,
  agentRuntime?: Pick<AgentRuntime, 'installationFor'>, hostRuntimes?: Pick<HostRuntimeStore, 'list'>) {
  app.post('/api/projects/:id/backup', async c => projectOperationResponse(c, await manager.backupProjectNow(c.req.param('id'))));
  app.post('/api/projects/:id/sandbox/rebuild', async c => {
    const input = projectRestoreRequest.parse(await optionalJson(c));
    return projectOperationResponse(c, await manager.rebuildProjectSandbox(c.req.param('id'), input.imageVersionId));
  });
  app.post('/api/projects/:id/sandbox/create', async c => projectOperationResponse(c,
    await manager.createProjectSandbox(c.req.param('id'))));
  app.post('/api/projects/:id/sandbox/restore', async c => {
    const input = projectRestoreRequest.parse(await optionalJson(c));
    return projectOperationResponse(c, await manager.restoreProjectSandbox(c.req.param('id'), input.imageVersionId));
  });
  app.post('/api/projects/:id/restore', async c => {
    const input = projectRestoreRequest.parse(await optionalJson(c));
    return projectOperationResponse(c, await manager.restoreArchivedProject(c.req.param('id'), input.imageVersionId));
  });
  app.post('/api/projects/:id/sandbox/ensure-awake', async c =>
    c.json(await manager.ensureProjectAwake(c.req.param('id'), c.req.raw.signal)));
  app.post('/api/projects/:id/sandbox/resume', async c => {
    const id = c.req.param('id');
    if (c.req.header('Accept')?.split(',').some(type => type.trim().split(';')[0] === 'text/event-stream'))
      return resumeStream(c, observe => manager.resumeProjectSandbox(id, undefined, observe));
    return projectOperationResponse(c, await manager.resumeProjectSandbox(id, c.req.raw.signal));
  });
  app.post('/api/projects/:id/sandbox/checkpoint', async c => projectOperationResponse(c, await manager.checkpointProjectSandbox(c.req.param('id'))));
  app.post('/api/projects/:id/sandbox/release', async c => projectOperationResponse(c, await manager.releaseProjectSandbox(c.req.param('id'))));
  app.post('/api/projects/:id/sandbox/refresh-runtime', async c => {
    const raw = await c.req.text();
    let body: unknown;
    try { body = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, '请求 JSON 无效'); }
    const { revision }: HarnessUpgradeRequest = z.object({ revision: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict().parse(body);
    return projectOperationResponse(c, await manager.refreshProjectSandboxRuntime(c.req.param('id'), revision));
  });
  const content = async (c: Context) => {
    const path = c.req.query('path');
    if (!path) throw new HttpError(400, '缺少文件路径');
    const response = await manager.projectFileResponse(c.req.param('id')!, path, c.req.raw);
    return workspaceFileResponse(response, path, c.req.query('download') === '1');
  };
  app.get('/api/projects/:id/files/content', content);
  app.get('/api/projects/:id/files', content);

  app.get('/api/projects/:id/preview', async c => {
    const href = c.req.query('url');
    if (!href || href.length > 8192) throw new HttpError(400, '预览链接无效');
    const legacyPath = await manager.preview(c.req.param('id'), href);
    if (!previewHosts) return c.redirect(legacyPath, 302);
    const target = new URL(href);
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    const host = serviceHost(c.req.param('id'), port, previewHosts.publicUrl, previewHosts.token);
    const base = new URL(previewHosts.publicUrl);
    return c.redirect(`${base.protocol}//${host}${target.pathname}${target.search}${target.hash}`, 302);
  });

  const service = async (c: Context) => {
    const projectId = c.req.param('id');
    if (!projectId) throw new HttpError(400, '项目 ID 无效');
    const port = Number(c.req.param('port'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '服务端口无效');
    const prefix = `/api/projects/${encodeURIComponent(projectId)}/service/${port}`;
    const url = new URL(c.req.url);
    const path = (url.pathname.slice(prefix.length) || '/') + url.search;
    return proxyProjectService(manager, projectId, port, path, c.req.raw, prefix);
  };
  app.all('/api/projects/:id/service/:port', service);
  app.all('/api/projects/:id/service/:port/*', service);

  const agentProfileId = z.string().max(64).refine(async id => { if (!agents) return id === 'default'; await agents.get(id); return true; },'Agent 不存在').optional();
  const projectSchema = z.object({ agentProfileId, name: z.string().trim().min(1).max(100), requirementUrl: z.string().trim().max(4096).url().refine(value => /^https?:\/\//i.test(value), '仅支持 HTTP 或 HTTPS 链接').nullable().optional() }).strict();
  const withAgentInstallation = async (project: ProjectSummary): Promise<ProjectSummary> => {
    if (project.workspaceId) return project;
    const agentInstallation = await agentRuntime?.installationFor(project);
    return agentInstallation ? { ...project, agentInstallation } : project;
  };
  const withHostStatus = async (projects: ProjectSummary[]) => {
    if (!hostRuntimes) return projects;
    const ids = [...new Set(projects.flatMap(p => p.runtimeId ? [p.runtimeId] : []))];
    if (!ids.length) return projects;
    const runtimes = new Map((await hostRuntimes.list(ids)).map(r => [r.id, r]));
    return projects.map(p => {
      const runtime = p.runtimeId && runtimes.get(p.runtimeId);
      if (!runtime) return p;
      return { ...p, hostRuntime: runtime, ...(p.workspaceId && runtime.engines?.length ? { hostExecution: 'connector' as const } : {}) };
    });
  };
  app.post('/api/projects/:id/archive', async c => {
    const input = projectArchiveRequest.parse(await optionalJson(c));
    const project = await manager.archiveProjectNow(c.req.param('id'), input);
    return projectOperationResponse(c, (await withHostStatus([project]))[0]);
  });
  app.post('/api/projects/:id/open', async c => {
    const project = await manager.enterProject(c.req.param('id'), c.req.raw.signal);
    return projectOperationResponse(c, (await withHostStatus([project]))[0]);
  });
  app.get('/api/projects', async c => {
    c.header('Cache-Control', 'no-store');
    const projects = await withHostStatus(await manager.listProjectsWithArchives());
    return c.json(await Promise.all(projects.map(project =>
      withAgentInstallation(project).catch(error => {
        if (error instanceof HttpError && error.status === 409) return project;
        throw error;
      }))));
  });
  app.get('/api/projects/overview', async c => {
    const ids = z.array(z.string().min(1).max(191)).max(100).parse(c.req.queries('id') ?? []);
    const [projects, sessions] = await Promise.all([manager.listProjectsWithArchives(), manager.listStored()]);
    const selected = ids.length ? new Set(ids) : undefined;
    if (selected && [...selected].some(id => !projects.some(project => project.id === id)))
      throw new HttpError(404, '一个或多个项目不存在');
    const overview: import('../../protocol/project-overview.js').ProjectOverview[] = projects
      .filter(project => !selected || selected.has(project.id))
      .map(project => ({ id: project.id, name: project.name, status: project.status ?? 'active',
        workingDirectory: project.workingDirectory, runtimeType: project.runtimeType,
        ...(project.coordinator?.coordinatorSessionId ? { coordinatorSessionId: project.coordinator.coordinatorSessionId, generation: project.coordinator.generation } : {}),
        ...(project.coordinator?.handoff ? { handoff: project.coordinator.handoff } : {}),
        ...(project.coordinator?.latestProgress ? { latestProgress: project.coordinator.latestProgress } : {}),
        sessions: sessions.filter(session => session.projectId === project.id).map(session => ({
          id: session.id, title: session.title, agentKind: session.agentKind ?? 'codex',
          status: session.status, archivedAt: session.archivedAt,
        })) }));
    c.header('Cache-Control', 'no-store');
    return c.json(overview);
  });
  const sessionId = z.string().uuid();
  const generation = z.number().int().positive();
  app.post('/api/projects/:id/coordinator', async c => {
    const input = z.strictObject({ sessionId }).parse(await c.req.json());
    const state = await manager.projectCoordinator.assign(c.req.param('id'), input.sessionId);
    return c.json({ coordinatorSessionId: state.coordinatorSessionId, generation: state.generation });
  });
  app.post('/api/projects/:id/join', async c => {
    const input = z.strictObject({ sessionId }).parse(await c.req.json());
    return c.json(await manager.projectCoordinator.join(c.req.param('id'), input.sessionId));
  });
  app.post('/api/projects/:id/messages', async c => {
    const input = z.strictObject({ message: z.string().trim().min(1).max(200_000), requestId: z.string().uuid().optional(), messageId: z.string().uuid().optional() }).parse(await c.req.json());
    const requestId = input.requestId ?? input.messageId ?? randomUUID();
    return c.json(await manager.projectCoordinator.send(c.req.param('id'), input.message, requestId, input.messageId ?? requestId), 202);
  });
  app.get('/api/projects/:id/messages/:requestId', async c => c.json(await manager.projectCoordinator.result(c.req.param('id'), c.req.param('requestId'))));
  app.post('/api/projects/:id/report', async c => {
    const input = z.strictObject({ sessionId, generation, summary: z.string().trim().min(1).max(20000), activity: z.string().trim().min(1).max(2000), blockers: z.array(z.string().max(2000)).max(50), requestId: z.string().uuid().optional() }).parse(await c.req.json());
    const { sessionId: caller, generation: version, ...report } = input;
    return c.json(await manager.projectCoordinator.report(c.req.param('id'), caller, version, report));
  });
  app.post('/api/projects/:id/handoff', async c => {
    const input = z.strictObject({ targetSessionId: sessionId, documentRef: z.string().trim().min(1).max(4096) }).parse(await c.req.json());
    return c.json(await manager.projectCoordinator.handoff(c.req.param('id'), input.targetSessionId, input.documentRef));
  });
  app.post('/api/projects/:id/handoff/complete', async c => {
    const input = z.strictObject({ sessionId, generation, handoffId: z.string().uuid() }).parse(await c.req.json());
    const state = await manager.projectCoordinator.complete(c.req.param('id'), input.sessionId, input.generation, input.handoffId);
    return c.json({ coordinatorSessionId: state.coordinatorSessionId, generation: state.generation });
  });
  app.post('/api/projects/:id/coordinator/resume', async c => {
    const state = await manager.projectCoordinator.resume(c.req.param('id'));
    return c.json({ coordinatorSessionId: state.coordinatorSessionId, generation: state.generation });
  });
  const createSchema = projectSchema.extend({ ...cellboxProjectRegistration.shape,
    imageId: z.string().min(1).max(4096).optional(), imageVersionId: z.string().min(1).max(200).optional(), name: z.string().trim().max(100).optional(), type: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional() })
    .refine(input => Boolean(input.name || input.requirementUrl), '请输入项目名称或绑定飞书需求')
    .refine(input => Boolean(input.imageId) === Boolean(input.imageVersionId), '镜像和版本必须一起选择');
  app.post('/api/projects', async c => {
    const { imageId, imageVersionId, ...input } = await createSchema.parseAsync(await c.req.json());
    if (imageId && !images) throw new HttpError(503, '镜像管理尚未初始化');
    const reservation = imageId ? await images!.acquireSelection(imageId, imageVersionId!) : await images?.acquireLatestSelection();
    try {
      return c.json(await manager.createProject({ ...input, ...(reservation?.selection ? { imageSelection: reservation.selection } : {}) }), 201);
    } finally { await reservation?.release(); }
  });
  app.get('/api/projects/:id', async c => {
    c.header('Cache-Control', 'no-store');
    const options = z.object({
      waitForOperation: z.string().min(1).max(200).optional(),
      waitMs: z.coerce.number().int().min(0).max(PROJECT_OPERATION_WAIT_MS).optional(),
    }).refine(input => input.waitForOperation !== undefined || input.waitMs === undefined, '等待操作时须提供 operation ID')
      .parse({ waitForOperation: c.req.query('waitForOperation'), waitMs: c.req.query('waitMs') });
    const project = await manager.readProject(c.req.param('id'), options, c.req.raw.signal);
    if (project.workspaceId) return c.json((await withHostStatus([project]))[0]);
    return c.json(await withAgentInstallation(project));
  });
  app.patch('/api/projects/:id', async c => {
    const input = await projectSchema.partial().extend({ status: z.enum(['active', 'completed', 'archived']).optional() }).parseAsync(await c.req.json());
    const project = await manager.updateProject(c.req.param('id'), input);
    return c.json((await withHostStatus([project]))[0]);
  });
  app.delete('/api/projects/:id', async c => { await manager.deleteProject(c.req.param('id')); return c.json({ ok: true }); });
}

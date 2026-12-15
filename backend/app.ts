import { installProjectExec, type BoxExec } from './projects/exec.js';
import { installProjectDefectRoutes, type ProjectDefects } from './projects/defects.js';
import { sandboxClaudeDefault } from './execution/claude-box.js';
import { registeredHostModel, registeredHostSettings } from './host-runtimes/execution.js';
import { CodexCatalogError } from './models/central-codex.js';
import { nativeCodexOptions } from './models/native-codex.js';
import type { AgentProfiles } from './shared-files/agent-profiles.js';
import type { AgentRuntime } from './shared-files/agent-runtime.js';
import { installAgentRoutes, profileFiles } from './shared-files/agent-routes.js';
import { installApiResourceRoutes } from './resource-proxy/routes.js';
import type { ApiResourceStore } from './resource-proxy/store.js';
import { installModelRoutes } from './models/routes.js';
import type { ModelService } from './models/service.js';
import type { AgentModels } from './models/agent-models.js';
import { installMemoryRoutes } from './memory/routes.js';
import type { MemoryService } from './memory/service.js';
import { installKnowledgeRoutes } from './knowledge/routes.js';
import type { KnowledgeService } from './knowledge/service.js';
import { installReportRoutes } from './reports/routes.js';
import type { ReportService } from './reports/service.js';
import { installImageRoutes } from './images/routes.js';
import type { ImageCatalog } from './images/service.js';
import { traceHttpRequest } from './infra/diagnostics/tracing.js';
import { pageLoadReportSchema, recordPageLoad, type PageLoadLogWriter } from './infra/diagnostics/page-load.js';
import { Hono } from 'hono';
import type { HostGateway } from './host-runtimes/gateway.js';
import { installHostRuntimeRoutes } from './host-runtimes/routes.js';
import { ConnectorError } from './host-runtimes/store.js';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AppConfig } from '../protocol/types.js';
import type { ModelOption } from '../protocol/model-types.js';
import type { NativeThreadProviderMismatchResponse } from '../protocol/native-app-server.js';
import { CodexThreadProviderMismatchError } from '../packages/agentcore/src/index.mjs';
import { SessionManager } from './sessions/manager.js';
import { HttpError, providerError, SandboxNotConfiguredError } from '../util/errors.js';
import type { SandboxInventoryReader } from './sandboxes/inventory.js';
import { SharedFiles } from './shared-files/service.js';

function runtimeDefaultOption(defaults: { model: string; modelEntryId: string }, model = defaults.model): ModelOption {
  return { id: defaults.modelEntryId, model, channelId: 'runtime-default', channelName: '',
    label: model === defaults.model ? model : `${defaults.model}（${model}）` };
}

import { installProjectsRoutes } from './projects/routes.js';
import { installSharedFilesRoutes } from './shared-files/routes.js';
import { installSandboxesRoutes } from './sandboxes/routes.js';
import { installSessionsRoutes } from './sessions/routes.js';
import { installNotificationRoutes } from './notifications/routes.js';
import type { NotificationStore } from './notifications/store.js';
import { installArchiveRoutes } from './routes/archives.js';
import { installOperatorAccess, type OperatorAccessOptions } from './access/operator.js';
import { proxyProjectService } from './projects/routes.js';
import type { SecretService } from './secrets/service.js';
import { installSecretRoutes } from './secrets/routes.js';
import { installToolRoutes } from './tools/routes.js';
import { installPwaAssets } from './infra/http/pwa.js';
import { installFileFavoriteRoutes } from './file-favorites/routes.js';
import { MAX_TOOL_PACKAGE_BASE64 } from './tools/packages.js';
import type { FileFavoriteRepository } from './file-favorites/repository.js';
import type { SkillCatalog } from './skills/catalog.js';
import type { SkillImports } from './skills/imports.js';
import type { AgentBuilder } from './agent-builder/service.js';
import { installAgentBuilderRoutes } from './agent-builder/routes.js';
import { installSkillRoutes, skillZipUploadBodyLimit, skillZipUploadPath } from './skills/routes.js';

export function createApp(manager: SessionManager, config: AppConfig, allowedHosts: string[], sandboxes: SandboxInventoryReader | undefined, sharedFiles = new SharedFiles(), notifications?: NotificationStore, operatorAccess?: OperatorAccessOptions & { hostGateway?: HostGateway }, images?: ImageCatalog, secrets?: SecretService, models?: ModelService, memory?: MemoryService, fileFavorites?: FileFavoriteRepository, knowledge?: KnowledgeService, runtimeLog?: PageLoadLogWriter, reports?: ReportService, apiResources?: ApiResourceStore, agents?: AgentProfiles, projectDefects?: ProjectDefects, agentModels?: AgentModels, skills?: SkillCatalog, skillImports?: SkillImports,
  agentRuntime?: Pick<AgentRuntime, 'installationFor'>, agentBuilder?: AgentBuilder, boxExec?: BoxExec) {
  const app = new Hono();
  if (knowledge?.hooks) app.route('/internal/hindsight', knowledge.hooks.routes());
  app.all('/internal/hindsight/*', c => c.body(null, 403));
  app.get('/healthz', c => c.text('ok'));
  app.use('/api/*', traceHttpRequest);
  if (operatorAccess) installOperatorAccess(app, {
    ...operatorAccess,
    hostConnectorEnabled: Boolean(operatorAccess.hostGateway),
    serviceProxy: (projectId, port, path, request) =>
      proxyProjectService(manager, projectId, port, path, request, '', true),
  });
  if (manager.sharedStateEnabled) app.use('/api/*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (pathname.startsWith('/api/connector/') || pathname.startsWith('/api/runtimes') || pathname.startsWith('/api/agent-builder/')) return next();
    // These project-scoped routes refresh their own project from durable state.
    // Session reads and controls also load their own durable record.
    const projectScoped = c.req.method === 'GET' && /^\/api\/projects\/[^/]+$/.test(pathname)
      || c.req.method === 'POST' && /^\/api\/projects\/[^/]+\/(?:open|sandbox\/resume)$/.test(pathname);
    const sessionScoped = c.req.method === 'GET' && pathname === '/api/sessions'
      || /^\/api\/sessions\/[^/]+(?:\/|$)/.test(pathname);
    if (pathname === '/api/diagnostics/page-load' && c.req.method === 'POST'
      || pathname.startsWith('/api/tool-runtime/') || /^\/api\/projects\/[^/]+\/defects(?:\/|$)/.test(pathname) || projectScoped || sessionScoped) return next();
    await manager.refreshSharedState();
    await next();
  });
  installPwaAssets(app);

  app.use('/api/*', async (c, next) => {
    const host = c.req.header('host');
    if (!operatorAccess && (!host || !allowedHosts.includes(host))) return c.json({ error: '仅允许从本机访问' }, 403);
    const origin = c.req.header('origin');
    const originAllowed = operatorAccess
      ? origin === new URL(operatorAccess.publicUrl).origin
      : allowedHosts.some(hostname => origin === `http://${hostname}`);
    if (origin && !originAllowed) {
      return c.json({ error: '不允许跨站请求' }, 403);
    }
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    await next();
  });
  const regularBodyLimit = bodyLimit({ maxSize: 12 * 1024 * 1024, onError: c => c.json({ error: '请求过大，图片最大 10 MB' }, 413) });
  const pageLoadBodyLimit = bodyLimit({ maxSize: 48 * 1024, onError: c => c.json({ error: '请求过大' }, 413) });
  const packageBodyLimit = bodyLimit({ maxSize: MAX_TOOL_PACKAGE_BASE64 + 1024 * 1024, onError: c => c.json({ error: '工具包请求过大，文件总量最大 64 MiB' }, 413) });
  const skillZipBodyLimit = bodyLimit({ maxSize: skillZipUploadBodyLimit, onError: c => c.json({ error: 'Skill ZIP 最大 16 MiB' }, 413) });
  app.use('/api/*', (c, next) => {
    if (c.req.method === 'POST') {
      if (c.req.path === '/api/tool-packages') return packageBodyLimit(c, next);
      if (c.req.path === '/api/diagnostics/page-load') return pageLoadBodyLimit(c, next);
      if (c.req.path === skillZipUploadPath) return skillZipBodyLimit(c, next);
    }
    return regularBodyLimit(c, next);
  });
  app.onError((error, c) => {
    if (error instanceof CodexThreadProviderMismatchError) return c.json({ error: error.message, code: error.code,
      threadId: error.threadId, expectedProvider: error.expectedProvider, actualProvider: error.actualProvider,
    } satisfies NativeThreadProviderMismatchResponse, 409);
    if (error instanceof SandboxNotConfiguredError || error instanceof CodexCatalogError) return c.json({ code: error.code, error: error.message }, error.status as 409 | 503);
    if (error instanceof ConnectorError) return c.json({ code: error.code, error: error.message }, error.status as 400);
    const detail = providerError(error);
    if (detail) return c.json({ error: detail.message, code: detail.code, ...(detail.upstreamStatus ? { upstreamStatus: detail.upstreamStatus } : {}) }, detail.status as 400);
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status as 400);
    if (error instanceof z.ZodError) return c.json({ error: error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') }, 400);
    if (error instanceof SyntaxError) return c.json({ error: '请求 JSON 格式错误' }, 400);
    console.error('Request failed:', error.message);
    return c.json({ error: '服务器处理失败，请查看服务端日志' }, 500);
  });

  app.get('/api/config', async c => {
    const projectId = c.req.query('projectId');
    if (!models && !projectId) return c.json(config);
    const project = projectId ? manager.listProjects().find(item => item.id === projectId) : undefined;
    if (projectId && !project) throw new HttpError(404, '项目不存在');
    const signal = c.req.raw.signal;
    if (project?.workspaceId) {
      const engines = await manager.registeredHostEngines(project);
      const [nativeCodex, nativeClaude, catalog] = await Promise.all([
        engines.includes('codex') ? manager.projectCodexModels(project, signal).catch(() => undefined) : undefined,
        engines.includes('claude-code') ? manager.hostClaudeDefaults(project, signal).catch(() => undefined) : undefined,
        engines.includes('claude-code') ? models?.sessionModelConfig() : undefined,
      ]);
      const modelOptions = engines.includes('codex')
        ? [runtimeDefaultOption(registeredHostModel, nativeCodex?.find(option => option.isDefault)?.model), ...nativeCodexOptions(nativeCodex ?? [])] : [];
      const claudeModelOptions = engines.includes('claude-code')
        ? [runtimeDefaultOption(registeredHostModel, nativeClaude?.model), ...(nativeClaude ? catalog?.claudeModelOptions ?? [] : [])] : [];
      return c.json({ ...config, models: modelOptions.map(option => option.model), modelOptions, claudeModelOptions,
        defaults: registeredHostSettings(config.defaults, project.workingDirectory),
        claudeDefaults: registeredHostModel, capabilities: { ...config.capabilities, codex: engines.includes('codex'),
          claudeCode: engines.includes('claude-code'), claudePermissionModes: nativeClaude?.supportsPermissionModes,
          nativeWebSocket: false, sandboxPreviews: false } });
    }
    if (project?.hostExecution === 'unavailable') return c.json({ ...config, models: [], modelOptions: [], claudeModelOptions: [],
      capabilities: { ...config.capabilities, codex: false, claudeCode: false, nativeWebSocket: false, sandboxPreviews: false } });
    if (!models) return c.json(config);
    const { restrictNativeCodex, ...catalog }: Awaited<ReturnType<AgentModels['config']>> =
      agentModels && (!project || project.executionMode === 'sandbox')
      ? await agentModels.config(projectId, project?.sandbox?.creation ? undefined : project?.sandbox?.id, c.req.raw.signal) : await models.sessionModelConfig();
    const [nativeCodex, nativeClaude] = await Promise.all([
      project && !project.centralRuntime && catalog.defaults.model ? manager.projectCodexModels(project, signal).catch(() => undefined) : undefined,
      project && catalog.claudeDefaults ? manager.sandboxClaudeDefaults(project, signal).catch(() => undefined) : undefined,
    ]);
    const modelOptions = nativeCodex && restrictNativeCodex
      ? catalog.modelOptions.filter(option => nativeCodex.some(native => native.model === option.model))
      : nativeCodex?.length ? nativeCodexOptions(nativeCodex).map(option =>
        catalog.modelOptions.find(existing => existing.channelId === 'agent' && existing.model === option.model) ?? option) : catalog.modelOptions;
    const sandboxClaude = (!project || project.executionMode === 'sandbox') && catalog.claudeDefaults;
    const claudeModelOptions = sandboxClaude
      ? [runtimeDefaultOption(sandboxClaudeDefault, nativeClaude?.model ?? sandboxClaude.model), ...catalog.claudeModelOptions] : catalog.claudeModelOptions;
    const defaults = modelOptions.find(option => option.id === catalog.defaults.modelEntryId)
      ?? modelOptions.find(option => option.model === (nativeCodex?.find(model => model.isDefault)?.model ?? catalog.defaults.model))
      ?? (restrictNativeCodex ? { model: '', modelEntryId: undefined } : catalog.defaults);
    return c.json({ ...config, ...catalog, modelOptions, claudeModelOptions,
      claudeDefaults: sandboxClaude ? sandboxClaudeDefault : catalog.claudeDefaults,
      models: [...new Set(modelOptions.map(option => option.model))],
      defaults: { ...config.defaults, model: defaults.model, modelEntryId: 'id' in defaults ? defaults.id : defaults.modelEntryId },
      capabilities: { ...config.capabilities, ...(project?.centralRuntime && { nativeWebSocket: false }), codex: project?.centralRuntime || restrictNativeCodex ? modelOptions.length > 0 : Boolean(catalog.defaults.model),
        claudeCode: Boolean(config.capabilities.claudeCode && catalog.claudeModelOptions.length),
        claudePermissionModes: nativeClaude?.supportsPermissionModes } });
  });
  app.post('/api/diagnostics/page-load', async c => {
    let payload: unknown;
    try { payload = await c.req.json(); }
    catch { return c.json({ error: '请求 JSON 格式错误' }, 400); }
    const parsed = pageLoadReportSchema.safeParse(payload);
    if (!parsed.success) return c.json({ error: '诊断数据格式错误' }, 400);
    recordPageLoad(runtimeLog, parsed.data, c.req.header('user-agent'));
    return c.body(null, 204);
  });
  if (operatorAccess?.hostGateway) installHostRuntimeRoutes(app, operatorAccess.hostGateway, manager);
  if (apiResources) installApiResourceRoutes(app, apiResources);
  if (models) installModelRoutes(app, models);
  installMemoryRoutes(app, memory);
  installKnowledgeRoutes(app, knowledge);
  installReportRoutes(app, reports);
  installFileFavoriteRoutes(app, manager, fileFavorites);
  installProjectsRoutes(app, manager, operatorAccess?.previewSubdomains
    ? { publicUrl: operatorAccess.publicUrl, token: operatorAccess.token } : undefined, images, agents, agentRuntime, operatorAccess?.hostGateway?.store);
  if (projectDefects) installProjectDefectRoutes(app, projectDefects);
  if (operatorAccess && boxExec) installProjectExec(app, operatorAccess.token, boxExec);
  installSessionsRoutes(app, manager, config);
  installNotificationRoutes(app, notifications);
  installArchiveRoutes(app, manager);
  if (sandboxes) installSandboxesRoutes(app, sandboxes, manager);
  if (secrets) installSecretRoutes(app, secrets, id => manager.listProjects().some(project => project.id === id),
    apiResources && (async () => (await apiResources.list()).map(resource => resource.name)));
  if (secrets?.tools) installToolRoutes(app, secrets.tools, secrets);
  if (images) installImageRoutes(app, images);
  installSharedFilesRoutes(app, agents ? profileFiles(agents,'default') : sharedFiles);
  if (agents) installAgentRoutes(app, agents, agentModels);
  if (agentBuilder) installAgentBuilderRoutes(app, agentBuilder);
  if (skills) {
    // Keep the Agent usage scan and Skill deletion in the same lock as binding publication.
    if (agents) app.on('DELETE', '/api/skills/:id', async (_c, next) => agents.lockSkillBindings(next));
    installSkillRoutes(app, skills, id => agents?.usesSkill(id) ?? false, skillImports);
  }
  app.all('/api/*', c => c.json({ error: '接口不存在' }, 404));
  return app;
}

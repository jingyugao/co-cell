import { ProjectDefects } from './projects/defects.js';
import { readMeegleDefects } from './projects/meegle-defects.js';
import { HttpError } from '../util/errors.js';
import { AgentProfiles } from './shared-files/agent-profiles.js';
import { AgentBuilder } from './agent-builder/service.js';
import { AgentRuntime } from './shared-files/agent-runtime.js';
import { agentOssPublisher, agentReleaseOssPublisher } from './shared-files/agent-oss.js';
import { agentDraftObjects } from './agent-builder/drafts.js';
import { ClaudeBoxClient } from './execution/claude-box.js';
import { createPreviewProxy } from './projects/preview-proxy.js';
import { readSystemRequirementInfo } from './projects/requirements.js';
import { activeSystemProject, SystemTools } from './execution/system-tools.js';
import { createBoxSource } from './resource-proxy/box-source.js';
import { OAuthRelay } from './resource-proxy/oauth.js';
import { createManagedTools } from './resource-proxy/managed.js';
import { createResourceProxy } from './resource-proxy/proxy.js';
import { sandboxProjectHandler } from './projects/coordination-routes.js';
import { ModelService } from './models/service.js';
import { AgentModels } from './models/agent-models.js';
import packageConfig from '../package.json' with { type: 'json' };
import { AgentHarnessCredentials } from './shared-files/agent-harnesses.js';
import { MemoryService } from './memory/service.js';
import { ConversationMaterialsService } from './conversation-materials/service.js';
import { ConversationMaterialCollector } from './conversation-materials/collector.js';
import { readLiveMaterialThreads } from './conversation-materials/live-reader.js';
import { ReportService } from './reports/service.js';
import { ReportRunner } from './reports/runner.js';
import { HookRetain } from './knowledge/retain.js';
import { KnowledgeService } from './knowledge/service.js';
import { HindsightClient } from './knowledge/client.js';
import { createProjectFileReader } from './workspaces/project-file-reader.js';
import { DirectModelProvider } from './models/direct-provider.js';
import { initializeTracing } from './infra/diagnostics/tracing.js';
import { ImageCatalog } from './images/service.js';
import { isMountedImageRevision } from './images/build-command.js';
import { createServer } from 'node:http';
import { loadEnvFile } from 'node:process';
import { resolve } from 'node:path';
import { appServerArgs } from '../packages/agentcore/src/index.mjs';
import { getRequestListener } from '@hono/node-server';
import { CellboxError, CellboxSandboxProvider } from '../packages/sandbox/src/providers/cellbox/index.js';
import { CellboxRuntimeIntegration, CELLBOX_PRODUCT_PATHS } from './sandboxes/cellbox-runtime.js';
import { CellboxSandboxInventory } from './sandboxes/cellbox-inventory.js';
import type { AppConfig, Settings } from '../protocol/types.js';
import { DEFAULT_MODEL, MODEL_OPTIONS } from '../util/models.js';
import { NotificationStore } from './notifications/store.js';
import { createApp } from './app.js';
import { SessionManager } from './sessions/manager.js';
import { centralSettings, CentralRuntime } from './execution/central.js';
import { enableCentralEngines, selectedExecution } from './sandboxes/central-runtime.js';
import { ContainerCodexRuntime } from './execution/container-runtime.js';
import { AppServerReader } from './execution/app-server-reader.js';
import { HostGateway } from './host-runtimes/gateway.js';
import { BoxConnectorRuntime } from './host-runtimes/box-runtime.js';
import { createGatewayPeer } from './host-runtimes/gateway-peer.js';
import { RegisteredHostExecution } from './host-runtimes/execution.js';
import { connectorV1 } from '../protocol/runtime-connector.js';
import { createNativeRelay } from './execution/native-relay.js';
import { ProjectSandboxes } from './sandboxes/project-sandboxes.js';
import { RuntimeLog } from './infra/diagnostics/runtime-log.js';
import { installProductionStatic } from './infra/http/static-files.js';
import { modelProxyKind } from './execution/model-proxy.js';
import { createWebStateStore } from './infra/storage/web-state.js';
import { MySqlCoordinator } from './infra/storage/coordination.js';
import { SecretCrypto } from './secrets/crypto.js';
import { SecretService } from './secrets/service.js';
import { DynamicTools } from './tools/service.js';
import { SharedFiles } from './shared-files/service.js';
import { publishSharedDirectory } from './shared-files/mount.js';
import { requireHarnessRelease } from './shared-files/harness.js';
import { loadSharedMountConfig } from './shared-files/config.js';
import { HarnessBuiltinSkills } from './skills/builtin.js';
import { SkillCatalog } from './skills/catalog.js';
import { SkillImports, skillImportOssConfig } from './skills/imports.js';

try { loadEnvFile(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
const providerName = process.env.SANDBOX_PROVIDER ?? 'cellbox';
if (providerName !== 'cellbox' && providerName !== 'none') throw new Error('Unsupported SANDBOX_PROVIDER: ' + providerName);
const managed = providerName === 'cellbox';
const configuredCentral = centralSettings(process.env);
const central = configuredCentral && { ...configuredCentral, includes: (id: string): boolean =>
  configuredCentral.includes(id) && manager.supportsCentralRuntime(id) };
if (central && (!managed || process.env.COCELL_CELLBOX_CONNECTOR === '1'))
  throw new Error('Central Runtime requires Cellbox without the in-Box Connector');
if ((process.env.COCELL_ACCESS_TOKEN?.length ?? 0) < 32) throw new Error('COCELL_ACCESS_TOKEN must contain at least 32 bytes');
const hindsightSync = managed ? process.env.HINDSIGHT_SYNC_ENABLED ?? 'false' : 'false';
const hindsightUrl = process.env.HINDSIGHT_API_URL?.trim();
const hindsightBank = process.env.HINDSIGHT_BANK_ID?.trim() || 'cocell';
if (hindsightSync !== 'true' && hindsightSync !== 'false') throw new Error('HINDSIGHT_SYNC_ENABLED must be true or false');
if (hindsightSync === 'true' && !hindsightUrl) throw new Error('HINDSIGHT_SYNC_ENABLED=true requires HINDSIGHT_API_URL');
const shutdownTracing = initializeTracing();
const mysqlUrl = process.env.MYSQL_URL?.trim() ?? '';
const multiApiFlag = process.env.COCELL_MULTI_API ?? '0';
if (multiApiFlag !== '0' && multiApiFlag !== '1') throw new Error('COCELL_MULTI_API must be 0 or 1');
const multiApi = multiApiFlag === '1';
const coordinator = multiApi ? new MySqlCoordinator(mysqlUrl) : undefined;
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');
const apiKey = process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY;
const runtimeLog = new RuntimeLog({ ...(process.env.RUNTIME_LOG_DIRECTORY ? { directory: resolve(process.env.RUNTIME_LOG_DIRECTORY) } : {}),
  secrets: [apiKey,process.env.COCELL_ACCESS_TOKEN,process.env.HINDSIGHT_API_KEY].filter((value): value is string => Boolean(value)) });
const secretCrypto = new SecretCrypto(process.env.COCELL_SECRET_MASTER_KEY ?? '');
const webDataDirectory = resolve(process.env.CODEX_WEB_DATA_DIR || 'data/web-state');
const webImagesDirectory = resolve(process.env.CODEX_WEB_IMAGES_DIR || 'data/images');
const cocellPublicUrl = process.env.COCELL_PUBLIC_URL || `http://127.0.0.1:${port}`;
const sharedDataRoot = managed ? '/app/shared' : resolve(webDataDirectory, '..', 'shared');
const skills = new SkillCatalog(sharedDataRoot, { coordinator, builtin: managed ? new HarnessBuiltinSkills(sharedDataRoot) : undefined });
const skillImports = new SkillImports(sharedDataRoot, skills, { coordinator, oss: managed ? skillImportOssConfig() : undefined });
const webState = createWebStateStore(mysqlUrl);
const apiResources = webState.apiResources(secretCrypto);
const boxForPeer = createBoxSource(process.env.COCELL_KUBECONFIG, process.env.COCELL_CELLBOX_NAMESPACE);
let closeNativeSandboxConnections = async (_id: string): Promise<void> => {};
const hostGateway = new HostGateway(webState.hostRuntimes, cocellPublicUrl, (event, metadata) => { void runtimeLog.write({ event, ...metadata }); },
  process.env.COCELL_HOST_GATEWAY_URL ? createGatewayPeer(process.env.COCELL_HOST_GATEWAY_URL, process.env.COCELL_ACCESS_TOKEN!) : undefined, managed);
const notifications = new NotificationStore(webState.notificationRepository, process.env.NOTIFICATIONS_DATA_PATH ? resolve(process.env.NOTIFICATIONS_DATA_PATH) : undefined);
const hindsight = hindsightUrl ? new HindsightClient({ url: hindsightUrl, bankId: hindsightBank, apiKey: process.env.HINDSIGHT_API_KEY }) : undefined;
const sandboxWorkingDirectory = '/home/agent/workspace';
const localWorkingDirectory=resolve(process.env.CODEX_WORKSPACE||process.cwd());
const defaults: Settings = {
  model: process.env.CODEX_MODEL || DEFAULT_MODEL, modelReasoningEffort: 'medium',
  executionMode: managed ? 'sandbox' : 'local', workingDirectory: managed ? sandboxWorkingDirectory : localWorkingDirectory,
  sandboxMode: managed ? 'danger-full-access' : 'read-only', webSearchMode: managed ? 'cached' : 'disabled', networkAccessEnabled: managed,
};
let availableModels = [...MODEL_OPTIONS];
if (process.env.OPENAI_BASE_URL) {
  try {
    const modelsUrl = new URL('models', `${process.env.OPENAI_BASE_URL.replace(/\/+$/, '')}/`);
    const response = await fetch(modelsUrl, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (response.ok) {
      const body = await response.json() as { data?: Array<{ id?: unknown }> };
      const discovered = (body.data ?? []).map(item => typeof item.id === 'string' ? item.id.trim() : '').filter(Boolean);
      if (discovered.length) availableModels = [...new Set(discovered)];
    } else runtimeLog.write({ event: 'models.discovery_failed', status: response.status });
  } catch (error) { runtimeLog.write({ event: 'models.discovery_failed', error }); }
}
const models = new ModelService(webState.modelRepository, secretCrypto, { endpoint: process.env.OPENAI_BASE_URL, apiKey, model: defaults.model, models: availableModels });

async function createCellbox() {
  for (const name of ['CELLBOX_API_URL', 'CELLBOX_PROFILE']) {
    if (!process.env[name]?.trim()) throw new Error(name + ' is required for Cellbox Kubernetes mode');
  }
  const toolBrokerUrl = process.env.COCELL_TOOL_BROKER_URL;
  if (!toolBrokerUrl) throw new Error('COCELL_TOOL_BROKER_URL must be an HTTP(S) origin reachable from Sandboxes');
  const brokerOrigin = new URL(toolBrokerUrl);
  if (!['http:', 'https:'].includes(brokerOrigin.protocol) || brokerOrigin.username || brokerOrigin.password || brokerOrigin.search || brokerOrigin.hash || brokerOrigin.pathname !== '/') throw new Error('COCELL_TOOL_BROKER_URL must be an HTTP(S) origin');
  const cellboxKind=process.env.CELLBOX_KIND??'k8s-resumable';
  if(cellboxKind!=='k8s-resumable')throw new Error('This CoCell Cellbox adapter requires CELLBOX_KIND=k8s-resumable');
  modelProxyKind();
  const sdkConfig = process.env.CODEX_CONFIG_JSON ? JSON.parse(process.env.CODEX_CONFIG_JSON) : {};
  const proxyConfig = process.env.OPENAI_BASE_URL ? { model_provider: 'codex_web_proxy', model_providers: { codex_web_proxy: {
    name: 'Codex Web proxy', base_url: process.env.OPENAI_BASE_URL, wire_api: 'responses', supports_websockets: false,
    ...(apiKey ? { env_key: 'CODEX_API_KEY' } : { requires_openai_auth: true }),
  } } } : {};
  const modelConfig = { ...proxyConfig, ...sdkConfig, model_providers: { ...proxyConfig.model_providers, ...sdkConfig.model_providers } };
  const configOverrides = process.env.CODEX_CONFIG_OVERRIDES_JSON ? JSON.parse(process.env.CODEX_CONFIG_OVERRIDES_JSON) : undefined;
  // Catalog credentials are supplied per project. Keep the startup API key only for the login fallback.
  const appServerArguments=appServerArgs(modelConfig, configOverrides).slice(1);
  const appServerEnv = {...(!central && apiKey && !process.env.OPENAI_BASE_URL ? {CODEX_API_KEY:apiKey} : {}),
    ...(process.env.CODEX_MODEL_METADATA_JSON ? { CODEX_MODEL_METADATA_JSON: process.env.CODEX_MODEL_METADATA_JSON } : {})};
  if (!await loadSharedMountConfig()) throw new Error('CoCell requires the shared directory for the mounted Harness');
  await requireHarnessRelease(sharedDataRoot);
  if (central) await enableCentralEngines(sharedDataRoot);
  const cellboxProvider=new CellboxSandboxProvider({baseUrl:process.env.CELLBOX_API_URL!,clientId:process.env.CELLBOX_CLIENT_ID,profileId:process.env.CELLBOX_PROFILE!,kind:'k8s-resumable',workspace:'/home/agent/workspace',templateId:process.env.CELLBOX_TEMPLATE_ID,revisionId:process.env.CELLBOX_REVISION_ID});
  await cellboxProvider.initialize();
  const boxProfile = (await cellboxProvider.client.listProfiles()).find(profile => profile.id === process.env.CELLBOX_PROFILE);
  if (!boxProfile?.capabilities.mountedGuest || !boxProfile.capabilities.mountedWorkloadSetup ||
      !boxProfile.capabilities.mountedReleaseTools || !boxProfile.capabilities.mountedDebugHome)
    throw new Error('Cellbox profile must support mounted Guest, Harness setup and tool credentials (mountedReleaseTools required, exact image trust alone is unsupported)');
  const sandboxImageIdentity = await cellboxProvider.currentImageIdentity();
  if (!sandboxImageIdentity.revisionId) throw new Error('Cellbox did not resolve a default image revision');
  const defaultRevision = await cellboxProvider.client.getTemplateRevision(sandboxImageIdentity.revisionId);
  if (defaultRevision.status !== 'active' || !isMountedImageRevision(defaultRevision, boxProfile.id))
    throw new Error('The default CoCell revision must use an immutable user image with the mounted Guest');
  const publish = () => publishSharedDirectory(sharedDataRoot, resolve('data'),
    { version: 1, appServerArgs: appServerArguments, env: appServerEnv }, brokerOrigin.origin);
  if (coordinator) await coordinator.run('cocell-shared-startup-config', publish);
  else await publish();
  const agentCredentials = new AgentHarnessCredentials(secretCrypto);
  if (process.env.COCELL_AGENT_BUILD_SPOOL && !process.env.COCELL_AGENT_RELEASE_RECORDS)
    throw new Error('Agent Builder requires the read-only Publisher records mount');
  const agentOss = skillImportOssConfig();
  const agents = new AgentProfiles(sharedDataRoot, coordinator, agentOssPublisher(), agentCredentials, skills,
    process.env.COCELL_AGENT_RELEASE_RECORDS, agentReleaseOssPublisher(agentOss));
  await agents.init();
  const agentBuilder = new AgentBuilder(agents, {
    catalog: skills, oss: agentOss && { ...agentOss, prefix: process.env.COCELL_AGENT_BUILD_OSS_PREFIX },
    gitlabOrigin: process.env.COCELL_AGENT_BUILD_GITLAB_ORIGIN,
    modules: { registries: (process.env.COCELL_AGENT_MODULE_REGISTRIES ?? '').split(',').map(value => value.trim()).filter(Boolean),
      ociLayout: process.env.COCELL_AGENT_MODULE_OCI_LAYOUT },
  }, process.env.COCELL_AGENT_BUILD_SPOOL, coordinator, agentDraftObjects(agentOss));
  await agentBuilder.init();
  const agentRuntime = new AgentRuntime(agents,async id => {
    const project = await webState.getProject(id);
    if (!project || project.removedAt) throw new HttpError(404,'项目不存在');
    return project.agentProfileId ?? 'default';
  }, CELLBOX_PRODUCT_PATHS.node, agentCredentials, async (boxId, path, signal) => {
    try {
      return await cellboxProvider.client.readFile(boxId, path, AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof CellboxError) || !['CONFLICT', 'BUSY'].includes(error.code))
        void runtimeLog.write({ event: 'sandbox.agent_models_read_failed', boxId, error });
      return undefined;
    }
  });
  const taskCoordinator = coordinator ?? new MySqlCoordinator(mysqlUrl);
  const oauth = process.env.COCELL_CLI_GATEWAY_DIR ? new OAuthRelay(taskCoordinator, process.env.COCELL_CLI_GATEWAY_DIR,
    new Set(process.env.COCELL_OAUTH_ALL_PROJECTS === '1' ? ['*'] :
      process.env.COCELL_OAUTH_PROJECT_IDS?.split(',').map(id => id.trim()).filter(id => id && id !== '*')),
    { 'lark-cli': process.env.COCELL_OAUTH_LARK_PACKAGE ?? '', meegle: process.env.COCELL_OAUTH_MEEGLE_PACKAGE ?? '' }) : undefined;
  const tools = new DynamicTools(webState.toolRepository, sharedDataRoot, coordinator, oauth);
  const secrets = new SecretService(webState.secretRepository, tools, process.env.COCELL_ACCESS_TOKEN,
    async (projectId, boxId, peer) => {
      if (await boxForPeer(peer) !== boxId) return false;
      const system = activeSystemProject(await webState.listProjects());
      return system?.id === projectId && system.sandbox?.id === boxId;
    });
  await secrets.mountHomes(sharedDataRoot);
  const boxConnector = new BoxConnectorRuntime(hostGateway, cocellPublicUrl, process.env.COCELL_ACCESS_TOKEN!,
    process.env.COCELL_CELLBOX_CONNECTOR === '1', process.env.COCELL_CELLBOX_CONNECTOR_PROJECT_IDS?.split(',').map(id => id.trim()));
  const appServerReader: AppServerReader = new AppServerReader(id => cellboxRuntime.appServer(id),
    error => { void runtimeLog.write({ event: 'sandbox.access_release_failed', error }); }, multiApi ? 0 : undefined);
  const runtimePolicy = central && { centralRuntime: central.includes,
    isCentralBox: (boxId: string): boolean => manager.isCentralBox(boxId),
    preserveOnConnect: (boxId: string) => manager.isCompletedBox(boxId) };
  const cellboxRuntime=new CellboxRuntimeIntegration({...runtimePolicy,agentRuntime,provider:cellboxProvider,profileId:process.env.CELLBOX_PROFILE!,
    extensions: [{ name: 'native-app-server-connections', pre: async context => {
      if (context.sandboxId && ['pause', 'checkpoint', 'destroy'].includes(context.action)) {
        await closeNativeSandboxConnections(context.sandboxId);
        return centralRuntime?.fence(context.sandboxId);
      }
    } }, appServerReader.extension],
    sharedDataRoot,
    secrets, toolBrokerUrl, connector: boxConnector, connectorCoordinator: coordinator, logger: runtimeLog,
  });
  const appServer = (id: string) => cellboxRuntime.appServer(id);
  const inventory = new CellboxSandboxInventory(cellboxProvider);
  const sandboxImage = process.env.CELLBOX_PROFILE!;
  const agentModels = new AgentModels(models, agentCredentials, agentRuntime, central?.includes, () => centralRuntime!.codexModels());
  const modelProvider = new DirectModelProvider(models, false, (session, boxId) => agentModels.selection(session, session.settings, 'resume', boxId));
  const autoCheckpointAfterMs = Number(process.env.SANDBOX_AUTO_CHECKPOINT_AFTER_MS ?? 60 * 60 * 1000);
  if (!Number.isFinite(autoCheckpointAfterMs) || autoCheckpointAfterMs <= 0) throw new Error('SANDBOX_AUTO_CHECKPOINT_AFTER_MS must be positive');
  const centralRuntime: CentralRuntime | undefined = central && await CentralRuntime.start(central, taskCoordinator, webState, modelProvider,
    id => agents.centralInstructions(id, process.env.COCELL_ENGINE_RELEASE!), cellboxProvider.client);
  const imageCatalog = new ImageCatalog(webState, cellboxProvider.client, process.env.CELLBOX_PROFILE!, undefined,
    () => webState.listProjects(), { defaultTemplateId: process.env.CELLBOX_TEMPLATE_ID,
      defaultRevisionId: process.env.CELLBOX_REVISION_ID, coordinator: taskCoordinator });
  const projectSandboxes = new ProjectSandboxes(cellboxProvider, sandboxImage, sandboxImageIdentity.templateId, cellboxRuntime.lifecycle,
    async id => { const project = await webState.getProject(id); return project?.removedAt ? undefined : project; },
    async target => (await imageCatalog.acquireLatestSelection(
      target.imageSelection?.imageId, target.imageSelection?.templateId)).selection, true);
  const systemTools = new SystemTools({ projects: () => webState.listProjects(), enter: id => manager.enterProject(id),
    execute: (id, tool, args) => cellboxProvider.client.runTool(id, tool, args, 40_000) });
  const retainHooks = hindsight && hindsightSync === 'true'
    ? new HookRetain(hindsight, process.env.COCELL_SECRET_MASTER_KEY!, brokerOrigin.origin, id => webState.getProject(id),
      (projectId, threadId) => webState.sessionIdForThread(projectId, threadId))
    : undefined;
  const runtime = new ContainerCodexRuntime({ ...runtimePolicy, verifyCentral: id => cellboxRuntime.verify(id), mountedHarness: true, agentRuntime, sandboxes: projectSandboxes, provider: cellboxProvider, apiKey: apiKey || '',
    resolveModel: (session, box, signal) => modelProvider.threadOptions(session, box.sandboxId, async (provider, credential) => {
      if (session.projectId && central?.includes(session.projectId)) throw new HttpError(409, '集中运行时禁止向 Sandbox 写入模型凭证');
      const path = '/tmp/.' + provider;
      const command = `umask 077 && temp=$(mktemp ${path}.XXXXXX) && trap 'rm -f "$temp"' EXIT &&
        printf '%s\n' "$COCELL_LEGACY_MODEL_CREDENTIAL" > "$temp" && mv -fT "$temp" ${path}`;
      try {
        const result = await box.commands.run(command, { user: 'agent', timeoutMs: 5000, signal,
          envs: { COCELL_LEGACY_MODEL_CREDENTIAL: credential } });
        if (result.exitCode === 0) return path;
      } catch { signal.throwIfAborted(); }
      throw new HttpError(502, '无法在 Sandbox 中准备旧模型渠道凭据');
    }),
    hindsightHookConfig: project => retainHooks && project && project.name.trim().toLowerCase() !== 'system' ? retainHooks.config(project.id) : { disabled: true },
    resolveProject: async id => { const project = await webState.getProject(id); return project?.removedAt ? undefined : project; },
    logger: runtimeLog, baseUrl: process.env.OPENAI_BASE_URL, modelConfig, configOverrides,
    appServer, appServerReader, connector: boxConnector, paths:CELLBOX_PRODUCT_PATHS, prepareRemote:(handle,target,signal,info)=>cellboxRuntime.prepare(handle,target,signal,info),
    upgradeHarness: async (id, revision) => {
      if (manager.isCompletedBox(id) && manager.isCentralBox(id)) await appServerReader.closeIdle(id);
      return cellboxRuntime.upgradeHarness(id, revision);
    },
    remoteArchives:cellboxRuntime.remoteArchives,
    serviceAccess:(id:string,port:number)=>cellboxProvider.getServiceAccess(id,port) });
  const archivedReclaimAfterMs = Number(process.env.SANDBOX_ARCHIVED_RECLAIM_AFTER_MS ?? 24 * 60 * 60 * 1000);
  const lifecycleScanIntervalMs = process.env.SANDBOX_LIFECYCLE_SCAN_INTERVAL_MS === undefined ? undefined : Number(process.env.SANDBOX_LIFECYCLE_SCAN_INTERVAL_MS);
  if (!Number.isFinite(archivedReclaimAfterMs) || archivedReclaimAfterMs < 0) throw new Error('SANDBOX_ARCHIVED_RECLAIM_AFTER_MS must be non-negative');
  return { centralRuntime, boxExec: { centralRuntime: central?.includes, shared: sharedDataRoot, client: cellboxProvider.client, project: (id: string) => webState.getProject(id) },
    secrets, tools, runtime, cellboxRuntime, inventory, imageCatalog, agentBuilder, agentRuntime, agents, agentModels, retainHooks,
    sandbox: { provider: 'cellbox', kind: 'k8s-resumable', enabled: true, image: sandboxImage, workingDirectory: sandboxWorkingDirectory,
      imageIdentity: sandboxImageIdentity, archivedReclaimAfterMs } satisfies NonNullable<AppConfig['sandbox']>,
    lifecycle: { archivedReclaimAfterMs, autoCheckpointAfterMs, scanIntervalMs: lifecycleScanIntervalMs,
      requirementInfo: (url: string) => readSystemRequirementInfo(url, systemTools),
      onProjectCreate: (projectId: string) => secrets.repository.roles.assignDefault(projectId) },
    connect(manager: SessionManager) {
      const claude = new ClaudeBoxClient((id, port) => cellboxProvider.getServiceAccess(id, port), session => runtime.prepareClaudeHooks(session),
        (id, signal) => cellboxRuntime.readClaudeDefaults(id, signal), (id, path, request) => boxConnector.claude(id, path, request));
      if (centralRuntime) manager.setCentralRuntime(centralRuntime, id => selectedExecution(sharedDataRoot, id));
      manager.setClaudeRuntime(claude);
      manager.setAgentModels(agentModels);
      manager.setProjectFileReader(createProjectFileReader(cellboxProvider.client, (project, path, request) =>
        runtime.fileResponse({ id: project.id, projectId: project.id, settings: { workingDirectory: project.workingDirectory },
          sandbox: project.sandbox, sandboxMounts: project.sandboxMounts, updatedAt: project.updatedAt }, path, request)));
      const materials = new ConversationMaterialsService({ repository: webState.materialsRepository,
        directory: resolve(sharedDataRoot, 'runtime/conversation-materials'), coordinator });
      const materialCollector = new ConversationMaterialCollector({ state: webState, client: cellboxProvider.client, materials,
        live: (session, signal) => readLiveMaterialThreads(appServerReader, session, signal),
        directory: resolve(sharedDataRoot, 'runtime/conversation-exports'), logger: runtimeLog });
      const memory = new MemoryService({ repository: webState.memoryRepository, state: webState, materials,
        client: cellboxProvider.client, directory: resolve(sharedDataRoot, 'runtime/memory'), coordinator, logger: runtimeLog });
      const projectDefects = new ProjectDefects(id => webState.getProject(id), manager, webState.defectRepairs, taskCoordinator,
        (url, options) => readMeegleDefects(url, systemTools, process.env.MEEGLE_DEFECT_RELATION_ID || undefined,
          process.env.MEEGLE_DEFECT_WORK_ITEM_TYPE || undefined, options));
      const reports = new ReportService({ repository: webState.reportRepository, state: webState, materials, collector: materialCollector,
        runner: new ReportRunner({ state: webState, manager, models, agentModels }), directory: resolve(sharedDataRoot, 'runtime/reports'), coordinator, logger: runtimeLog });
      return { memory, reports, projectDefects, taskCoordinator };
    },
    async start(manager: SessionManager) {
      // Paused instances are configured on resume. Running instances survive a web
      // service restart; compare their durable acknowledgements before writing slots.
      const reconcileProjects = async () => {
        await manager.refreshSharedState();
        for (const project of manager.listProjects()) {
          if (project.status !== 'active' || !project.sandbox || project.workspaceId || project.executionMode !== 'sandbox') continue;
          const reconcile = async () => {
            await manager.refreshSharedState();
            if (manager.list().some(session => session.projectId === project.id && session.status === 'running')) return;
            await cellboxRuntime.reconcile({ id: project.id, projectId: project.id, updatedAt: project.updatedAt,
              settings: { workingDirectory: project.sandbox!.workingDirectory }, sandbox: project.sandbox });
          };
          try {
            await reconcile();
          } catch (error) { runtimeLog.write({ event: 'sandbox.runtime_config_reconcile_failed', projectId: project.id, error }); }
        }
      };
      if (coordinator) {
        const lease = await coordinator.tryAcquire('cocell-runtime-config-reconcile');
        if (lease) try { await reconcileProjects(); } finally { await lease.release(); }
      } else await reconcileProjects();
      await imageCatalog.init();
      manager.setImageCatalog(imageCatalog);
    },
  };
}

const cellbox = managed ? await createCellbox() : undefined;
const manager: SessionManager = new SessionManager(webDataDirectory, defaults, webState, cellbox?.runtime, sandboxWorkingDirectory,
  runtimeLog, webImagesDirectory, cellbox?.lifecycle, notifications, coordinator);
manager.setModelService(models);
manager.setRegisteredHostExecution(new RegisteredHostExecution(hostGateway));
const services = cellbox?.connect(manager);
const knowledge = new KnowledgeService({ coordinator, client: hindsight, hooks: cellbox?.retainHooks });

async function initializeSchemas() {
  await webState.init(managed);
  await apiResources.init();
  await webState.fileFavoriteRepository.init();
  await notifications.init();
  await models.init();
  if (cellbox) {
    await cellbox.tools.init();
    await cellbox.secrets.init();
    await webState.memoryRepository.init();
    await webState.materialsRepository.init();
    await webState.reportRepository.init();
  }
}
if (coordinator) await coordinator.run('cocell-schema-init', initializeSchemas);
else await initializeSchemas();
await cellbox?.agents.migrateModels(models);
await manager.init();
services?.memory.start();
services?.reports.start();
await cellbox?.start(manager);
const config: AppConfig = { models: availableModels, ...(cellbox && { sandbox: cellbox.sandbox }),
  defaults, codexVersion: packageConfig.dependencies['@openai/codex'], auth: apiKey ? 'api-key' : 'local-codex',
  localWorkingDirectory, approvalPolicy: 'never', capabilities: { interactiveApprovals: false, tokenDeltas: false,
    sandboxPreviews: managed, nativeWebSocket: managed, claudeCode: managed } };
const publicUrl = cocellPublicUrl;
const previewSubdomains = managed && process.env.COCELL_PREVIEW_SUBDOMAINS === '1';
const publicHost = new URL(publicUrl).host;
const additionalAllowedHosts = (process.env.ALLOWED_HOSTS ?? '').split(',').map(value => value.trim()).filter(Boolean);
const app = createApp(manager, config, [...new Set([`localhost:${port}`, `127.0.0.1:${port}`, publicHost,...additionalAllowedHosts])],
  cellbox?.inventory, new SharedFiles(sharedDataRoot, managed, coordinator), notifications,
  { token: process.env.COCELL_ACCESS_TOKEN!, publicUrl, previewSubdomains, hostGateway,
    previewGrants: managed ? webState.previewGrants : undefined, refreshProjects: () => manager.refreshSharedState(), projects: () => manager.listProjects() },
  cellbox?.imageCatalog, cellbox?.secrets, models, services?.memory, webState.fileFavoriteRepository, knowledge, runtimeLog, services?.reports,
  apiResources, cellbox?.agents, services?.projectDefects, cellbox?.agentModels, skills, skillImports, cellbox?.agentRuntime, cellbox?.agentBuilder, cellbox?.boxExec);
cellbox?.agentBuilder.start(error => { void runtimeLog.write({ event: 'agent.build_worker_error', error }); });
let vite: import('vite').ViteDevServer | undefined;
if (process.env.NODE_ENV === 'production') installProductionStatic(app);
else { const { createServer: createViteServer } = await import('vite'); vite = await createViteServer({ server: { middlewareMode: true, ws:false, hmr:false }, appType: 'spa' }); }
const listener = getRequestListener(app.fetch);
const { isAuthenticatedDevRequest } = await import('./access/operator.js');
const previewProxy = previewSubdomains ? createPreviewProxy({ publicUrl, token: process.env.COCELL_ACCESS_TOKEN!,
  projects: () => manager.listProjects(), refreshProjects: () => manager.refreshSharedState(),
  access: (projectId, port, method, signal) => manager.projectServiceAccess(projectId, port, method, signal),
  onError: error => { void runtimeLog.write({ event: 'preview.proxy_failed', error }); },
}) : undefined;
const nativeRelay = managed ? createNativeRelay({ publicUrl, token: process.env.COCELL_ACCESS_TOKEN!,
  open: (id, signal) => manager.openNativeConnection(id, signal),
  canRenew: (id, sandboxId) => manager.canRenewNativeConnection(id, sandboxId),
  observers: [{ name: 'runtime-log', observe: async event => {
    // Only metadata goes to logs. Native prompt/config bodies stay on the transport.
    if (event.direction === 'server' && (event.request || event.message.method?.startsWith('turn/')
      || event.message.method === 'thread/tokenUsage/updated')) {
      await runtimeLog.write({ event: 'app_server.message', sessionId: event.sessionId, connectionId: event.connectionId,
        method: event.message.method ?? event.request?.method, requestId: event.message.id,
        outcome: event.message.error ? 'error' : 'received',
        ...(event.message.method === 'thread/tokenUsage/updated' ? { usage: event.message.params?.tokenUsage?.last } : {}) });
    }
  } }, { name: 'session-activity', observe: event => manager.observeNativeMessage(event) }],
  onError: error => { void runtimeLog.write({ event: 'app_server.observer_or_transport_failed', error }); },
}) : undefined;
if (nativeRelay) closeNativeSandboxConnections = nativeRelay.closeSandbox;
const resourceProxy = managed ? createResourceProxy(apiResources,
  boxForPeer,
  sandboxProjectHandler(manager), cellbox && createManagedTools(cellbox.secrets), cellbox?.secrets) : undefined;
const server = createServer((request, response) => {
  void (async () => {
    if (previewProxy && await previewProxy.handle(request, response)) return;
    // Preview subdomains keep their own /proxy paths and login flow.
    if (/^\/proxy(?:[/?]|$)/.test(request.url ?? '') &&
        !(previewSubdomains && request.headers.host?.toLowerCase().endsWith('.' + publicHost))) {
      if (resourceProxy) return resourceProxy(request, response);
      response.writeHead(404).end();
      return;
    }
    if (!vite || /^\/(?:api|mcp|auth)(?:\/|\?|$)/.test(request.url??'') ||
        !isAuthenticatedDevRequest(request,publicHost,process.env.COCELL_ACCESS_TOKEN!)) {
      await listener(request,response);
    } else vite.middlewares(request,response);
  })().catch(error => { void runtimeLog.write({ event: 'preview.request_failed', error }); response.destroy(); });
});
server.on('upgrade', (request, socket, head) => {
  if (request.url === connectorV1.connect && request.headers.host?.toLowerCase() === publicHost) {
    void hostGateway.upgrade(request, socket, head);
    return;
  }
  if (nativeRelay?.matches(request)) {
    void nativeRelay.upgrade(request, socket as import('node:net').Socket, head).catch(() => socket.destroy());
    return;
  }
  if (!previewProxy) { socket.destroy(); return; }
  void previewProxy.upgrade(request, socket as import('node:net').Socket, head).catch(() => socket.destroy());
});
server.listen(port, process.env.HOST || '127.0.0.1', () => {
  void runtimeLog.write({ event: 'service.started', port, model: defaults.model, executionMode: defaults.executionMode });
  console.log(`Codex Web ready at http://localhost:${port}`);
  if (cellbox) console.log(`Sandbox: Cellbox image ${cellbox.sandbox.image} · workspace ${sandboxWorkingDirectory}`);
});
let shuttingDown = false;
const archiveInterval = cellbox ? setInterval(() => { void manager.scheduledArchive().catch(error =>
  runtimeLog.write({ event: 'sandbox.archive_failed', error })); }, 60 * 1000) : undefined;
archiveInterval?.unref();
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(archiveInterval);
  server.close();
  await hostGateway.close();
  await nativeRelay?.close();
  await previewProxy?.close();
  await services?.reports.close();
  await knowledge.close();
  await services?.memory.close();
  await cellbox?.agentBuilder.close();
  await manager.close();
  await cellbox?.centralRuntime?.close();
  await cellbox?.cellboxRuntime.close();
  if (services && services.taskCoordinator !== coordinator) await services.taskCoordinator.close();
  await coordinator?.close();
  await runtimeLog.write({ event: 'service.stopped' });
  await runtimeLog.flush();
  await vite?.close();
  server.closeAllConnections();
  await shutdownTracing?.();
}
process.on('SIGINT', () => void shutdown()); process.on('SIGTERM', () => void shutdown());

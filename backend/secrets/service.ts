import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { ToolAuthorization, ToolCatalogEntry } from '../../protocol/secret-types.js';
import { toolCredentialBootstrap, type ToolCredentialBootstrapRequest } from '../../protocol/tool-credential-bootstrap.mjs';
import { HttpError } from '../../util/errors.js';
import { managedTool } from '../tools/managed.js';
import type { DynamicTools } from '../tools/service.js';
import { ToolScripts } from '../tools/scripts.js';
import { ToolCredentialFiles } from '../tools/credentials.js';
import { MountedToolHomes } from './mounted-home.js';
import { toolName, validateToolArgs } from './policy.js';
import type { SecretRepository } from './repository.js';
import { ToolRoles } from './roles.js';

// ssh-keyscan -t ed25519, checked against GitHub Docs and the operator's trusted GitLab key.
const knownHosts = Buffer.from(
  'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n' +
  'lab.yuebai.site ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPWn80rG8sNKGHmSmONVaNMnYMEexBq5FJI4NNV5+scm\n');

// SystemTools calls the protected dispatcher directly, including on older releases.
function systemMeegleRead(args: string[]) {
  if (args.at(-2) !== '--format' || args.at(-1) !== 'json') return false;
  const flags = args.slice(2, -2);
  if (flags.length % 2 || flags.some((value, i) => i % 2 && (!value || value.startsWith('-') || value.startsWith('@')))) return false;
  const shape = [args[0], args[1], ...flags.filter((_, i) => !(i % 2))].join(' ');
  return ['auth status', 'url decode --url', 'project search --project-key', 'relation meta-definitions --project-key',
    'relation list --project-key --work-item-id --relation-id --params', 'workitem query --project-key --mql',
    'workitem get --project-key --work-item-id --fields', 'workitem get --project-key --work-item-id --select'].includes(shape);
}

/** Tool authorization owns metadata; native credential files are authoritative. */
export class SecretService {
  homes?: MountedToolHomes;
  credentialFiles?: ToolCredentialFiles;
  readonly roles: ToolRoles;
  readonly scripts: ToolScripts;
  constructor(readonly repository: SecretRepository, readonly tools: DynamicTools, private runtimeCatalogKey?: string,
    private isSystemBox?: (projectId: string, boxId: string, peer: string) => Promise<boolean>) {
    this.roles = new ToolRoles(repository, () => this.toolCatalog(), action => tools.coordinate(action));
    this.scripts = new ToolScripts(tools.repository.scripts, action => tools.coordinate(action));
  }
  async init() {
    await this.repository.init();
    await this.repository.roles.bootstrap();
  }
  async mountHomes(root: string) {
    this.homes = new MountedToolHomes(root);
    await this.homes.init();
    this.scripts.configureCache(join(root, 'tools/npm-cache'));
    this.credentialFiles = new ToolCredentialFiles(root, name => this.credentialConfiguration(name), (action, tool) => this.tools.coordinate(() =>
      this.tools.oauth ? this.tools.oauth.exclusive(tool, action) : action()));
  }
  private async credentialConfiguration(name: string) {
    const definition = await this.tools.get(toolName(name));
    if (!definition) throw new HttpError(404, '工具不存在');
    const roots = definition.credentialPaths?.length ? definition.credentialPaths : definition.credentialPath ? [definition.credentialPath] : [];
    const [load, save] = await Promise.all([
      definition.credentialParseScriptId ? this.scripts.get(definition.credentialParseScriptId) : undefined,
      definition.credentialSaveScriptId ? this.scripts.get(definition.credentialSaveScriptId) : undefined,
    ]);
    const context = { ...definition.credentialContext, tool: name, ...(definition.credentialPath ? { primaryPath: definition.credentialPath } : {}) };
    const excludedPaths = definition.credentialExcludedPaths ?? [];
    const revision = JSON.stringify([definition.version, roots, excludedPaths, context, load?.id, load?.version, save?.id, save?.version]);
    return { roots, excludedPaths, context, load, save, scriptVersion: parseInt(createHash('sha256').update(revision).digest('hex').slice(0, 12), 16) };
  }
  async toolCatalog(allowed?: ReadonlySet<string>, apiResources?: readonly string[]): Promise<ToolCatalogEntry[]> {
    const catalog: ToolCatalogEntry[] = [];
    // Hooks use bounded workers, so one catalog request must not flood the pool.
    for (const definition of await this.tools.list()) {
      const name = definition.name;
      if (allowed) {
        const granted = definition.credentialMode === 'http' ? apiResources?.includes(name) : allowed.has(name);
        if (!definition.enabled || !granted) continue;
      }
      if (definition.credentialMode !== 'named') {
        catalog.push({ name, kind: 'tool', ...(definition.credentialMode === 'http' && { httpResource: name }) });
        continue;
      }
      if (!definition.credentialPath || !definition.credentialParseScriptId || !definition.permissionScriptId)
        throw new HttpError(503, '多凭据工具配置不完整');
      const file = await this.homes?.hasFile(definition.credentialPath)
        ? await this.credentialFiles!.read(name, definition.credentialPath) : undefined;
      const names = file?.names;
      if (file && (!names || names.some(name => !name || /[\u0000-\u001f\u007f]/.test(name)) || new Set(names).size !== names.length))
        throw new HttpError(400, '多凭据工具的 Load hook 必须返回唯一且非空的 names');
      catalog.push({ name, kind: 'tool-with-credential', credentials: names ?? [] });
    }
    return catalog;
  }
  runtimeCatalogToken(boxId: string) {
    return this.runtimeCatalogKey && createHmac('sha256', this.runtimeCatalogKey)
      .update('cocell-tool-catalog:')
      .update(boxId)
      .digest('hex');
  }
  runtimeBootstrapToken(boxId: string, identity: { projectId: string; generation: number }) {
    return this.runtimeCatalogKey && createHmac('sha256', this.runtimeCatalogKey)
      .update(JSON.stringify(['cocell-tool-bootstrap', boxId, identity.projectId, identity.generation]))
      .digest('hex');
  }
  async bootstrapCredentials(boxId: string, token: string,
    requested: ToolCredentialBootstrapRequest['files'] = toolCredentialBootstrap.files) {
    const identity = /^[a-f0-9]{64}$/.test(token) ? await this.repository.runtime(boxId) : null;
    const expected = identity && this.runtimeBootstrapToken(boxId, identity);
    if (!expected || !timingSafeEqual(Buffer.from(token), Buffer.from(expected)))
      throw new HttpError(403, '无效的 Box bootstrap 凭据');
    const homes = this.homes;
    if (!homes) throw new HttpError(503, '原生凭据存储不可用');
    const files = await Promise.all(toolCredentialBootstrap.files.filter(name => requested.includes(name)).map(async name => {
      // Never export the debug user's default SSH identity.
      const source = name === '.ssh/id_ed25519' ? '.ssh/cocell-box-deploy_ed25519' : name;
      const bytes = name === '.ssh/known_hosts' ? knownHosts : await homes.read(source, toolCredentialBootstrap.maxFileBytes);
      return bytes?.length ? [[name, bytes.toString('base64')]] : [];
    }));
    return Object.fromEntries(files.flat());
  }
  async runtimeToolCatalog(boxId: string, token: string): Promise<ToolCatalogEntry[]> {
    const expected = this.runtimeCatalogToken(boxId);
    if (!expected || !/^[a-f0-9]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token), Buffer.from(expected)))
      throw new HttpError(403, '无效的工具目录凭据');
    const identity = await this.repository.runtime(boxId);
    if (!identity) throw new HttpError(404, 'Box 未绑定项目');
    const state = await this.roles.state(identity.projectId);
    const grants = new Map(state.permissions.filter(permission => permission.enabled).map(permission => [permission.tool, permission]));
    const entries = await this.toolCatalog(new Set(grants.keys()), state.apiResources);
    return entries.flatMap<ToolCatalogEntry>(entry => {
      if (entry.kind === 'tool' && entry.httpResource) return [entry];
      const grant = grants.get(entry.name)!;
      if (entry.kind === 'tool') return grant.credentials === undefined ? [entry] : [];
      const credentials = entry.credentials.filter(name => grant.credentials?.includes(name));
      return credentials.length ? [{ ...entry, credentials }] : [];
    });
  }
  registerRuntime(boxId: string, projectId: string, generation: number) {
    return this.repository.registerRuntime(boxId, projectId, generation);
  }
  /** Checks current grants and scripts without reading any credential contents. */
  async authorize(boxId: string, tool: string, args: string[], peer = '', managedProjectId?: string): Promise<ToolAuthorization> {
    const identity = await this.repository.runtime(boxId);
    if (!identity) throw new HttpError(404, 'Box 未绑定项目');
    const definition = await this.tools.get(toolName(tool));
    if (!definition) throw new HttpError(404, '工具未注册或已删除');
    if (!definition.enabled) throw new HttpError(403, '此工具已停用');
    if (managedProjectId !== undefined && (identity.projectId !== managedProjectId || !(managedTool(definition) || this.tools.oauth?.matches(definition))))
      throw new HttpError(403, '此项目或工具不支持托管请求');
    // A stale release must never fall back to HOME credentials after migration.
    if (definition.credentialMode === 'http' && !(tool === 'meegle' && systemMeegleRead(args) &&
        await this.isSystemBox?.(identity.projectId, boxId, peer)))
      throw new HttpError(403, '工具已切换到 HTTP 中转，请更新 Box 执行器并检查同名 API 资源授权');
    const permission = (await this.roles.state(identity.projectId)).permissions.find(permission => permission.tool === tool);
    if (!permission?.enabled) throw new HttpError(403, '项目未授权此工具');
    if (permission.credentials !== undefined && definition.credentialMode !== 'named')
      throw new HttpError(403, '工具凭据授权模式不匹配，请更新动态定义');
    if (definition.credentialMode === 'named' && (!definition.permissionScriptId || !definition.credentialParseScriptId ||
        !definition.credentialPath || !permission.credentials?.length))
      throw new HttpError(403, '项目未授权此工具的具名凭据');
    const checked = validateToolArgs(tool, args);
    const decision = await this.scripts.checkPermission(definition, { tool, args: checked, boxId, projectId: identity.projectId, permission });
    if (definition.credentialMode === 'named' && (!decision?.credential || !permission.credentials!.includes(decision.credential)))
      throw new HttpError(403, '权限脚本必须选择项目已授权的凭据');
    const execution = await this.tools.execution(definition);
    if (!definition.credentialPath && Object.values(execution.env).some(value => value.includes('${CREDENTIAL}')))
      throw new HttpError(409, '请先配置认证文件路径');
    return { tool, args: checked, home: '/home/debug',
      execution: managedProjectId === undefined ? this.tools.native(definition, execution, identity.projectId) : execution,
      ...(definition.credentialPath ? { path: definition.credentialPath } : {}),
      credentialPaths: definition.credentialPaths?.length ? definition.credentialPaths : definition.credentialPath ? [definition.credentialPath] : [] };
  }
}

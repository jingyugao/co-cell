#!/usr/bin/env node
import { runSession, sessionHelp } from './host-session.ts';
import { execHelp, runExec } from './project-exec.ts';
import { projectRuntimeType } from '../util/project-sandbox.ts';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, opendir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { z } from 'zod';
import { connectorClose, connectorExecution, connectorV1 as v1, registerWorkspaceRequest, runtimeIdentity, serverFrame, workspaceRegistration, workspaceScope, type WorkspaceScope } from '../protocol/runtime-connector.ts';
import { autoBindProjects, readRemoteBoxes } from './connector-remote.ts';
import type { ConnectorExecution } from './connector-execution.ts';
import { projectCommand } from '../deploy/box-wrap/project-cli.mjs';

const configDir = resolve(process.env.COCELL_CONNECTOR_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'cocell'));
const identityFile = join(configDir, 'identity.json');
const grantsDir = join(configDir, 'workspaces');
const identitySchema = runtimeIdentity.extend({ server: z.string() });
type Identity = z.infer<typeof identitySchema>;

function serverOrigin(input?: string) {
  const url = input && URL.parse(input);
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('请提供 CoCell HTTPS 服务地址（本机可使用回环 HTTP）');
  return url.origin;
}

async function directory(path: string) {
  const canonical = await realpath(path);
  if (!(await stat(canonical)).isDirectory()) throw new Error('请选择一个目录');
  await access(canonical, constants.R_OK | constants.X_OK);
  return canonical;
}

async function privateDirectory(path: string) {
  if (!process.getuid) throw new Error('此 CLI 需要支持 POSIX 私有文件权限的环境，如 Linux、WSL 或 macOS');
  await mkdir(path, { recursive: true, mode: 0o700 });
  await checkPrivateDirectory(path);
}

async function checkPrivateDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077))
    throw new Error('Connector 配置目录必须属于当前用户且权限为 0700');
}

async function readIdentity(expected?: string): Promise<Identity | undefined> {
  const file = await open(identityFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || process.getuid && (info.uid !== process.getuid() || info.mode & 0o077)) throw new Error('凭据文件必须仅当前用户可读');
    let stored: unknown;
    const json = await file.readFile('utf8');
    try { stored = JSON.parse(json); } catch { throw new Error('Runtime 凭据文件无效'); }
    const identity = identitySchema.safeParse(stored);
    if (!identity.success) throw new Error('Runtime 凭据文件无效');
    const server = serverOrigin(identity.data.server);
    if (expected && serverOrigin(expected) !== server) throw new Error('此 Runtime 已配对到另一个 CoCell 服务');
    return { ...identity.data, server };
  } finally { await file.close(); }
}

const version = (import.meta as ImportMeta & { cocellVersion?: string }).cocellVersion ?? 'source';

async function doctor(override?: string) {
  const server = override ?? process.env.COCELL_SERVER_URL;
  const { hostCommands } = await import('./connector-execution.ts');
  const { codex, claude, acp } = await hostCommands();
  let origin: string | undefined;
  try { origin = serverOrigin(server); } catch { /* Report only the configuration status. */ }
  let pairing = '未配对，请用 COCELL_PAIRING_CODE 执行 cocell register <path>';
  try {
    await checkPrivateDirectory(configDir);
    const identity = await readIdentity();
    if (identity) {
      pairing = '请检查工作区登记目录 (0700)';
      await checkPrivateDirectory(grantsDir);
      pairing = server && identity.server !== origin ? '配对服务与当前地址不匹配' : '已保存配对凭据，运行 cocell up 连接';
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      pairing = '请检查配置目录权限 (0700) 和凭据文件 (0600)';
  }
  const found = (path?: string) => path ? '可执行' : '缺失';
  console.log([
    'cocell ' + version + ' · Node ' + process.version + ' · 仅检查本机，未联网或启动引擎',
    '控制端  ' + (override !== undefined ? '--server ' : 'COCELL_SERVER_URL ') + (origin ? '格式有效' : server ? '格式无效' : '未设置')
      + ' · COCELL_ACCESS_TOKEN ' + (process.env.COCELL_ACCESS_TOKEN?.trim() ? '已设置' : '未设置') + ' · 联网验证用 cocell connect',
    'Host  ' + pairing,
    'Codex  codex ' + found(codex),
    'Claude Code  claude ' + found(claude) + ' · claude-agent-acp ' + found(acp),
  ].join('\n'));
}

async function saveJson(path: string, value: unknown) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function post(server: string, route: string, body: unknown, credential?: string) {
  const response = await fetch(server + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', ...(credential ? { authorization: 'Bearer ' + credential } : {}) }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error('CoCell 请求失败 HTTP ' + response.status + ' (' + route + ')');
  return response.json();
}

async function pair(expected?: string): Promise<Identity> {
  const server = serverOrigin(expected);
  const code = process.env.COCELL_PAIRING_CODE?.trim();
  if (!code) throw new Error('首次登记需要操作员创建的 COCELL_PAIRING_CODE');
  const lock = join(configDir, 'pairing.lock');
  const handle = await open(lock, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') return undefined;
    throw error;
  });
  if (!handle) {
    // Another register may be redeeming the same single-use code.
    const deadline = Date.now() + 11_000;
    do {
      const identity = await readIdentity(server);
      if (identity) return identity;
      if (!await stat(lock).catch(() => undefined)) break;
      await delay(100);
    } while (Date.now() < deadline);
    const completed = await readIdentity(server);
    if (completed) return completed;
    throw new Error('并行配对尚未完成，请重试。如上次配对已中断，请核对 Runtime 列表后清理 pairing.lock');
  }
  try {
    const existing = await readIdentity(server);
    if (existing) return existing;
    const issued = runtimeIdentity.parse(await post(server, v1.register, { code, name: hostname().slice(0, 100), runtimeType: 'wsl' }));
    const identity = { ...issued, server };
    await saveJson(identityFile, identity);
    return identity;
  } finally { await handle.close(); await rm(lock); }
}

async function register(path: string, name?: string, server?: string) {
  const canonical = await directory(path);
  const request = registerWorkspaceRequest.parse({ path: canonical, name, runtimeType: 'wsl' });
  await privateDirectory(configDir);
  await privateDirectory(grantsDir);
  const identity = await readIdentity(server) ?? await pair(server);
  const grant = workspaceRegistration.parse(await post(identity.server, v1.workspaces, request, identity.credential));
  if (grant.runtimeId !== identity.runtimeId || grant.path !== canonical) throw new Error('工作区登记响应与本机目录不符');
  const scope = { workspaceId: grant.workspaceId, projectId: grant.projectId, path: canonical };
  await saveJson(join(grantsDir, receiptName(scope)), scope);
  // Publish the binding-specific receipt before retiring an earlier v1 receipt.
  await rm(join(grantsDir, grant.workspaceId), { force: true });
  console.log(JSON.stringify(grant));
}

function receiptName(scope: WorkspaceScope) {
  // A delayed nack for a deleted Project cannot unlink its replacement.
  return scope.projectId ? scope.workspaceId + '-' + scope.projectId : scope.workspaceId;
}

async function forgetReceipt(name: string, pendingRemoval: Set<string>) {
  try {
    await rm(join(grantsDir, name), { force: true });
    pendingRemoval.delete(name);
  } catch {
    if (!pendingRemoval.has(name)) console.error('无法清理已解除绑定的 Workspace 回执 ' + name);
    pendingRemoval.add(name);
  }
}

// Advertise only local registration receipts. Re-resolve each path before
// announcing it so a path replaced by a symlink cannot expand a grant.
async function* localScopes(pendingRemoval: Set<string>, execution?: ConnectorExecution) {
  const dir = await opendir(grantsDir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!dir) return;
  for await (const file of dir) {
    if (!/^[a-f0-9]{64}(?:-[a-f0-9-]{36})?$/.test(file.name) || !file.isFile()) continue;
    if (pendingRemoval.has(file.name)) {
      await forgetReceipt(file.name, pendingRemoval);
      continue;
    }
    let scope: WorkspaceScope;
    try { scope = workspaceScope.parse(JSON.parse(await readFile(join(grantsDir, file.name), 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('已跳过不可读的 Workspace 回执 ' + file.name);
      continue;
    }
    if (receiptName(scope) !== file.name || await directory(scope.path).catch(() => undefined) !== scope.path) {
      console.error('已跳过路径变化或不可访问的 Workspace ' + file.name);
      continue;
    }
    if (!execution || execution.acceptsProject(scope.projectId)) yield scope;
  }
}

async function authorizeExecution(scope: WorkspaceScope, pendingRemoval: Set<string>) {
  const { HostOperationError } = await import('./connector-execution.ts');
  const name = receiptName(scope);
  if (!scope.projectId || pendingRemoval.has(name)) throw new HostOperationError(403, 'WORKSPACE_DENIED', '工作区未登记或已撤销');
  let receipt: WorkspaceScope | undefined;
  const file = await open(join(grantsDir, name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (file) try {
    const info = await file.stat();
    if (info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0 && info.size <= 8192)
      receipt = workspaceScope.parse(JSON.parse(await file.readFile('utf8')));
  } catch { /* An invalid receipt must not authorize the directory. */ }
  finally { await file.close(); }
  if (receipt?.workspaceId !== scope.workspaceId || receipt?.projectId !== scope.projectId || receipt?.path !== scope.path
      || await directory(scope.path).catch(() => undefined) !== scope.path)
    throw new HostOperationError(403, 'WORKSPACE_DENIED', '工作区未登记或本机目录已变化');
}

async function connect(identity: Identity, signal: AbortSignal, pendingRemoval: Set<string>, execution: ConnectorExecution): Promise<boolean> {
  const { HostOperationError, visibleHostError } = await import('./connector-execution.ts');
  return new Promise((resolve, reject) => {
    const url = new URL(v1.connect, identity.server);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, v1.subprotocol, { headers: { authorization: 'Bearer ' + identity.credential,
      [v1.executionHeader]: '1', [v1.modelsHeader]: '1', [v1.backgroundTasksHeader]: '1', [v1.permissionModesHeader]: '1' },
      handshakeTimeout: 10_000, maxPayload: connectorExecution.maxBytes, perMessageDeflate: false });
    let generation = 0, healthy = false;
    let sendProjectId = false;
    let dataPlane = false;
    // Original v1 gateways strictly accept only workspaceId and path.
    ws.once('upgrade', response => {
      sendProjectId = response.headers[v1.workspaceProjectIdHeader] === '1';
      dataPlane = sendProjectId && response.headers[v1.executionHeader] === '1';
    });
    let pending: { workspace?: WorkspaceScope } | undefined;
    let failure: Error | undefined;
    let timer: NodeJS.Timeout | undefined;
    let scopes = localScopes(pendingRemoval, execution);
    const connection = new AbortController();
    let inflight = 0;
    const abort = () => ws.terminate();
    signal.addEventListener('abort', abort, { once: true });
    const deadline = setTimeout(abort, v1.timeoutMs);
    async function heartbeat() {
      const scope = await scopes.next();
      if (scope.done) scopes = localScopes(pendingRemoval, execution);
      if (ws.readyState === WebSocket.OPEN) {
        const workspace = scope.value ?? undefined;
        pending = { workspace };
        const declaration = workspace && !sendProjectId ? { workspaceId: workspace.workspaceId, path: workspace.path } : workspace;
        ws.send(JSON.stringify({ type: 'heartbeat', generation, workspace: declaration, ...(dataPlane && { engines: execution.engines }) }));
      }
    }
    const sendHeartbeat = () => { void heartbeat().catch(() => { failure = new Error('无法读取已登记的本机工作区'); abort(); }); };
    const run = async (frame: Extract<z.infer<typeof serverFrame>, { type: 'execute' }>) => {
      const envelope = { type: 'executionResult', generation, id: frame.id };
      let response: string;
      try {
        const remaining = frame.deadline - Date.now();
        if (remaining <= 0 || remaining > connectorExecution.timeoutMs + 5_000)
          throw new HostOperationError(408, 'REQUEST_EXPIRED', '请求已过期');
        if (inflight >= connectorExecution.maxPending) throw new HostOperationError(429, 'RUNTIME_BUSY', 'Host Connector 繁忙');
        inflight++;
        try {
          const deadline = AbortSignal.any([signal, connection.signal, AbortSignal.timeout(remaining)]);
          await authorizeExecution(frame.workspace, pendingRemoval);
          const result = await execution.execute(frame.workspace, frame.operation, deadline);
          response = JSON.stringify({ ...envelope, ok: true, result });
          if (Buffer.byteLength(response) > connectorExecution.maxBytes)
            throw new HostOperationError(413, 'RESPONSE_TOO_LARGE', '原生历史响应超过限制');
        } finally { inflight--; }
      } catch (error) { response = JSON.stringify({ ...envelope, ok: false, ...visibleHostError(error) }); }
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount + Buffer.byteLength(response) > connectorExecution.maxBytes) { abort(); return; }
      ws.send(response);
    };
    ws.on('message', async raw => {
      try {
        const frame = serverFrame.parse(JSON.parse(raw.toString()));
        if (frame.type === 'connected' && !generation && frame.runtimeId === identity.runtimeId) {
          generation = frame.generation;
          sendHeartbeat();
        } else if (frame.type === 'execute' && dataPlane && healthy && frame.generation === generation) {
          void run(frame).catch(() => abort());
        } else if (frame.type === 'heartbeatAck' && pending && frame.generation === generation) {
          const { workspace } = pending;
          pending = undefined;
          if (frame.rejectedWorkspace) {
            const { workspaceId, projectId } = frame.rejectedWorkspace;
            if (!workspace || workspace.workspaceId !== workspaceId || (sendProjectId ? workspace.projectId : undefined) !== projectId) throw new Error();
            await forgetReceipt(receiptName(workspace), pendingRemoval);
            if (ws.readyState !== WebSocket.OPEN) return;
          }
          deadline.refresh();
          if (!healthy) console.log('Host 在线 runtimeId=' + identity.runtimeId + ' generation=' + generation);
          healthy = true;
          timer = setTimeout(sendHeartbeat, v1.heartbeatMs);
        } else throw new Error();
      } catch { failure = new Error('Connector 协议响应无效'); abort(); }
    });
    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode ?? 500;
      if (status < 500 && status !== 429) failure = new Error('Connector 握手被拒绝 HTTP ' + status);
      response.destroy();
      abort();
    });
    ws.on('error', () => { /* close handles connection loss and backoff */ });
    ws.once('close', code => {
      connection.abort();
      signal.removeEventListener('abort', abort);
      clearTimeout(deadline); clearTimeout(timer);
      void scopes.return(undefined).catch(() => {});
      if ([1008, connectorClose.UNAUTHORIZED, connectorClose.WORKSPACE_DENIED, connectorClose.STALE_GENERATION].includes(code))
        failure = new Error('Connector 连接被拒绝 (' + code + ')');
      if (failure && !signal.aborted) reject(failure); else resolve(healthy);
    });
  });
}

const remoteHelp = `远程模式使用独立的 COCELL_CONNECTOR_HOME，先为每个项目 register 一个不同的本机空目录。
在该配置目录写入 remote-boxes.json（0600），以下两种方式任选一种，再运行 cocell up --remote-boxes。
自动绑定 {"cellboxUrl":"http://127.0.0.1:8090","autoBind":true}
Host 登记不创建 Box。由可信的 Box 创建方将 ownerKey 设为 project:<register 返回的 projectId>。
启动时只选唯一未删除且运行中的 Box，自动读取工作区。新增或替换后重启刷新。
ownerKey 仅为标签，自动绑定限可信的专用命名空间。普通托管项目的 Box 不会按名称关联到 Host 项目。
已有 Box 缺少上述标签或需单独指定执行器端口与令牌时，保留显式配置。
{"cellboxUrl":"http://127.0.0.1:8090","projects":{"<projectId>":{"boxId":"<box-id>","cwd":"/home/agent/workspace","execServerPort":39001}}}
仅使用 Cellbox 默认客户端命名空间，HTTP 仅限可信网络。每个项目使用不同的运行中 Box，cwd 填 Box 工作区根目录。
Codex 在各 Box 内运行 codex-exec-server --listen ws://127.0.0.1:39001，宿主与执行器版本保持一致。
执行器如需鉴权，项目可配置 authBearerToken（仅 HTTPS 或回环地址）。
Codex 登录和模型配置使用配置目录下的 execution/remote/codex-home 作为 CODEX_HOME。
Claude 需要 claude 与 claude-agent-acp >= 0.109.0，使用受管模型或 ANTHROPIC_* 环境变量，不读取本机 ~/.claude。
远程模式不支持本机会话导入或 --proj 本机执行。修改配置后重启，已有会话不可更换目标。`;

async function up(server?: string, remoteBoxes = false) {
  await privateDirectory(configDir);
  const identity = await readIdentity(server);
  if (!identity) throw new Error('请先运行 cocell register <path>');
  await privateDirectory(grantsDir);
  const stateDirectory = join(configDir, 'execution');
  await privateDirectory(stateDirectory);
  const { ConnectorExecution } = await import('./connector-execution.ts');
  let remote = await readRemoteBoxes(configDir);
  if (remoteBoxes !== Boolean(remote)) throw new Error('远程模式须同时指定 up --remote-boxes 和 remote-boxes.json');
  if (remote && 'autoBind' in remote) {
    const authorized = new Set<string>(), pending = new Set<string>();
    for await (const scope of localScopes(pending)) {
      if (!scope.projectId) continue;
      try { await authorizeExecution(scope, pending); }
      catch { console.error('已跳过无效的 Host 项目授权 ' + scope.projectId); continue; }
      authorized.add(scope.projectId);
    }
    remote = await autoBindProjects(remote.cellboxUrl, authorized);
  }
  const execution = await ConnectorExecution.create(stateDirectory, remote);
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    let backoff = 500;
    const pendingRemoval = new Set<string>();
    while (!stop.signal.aborted) {
      if (await connect(identity, stop.signal, pendingRemoval, execution)) backoff = 500;
      if (stop.signal.aborted) break;
      console.error('Host 已断线，等待重连');
      await delay(backoff + Math.random() * backoff / 4, undefined, { signal: stop.signal }).catch(() => {});
      backoff = Math.min(24_000, backoff * 2);
    }
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort); await execution.close(); }
}

async function operatorRequest(origin: string, path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  const token = process.env.COCELL_ACCESS_TOKEN;
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetch(origin + path, { redirect: 'error', signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(`CoCell 请求失败 HTTP ${response.status}${result?.error ? `: ${result.error}` : ''}`);
  }
  return await response.json();
}

async function runProjectCommand(args: string[]) {
  await projectCommand(args, async values => {
    const identity = await readIdentity();
    const origin = serverOrigin(values.server ?? process.env.COCELL_SERVER_URL ?? identity?.server);
    const request = (path: string, body?: unknown) => operatorRequest(origin, path, body);
    const resolveDefaultProject = async (projects: import('../protocol/types.js').ProjectSummary[]) => {
      if (!identity || identity.server !== origin) throw new Error('当前目录没有可信的项目绑定，请显式指定项目');
      const cwd = await directory(process.cwd());
      const matches = new Set<string>();
      for await (const scope of localScopes(new Set())) {
        const path = relative(scope.path, cwd);
        if ((!path || path !== '..' && !path.startsWith('../') && !isAbsolute(path)) && scope.projectId &&
          projects.some(project => project.id === scope.projectId && project.workspaceId === scope.workspaceId && project.runtimeId === identity.runtimeId)) {
          await authorizeExecution(scope, new Set());
          matches.add(scope.projectId);
        }
      }
      if (matches.size !== 1) throw new Error(matches.size ? '当前目录匹配多个项目，请显式指定项目' : '当前目录没有可信的项目绑定，请显式指定项目');
      return [...matches][0];
    };
    return { request, resolveDefaultProject };
  });
}

try {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    console.log('cocell ' + version);
  } else if (process.argv[2] === '--internal-local-exec') {
    await import('./local-exec.ts');
  } else if (process.argv[2] === '--proj') {
    await runExec(process.argv.slice(3), async server => {
      if (!process.env.COCELL_ACCESS_TOKEN) throw new Error('需要 operator COCELL_ACCESS_TOKEN');
      const origin = serverOrigin(server ?? process.env.COCELL_SERVER_URL ?? (await readIdentity())?.server);
      return {
        root: join(configDir, 'exec', createHash('sha256').update(origin).digest('hex')),
        request: (path, body) => operatorRequest(origin, path, body),
        async localDirectory(project) {
          if (project.status && project.status !== 'active') throw new Error('项目未激活');
          await privateDirectory(configDir);
          if (await readRemoteBoxes(configDir)) throw new Error('远程 Connector 禁止 --proj 本机执行，请使用会话命令');
          if (projectRuntimeType(project) === 'local' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)
              && isAbsolute(project.workingDirectory)) return directory(project.workingDirectory);
          const identity = await readIdentity(origin);
          if (identity && identity.runtimeId === project.runtimeId) {
            for await (const scope of localScopes(new Set())) {
              if (scope.projectId === project.id && scope.workspaceId === project.workspaceId && scope.path === project.workingDirectory) {
                await authorizeExecution(scope, new Set());
                return scope.path;
              }
            }
          }
          throw new Error('项目未绑定本机工作区，不支持跨机器执行');
        },
      };
    });
  } else if (process.argv[2] === 'session') {
    await runSession(process.argv.slice(3), (server, signal) => {
      if (!process.env.COCELL_ACCESS_TOKEN) throw new Error('需要 operator COCELL_ACCESS_TOKEN');
      const origin = serverOrigin(server ?? process.env.COCELL_SERVER_URL);
      return (path, body) => operatorRequest(origin, path, body, signal);
    });
  } else if (process.argv[2] === 'up' && process.argv[3] === '--cellbox') {
    if (process.argv.length !== 4) throw new Error('用法：cocell up --cellbox');
    const { hostCommands } = await import('./connector-execution.ts');
    const { runCellbox } = await import('../deploy/box-wrap/harness-entry.mjs');
    const connector = await import('../deploy/box-wrap/cellbox-connector.mjs');
    process.exitCode = await runCellbox(await hostCommands(), connector);
  } else if (process.argv[2] === 'project') {
    await runProjectCommand(process.argv.slice(3));
  } else {
    const { values, positionals: [command, path, ...extra] } = parseArgs({ allowPositionals: true,
      options: { 'remote-boxes': { type: 'boolean' }, name: { type: 'string' }, server: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    const origin = values.server ?? process.env.COCELL_SERVER_URL;
    if (values['remote-boxes'] && command !== 'up') throw new Error('--remote-boxes 仅适用于 cocell up');
    if (values.help) console.log('cocell --version\ncocell doctor [--server URL] (仅本机检查)\ncocell connect (检查 COCELL_SERVER_URL 和 COCELL_ACCESS_TOKEN)\ncocell register <path> [--name NAME] [--server URL]\ncocell up [--server URL]\ncocell up --remote-boxes [--server URL]\ncocell up --cellbox (仅供已绑定的受管 Box 启动)\ncocell project --help\n首次配对使用 COCELL_PAIRING_CODE。Host Agent 在登记的本机目录运行，使用当前用户的原生配置。' + '\n' + remoteHelp + '\n' + execHelp + '\n' + sessionHelp);
    else if (command === 'doctor' && !path && !values.name) await doctor(values.server);
    else if (command === 'connect' && !path && !values.name) {
      if (!process.env.COCELL_ACCESS_TOKEN) throw new Error('需要 operator COCELL_ACCESS_TOKEN');
      const server = serverOrigin(origin);
      const projects = await operatorRequest(server, '/api/projects');
      if (!Array.isArray(projects)) throw new Error('CoCell 项目列表响应无效');
      console.log(`已连接 ${server}，可访问 ${projects.length} 个项目`);
    }
    else if (command === 'register' && path && !extra.length) await register(path, values.name, origin);
    else if (command === 'up' && !path && !values.name) await up(origin, values['remote-boxes']);
    else throw new Error('请运行 cocell --help 查看用法');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Connector 请求失败');
  process.exitCode = 1;
}

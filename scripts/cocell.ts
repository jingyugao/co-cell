#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, opendir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { z } from 'zod';
import { connectorClose, connectorExecution, connectorV1 as v1, registerWorkspaceRequest, runtimeIdentity, serverFrame, workspaceRegistration, workspaceScope, type WorkspaceScope } from '../protocol/runtime-connector.ts';
import { ConnectorExecution, HostOperationError, visibleHostError } from './connector-execution.ts';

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
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error('Connector 配置目录必须属于当前用户且权限为 0700');
}

async function readIdentity(expected?: string): Promise<Identity | undefined> {
  const file = await open(identityFile, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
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
async function* localScopes(pendingRemoval: Set<string>) {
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
    yield scope;
  }
}

async function authorizeExecution(scope: WorkspaceScope, pendingRemoval: Set<string>) {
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

function connect(identity: Identity, signal: AbortSignal, pendingRemoval: Set<string>, execution: ConnectorExecution): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const url = new URL(v1.connect, identity.server);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, v1.subprotocol, { headers: { authorization: 'Bearer ' + identity.credential,
      [v1.executionHeader]: '1', [v1.modelsHeader]: '1' },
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
    let scopes = localScopes(pendingRemoval);
    const connection = new AbortController();
    let inflight = 0;
    const abort = () => ws.terminate();
    signal.addEventListener('abort', abort, { once: true });
    const deadline = setTimeout(abort, v1.timeoutMs);
    async function heartbeat() {
      const scope = await scopes.next();
      if (scope.done) scopes = localScopes(pendingRemoval);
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

async function up(server?: string) {
  await privateDirectory(configDir);
  const identity = await readIdentity(server);
  if (!identity) throw new Error('请先运行 cocell register <path>');
  await privateDirectory(grantsDir);
  const stateDirectory = join(configDir, 'execution');
  await privateDirectory(stateDirectory);
  const execution = await ConnectorExecution.create(stateDirectory);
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

async function projectCommand(args: string[]) {
  const { values, positionals: [action, ...selectors] } = parseArgs({ args, allowPositionals: true,
    options: { server: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      session: { type: 'string' }, message: { type: 'string' }, 'request-id': { type: 'string' }, 'message-id': { type: 'string' },
      generation: { type: 'string' }, summary: { type: 'string' }, activity: { type: 'string' }, blocker: { type: 'string', multiple: true },
      target: { type: 'string' }, document: { type: 'string' }, 'handoff-id': { type: 'string' } } });
  const usage = 'cocell project list|overview|current|status [PROJECT] [--json]\ncocell project assign|join PROJECT --session SESSION\ncocell project send PROJECT --message TEXT [--request-id UUID] [--message-id UUID]\ncocell project result PROJECT --request-id UUID\ncocell project report PROJECT --session SESSION --generation N --summary TEXT --activity TEXT [--blocker TEXT] [--request-id UUID]\ncocell project handoff PROJECT --target SESSION --document PATH\ncocell project complete PROJECT --session SESSION --generation N --handoff-id UUID\ncocell project resume PROJECT\nUse --server URL or COCELL_SERVER_URL; authenticated servers require COCELL_ACCESS_TOKEN.';
  if (values.help || !action) { console.log(usage); return; }
  const single = ['current', 'status', 'assign', 'join', 'send', 'result', 'report', 'resume', 'handoff', 'complete'];
  if (!['list', 'overview', ...single].includes(action) || action === 'list' && selectors.length ||
    single.includes(action) && selectors.length > 1) throw new Error(usage);
  const identity = await readIdentity();
  const origin = serverOrigin(values.server ?? process.env.COCELL_SERVER_URL ?? identity?.server);
  const request = async <T>(path: string, body?: unknown): Promise<T> => {
    const token = process.env.COCELL_ACCESS_TOKEN;
    const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    if (!response.ok) {
      const result = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(`CoCell 请求失败 HTTP ${response.status}${result?.error ? `: ${result.error}` : ''}`);
    }
    return await response.json() as T;
  };
  const projects = await request<import('../protocol/types.js').ProjectSummary[]>('/api/projects');
  const select = (input: string) => {
    const byId = projects.find(project => project.id === input);
    if (byId) return byId.id;
    const matches = projects.filter(project => project.name === input);
    if (matches.length !== 1) throw new Error(matches.length ? `项目名称不唯一: ${input}` : `项目不存在: ${input}`);
    return matches[0].id;
  };
  if (single.includes(action) && !selectors.length) {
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
    selectors.push([...matches][0]);
  }
  let output: unknown;
  if (action === 'list') output = projects.map(({ id, name, status, runtimeType, workingDirectory }) => ({ id, name, status, runtimeType, workingDirectory }));
  else if (single.includes(action) && action !== 'current' && action !== 'status') {
    const id = select(selectors[0]);
    const base = `/api/projects/${encodeURIComponent(id)}`;
    const required = (value: string | undefined, flag: string) => { if (!value?.trim()) throw new Error(`需要 ${flag}`); return value; };
    const caller = () => {
      if (values.session) return values.session;
      if (!process.env.COCELL_PROJECT_ID || !process.env.COCELL_SESSION_ID) throw new Error('无法识别调用 Session；请设置 COCELL_PROJECT_ID 和 COCELL_SESSION_ID，或显式指定 --session');
      if (process.env.COCELL_PROJECT_ID !== id) throw new Error('调用 Session 不属于目标项目');
      return process.env.COCELL_SESSION_ID;
    };
    const version = () => { const number = Number(required(values.generation, '--generation')); if (!Number.isSafeInteger(number) || number < 1) throw new Error('generation 无效'); return number; };
    if (action === 'assign') output = await request(base + '/coordinator', { sessionId: caller() });
    else if (action === 'join') output = await request(base + '/join', { sessionId: caller() });
    else if (action === 'send') {
      const requestId = values['request-id'] ?? randomUUID();
      output = await request(base + '/messages', { message: required(values.message, '--message'), requestId, messageId: values['message-id'] ?? requestId });
    } else if (action === 'result') output = await request(base + '/messages/' + encodeURIComponent(required(values['request-id'], '--request-id')));
    else if (action === 'report') output = await request(base + '/report', { sessionId: caller(), generation: version(), summary: required(values.summary, '--summary'), activity: required(values.activity, '--activity'), blockers: values.blocker ?? [], ...(values['request-id'] ? { requestId: values['request-id'] } : {}) });
    else if (action === 'handoff') output = await request(base + '/handoff', { targetSessionId: required(values.target, '--target'), documentRef: required(values.document, '--document') });
    else if (action === 'complete') output = await request(base + '/handoff/complete', { sessionId: caller(), generation: version(), handoffId: required(values['handoff-id'], '--handoff-id') });
    else output = await request(base + '/coordinator/resume', {});
  } else {
    const ids = [...new Set(selectors.map(select))];
    const query = new URLSearchParams();
    ids.forEach(id => query.append('id', id));
    const result = await request<import('../protocol/project-overview.js').ProjectOverview[]>('/api/projects/overview' + (ids.length ? `?${query}` : ''));
    output = action === 'current' || action === 'status' ? result[0] : result;
  }
  console.log(JSON.stringify(output, null, values.json ? 0 : 2));
}

try {
  if (process.argv[2] === 'project') {
    await projectCommand(process.argv.slice(3));
  } else {
    const { values, positionals: [command, path, ...extra] } = parseArgs({ allowPositionals: true,
      options: { name: { type: 'string' }, server: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    const origin = values.server ?? process.env.COCELL_SERVER_URL;
    if (values.help) console.log('cocell register <path> [--name NAME] [--server URL]\ncocell up [--server URL]\ncocell project --help\n首次配对使用 COCELL_PAIRING_CODE。Host Agent 在登记的本机目录运行，使用当前用户的原生配置。');
    else if (command === 'register' && path && !extra.length) await register(path, values.name, origin);
    else if (command === 'up' && !path && !values.name) await up(origin);
    else throw new Error('用法：cocell register <path> [--name NAME] [--server URL] 或 cocell up');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Connector 请求失败');
  process.exitCode = 1;
}

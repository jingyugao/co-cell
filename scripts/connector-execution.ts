import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { z } from 'zod';
import { claudeHistoryCursorPrefix, connectorExecution, type executionWorkspace, type HostExecutionOperation } from '../protocol/runtime-connector.ts';
import { claudeBackgroundPath } from '../protocol/claude-background-tasks.ts';
import { startClaudeAcpHost } from '../deploy/box-wrap/acp/server.mjs';
import { ConnectorCodex, type CodexProvider } from './connector-codex.ts';
import { remoteTarget, type RemoteBoxes } from './connector-remote.ts';

type Workspace = z.infer<typeof executionWorkspace> & { remoteBox?: RemoteBoxes['projects'][string] };
// In-process only, never accepted over the Host Connector wire.
type ManagedExecution = { codexTransport?: string; box: RemoteBoxes['projects'][string]; nativeId?: string | null; provider?: CodexProvider;
  questionReply?: () => Promise<string>; instructions?: string; profileInstructions?: string; workspaceContext?: string; claudeEffort?: string };
type Kind = HostExecutionOperation['agentKind'];
type LocalClaude = Awaited<ReturnType<typeof startClaudeAcpHost>> & { token: string };
type ErrorData = { status: number; code: string; message: string };
type NativeBinding = { projectId: string; sessionId: string; kind: Kind; nativeId: string; requestId?: string; title?: string; updatedAt?: string };
type OperationRecord = { digest: string; value?: unknown; error?: ErrorData };

export class HostOperationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

class ClaudeWriteRejected extends HostOperationError {}

const unknown = () => new HostOperationError(502, 'RESULT_UNKNOWN', '原生操作结果未知，请检查会话历史');
const conflict = () => new HostOperationError(409, 'BINDING_CONFLICT', '原生会话已有其他可写绑定');
const unavailable = () => new HostOperationError(409, 'ENGINE_UNAVAILABLE', 'Host 未安装此原生执行引擎');

export function visibleHostError(error: unknown): ErrorData {
  if (error instanceof HostOperationError) return { status: error.status, code: error.code, message: error.message };
  const details = error as { status?: number; code?: string } | undefined;
  switch (details?.code) {
    case 'ENGINE_UNAVAILABLE': return { status: 503, code: details.code, message: '远端执行环境暂不可用' };
    case 'WORKSPACE_DENIED': return { status: 403, code: details.code, message: '原生会话不属于已登记工作目录' };
    case 'SESSION_ACTIVE': return { status: 409, code: details.code, message: '原生会话仍被占用，请结束原 CLI 写入后重试' };
    case 'QUESTION_STATUS_PENDING': return { status: 409, code: details.code, message: '会话仍在处理上一轮，请稍后再发送回答' };
    case 'QUESTION_TURN_CHANGED': return { status: 409, code: details.code, message: '任务状态已变化，请刷新后再发送回答' };
    case 'QUESTION_BUSY': return { status: 409, code: details.code, message: '另一轮任务正在执行，请等待结束后再发送回答' };
    case 'QUESTION_EXPIRED': return { status: 409, code: details.code, message: '实时问题已失效，请刷新会话' };
    case 'ACTIVITY_UNKNOWN': return { status: 409, code: details.code, message: '无法确认原生会话已空闲' };
    case 'NATIVE_NOT_FOUND': return { status: 404, code: details.code, message: '原生会话不存在或无法读取' };
    case 'MODEL_UNAVAILABLE': return { status: 409, code: details.code, message: '当前 Codex 运行时不再提供所选模型，请重新选择' };
    default: return { status: 502, code: 'RESULT_UNKNOWN', message: '原生操作结果未知，请检查会话历史' };
  }
}

async function executable(command: string) {
  const paths = isAbsolute(command) ? [command] : [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin')]
    .filter(isAbsolute).map(directory => join(directory, command));
  for (const file of paths) {
    if (await stat(file).then(info => info.isFile(), () => false)
      && await access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
}

export async function hostCommands() {
  const [codex, acp, claude] = await Promise.all([executable('codex'),
    executable(process.env.COCELL_CLAUDE_ACP_COMMAND || 'claude-agent-acp'), executable('claude')]);
  return { codex, acp, claude };
}

async function readRecord<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw unknown();
  }
}

async function syncDirectory(directory: string) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function publish(file: string, value: unknown, exclusive = false) {
  const temp = file + '.' + randomUUID();
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
    finally { await handle.close(); }
    if (exclusive) await link(temp, file);
    else await rename(temp, file);
    await syncDirectory(dirname(file));
  } finally { await unlink(temp).catch(() => {}); }
}

export class ConnectorExecution {
  static async create(directory: string, remote?: RemoteBoxes, central = false) {
    if (remote) {
      directory = join(directory, 'remote');
      await mkdir(join(directory, 'codex-home'), { recursive: true, mode: 0o700 });
    }
    const { codex, acp, claude } = await hostCommands();
    const bindings = join(directory, 'bindings');
    await mkdir(bindings, { recursive: true, mode: 0o700 });
    return new ConnectorExecution(directory, codex, acp, claude, remote, central);
  }

  private codex?: Promise<ConnectorCodex>;
  private codexServer?: ReturnType<typeof ConnectorCodex.start>;
  private closing = false;
  private readonly claudeHosts = new Map<string, Promise<LocalClaude>>();
  private readonly writing = new Set<string>();
  private readonly directory: string;
  private readonly codexCommand?: string;
  private readonly acpCommand?: string;
  private readonly claudeCommand?: string;
  private readonly remote?: RemoteBoxes;
  private readonly central: boolean;
  readonly engines: Kind[];

  private constructor(directory: string, codexCommand?: string, acpCommand?: string, claudeCommand?: string, remote?: RemoteBoxes, central = false) {
    this.remote = remote;
    this.central = central;
    this.directory = directory;
    this.codexCommand = codexCommand;
    this.acpCommand = acpCommand;
    this.claudeCommand = claudeCommand;
    this.engines = [...(codexCommand ? ['codex' as const] : []), ...(acpCommand && claudeCommand ? ['claude-code' as const] : [])];
  }

  acceptsProject(projectId?: string) {
    return !this.remote || Boolean(projectId && this.remote.projects[projectId]);
  }

  async hasTarget(projectId: string, workspaceId: string, sessionId: string) {
    if (!this.remote || !/^[a-f0-9-]{36}$/i.test(sessionId)) throw conflict();
    const saved = await readRecord<Pick<Workspace, 'projectId' | 'workspaceId'>>(join(this.directory, 'bindings', 'target-' + sessionId + '.json'));
    return saved?.projectId === projectId && saved.workspaceId === workspaceId;
  }

  async acceptedAnswerIds(projectId: string, sessionId: string, ids: Iterable<string>, signal?: AbortSignal) {
    const accepted = new Set<string>();
    const valid = (id: string) => /^[a-f0-9-]{36}$/i.test(id);
    if (!this.central || !valid(projectId) || !valid(sessionId)) return accepted;
    const target = await readRecord<Pick<Workspace, 'projectId' | 'workspaceId'>>(join(this.directory, 'bindings', 'target-' + sessionId + '.json'));
    if (target?.projectId !== projectId || !/^[a-f0-9]{64}$/.test(target.workspaceId)) return accepted;
    const directory = join(this.directory, target.workspaceId + '-' + projectId, 'codex', sessionId);
    for (const id of ids) {
      signal?.throwIfAborted();
      if (!valid(id)) continue;
      const receipt = await readRecord<OperationRecord>(join(directory, id + '.json'));
      // Only an answer has an empty success object at this key. Exclude reservations, errors and ordinary submits.
      if (receipt && !receipt.error && /^[a-f0-9]{64}$/.test(receipt.digest)
          && receipt.value !== null && typeof receipt.value === 'object' && !Array.isArray(receipt.value)
          && !Object.keys(receipt.value).length) accepted.add(id);
    }
    return accepted;
  }

  private async pinTarget(workspace: Workspace, kind: Kind, sessionId: string, endpoint: string, cwd: string, instructions?: string) {
    // Pin before dispatch, including Claude sessions without a native ID and interrupted writes.
    const file = join(this.directory, 'bindings', 'target-' + sessionId + '.json');
    const instructionDigest = instructions && createHash('sha256').update(instructions).digest('hex');
    const target = { projectId: workspace.projectId, workspaceId: workspace.workspaceId, kind, endpoint, cwd, instructionDigest };
    let saved = await readRecord<typeof target>(file);
    if (!saved) {
      try { await publish(file, target, true); return; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        saved = await readRecord<typeof target>(file);
      }
    }
    if (saved?.projectId !== target.projectId || saved.workspaceId !== target.workspaceId ||
        saved.kind !== kind || saved.endpoint !== endpoint || saved.cwd !== cwd) throw conflict();
    if (instructionDigest && saved.instructionDigest !== instructionDigest)
      throw new HostOperationError(409, 'BINDING_CONFLICT', '项目 Agent 指令或技能版本已变化，请新建会话');
  }

  async unloadCodex(ids: readonly string[]) {
    if (!ids.length) return;
    const client = await this.codexClient();
    await Promise.all(ids.map(id => client.unsubscribe(id)));
  }

  async codexModels() { return (await this.codexClient()).models(); }

  private codexClient() {
    if (!this.codexCommand || this.closing) throw unavailable();
    if (this.codex) return this.codex;
    if (!this.codexServer) {
      const clear = () => {
        if (this.codexServer === server) this.codexServer = undefined;
      };
      const server = ConnectorCodex.start(this.codexCommand, clear, this.remote && join(this.directory, 'codex-home'), this.central).catch(error => { clear(); throw error; });
      this.codexServer = server;
    }
    const invalidate = () => {
      if (this.codex === started) this.codex = undefined;
    };
    const started = this.codexServer.then(server => server.connect(invalidate)).catch(error => { invalidate(); throw error; });
    this.codex = started;
    return started;
  }

  private claudeTarget(workspace: Workspace) {
    if (!this.remote) return;
    const { boxId, cwd } = workspace.remoteBox ?? this.remote.projects[workspace.projectId];
    return { cellboxUrl: this.remote.cellboxUrl, boxId, cwd };
  }

  private claudeHost(workspace: Workspace) {
    if (!this.acpCommand || !this.claudeCommand) throw unavailable();
    const key = workspace.workspaceId + '-' + workspace.projectId;
    const existing = this.claudeHosts.get(key);
    if (existing) return existing;
    const token = randomBytes(32).toString('base64url');
    const started = startClaudeAcpHost({ directory: join(this.directory, key, 'claude'), workspace: workspace.path,
      remote: this.claudeTarget(workspace),
      host: '127.0.0.1', port: 0, command: this.acpCommand, claude: this.claudeCommand, localToken: token })
      .then(runtime => ({ ...runtime, token })).catch(error => { this.claudeHosts.delete(key); throw error; });
    this.claudeHosts.set(key, started);
    return started;
  }

  private async claudeCall(workspace: Workspace, route: string, signal: AbortSignal, body?: object, beforeDispatch?: () => void) {
    const host = await this.claudeHost(workspace);
    signal.throwIfAborted();
    beforeDispatch?.();
    const response = await fetch(`http://127.0.0.1:${host.port}${route}`, { signal, redirect: 'error',
      headers: { authorization: 'Bearer ' + host.token, 'content-type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > connectorExecution.maxBytes) throw new HostOperationError(413, 'RESPONSE_TOO_LARGE', '原生历史响应超过限制');
        chunks.push(value);
      }
    } finally { await reader?.cancel().catch(() => {}); }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (response.ok) return result;
    if (response.status === 404) throw new HostOperationError(404, 'NATIVE_NOT_FOUND', 'Claude 原生会话或请求不存在');
    if (response.status === 409) {
      const message = typeof result.error === 'string' ? result.error.slice(0, 320) : 'Claude 请求当前不可执行';
      if (['SESSION_ACTIVE', 'ACTIVITY_UNKNOWN'].includes(result?.code))
        throw new ClaudeWriteRejected(409, result.code, message);
      if (result?.code === 'BINDING_CONFLICT')
        throw new HostOperationError(409, result.code, message);
      throw new HostOperationError(409, 'CLAUDE_REQUEST_CONFLICT', message);
    }
    if (response.status === 400 || response.status === 403 || response.status === 422)
      throw new HostOperationError(response.status, 'CLAUDE_REQUEST_REJECTED', 'Claude 拒绝本次操作');
    throw unknown();
  }

  private async operation<T>(directory: string, key: string, payload: unknown, signal: AbortSignal,
    run: (beforeDispatch: () => void) => Promise<T>): Promise<T> {
    const file = join(directory, key + '.json');
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    try { await publish(file, { digest }, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const saved = await readRecord<OperationRecord>(file);
      if (!saved) throw unknown();
      if (saved.digest !== digest) throw new HostOperationError(409, 'REQUEST_CONFLICT', '请求标识已用于不同操作');
      if (saved.error) throw new HostOperationError(saved.error.status, saved.error.code, saved.error.message);
      if (saved.value !== undefined) return saved.value as T;
      throw unknown();
    }
    let dispatched = false, value: T;
    const beforeDispatch = () => { signal.throwIfAborted(); dispatched = true; };
    try { value = await run(beforeDispatch); }
    catch (error) {
      const visible = visibleHostError(error);
      // Keep ambiguous writes reserved, including an unknown nested thread creation.
      const rejected = error instanceof ClaudeWriteRejected || visible.code === 'QUESTION_TURN_CHANGED';
      if (!rejected && (dispatched || error instanceof HostOperationError && error.code === 'RESULT_UNKNOWN')) {
        await publish(file, { digest, error: visible });
      } else {
        await unlink(file);
        await syncDirectory(directory);
        if (visible.code === 'RESULT_UNKNOWN') throw new HostOperationError(503, 'NATIVE_UNAVAILABLE', '原生操作尚未发送，请重试');
      }
      throw new HostOperationError(visible.status, visible.code, visible.message);
    }
    await publish(file, { digest, value });
    return value;
  }

  private async bind(directory: string, binding: NativeBinding) {
    const native = this.bindingFile(binding.kind, binding.nativeId);
    try { await publish(native, binding, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const previous = await readRecord<NativeBinding>(native);
      if (previous?.sessionId !== binding.sessionId || previous.projectId !== binding.projectId || previous.requestId !== binding.requestId) throw conflict();
    }
    await publish(join(directory, 'binding.json'), binding);
  }

  private bindingFile(kind: Kind, nativeId: string) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(nativeId)) throw conflict();
    return join(this.directory, 'bindings', `${kind}-${nativeId.toLowerCase()}.json`);
  }

  async execute(workspace: Workspace, operation: HostExecutionOperation, signal: AbortSignal, managed?: ManagedExecution) {
    signal.throwIfAborted();
    const kind = operation.agentKind;
    if (this.closing || managed && !this.remote) throw unavailable();
    const remote = managed && this.remote ? { cellboxUrl: this.remote.cellboxUrl, projects: { [workspace.projectId]: managed.box } } : this.remote;
    const target = remote && remoteTarget(remote, workspace.projectId);
    if (this.remote && (!target || operation.action === 'discover' || operation.action === 'import' || operation.action === 'claude-reattach'))
      throw new HostOperationError(403, 'WORKSPACE_DENIED', '远程 Connector 未授权此项目或操作');
    if (!this.engines.includes(kind)) throw unavailable();
    if (this.remote && target) {
      const endpoint = kind === 'codex' ? target.execServerUrl : this.remote.cellboxUrl + '/v1/boxes/' + target.boxId;
      if ('sessionId' in operation) await this.pinTarget(workspace, kind, operation.sessionId, endpoint, target.cwd, managed?.profileInstructions ?? managed?.instructions);
      const path = kind === 'codex' ? target.cwd : join(this.directory, workspace.workspaceId + '-' + workspace.projectId, 'workspace');
      if (kind === 'claude-code') await mkdir(path, { recursive: true, mode: 0o700 });
      workspace = { ...workspace, path, remoteBox: managed?.box };
    }
    const codexForWorkspace = async () => {
      const client = await this.codexClient();
      return target ? client.forBox({ ...target, transport: managed?.codexTransport }) : client;
    };
    if (operation.action === 'claude-defaults') return this.claudeCall(workspace, '/model-defaults', signal);
    if (operation.action === 'codex-models') return this.codexModels();
    if (operation.action === 'discover') {
      if (kind === 'codex') return (await this.codexClient()).discover(workspace.path, operation.cursor);
      return this.claudeCall(workspace, '/conversations/list', signal, { cursor: operation.cursor });
    }
    const directory = join(this.directory, workspace.workspaceId + '-' + workspace.projectId, kind, operation.sessionId);
    const path = '/sessions/' + operation.sessionId;
    const readBinding = async () => {
      const value = await readRecord<NativeBinding>(join(directory, 'binding.json'));
      if (value && (value.sessionId !== operation.sessionId || value.projectId !== workspace.projectId || value.kind !== kind)) throw conflict();
      if (managed?.nativeId && managed.nativeId !== value?.nativeId)
        throw new HostOperationError(409, 'BINDING_CONFLICT', '此会话未绑定当前集中运行时，请新建会话');
      return value;
    };
    if (operation.action === 'claude-background-tasks' || operation.action === 'claude-background-log') {
      const binding = await readBinding();
      if (operation.nativeId && (binding || target) && binding?.nativeId !== operation.nativeId) throw conflict();
      const log = operation.action === 'claude-background-log' ? operation : undefined;
      return this.claudeCall(workspace, claudeBackgroundPath(operation.sessionId, log, binding?.nativeId ?? operation.nativeId), signal);
    }
    if (operation.action === 'history') {
      const binding = await readBinding();
      if (kind === 'codex') {
        if (!binding) return { nativeId: null, turns: [], nextCursor: null };
        return { nativeId: binding.nativeId,
          ...await (await codexForWorkspace()).history(workspace.path, binding.nativeId, operation.cursor, operation.limit) };
      }
      try {
        // Older servers ignore Claude cursors and need the legacy complete
        // snapshot. Only a peer advertising this prefix can consume pages.
        const paged = operation.cursor?.startsWith(claudeHistoryCursorPrefix);
        const cursor = paged ? operation.cursor!.slice(claudeHistoryCursorPrefix.length) : undefined;
        const query = new URLSearchParams({ limit: String(operation.limit ?? 20), ...(cursor && { cursor }) });
        const snapshot = await this.claudeCall(workspace, paged ? path + '?' + query : path, signal);
        if (binding && binding.nativeId !== snapshot.threadId) throw conflict();
        if (snapshot.threadId && !binding) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await this.bind(directory, { projectId: workspace.projectId, sessionId: operation.sessionId, kind, nativeId: snapshot.threadId });
        }
        if (snapshot.fragment !== undefined) return { nativeId: snapshot.threadId, fragment: snapshot.fragment, nextFragment: snapshot.nextFragment };
        return { nativeId: snapshot.threadId, turns: snapshot.turns, nextCursor: snapshot.nextCursor ?? null,
          claudeTerminal: snapshot.claudeTerminal, title: snapshot.title, updatedAt: snapshot.updatedAt, historyRevision: snapshot.historyRevision };
      } catch (error) {
        if (!binding && error instanceof HostOperationError && error.code === 'NATIVE_NOT_FOUND') return { nativeId: null, turns: [], nextCursor: null };
        throw error;
      }
    }
    const key = workspace.projectId + ':' + operation.sessionId;
    if (this.writing.has(key)) throw new HostOperationError(409, 'SESSION_BUSY', '会话已有操作正在确认');
    this.writing.add(key);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const binding = await readBinding();
      signal.throwIfAborted();
      if (operation.action === 'claude-reattach') {
        if (!binding) throw new HostOperationError(404, 'NATIVE_NOT_FOUND', 'Claude 原生会话尚未绑定');
        return this.claudeCall(workspace, path + '/reattach', signal, { terminateExternal: operation.terminateExternal });
      }
      if (operation.action === 'import') {
        const { sourceNativeId, sessionId, requestId } = operation;
        if (binding) {
          if (binding.nativeId !== sourceNativeId || binding.requestId !== requestId) throw conflict();
          return { nativeId: binding.nativeId, title: binding.title, updatedAt: binding.updatedAt };
        }
        const claim = await readRecord<NativeBinding>(this.bindingFile(kind, sourceNativeId));
        if (claim && (claim.sessionId !== sessionId || claim.projectId !== workspace.projectId || claim.requestId !== requestId)) throw conflict();
        // The ACP import writes its own CoCell binding after a read-only transcript
        // check. Reconciliation may re-read that binding after an interrupted reply.
        const result = kind === 'codex'
          ? await (await this.codexClient()).validateImport(workspace.path, sourceNativeId)
          : await this.claudeCall(workspace, path + '/import', signal, { sourceNativeId });
        if ('nativeId' in result && result.nativeId !== undefined && result.nativeId !== sourceNativeId) throw conflict();
        await this.bind(directory, { projectId: workspace.projectId, sessionId, kind,
          nativeId: sourceNativeId, requestId, title: result.title, updatedAt: result.updatedAt });
        return { nativeId: sourceNativeId, title: result.title, updatedAt: result.updatedAt };
      }
      const { claudeConfig, ...receipt } = { claudeConfig: undefined, ...operation };
      const permissionMode = 'claudePermissionMode' in operation ? operation.claudePermissionMode : undefined;
      return await this.operation(directory, operation.requestId, receipt, signal, async beforeDispatch => {
        signal.throwIfAborted();
        if (kind === 'codex') {
          const codex = await codexForWorkspace();
          if (operation.action === 'submit') {
            const nativeId = binding?.nativeId ?? await this.operation(directory, 'create', kind, signal, async beforeCreate => {
              const id = await codex.create(workspace.path, beforeCreate, managed?.provider);
              await this.bind(directory, { projectId: workspace.projectId, sessionId: operation.sessionId, kind, nativeId: id });
              return id;
            });
            signal.throwIfAborted();
            return { nativeId, turnId: await codex.submit(workspace.path, nativeId, operation.prompt, managed?.provider ? undefined : operation.codexModel, beforeDispatch, !binding?.requestId, managed?.provider) };
          }
          if (operation.action === 'answer' && managed?.questionReply) {
            if (!binding || !managed.provider || managed.nativeId !== binding.nativeId) throw conflict();
            const prompt = await managed.questionReply();
            signal.throwIfAborted();
            await codex.submit(workspace.path, binding.nativeId, prompt, undefined, beforeDispatch, false, managed.provider, operation.turnId);
            return {};
          }
          if (!binding) return {};
          if (operation.action === 'stop') await codex.stop(workspace.path, binding.nativeId, beforeDispatch);
          else await codex.answer(workspace.path, binding.nativeId, operation.turnId, operation.inputId, operation.answers, beforeDispatch);
          return {};
        }
        if (operation.action === 'submit') {
          return this.claudeCall(workspace, path + '/turns', signal, { cwd: workspace.path, id: operation.requestId,
            prompt: operation.prompt, workspaceContext: managed?.workspaceContext, ...claudeConfig, permissionMode, effort: managed?.claudeEffort, instructions: managed?.instructions }, beforeDispatch);
        }
        if (operation.action === 'stop') return this.claudeCall(workspace, path + '/stop', signal, {}, beforeDispatch);
        return this.claudeCall(workspace, path + '/answers', signal, { cwd: workspace.path,
          ownerTurnId: operation.turnId, requestId: operation.inputId, answers: operation.answers, ...claudeConfig, permissionMode, effort: managed?.claudeEffort, instructions: managed?.instructions }, beforeDispatch);
      });
    } finally { this.writing.delete(key); }
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([this.codexServer?.then(server => server.close()), ...[...this.claudeHosts.values()].map(host => host.then(value => value.close()))]);
  }
}

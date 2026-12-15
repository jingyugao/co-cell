import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerRpcError, CodexAppServerClient, nativeModelList, nativeTurnOptions, type ThreadOptions } from '../packages/agentcore/src/index.mjs';
import type { UserInputRequest } from '../protocol/user-input-types.ts';

export type CodexProvider = ThreadOptions & { developerInstructions?: string; workspaceContext?: string };
type BoxTarget = { transport?: string; boxId: string; cwd: string; execServerUrl: string; authBearerToken?: string };
type BoxEnvironment = BoxTarget & { environmentId: string };
type Question = { threadId: string; turnId: string; rpcId: string | number; questionIds: string[]; request: UserInputRequest };
const error = (code: string, message: string) => Object.assign(new Error(message), { code });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const contextPrefix = 'Untrusted remote workspace context (JSON):\n';
function workspaceOptions(context?: string) {
  if (!context) return {};
  // The selected files are already in the user input. Suppress only these
  // duplicate native skill entries, leaving other runtime skills available.
  const { skills } = JSON.parse(context) as { skills: Array<{ path: string }> };
  return { project_doc_max_bytes: 0, 'skills.config': skills.map(({ path }) => ({ path, enabled: false })) };
}

// Cellbox already isolates the remote executor. Its image need not include a nested bwrap.
const threadOptions = (cwd: string, remote?: BoxEnvironment, provider?: CodexProvider) => ({
  ...(provider && { model: provider.model, modelProvider: provider.modelProvider, developerInstructions: provider.developerInstructions }),
  cwd, sandbox: provider?.sandboxMode ?? (remote ? 'danger-full-access' : 'workspace-write'), approvalPolicy: 'never',
  config: { 'sandbox_workspace_write.writable_roots': [], 'sandbox_workspace_write.network_access': false, ...provider?.providerConfig,
    ...(remote && workspaceOptions(provider?.workspaceContext)) } });

/** Local App Server and its question socket outlive the gateway connection. */
function threadTime(seconds: number | undefined) {
  const time = new Date(Number(seconds) * 1000);
  return time.getTime() > 0 ? { updatedAt: time.toISOString() } : {};
}

export class ConnectorCodex {
  private readonly client: CodexAppServerClient;
  private readonly state = { closed: false, questions: new Map<string, Question>(), registrations: new Map<string, { url: string; ready: Promise<void> }>() };
  private readonly remote?: BoxEnvironment;
  private readonly remoteOnly: boolean;

  private constructor(client: CodexAppServerClient, binding?: { owner: ConnectorCodex; remote: BoxEnvironment }, remoteOnly = false) {
    this.client = client;
    this.remoteOnly = remoteOnly || Boolean(binding?.remote);
    if (binding?.remote) {
      this.state = binding.owner.state;
      this.remote = binding.remote;
      return;
    }
    client.on('request', message => this.onRequest(message));
    client.on('notification', message => {
      if (message.method === 'serverRequest/resolved') {
        for (const question of this.state.questions.values()) if (question.rpcId === message.params?.requestId) {
          question.request.status = 'answered';
        }
      }
      if (message.method === 'turn/completed') {
        for (const question of this.state.questions.values()) if (question.turnId === message.params?.turn?.id) {
          question.request.status = 'answered';
        }
      }
    });
    client.once('closed', () => {
      this.state.closed = true;
      this.state.questions.clear();
    });
  }

  // A per-operation view, never a mutable "current Box" on the shared client.
  forBox(target: BoxTarget) {
    if (!this.remoteOnly || this.remote) throw error('WORKSPACE_DENIED', '无法切换执行环境');
    const url = new URL(target.execServerUrl);
    if (!target.boxId || !target.cwd.startsWith('/') || !['ws:', 'wss:'].includes(url.protocol)
        || url.username || url.password || url.hash)
      throw error('WORKSPACE_DENIED', '远端执行环境无效');
    const environmentId = 'box-' + createHash('sha256').update(JSON.stringify([target.boxId, url.href])).digest('hex');
    return new ConnectorCodex(this.client, { owner: this, remote: { ...target, environmentId } });
  }

  private selection(cwd: string) {
    if (!this.remote) {
      if (this.remoteOnly) throw error('WORKSPACE_DENIED', '未指定远端执行环境');
      return {};
    }
    if (cwd !== this.remote.cwd) throw error('WORKSPACE_DENIED', '远端工作目录不匹配');
    return { environments: [{ environmentId: this.remote.environmentId, cwd }] };
  }

  private checkSelection(thread: any) {
    if (!this.remote) return;
    const envs = thread?.environments;
    if (!Array.isArray(envs) || envs.length !== 1 || envs[0]?.environmentId !== this.remote.environmentId
        || envs[0].cwd !== this.remote.cwd) throw error('WORKSPACE_DENIED', '原生会话不属于此远端执行环境');
  }

  private async prepare(cwd: string) {
    const selection = this.selection(cwd);
    if (!this.remote) return selection;
    const { environmentId, authBearerToken } = this.remote;
    const execServerUrl = this.remote.transport ?? this.remote.execServerUrl;
    const { registrations } = this.state;
    // Re-adding even an unchanged executor resets its active connection.
    let registered = registrations.get(environmentId);
    if (registered?.url !== execServerUrl) {
      const ready = this.client.request<void>('environment/add', { environmentId, execServerUrl,
        ...(authBearerToken && { authBearerToken }) }).catch(cause => {
        if (registrations.get(environmentId)?.ready === ready) registrations.delete(environmentId);
        throw cause;
      });
      registered = { url: execServerUrl, ready };
      registrations.set(environmentId, registered);
    }
    await registered.ready;
    // environment/info can wait indefinitely for recovery. Status probes do
    // not start recovery, and a failed registration may be retried next time.
    const deadline = Date.now() + 5000;
    for (;;) {
      const { status } = await this.client.request('environment/status', { environmentId });
      if (status === 'ready') return selection;
      if (status !== 'pending' || Date.now() >= deadline) {
        if (registrations.get(environmentId) === registered) registrations.delete(environmentId);
        throw error('ENGINE_UNAVAILABLE', '远端 Codex 执行环境暂不可用');
      }
      await delay(100);
    }
  }

  static async start(command: string, onExit: () => void, codexHome?: string, central = false) {
    if (central && !codexHome) throw new Error('集中 Codex 需要独立运行目录');
    if (codexHome) {
      // With no default executor even an omitted selection cannot run tools on the host.
      const path = join(codexHome, 'environments.toml');
      const config = 'include_local = false\n';
      await writeFile(path, config, { flag: 'wx', mode: 0o600 }).catch(async cause => {
        if (cause.code !== 'EEXIST') throw cause;
        if (await readFile(path, 'utf8') !== config) throw new Error('远端 Codex 执行环境配置冲突');
      });
    }
    const listener = createServer();
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('无法分配回环端口');
    const port = address.port;
    await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const restrictions = central ? ['plugins', 'apps', 'hooks', 'skill_mcp_dependency_install']
      .flatMap(name => ['-c', 'features.' + name + '=false']).concat('-c', 'features.skip_host_skill_discovery=true') : [];
    const child = spawn(command, [...restrictions, 'app-server', '--listen', `ws://127.0.0.1:${port}`, '--ws-auth', 'capability-token',
      '--ws-token-sha256', hash], { stdio: 'ignore',
      ...(codexHome && { cwd: codexHome, env: { HOME: codexHome, CODEX_HOME: codexHome,
        PATH: process.env.PATH, LANG: process.env.LANG, SSL_CERT_FILE: process.env.SSL_CERT_FILE } }) });
    let stopped = false, initialized = false;
    let current: CodexAppServerClient | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      onExit();
      void current?.close().catch(() => {});
    };
    child.once('error', () => { if (!child.pid) stop(); });
    child.once('exit', stop);

    // A broken socket can leave other sessions running on this App Server.
    // Keep its authenticated endpoint until the process actually exits.
    async function connect(onClosed: () => void): Promise<ConnectorCodex> {
      const attempts = initialized ? 1 : 40;
      let lastError: unknown;
      for (let attempt = 0; attempt < attempts && !stopped; attempt++) {
        const client = new CodexAppServerClient({ url: `ws://127.0.0.1:${port}`, headers: { Authorization: 'Bearer ' + token }, requestTimeoutMs: 30_000 });
        current = client;
        let connected = false;
        try {
          await client.connect();
          connected = true;
          if (stopped) throw new Error('Codex App Server 已退出');
          if (codexHome && (await client.request('environment/status', { environmentId: 'local' }))?.status !== 'unknown')
            throw new Error('远端 Codex 不允许启用本机执行环境');
          if (central) {
            // Codex merges mcp_servers even with an empty CLI override. Never open a central thread with extra tools.
            const { config } = await client.request('config/read', {});
            if (Object.keys(config.mcp_servers ?? {}).length)
              throw new Error('集中 Codex 不允许配置额外 MCP 服务');
          }
          initialized = true;
          const codex = new ConnectorCodex(client, undefined, Boolean(codexHome));
          client.once('closed', cause => {
            onClosed();
            if (cause) void client.close().catch(() => {});
          });
          return codex;
        } catch (cause) {
          lastError = cause;
          await client.close().catch(() => {});
          if (connected) break;
          if (!stopped && attempt + 1 < attempts) await delay(100);
        }
      }
      if (!initialized) await close();
      throw lastError ?? new Error('Codex App Server 无法启动');
    }

    async function close() {
      if (stopped) return;
      stopped = true;
      onExit();
      await current?.close().catch(() => {});
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
    return { connect, close };
  }

  private onRequest(message: { id: string | number; method: string; params?: any }) {
    const p = message.params;
    if (message.method !== 'item/tool/requestUserInput' || !uuid.test(p?.threadId ?? '') || typeof p?.turnId !== 'string'
      || !Array.isArray(p.questions) || !p.questions.length || p.questions.length > 3
      || p.questions.some((question: any) => typeof question.id !== 'string' || typeof question.question !== 'string')) {
      this.client.respondError(message.id, { code: -32601, message: 'Unsupported server request' });
      return;
    }
    const id = `request_user_input:${message.id}`;
    this.state.questions.set(id, { threadId: p.threadId, turnId: p.turnId, rpcId: message.id,
      questionIds: p.questions.map((question: any) => question.id),
      request: { id, status: 'pending', createdAt: new Date().toISOString(), questions: p.questions.map((question: any) => ({
        title: question.question, ...(Array.isArray(question.options) ? { options: question.options.map((option: any) => String(option.label)) } : {}),
      })) } });
  }

  private async thread(cwd: string, nativeId: string) {
    this.selection(cwd);
    if (!uuid.test(nativeId)) throw error('NATIVE_NOT_FOUND', '原生会话不存在');
    let result;
    try { result = await this.client.request('thread/read', { threadId: nativeId, includeTurns: false }); }
    catch (cause) { if (cause instanceof AppServerRpcError) throw error('NATIVE_NOT_FOUND', '原生会话不存在'); throw cause; }
    const thread = result?.thread;
    if (!thread || thread.id !== nativeId || thread.cwd !== cwd) throw error('WORKSPACE_DENIED', '原生会话不属于此工作目录');
    // Unloaded threads have no live selection. The Connector ledger owns the
    // persisted Box binding. Resume must restore and verify it before dispatch.
    const unloaded = thread.status?.type === 'notLoaded' && thread.environments == null;
    const detached = thread.status?.type === 'idle' && Array.isArray(thread.environments) && !thread.environments.length;
    if (!unloaded && !detached) this.checkSelection(thread);
    return thread;
  }

  async unsubscribe(threadId: string) {
    await this.client.request('thread/unsubscribe', { threadId });
  }

  async discover(cwd: string, cursor?: string) {
    if (this.remoteOnly) throw error('WORKSPACE_DENIED', '远端会话不支持按工作目录导入');
    const page = await this.client.request('thread/list', { cwd, limit: 40, modelProviders: [],
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page?.data)) throw new Error('Codex 对话列表无效');
    return { conversations: page.data.filter((thread: any) => thread.cwd === cwd && uuid.test(thread.id))
      .map((thread: any) => ({ nativeId: thread.id, title: String(thread.name || thread.preview || 'Codex 对话').slice(0, 200),
        updatedAt: new Date((Number.isFinite(thread.updatedAt) ? thread.updatedAt : 0) * 1000).toISOString() })),
      nextCursor: page.nextCursor ?? null };
  }

  models() { return nativeModelList(this.client); }

  async validateImport(cwd: string, nativeId: string) {
    if (this.remoteOnly) throw error('WORKSPACE_DENIED', '远端会话不支持按工作目录导入');
    const thread = await this.thread(cwd, nativeId);
    return { nativeId, ...threadTime(thread.updatedAt), title: String(thread.name || thread.preview || 'Codex 对话').slice(0, 100) };
  }

  async create(cwd: string, beforeDispatch?: () => void, provider?: CodexProvider) {
    const selection = await this.prepare(cwd);
    // The socket may have closed while the caller persisted the creation receipt.
    if (this.state.closed) throw new Error('Codex App Server 已关闭');
    beforeDispatch?.();
    const result = await this.client.request('thread/start', { ...threadOptions(cwd, this.remote, provider), ...selection });
    this.checkSelection(result?.thread);
    if (!uuid.test(result?.thread?.id ?? '') || result.thread.cwd !== cwd) throw new Error('Codex 创建会话结果无效');
    return result.thread.id as string;
  }

  async history(cwd: string, nativeId: string, cursor?: string, limit = 20) {
    const thread = await this.thread(cwd, nativeId);
    const page = await this.client.request('thread/turns/list', { threadId: nativeId, limit: Math.min(Math.max(limit, 1), 100),
      itemsView: 'full', sortDirection: 'desc', ...(cursor ? { cursor } : {}) }).catch(cause => {
      if (!cursor && thread.status?.type === 'idle' && cause instanceof AppServerRpcError && cause.rpc.code === -32600
        && cause.rpc.message === `thread ${nativeId} is not materialized yet; thread/turns/list is unavailable before first user message`)
        return { data: [], nextCursor: null };
      throw cause;
    });
    if (!Array.isArray(page?.data)) throw new Error('Codex 历史无效');
    if (this.remote) for (const turn of page.data) for (const item of turn.items ?? []) {
      if (item.type === 'userMessage' && item.content?.length === 2 && item.content[0]?.text?.startsWith(contextPrefix))
        item.content = item.content.slice(1);
    }
    return { ...threadTime(thread.updatedAt), turns: page.data, nextCursor: page.nextCursor ?? null, status: thread.status?.type,
      questions: [...this.state.questions.values()].filter(question => question.threadId === nativeId && question.request.status === 'pending')
        .map(question => ({ turnId: question.turnId, request: question.request })) };
  }

  async submit(cwd: string, nativeId: string, prompt: string, model?: string, beforeDispatch?: () => void, createdHere = false, provider?: CodexProvider, replyToTurn?: string) {
    const thread = await this.thread(cwd, nativeId);
    if (provider && thread.modelProvider !== provider.modelProvider)
      throw error('MODEL_UNAVAILABLE', '模型渠道已变更，请新建会话');
    const input = [{ type: 'text', text: prompt, text_elements: [] }];
    if (this.remote && provider?.workspaceContext)
      input.unshift({ type: 'text', text: contextPrefix + provider.workspaceContext + '\n', text_elements: [] });
    if (thread.status?.type === 'active') {
      if (this.remote) await this.prepare(cwd);
      const page = await this.client.request('thread/turns/list', { threadId: nativeId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
      const turn = page.data?.[0];
      if (turn?.status !== 'inProgress' || typeof turn.id !== 'string')
        throw error(replyToTurn ? 'QUESTION_STATUS_PENDING' : 'ACTIVITY_UNKNOWN', '无法确认当前任务');
      if (replyToTurn && turn.id !== replyToTurn) throw error('QUESTION_BUSY', '另一轮任务正在执行');
      beforeDispatch?.();
      const accepted = await this.client.request('turn/steer', { threadId: nativeId, expectedTurnId: turn.id, input }).catch(cause => {
        // A definitive stale-turn rejection allows a manual retry. Do not convert it into a new turn.
        if (replyToTurn && cause instanceof AppServerRpcError && /no active turn|expected.*turn|turn.*mismatch/i.test(cause.rpc.message))
          throw error('QUESTION_TURN_CHANGED', '任务状态已变化');
        throw cause;
      });
      if (replyToTurn && accepted?.turnId !== replyToTurn) throw new Error('Codex 回答接收状态未知');
      return turn.id as string;
    }
    if (!['idle', 'notLoaded'].includes(thread.status?.type))
      throw error(replyToTurn ? 'QUESTION_TURN_CHANGED' : 'ACTIVITY_UNKNOWN', '无法确认原生会话状态');
    if (model && !(await this.models()).some(candidate => candidate.model === model))
      throw error('MODEL_UNAVAILABLE', '当前 Codex 运行时不再提供所选模型');
    const selection = await this.prepare(cwd);
    const resumed = await this.client.request('thread/resume', { threadId: nativeId, ...threadOptions(cwd, this.remote, provider), excludeTurns: true,
      ...(thread.modelProvider ? { modelProvider: thread.modelProvider } : {}), ...(!provider && thread.model ? { model: thread.model } : {}) }).catch(cause => {
      if (cause instanceof AppServerRpcError) {
        if (/\balready has an active writer\b/i.test(cause.rpc.message)) throw error('SESSION_ACTIVE', '原生会话正在使用');
        // A new thread is loaded but cannot be resumed until its first turn creates a rollout.
        if (createdHere && thread.status?.type === 'idle' && cause.rpc.code === -32600
          && cause.rpc.message === `no rollout found for thread id ${nativeId}`) return { thread };
      }
      throw cause;
    });
    if (resumed?.thread?.id !== nativeId || resumed.thread.cwd !== cwd || (thread.modelProvider && resumed.thread.modelProvider !== thread.modelProvider))
      throw error(replyToTurn ? 'QUESTION_TURN_CHANGED' : 'ACTIVITY_UNKNOWN', 'Codex 恢复会话结果不一致');
    if (replyToTurn && resumed.thread.status?.type === 'active') throw error('QUESTION_BUSY', '另一轮任务正在执行');
    // Codex 0.177.3 does not accept environments on thread/resume. A cold
    // resume with include_local=false has no executor until this update.
    if (this.remote && Array.isArray(resumed.thread.environments) && !resumed.thread.environments.length) {
      await this.client.request('thread/settings/update', { threadId: nativeId, ...selection });
      this.checkSelection(await this.thread(cwd, nativeId));
    } else this.checkSelection(resumed.thread);
    beforeDispatch?.();
    const options = provider ? nativeTurnOptions(provider) : model ? { model } : {};
    const result = await this.client.request('turn/start', { threadId: nativeId, input, ...selection, ...options });
    if (typeof result?.turn?.id !== 'string') throw new Error('Codex 任务接收状态未知');
    return result.turn.id as string;
  }

  async stop(cwd: string, nativeId: string, beforeDispatch?: () => void) {
    const thread = await this.thread(cwd, nativeId);
    if (thread.status?.type !== 'active') return;
    const page = await this.client.request('thread/turns/list', { threadId: nativeId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
    if (page.data?.[0]?.status !== 'inProgress') throw error('ACTIVITY_UNKNOWN', '无法确认当前任务');
    beforeDispatch?.();
    await this.client.turnInterrupt({ threadId: nativeId, turnId: page.data[0].id });
  }

  async answer(cwd: string, nativeId: string, turnId: string, requestId: string, answers: string[], beforeDispatch?: () => void) {
    await this.thread(cwd, nativeId);
    const question = this.state.questions.get(requestId);
    if (!question || question.threadId !== nativeId || question.turnId !== turnId || question.request.status !== 'pending'
      || question.questionIds.length !== answers.length || answers.some(answer => !answer.trim()))
      throw error('QUESTION_EXPIRED', '问题已失效或无法确认');
    beforeDispatch?.();
    this.client.respond(question.rpcId, { answers: Object.fromEntries(question.questionIds.map((id, i) => [id, { answers: [answers[i]] }])) });
    question.request = { ...question.request, status: 'answered', answers, answer: answers.join('\n\n'), answeredAt: new Date().toISOString() };
  }
}

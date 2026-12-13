import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerRpcError, CodexAppServerClient, nativeModelList } from '../packages/agentcore/src/index.mjs';
import type { UserInputRequest } from '../protocol/user-input-types.ts';

type Question = { threadId: string; turnId: string; rpcId: string | number; questionIds: string[]; request: UserInputRequest };
const error = (code: string, message: string) => Object.assign(new Error(message), { code });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const threadOptions = (cwd: string) => ({ cwd, sandbox: 'workspace-write', approvalPolicy: 'never',
  config: { 'sandbox_workspace_write.writable_roots': [], 'sandbox_workspace_write.network_access': false } });

/** Local App Server and its question socket outlive the gateway connection. */
function threadTime(seconds: number | undefined) {
  const time = new Date(Number(seconds) * 1000);
  return time.getTime() > 0 ? { updatedAt: time.toISOString() } : {};
}

export class ConnectorCodex {
  private readonly client: CodexAppServerClient;
  private closed = false;
  private readonly questions = new Map<string, Question>();

  private constructor(client: CodexAppServerClient) {
    this.client = client;
    client.on('request', message => this.onRequest(message));
    client.on('notification', message => {
      if (message.method === 'serverRequest/resolved') {
        for (const question of this.questions.values()) if (question.rpcId === message.params?.requestId) {
          question.request.status = 'answered';
        }
      }
      if (message.method === 'turn/completed') {
        for (const question of this.questions.values()) if (question.turnId === message.params?.turn?.id) {
          question.request.status = 'answered';
        }
      }
    });
    client.once('closed', () => {
      this.closed = true;
      this.questions.clear();
    });
  }

  static async start(command: string, onExit: () => void) {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('无法分配回环端口');
    const port = address.port;
    await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const child = spawn(command, ['app-server', '--listen', `ws://127.0.0.1:${port}`, '--ws-auth', 'capability-token',
      '--ws-token-sha256', hash], { stdio: 'ignore' });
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
        try {
          await client.connect();
          if (stopped) throw new Error('Codex App Server 已退出');
          initialized = true;
          const codex = new ConnectorCodex(client);
          client.once('closed', cause => {
            onClosed();
            if (cause) void client.close().catch(() => {});
          });
          return codex;
        } catch (cause) {
          lastError = cause;
          await client.close().catch(() => {});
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
    this.questions.set(id, { threadId: p.threadId, turnId: p.turnId, rpcId: message.id,
      questionIds: p.questions.map((question: any) => question.id),
      request: { id, status: 'pending', createdAt: new Date().toISOString(), questions: p.questions.map((question: any) => ({
        title: question.question, ...(Array.isArray(question.options) ? { options: question.options.map((option: any) => String(option.label)) } : {}),
      })) } });
  }

  private async thread(cwd: string, nativeId: string) {
    if (!uuid.test(nativeId)) throw error('NATIVE_NOT_FOUND', '原生会话不存在');
    let result;
    try { result = await this.client.request('thread/read', { threadId: nativeId, includeTurns: false }); }
    catch (cause) { if (cause instanceof AppServerRpcError) throw error('NATIVE_NOT_FOUND', '原生会话不存在'); throw cause; }
    const thread = result?.thread;
    if (!thread || thread.id !== nativeId || thread.cwd !== cwd) throw error('WORKSPACE_DENIED', '原生会话不属于此工作目录');
    return thread;
  }

  async discover(cwd: string, cursor?: string) {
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
    const thread = await this.thread(cwd, nativeId);
    return { nativeId, ...threadTime(thread.updatedAt), title: String(thread.name || thread.preview || 'Codex 对话').slice(0, 100) };
  }

  async create(cwd: string, beforeDispatch?: () => void) {
    // The socket may have closed while the caller persisted the creation receipt.
    if (this.closed) throw new Error('Codex App Server 已关闭');
    beforeDispatch?.();
    const result = await this.client.request('thread/start', threadOptions(cwd));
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
    return { ...threadTime(thread.updatedAt), turns: page.data, nextCursor: page.nextCursor ?? null, status: thread.status?.type,
      questions: [...this.questions.values()].filter(question => question.threadId === nativeId && question.request.status === 'pending')
        .map(question => ({ turnId: question.turnId, request: question.request })) };
  }

  async submit(cwd: string, nativeId: string, prompt: string, model?: string, beforeDispatch?: () => void, createdHere = false) {
    const thread = await this.thread(cwd, nativeId);
    const input = [{ type: 'text', text: prompt, text_elements: [] }];
    if (thread.status?.type === 'active') {
      const page = await this.client.request('thread/turns/list', { threadId: nativeId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
      const turn = page.data?.[0];
      if (turn?.status !== 'inProgress' || typeof turn.id !== 'string') throw error('ACTIVITY_UNKNOWN', '无法确认当前任务');
      beforeDispatch?.();
      await this.client.request('turn/steer', { threadId: nativeId, expectedTurnId: turn.id, input });
      return turn.id as string;
    }
    if (!['idle', 'notLoaded'].includes(thread.status?.type)) throw error('ACTIVITY_UNKNOWN', '无法确认原生会话状态');
    if (model && !(await this.models()).some(candidate => candidate.model === model))
      throw error('MODEL_UNAVAILABLE', '当前 Codex 运行时不再提供所选模型');
    const resumed = await this.client.request('thread/resume', { threadId: nativeId, ...threadOptions(cwd), excludeTurns: true,
      ...(thread.modelProvider ? { modelProvider: thread.modelProvider } : {}), ...(thread.model ? { model: thread.model } : {}) }).catch(cause => {
      if (cause instanceof AppServerRpcError) {
        if (/\balready has an active writer\b/i.test(cause.rpc.message)) throw error('SESSION_ACTIVE', '原生会话正在使用');
        // A new thread is loaded but cannot be resumed until its first turn creates a rollout.
        if (createdHere && thread.status?.type === 'idle' && cause.rpc.code === -32600
          && cause.rpc.message === `no rollout found for thread id ${nativeId}`) return { thread };
      }
      throw cause;
    });
    if (resumed?.thread?.id !== nativeId || resumed.thread.cwd !== cwd || (thread.modelProvider && resumed.thread.modelProvider !== thread.modelProvider))
      throw error('ACTIVITY_UNKNOWN', 'Codex 恢复会话结果不一致');
    beforeDispatch?.();
    const result = await this.client.request('turn/start', { threadId: nativeId, input, ...(model ? { model } : {}) });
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
    const question = this.questions.get(requestId);
    if (!question || question.threadId !== nativeId || question.turnId !== turnId || question.request.status !== 'pending'
      || question.questionIds.length !== answers.length || answers.some(answer => !answer.trim()))
      throw error('ACTIVITY_UNKNOWN', '问题已失效或无法确认');
    beforeDispatch?.();
    this.client.respond(question.rpcId, { answers: Object.fromEntries(question.questionIds.map((id, i) => [id, { answers: [answers[i]] }])) });
    question.request = { ...question.request, status: 'answered', answers, answer: answers.join('\n\n'), answeredAt: new Date().toISOString() };
  }
}

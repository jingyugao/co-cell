import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
export class ConnectorCodex {
  private readonly client: CodexAppServerClient;
  private readonly child: ChildProcess;
  private readonly questions = new Map<string, Question>();
  private readonly lockDirectory: string;

  private constructor(client: CodexAppServerClient, child: ChildProcess) {
    this.client = client;
    this.child = child;
    this.lockDirectory = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'thread-writer-locks');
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
    client.on('closed', () => this.questions.clear());
  }

  static async start(command = 'codex') {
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
    let exited = false;
    child.once('error', () => { exited = true; });
    child.once('exit', () => { exited = true; });
    let lastError: unknown;
    try {
      for (let attempt = 0; attempt < 40 && !exited; attempt++) {
        const client = new CodexAppServerClient({ url: `ws://127.0.0.1:${port}`, headers: { Authorization: 'Bearer ' + token }, requestTimeoutMs: 30_000 });
        try {
          await client.connect();
          return new ConnectorCodex(client, child);
        } catch (cause) {
          lastError = cause;
          await client.close().catch(() => {});
          await delay(100);
        }
      }
      throw lastError ?? new Error('Codex App Server 无法启动');
    } catch (cause) { child.kill('SIGTERM'); throw cause; }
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

  private async assertNoWriter(nativeId: string) {
    const dir = await stat(this.lockDirectory).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') return undefined;
      throw error('ACTIVITY_UNKNOWN', '无法读取 Codex 写入锁目录');
    });
    if (!dir) return;
    if (!dir.isDirectory()) throw error('ACTIVITY_UNKNOWN', 'Codex 写入锁目录无效');
    const file = await open(join(this.lockDirectory, nativeId + '.lock'), constants.O_RDONLY | constants.O_NOFOLLOW).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') return undefined;
      throw error('ACTIVITY_UNKNOWN', '无法读取 Codex 写入锁');
    });
    if (!file) return;
    try {
      if (!(await file.stat()).isFile()) throw error('ACTIVITY_UNKNOWN', 'Codex 写入锁无效');
      const result = spawnSync('flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', file.fd], timeout: 5000 });
      if (result.status === 1) throw error('SESSION_ACTIVE', '原生会话正在使用');
      if (result.status !== 0) throw error('ACTIVITY_UNKNOWN', '无法确认 Codex 写入锁');
    } finally { await file.close(); }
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
    if (thread.status?.type === 'active') throw error('SESSION_ACTIVE', '原生会话正在运行');
    if (!['idle', 'notLoaded'].includes(thread.status?.type)) throw error('ACTIVITY_UNKNOWN', '无法确认原生会话状态');
    await this.assertNoWriter(nativeId);
    return { nativeId, title: String(thread.name || thread.preview || 'Codex 对话').slice(0, 100) };
  }

  async create(cwd: string, beforeDispatch?: () => void) {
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
    return { turns: page.data, nextCursor: page.nextCursor ?? null, status: thread.status?.type,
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

  async close() {
    await this.client.close().catch(() => {});
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM');
  }
}

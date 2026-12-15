import { environmentInstructions, workspaceContext } from './workspace-context.js';
import type { CellboxClient } from '../../packages/sandbox/src/providers/cellbox/index.js';
import { ExecTunnels } from './exec-tunnel.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { managedCodexPermissions } from '../../packages/agentcore/src/index.mjs';
import { executionOperation, executionWorkspace, type HostExecutionOperation } from '../../protocol/runtime-connector.js';
import type { UserInputRequest } from '../../protocol/user-input-types.js';
import type { Session } from '../../protocol/types.js';
import { ConnectorExecution, HostOperationError, visibleHostError } from '../../scripts/connector-execution.js';
import { collectNativeUserInputAnswers, nativeQuestionReply, withNativeUserInput, type NativeUserInputAnswers } from '../../util/user-input.js';
import { HttpError } from '../../util/errors.js';
import { ConnectorSessions, stableHostId } from '../host-runtimes/execution.js';
import type { SharedCoordinator, SharedLease } from '../infra/storage/coordination.js';
import type { WebStateStore } from '../infra/storage/web-state.js';
import type { DirectModelProvider } from '../models/direct-provider.js';

export const EXEC_SERVER_PORT = 39001;

export function centralSettings(env: NodeJS.ProcessEnv) {
  const enabled = z.enum(['0', '1']).parse(env.COCELL_CENTRAL_RUNTIME ?? '0') === '1';
  const ids = env.COCELL_CENTRAL_RUNTIME_PROJECT_IDS?.trim();
  const projects = ids ? new Set(ids.split(',').map(id => z.uuid().parse(id.trim()))) : undefined;
  if (!enabled && projects) throw new Error('COCELL_CENTRAL_RUNTIME_PROJECT_IDS requires COCELL_CENTRAL_RUNTIME=1');
  if (!enabled) return;
  const directory = resolve(env.COCELL_CENTRAL_RUNTIME_DIR || '/app/data/central-runtime');
  if (directory === '/app/shared' || directory.startsWith('/app/shared/')) throw new Error('Central Runtime requires private storage');
  const url = new URL(env.CELLBOX_API_URL!);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid Cellbox server address');
  return { directory, cellboxUrl: url.href.replace(/\/+$/, ''), includes: (id: string) => !projects || projects.has(id) };
}

type Instructions = (agentId: string) => Promise<string>;
type CentralOptions = NonNullable<ReturnType<typeof centralSettings>>;
type State = Pick<WebStateStore, 'getProject' | 'saveSession' | 'listProjectSessions'>;
const workspaceKey = (id: string, boxId: string) => createHash('sha256').update(JSON.stringify([id, boxId])).digest('hex');

function validOwner(projectId: string, owner?: string) {
  const prefix = 'project:' + projectId;
  if (!owner || owner === prefix) return true;
  const [scope, id, kind, key, step, ...extra] = owner.split(':');
  return scope === 'project' && id === projectId && (kind === 'restore' || kind === 'oss-restore')
    && z.uuid().safeParse(key).success && step === 'restore' && !extra.length;
}

// The backend already owns project authorization and sandbox lifecycle. It never
// accepts a workspace, endpoint, credential or Box selector from an API caller.
export class CentralRuntime extends ConnectorSessions {
  static async start(options: CentralOptions, coordinator: SharedCoordinator, state: State, provider: DirectModelProvider, instructions: Instructions, files: CellboxClient) {
    const lease = await coordinator.tryAcquire('cocell-central-runtime');
    if (!lease) throw new Error('Another Central Runtime is already running');
    try {
      await mkdir(options.directory, { recursive: true, mode: 0o700 });
      const executor = await ConnectorExecution.create(options.directory, { cellboxUrl: options.cellboxUrl, projects: {} }, true);
      if (!executor.engines.includes('codex') || !executor.engines.includes('claude-code'))
        throw new Error('Central Runtime requires Codex, Claude Code and Claude ACP');
      const credentials = await mkdtemp(join(tmpdir(), 'cocell-central-'));
      const tunnels = await ExecTunnels.listen(options.cellboxUrl, EXEC_SERVER_PORT, process.env.CELLBOX_CLIENT_ID);
      const runtime = new CentralRuntime(options.includes, state, provider, lease, executor, credentials, instructions, tunnels, files);
      lease.signal.addEventListener('abort', () => { void runtime.close(); }, { once: true });
      lease.assertHeld();
      return runtime;
    } catch (error) { await lease.release(); throw error; }
  }

  private constructor(readonly includes: (id: string) => boolean, private state: State, private provider: DirectModelProvider,
    private lease: SharedLease, private executor: ConnectorExecution, private credentials: string, private instructions: Instructions, private tunnels: ExecTunnels, private files: CellboxClient) { super(); }

  codexModels() {
    this.lease.assertHeld();
    return this.executor.codexModels();
  }

  protected async bind(session: Session, nativeId: string) {
    // In particular, Claude's native ID may only become available in the first snapshot.
    await this.state.saveSession({ ...session, threadId: nativeId }, session, true);
  }

  override async history(session: Session, cursor?: string, limit?: number, signal?: AbortSignal) {
    const page = await super.history(session, cursor, limit, signal);
    if (!session.projectId || !page.nativeId || session.agentKind === 'claude-code') return page;
    // turn/steer can acknowledge an answer long before Codex materializes the user message.
    // Native replies take precedence. Probe only unresolved async cards on this page.
    if (!page.turns.some(turn => turn.userInputRequests?.length)) return page;
    const answers: NativeUserInputAnswers = new Map();
    const pending = new Map<string, UserInputRequest>();
    collectNativeUserInputAnswers(page.turns, answers);
    for (const [index, turn] of page.turns.entries()) {
      if (!turn.userInputRequests?.length) continue;
      const resolved = withNativeUserInput(turn, answers);
      page.turns[index] = resolved;
      for (const request of resolved.userInputRequests ?? []) {
        if (request.status === 'pending' && !request.id.startsWith('request_user_input:')
            && turn.items.some(item => item.id === request.id && item.type === 'agent_message' && item.delivery === 'async'))
          pending.set(stableHostId(session.id, turn.id, request.id), request);
      }
    }
    if (pending.size) {
      const accepted = await this.executor.acceptedAnswerIds(session.projectId, session.id, pending.keys(), signal);
      for (const id of accepted) {
        const request = pending.get(id)!;
        request.status = 'queued';
        request.deliveryStatus = 'accepted';
      }
    }
    return page;
  }

  // Async cards are durable agent messages, unlike socket-bound requestUserInput callbacks.
  // Only explicit answers walk backwards, collecting accepted replies before looking up the source.
  private async questionReply(session: Session, op: Extract<HostExecutionOperation, { action: 'answer' }>, signal: AbortSignal) {
    const answers: NativeUserInputAnswers = new Map();
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (session.threadId) {
      signal.throwIfAborted();
      const page = await super.history(session, cursor, 20, signal);
      collectNativeUserInputAnswers(page.turns, answers);
      const source = page.turns.find(turn => turn.id === op.turnId);
      if (source) {
        const item = source.items.find(item => item.id === op.inputId);
        if (item?.type !== 'agent_message' || item.delivery !== 'async' || !item.questions?.length) break;
        const request = withNativeUserInput(source, answers).userInputRequests?.find(value => value.id === op.inputId);
        if (!request) break;
        if (request.status !== 'pending') throw new HostOperationError(409, 'QUESTION_ANSWERED', '问题已经回答，请刷新会话');
        if (op.answers.length !== item.questions.length || op.answers.some(answer => !answer.trim()))
          throw new HostOperationError(400, 'INVALID_ANSWER', '请回答所有问题');
        return nativeQuestionReply({ id: item.id, questions: item.questions }, op.answers);
      }
      if (!page.nextCursor) break;
      if (seen.has(page.nextCursor)) throw new HostOperationError(502, 'INVALID_HISTORY', 'Codex 返回重复的历史游标');
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new HostOperationError(409, 'QUESTION_EXPIRED', '问题已失效或不属于此任务，请刷新会话');
  }

  protected async request(session: Session, operation: HostExecutionOperation, signal?: AbortSignal) {
    this.lease.assertHeld();
    const id = session.projectId;
    const project = id && this.includes(id) ? await this.state.getProject(id) : undefined;
    if (!project || project.id !== id || project.removedAt || project.workspaceId || project.executionMode !== 'sandbox'
        || session.settings.executionMode !== 'sandbox' || !project.sandbox || project.sandbox.creation
        || !validOwner(project.id, project.sandbox.ownerKey))
      throw new HttpError(409, '项目尚未绑定可用的 Sandbox');
    const { id: boxId } = project.sandbox;
    if (!/^[a-z0-9][-a-z0-9]{0,54}$/.test(boxId)) throw new HttpError(409, '项目 Sandbox 标识无效');
    const cwd = project.workingDirectory;
    const workspaceId = workspaceKey(project.id, boxId);
    if (!await this.executor.hasTarget(project.id, workspaceId, session.id)) {
      if (session.threadId) throw new HttpError(409, '此会话不属于当前集中运行环境，请新建会话');
      if (operation.action === 'history') return { nativeId: null, turns: [], nextCursor: null };
      if (operation.action !== 'submit') throw new HttpError(409, '会话尚未提交任务');
    }
    const workspace = executionWorkspace.parse({ projectId: id, workspaceId, path: cwd });
    const op = executionOperation.parse(operation);
    const deadline = AbortSignal.any([this.lease.signal, AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
    // Validate inside the existing answer receipt so an accepted retry never starts a second turn.
    const questionReply = op.action === 'answer' && op.agentKind === 'codex' && !op.inputId.startsWith('request_user_input:')
      ? () => this.questionReply(session, op, deadline) : undefined;
    const submitsInput = op.action === 'submit' || Boolean(questionReply);
    const profile = submitsInput || op.action === 'answer' && op.agentKind === 'claude-code'
      ? await this.instructions(project.agentProfileId ?? 'default') : undefined;
    const instructions = profile && profile + '\n\n' + environmentInstructions(cwd);
    const context = submitsInput
      ? await workspaceContext(this.files, boxId, cwd, owner => validOwner(project.id, owner), deadline)
        .catch(error => {
          deadline.throwIfAborted();
          if (error instanceof HttpError) throw error;
          throw new HttpError(503, '远程项目规则读取失败，请检查 Sandbox 状态');
        }) : undefined;
    let provider;
    if (submitsInput && op.agentKind === 'codex') {
      provider = await this.provider.channelOptions(session, boxId, async (name, value) => {
        const path = join(this.credentials, name);
        await writeFile(path, value, { mode: 0o600, flag: 'wx' }).catch(error => {
          // DirectModelProvider derives the name from the entire channel, including the key.
          if (error.code !== 'EEXIST') throw error;
        });
        return path;
      });
      if (!provider.modelProvider || !provider.model) throw new HttpError(409, '请先为项目选择 Codex 模型渠道');
      const { permissionMode, modelReasoningEffort, collaborationMode, fastMode } = session.settings;
      provider = { ...provider, developerInstructions: instructions, workspaceContext: context, ...managedCodexPermissions(permissionMode), modelReasoningEffort, collaborationMode, fastMode };
    }
    const transport = submitsInput && op.agentKind === 'codex' ? this.tunnels.enter(project.id, boxId) : undefined;
    try {
      return await this.executor.execute(workspace, op, deadline, {
        codexTransport: transport?.url, box: { boxId, cwd, execServerPort: EXEC_SERVER_PORT }, nativeId: session.threadId,
        questionReply, instructions, profileInstructions: profile, workspaceContext: context, provider, claudeEffort: session.settings.claudeEffort,
      });
    } catch (error) {
      deadline.throwIfAborted();
      const visible = visibleHostError(error);
      throw new HttpError(visible.status, visible.message);
    } finally { transport?.leave(); }
  }

  async busy(projectId: string, boxId: string, unload = false) {
    this.lease.assertHeld();
    const workspace = workspaceKey(projectId, boxId);
    const idle: string[] = [];
    const signal = AbortSignal.timeout(10_000);
    for (const session of await this.state.listProjectSessions(projectId)) {
      if (!await this.executor.hasTarget(projectId, workspace, session.id)) continue;
      const page = await super.history(session, undefined, 1, signal);
      if (page.status === 'active' || page.turns.some(turn => turn.status === 'running')) return true;
      if (session.agentKind !== 'claude-code' && page.nativeId && page.status === 'idle') idle.push(page.nativeId);
    }
    // A loaded 0.177.3 thread retains the old executor even after environment/add.
    // Drop its subscription before revoking the stream so resume rebinds it.
    if (unload) await this.executor.unloadCodex(idle);
    return false;
  }

  fence(boxId: string) {
    return this.tunnels.fence(boxId, projectId => this.busy(projectId, boxId, true));
  }

  private closing?: Promise<void>;
  close() {
    this.tunnels.close();
    return this.closing ??= this.executor.close().finally(async () => {
      try { await rm(this.credentials, { force: true, recursive: true }); }
      finally { await this.lease.release(); }
    });
  }
}

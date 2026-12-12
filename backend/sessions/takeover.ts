import { createHash, randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { AppServerRpcError, managedCodexPermissions, nativeTurnOptions } from '../../packages/agentcore/src/index.mjs';
import { takeoverAction, takeoverPath, type TakeoverRequest, type TakeoverResult, type WriterState } from '../../protocol/takeover.js';
import type { SandboxState } from '../../protocol/sandbox-types.js';
import type { Project, Session } from '../../protocol/types.js';
import { abortable } from '../../util/abortable.js';
import { HttpError } from '../../util/errors.js';
import { isAuthenticatedOperatorRequest } from '../access/operator.js';
import type { AppServerReader } from '../execution/app-server-reader.js';
import type { ClaudeBoxClient } from '../execution/claude-box.js';
import type { RuntimeLog } from '../infra/diagnostics/runtime-log.js';
import type { ModelSelection } from '../models/service.js';

type Execute = (projectId: string, sessionId: string, request: TakeoverRequest, signal: AbortSignal) => Promise<TakeoverResult>;

export function installTakeover(app: Hono, token: string, execute: Execute) {
  app.on(['GET', 'POST'], takeoverPath(':projectId', ':sessionId'), async c => {
    if (!c.req.header('authorization') || !isAuthenticatedOperatorRequest(c.req.raw.headers, token))
      throw new HttpError(403, '需要 operator Bearer 凭据');
    const { projectId, sessionId } = z.object({ projectId: z.guid(), sessionId: z.guid() }).parse(c.req.param());
    const request = c.req.method === 'GET' ? { action: 'status' as const } : takeoverAction.parse(await c.req.json());
    c.header('Cache-Control', 'no-store');
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(request.action === 'status' ? 5000 : 25000)]);
    return c.json(await execute(projectId, sessionId, request, signal));
  });
}

interface Dependencies {
  lookup(): Promise<{ session?: Session; project?: Project }>;
  observe(box: SandboxState): Promise<SandboxState>;
  reader?: AppServerReader;
  claude?: ClaudeBoxClient;
  model?(session: Session): Promise<ModelSelection>;
  logger?: RuntimeLog;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = (message: string) => new HttpError(409, message);
function requireIdle(state: WriterState) {
  if (state.occupancy !== 'idle') throw conflict(`会话占用或状态未知，Turn ${state.lastTurn?.id ?? 'unknown'}，请由原写者收尾`);
}

const codexThread = z.object({
  id: z.string(), status: z.object({ type: z.string() }), cwd: z.string().optional(), modelProvider: z.string().optional(),
  turns: z.array(z.object({ id: z.string().min(1), status: z.string(), items: z.array(z.unknown()) })),
});

function inspectThread(value: unknown, threadId: string) {
  const parsed = codexThread.safeParse(value);
  if (!parsed.success || parsed.data.id !== threadId) throw conflict('原生线程绑定或历史不匹配');
  const { turns, status, modelProvider } = parsed.data;
  const running = turns.find(turn => turn.status === 'inProgress');
  const last = running ?? turns.at(-1);
  const idle = ['idle', 'notLoaded'].includes(status.type) &&
    turns.every(turn => ['completed', 'interrupted', 'failed'].includes(turn.status));
  const state: WriterState = { threadId, killable: false, lastTurn: last ? { id: last.id, status: last.status } : null,
    occupancy: running || status.type === 'active' ? 'busy' : idle ? 'idle' : 'unknown' };
  return { state, history: turns.some(t => t.items.length) ? digest(turns) : undefined, modelProvider, cwd: parsed.data.cwd };
}

async function codex(reader: AppServerReader, boxId: string, session: Session, request: TakeoverRequest,
  check: (state: WriterState) => void, signal: AbortSignal): Promise<WriterState> {
  const threadId = session.threadId!;
  return reader.read(boxId, async client => {
    const read = async () => inspectThread((await client.request('thread/read', { threadId, includeTurns: true })).thread, threadId);
    let before: ReturnType<typeof inspectThread> | undefined;
    try {
      before = await read();
      check(before.state);
      if (request.action !== 'takeover') return before.state;
      if (before.cwd && before.cwd !== session.settings.workingDirectory) throw conflict('Codex 工作目录不匹配');
      if (!before.history) throw conflict('原生历史为空，无法接管');
      // Both CLI targets claim the existing Box thread. Neither imports it into a Host workspace.
      signal.throwIfAborted();
      const result = await client.threadResume({ threadId, ...(before.modelProvider && { modelProvider: before.modelProvider }) });
      const resumed = inspectThread(result.thread, threadId);
      const after = await read();
      for (const current of [resumed, after]) {
        requireIdle(current.state);
        if (current.history !== before.history || current.cwd !== before.cwd || current.modelProvider !== before.modelProvider)
          throw conflict('接管期间原生历史或 provider 发生变化');
      }
      if (before.modelProvider && result.modelProvider && result.modelProvider !== before.modelProvider)
        throw conflict('恢复的 provider 不匹配');
      if (!request.prompt) return after.state;
      signal.throwIfAborted();
      const options = nativeTurnOptions({ ...session.settings, ...managedCodexPermissions(session.settings.permissionMode) });
      const reply = await client.request('turn/start', { threadId, ...options, input: [{ type: 'text', text: request.prompt, text_elements: [] }] });
      if (!reply.turn?.id) throw new HttpError(502, '提交结果未知，请查原线程，勿自动重试');
      const { id, status } = reply.turn;
      return { ...after.state, submittedTurnId: id, lastTurn: { id, status: status ?? 'unknown' },
        occupancy: status === 'inProgress' ? 'busy' : 'unknown' };
    } catch (error) {
      if (error instanceof AppServerRpcError && error.rpc.code === -32600 && /active writer/i.test(error.rpc.message)) {
        const latest = before && await read().catch(() => before);
        throw conflict(`Codex -32600 active writer，Turn ${latest?.state.lastTurn?.id ?? 'unknown'}`);
      }
      throw error;
    }
  }, signal);
}

export async function runTakeover(projectId: string, sessionId: string, request: TakeoverRequest, signal: AbortSignal,
  deps: Dependencies): Promise<TakeoverResult> {
  if (request.action === 'kill' && (!request.force || !request.reason.trim() || !request.expected)) throw conflict('强杀需确认快照、原因和 --force');
  const { session, project } = await abortable(deps.lookup(), signal);
  if (!session || session.id !== sessionId || session.projectId !== projectId || project?.id !== projectId || project.removedAt)
    throw new HttpError(404, '项目会话不存在');
  const stored = project.sandbox;
  if (!stored || project.workspaceId || session.settings.executionMode !== 'sandbox' || !session.threadId ||
    (session.sandbox && session.sandbox.id !== stored.id)) throw conflict('需要已绑定原生会话的 Cellbox 项目');
  const engine = session.agentKind ?? 'codex';
  const box = await abortable(deps.observe(stored), signal).catch(() => ({ ...stored, status: 'unknown' as const }));
  const binding = { projectId, sessionId, engine, boxId: stored.id, generation: box.generation, boxStatus: box.status };
  const generationKnown = Number.isSafeInteger(box.generation) && (box.generation ?? 0) > 0;
  const result = (state: WriterState): TakeoverResult => ({ ...binding, ...state,
    killable: state.killable && generationKnown, observedAt: new Date().toISOString(),
    snapshot: state.occupancy === 'unknown' ? undefined : digest([binding, state.threadId, state.writer, state.lastTurn, state.occupancy, state.killable]) });
  const unknown = (): TakeoverResult => ({ ...binding, observedAt: new Date().toISOString(),
    threadId: engine === 'codex' ? session.threadId! : null, occupancy: 'unknown', lastTurn: null, killable: false });
  const owner = stored.ownerKey ?? project.sandboxOwnerKey;
  if (box.id !== stored.id || box.status !== 'ready' || (owner && owner !== box.ownerKey) ||
    session.archivedAt || project.sandboxOperation?.status === 'running' ||
    (project.status ?? 'active') !== 'active') {
    if (request.action === 'status') return unknown();
    throw conflict('项目或 Box 未就绪，请先显式恢复');
  }
  const check = (state: WriterState) => {
    if (request.action === 'status') return;
    if (request.action === 'takeover') requireIdle(state);
    if (request.expected && request.expected !== result(state).snapshot) throw conflict('快照已变化，请重新查看 takeover-status');
    if (request.action === 'kill' && (!state.killable || !state.writer || !state.lastTurn || !generationKnown))
      throw conflict('无法定位专属 writer，禁止终止共享 daemon 或外部进程');
  };
  const audit = request.action === 'kill' ? { event: 'takeover.kill', operator: 'operator-bearer', operationId: randomUUID(),
    ...binding, expected: request.expected, reasonHash: digest(request.reason) } : undefined;
  let exited = false;
  try {
    if (engine === 'codex') {
      if (!deps.reader) throw conflict('Codex 不可用');
      const state = await codex(deps.reader, box.id, session, request, check, signal);
      return { ...result(state), ...(request.action === 'takeover' && { to: request.to }) };
    }
    const client = deps.claude;
    if (!client || session.threadId !== session.id) throw conflict('Claude 会话绑定不可用');
    const read = () => client.writerState(box.id, sessionId, signal);
    const before = await read();
    check(before);
    if (request.action === 'status') return result(before);
    if (request.action === 'kill') {
      if (!deps.logger) throw conflict('无法记录终止意图');
      await deps.logger.writeRequired({ ...audit, outcome: 'intent', threadId: before.threadId, writer: before.writer,
        turnId: before.lastTurn?.id }).catch(() => { throw new HttpError(503, '无法记录终止意图，未执行强杀'); });
      const latest = await abortable(deps.observe(stored), signal);
      if (latest.id !== box.id || latest.generation !== box.generation || latest.ownerKey !== box.ownerKey || latest.status !== 'ready')
        throw conflict('Box 快照已变化，未执行强杀');
      signal.throwIfAborted();
      await client.killWriter(box.id, sessionId, before, signal);
      exited = true;
      const after = await read().catch(() => { throw new HttpError(502, 'writer 已退出，复查失败，未接管'); });
      await deps.logger.writeRequired({ ...audit, outcome: 'exited', occupancy: after.occupancy, turnId: after.lastTurn?.id,
        turnStatus: after.lastTurn?.status }).catch(() => { throw new HttpError(503, 'writer 已退出，结果日志写入失败，请复查'); });
      if (after.threadId !== before.threadId || after.writer || after.lastTurn?.id !== before.lastTurn?.id || after.occupancy !== 'idle')
        throw conflict(`writer 已退出，复查仍忙或绑定变化，未接管，Turn ${after.lastTurn?.id ?? 'unknown'}`);
      return { ...result(after), writerExited: true };
    }
    if (!deps.model) throw conflict('Claude 模型不可用');
    const selected = await abortable(deps.model({ ...session, sandbox: box }), signal);
    signal.throwIfAborted();
    const state = await client.takeover(box.id, session, selected, before, request.prompt, signal);
    if (state.threadId !== before.threadId) throw conflict('Claude 原生绑定发生变化');
    if (!request.prompt) requireIdle(state);
    return { ...result(state), to: request.to };
  } catch (error) {
    if (request.action === 'status') return unknown();
    if (audit) {
      const refused = error instanceof HttpError && error.status === 409;
      await deps.logger?.write({ ...audit, outcome: exited ? 'recheck_failed' : refused ? 'refused' : 'unknown' });
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, '原生操作结果未知，请检查 takeover-status 和原会话，勿自动重试');
  }
}

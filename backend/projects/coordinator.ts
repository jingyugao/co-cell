import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Project } from '../../protocol/types.js';
import type { CoordinatorActor, CoordinatorProgress, ProjectCoordinatorState, ProjectMessage, ProjectRequestResult } from '../../protocol/project-coordinator.js';
import { HttpError } from '../../util/errors.js';
import type { WebStateStore } from '../infra/storage/web-state.js';

interface CoordinatorExecution {
  assertWritable?: (project: Project) => void;
  prepare?: (projectId: string) => Promise<void>;
  createSession?: (projectId: string) => Promise<string>;
  serializeInitialization?: (projectId: string, initialize: () => Promise<void>) => Promise<void>;
  waitForTurn?: (sessionId: string, turnId: string, allowFailed: boolean) => Promise<boolean>;
}

function requireActive(project: Project) {
  if (project.removedAt || (project.status ?? (project.archivedAt ? 'archived' : project.completedAt ? 'completed' : 'active')) !== 'active')
    throw new HttpError(409, '项目未处于活动状态');
}

function coordinatorPrompt(project: Project, sessionId: string, generation: number, handoff?: { documentRef: string; handoffId: string }) {
  const cli = project.executionMode === 'sandbox' ? 'co-cell' : 'cocell';
  const projectCommand = `${cli} project`;
  const scope = `${project.id} --session ${sessionId}`;
  const report = `${projectCommand} report ${scope} --generation ${generation}`;
  const claudeHistory = project.executionMode === 'sandbox'
    ? 'Claude 的 /projects 在 $CLAUDE_CONFIG_DIR 下；如需映射，从工作区 .cocell/claude-acp/<CoCell Session ID>.json 只读取原生 threadId。'
    : 'Claude 的 /projects 在 $CLAUDE_CONFIG_DIR 下（默认 ~/.claude/projects）。';
  return [
    `你是 CoCell 项目「${project.name}」(${project.id}) 的协调者，你自己的 CoCell Session ID 是 ${sessionId}，代际 ${generation}。`,
    '负责拆解任务、跟踪在途工作并汇报。具体工作交给 Codex 或 Claude worker，你不亲自执行。沿用原 worker，避免重复启动。',
    ...(handoff ? [`先读取 ${handoff.documentRef}，核对待办。用项目状态中的 workers 和 pendingRequests 定位在途 worker 和待回复 requestId。`] : []),
    `运行 ${projectCommand} status ${scope} --include-sessions --json，核对项目和会话状态及在途任务。`,
    `如需补充上下文，在同一执行环境按项目工作目录和会话标识直接只读原生历史。 ${claudeHistory} Codex 的 /sessions 在 $CODEX_HOME 下（默认 ~/.codex/sessions），按 threadId 定位。仅查看归属明确的项目会话，不 fork、不写 transcript。`,
    handoff
      ? `核对后用 ${report} --summary '接管进展及阻塞' --activity milestone --request-id ${handoff.handoffId} 汇报接管情况。`
      : `核对后用 ${report} --summary '当前进展、在途任务和下一步' --activity milestone 生成首次简洁汇报。根据实际观察填写摘要，提交后结束本轮，等待后续项目消息。`,
    '按 CoCell Skill 在完成、阻塞、等待用户决策和关键里程碑时汇报。用 completed、blocked、waiting_user 或 milestone 表示当前状态，有阻塞时添加 --blocker，处理待回复请求时添加对应 --request-id。状态和内容无变化时沿用上次汇报。',
  ].join('\n');
}

/** All claims and state transitions use the project row lock. Remote turns run outside it. */
export class ProjectCoordinator {
  constructor(private state: WebStateStore, private startTurn: (id: string, prompt: string, images: string[], requestId: string) => Promise<string>,
    private execution: CoordinatorExecution = {}) {}
  private empty(): ProjectCoordinatorState { return { generation: 0, reports: [], messages: [], participants: [] }; }
  private async mutate(id: string, fn: (state: ProjectCoordinatorState, project: Project) => void) {
    return this.state.mutateProject(id, project => {
      this.execution.assertWritable?.(project);
      requireActive(project);
      project.coordinator ??= this.empty();
      fn(project.coordinator, project);
    });
  }
  private async session(projectId: string, sessionId: string, coordinator = false) {
    const session = await this.state.getSession(sessionId);
    if (!session || session.projectId !== projectId || session.archivedAt) throw new HttpError(400, '目标必须是同项目已有的活动 Session');
    const project = await this.state.getProject(projectId);
    if (!project || (session.settings.executionMode !== 'sandbox' && !project.workspaceId)) throw new HttpError(400, '目标 Session 不可执行');
    if (coordinator && session.agentKind !== 'claude-code') throw new HttpError(400, '一期协调者必须是 Claude Session');
    return { session, project };
  }
  async current(id: string) {
    const project = await this.state.getProject(id);
    if (!project || project.removedAt) throw new HttpError(404, '项目不存在');
    return project.coordinator ?? this.empty();
  }
  async requireSandboxSession(id: string, sessionId: string) {
    const { session, project } = await this.session(id, sessionId);
    if (session.settings.executionMode !== 'sandbox') throw new HttpError(400, '调用 Session 必须在项目 Sandbox 中执行');
    if (project.removedAt) throw new HttpError(404, '项目不存在');
    return project;
  }
  async ensure(id: string, requestedSessionId?: string) {
    let result!: ProjectCoordinatorState;
    const initialize = async () => {
      const current = await this.state.getProject(id);
      if (!current || current.removedAt) throw new HttpError(404, '项目不存在');
      requireActive(current);
      if (current.coordinator?.coordinatorSessionId) {
        if (requestedSessionId && current.coordinator.coordinatorSessionId !== requestedSessionId)
          throw new HttpError(409, '已有协调者，请使用交接');
        result = current.coordinator;
        return;
      }
      const chosen = requestedSessionId ?? await this.execution.createSession?.(id);
      if (!chosen) throw new HttpError(409, '项目尚未指定协调者，请先指定同项目的 Claude Session');
      await this.session(id, chosen, true);
      const project = await this.mutate(id, (state, project) => {
        if (state.coordinatorSessionId) {
          if (requestedSessionId && state.coordinatorSessionId !== requestedSessionId) throw new HttpError(409, '已有协调者，请使用交接');
          return;
        }
        state.coordinatorSessionId = chosen;
        state.generation = 1;
        const messageId = randomUUID();
        state.messages.unshift({ messageId, requestId: messageId, kind: 'initialize', status: 'queued', createdAt: new Date().toISOString(),
          message: coordinatorPrompt(project, chosen, 1) });
      });
      result = project.coordinator!;
    };
    if (this.execution.serializeInitialization) await this.execution.serializeInitialization(id, initialize);
    else await initialize();
    if (result.messages.some(item => item.kind === 'initialize' && item.status === 'queued')) this.schedule(id);
    return result;
  }
  async join(id: string, sessionId: string) {
    await this.session(id, sessionId);
    const now = new Date().toISOString();
    const project = await this.mutate(id, state => {
      if (!state.participants.some(item => item.sessionId === sessionId)) state.participants.push({ sessionId, joinedAt: now, inboxStart: now });
    });
    return project.coordinator!.participants.find(item => item.sessionId === sessionId)!;
  }
  async send(id: string, message: string, requestId: string, messageId: string, sourceSessionId?: string) {
    if (!(await this.current(id)).coordinatorSessionId) await this.ensure(id);
    const project = await this.mutate(id, state => {
      const prior = state.messages.find(item => item.messageId === messageId || item.kind === 'message' && item.requestId === requestId);
      if (prior) {
        if (prior.messageId !== messageId || prior.requestId !== requestId || prior.message !== message || prior.sourceSessionId !== sourceSessionId)
          throw new HttpError(409, '消息去重标识已用于其他内容');
        return;
      }
      state.messages.push({ messageId, requestId, message, kind: 'message', status: 'queued', createdAt: new Date().toISOString(),
        ...(sourceSessionId ? { sourceSessionId } : {}) });
    });
    this.schedule(id);
    return project.coordinator!.messages.find(item => item.messageId === messageId)!;
  }
  async report(id: string, sessionId: string, generation: number, input: Pick<CoordinatorProgress, 'summary' | 'activity' | 'blockers' | 'requestId'>) {
    await this.session(id, sessionId, true);
    const project = await this.mutate(id, state => {
      this.requireCurrentCoordinator(state, { sessionId, generation });
      const latest = state.latestProgress;
      if (latest?.sessionId === sessionId && latest.generation === generation && latest.requestId === input.requestId
        && latest.summary === input.summary && latest.activity === input.activity && isDeepStrictEqual(latest.blockers, input.blockers)) return;
      const progress: CoordinatorProgress = { ...input, sessionId, generation, reportedAt: new Date().toISOString() };
      state.latestProgress = progress;
      state.reports.push(progress);
    });
    return project.coordinator!.latestProgress!;
  }
  private requireCurrentCoordinator(state: ProjectCoordinatorState, { sessionId, generation }: CoordinatorActor) {
    if (state.coordinatorSessionId !== sessionId || state.generation !== generation) throw new HttpError(403, 'Session 不是当前代协调者');
  }
  async handoff(id: string, targetSessionId: string, documentRef: string, actor?: CoordinatorActor) {
    await this.session(id, targetSessionId, true);
    const project = await this.mutate(id, (state, project) => {
      if (actor) this.requireCurrentCoordinator(state, actor);
      if (!state.coordinatorSessionId || state.handoff || state.coordinatorSessionId === targetSessionId) throw new HttpError(409, '项目不能开始此交接');
      const handoffId = randomUUID();
      state.handoff = { handoffId, targetSessionId, documentRef, generation: state.generation };
      const cli = project.executionMode === 'sandbox' ? 'co-cell' : 'cocell';
      state.messages.push({ messageId: randomUUID(), requestId: handoffId, kind: 'handoff', status: 'queued', createdAt: new Date().toISOString(),
        message: `交接项目 ${id} 的协调职责。停止新派单和启动 worker，保持已有 worker 运行。运行 ${cli} project status ${id} --session ${state.coordinatorSessionId} --json，从 workers 和 pendingRequests 读取在途 worker 与待回复 requestId。请在 ${documentRef} 记录目标、进度、阻塞、待回复 requestId 和每个在途 worker 的 Session ID。完成后运行 ${cli} project complete ${id} --session ${state.coordinatorSessionId} --generation ${state.generation} --handoff-id ${handoffId}。` });
    });
    this.schedule(id);
    return project.coordinator!.handoff!;
  }
  async complete(id: string, sessionId: string, generation: number, handoffId: string) {
    const pending = (await this.current(id)).handoff;
    if (pending?.handoffId === handoffId) await this.session(id, pending.targetSessionId, true);
    const project = await this.mutate(id, (state, project) => {
      this.requireCurrentCoordinator(state, { sessionId, generation });
      const handoff = state.handoff;
      if (!handoff || handoff.handoffId !== handoffId || handoff.generation !== generation) throw new HttpError(409, '交接标识或代际不匹配');
      if (state.messages.some(item => item.kind === 'handoff' && item.requestId === handoffId && item.status !== 'accepted')) throw new HttpError(409, '交接提示尚未确认投递');
      state.coordinatorSessionId = handoff.targetSessionId;
      state.generation++;
      delete state.handoff;
      state.messages.unshift({ messageId: randomUUID(), requestId: handoffId, kind: 'takeover', status: 'queued', createdAt: new Date().toISOString(),
        message: coordinatorPrompt(project, handoff.targetSessionId, state.generation, handoff) });
    });
    this.schedule(id);
    return project.coordinator!;
  }
  async result(id: string, requestId: string): Promise<ProjectRequestResult> {
    const state = await this.current(id);
    const messages = state.messages.filter(item => item.requestId === requestId)
      .map(item => item.status === 'submitting' ? { ...item, status: 'unknown' as const } : item);
    const reports = state.reports.filter(item => item.requestId === requestId);
    return { requestId, found: Boolean(messages.length || reports.length), messages, reports };
  }
  private schedule(id: string) { setImmediate(() => { void this.deliver(id, undefined, true).catch(() => {}); }); }
  async resume(id: string, actor?: CoordinatorActor) { return this.deliver(id, actor, false); }
  private async deliver(id: string, actor: CoordinatorActor | undefined, background: boolean) {
    while (true) {
      const delivery: { claim?: ProjectMessage; prerequisite?: ProjectMessage } = {};
      const project = await this.mutate(id, state => {
        if (actor) this.requireCurrentCoordinator(state, actor);
        if (!state.coordinatorSessionId || state.messages.some(item => item.status === 'submitting')) return;
        // A takeover of unknown outcome cannot be bypassed by later resumes.
        if (state.messages.some(item => item.kind === 'takeover' && item.status === 'unknown')) return;
        const item = state.messages.find(candidate => candidate.status === 'queued'
          && (!state.handoff || candidate.kind === 'handoff' || candidate.kind === 'initialize'));
        if (!item) return;
        // ACP accepts a new turn before its worker can handle any further input.
        if (this.execution.waitForTurn) {
          delivery.prerequisite = state.messages.find(candidate => candidate.generation === state.generation
            && candidate.status === 'accepted' && !candidate.turnReady && !candidate.takeoverReady
            && (candidate.kind === 'initialize' || candidate.kind === 'takeover' && item.kind === 'message'));
          if (delivery.prerequisite) return;
        }
        item.status = 'submitting'; item.sessionId = state.coordinatorSessionId; item.generation = state.generation;
        delivery.claim = structuredClone(item);
      });
      const { prerequisite, claim } = delivery;
      if (prerequisite) {
        if (!background) {
          this.schedule(id);
          return this.current(id);
        }
        if (!prerequisite.sessionId || !prerequisite.turnId
          || !await this.execution.waitForTurn?.(prerequisite.sessionId, prerequisite.turnId, prerequisite.kind === 'initialize')) return this.current(id);
        await this.mutate(id, state => {
          const item = state.messages.find(value => value.messageId === prerequisite.messageId);
          if (item?.status === 'accepted') item.turnReady = true;
        });
        continue;
      }
      if (!claim) return this.current(id);
      const selected = claim;
      try { await this.execution.prepare?.(id); }
      catch {
        await this.mutate(id, state => { const item = state.messages.find(value => value.messageId === selected.messageId); if (item?.status === 'submitting') { item.status = 'queued'; item.error = '环境尚未就绪；未提交消息，可稍后调用 resume'; delete item.sessionId; delete item.generation; } });
        return this.current(id);
      }
      try {
        const context = `CoCell 项目 ${id}，当前协调者 Session ${selected.sessionId}，代际 ${selected.generation}，requestId ${selected.requestId}。在 Sandbox 中用 co-cell project <命令> ${id} --session ${selected.sessionId}，协调操作带 --generation ${selected.generation}。完成、阻塞、等待用户或达成关键里程碑时，用 project report 简短汇报并带上对应的 --request-id，activity 分别填写 completed、blocked、waiting_user 或 milestone。状态和内容无变化时沿用上次汇报。需要已有 worker 加入时，在给它的 Join prompt 中提供它自己的 CoCell Session ID，沿用原会话。\n\n`;
        // Preserve the full original message if adding instructions would exceed the ACP input limit.
        const prompt = selected.kind !== 'initialize' && selected.kind !== 'takeover' && project.executionMode === 'sandbox'
          && context.length + selected.message.length <= 200_000
          ? context + selected.message : selected.message;
        const turnId = await this.startTurn(selected.sessionId!, prompt, [], selected.messageId);
        await this.mutate(id, state => { const item = state.messages.find(value => value.messageId === selected.messageId); if (item?.status === 'submitting') { item.status = 'accepted'; item.turnId = turnId; } });
      } catch {
        await this.mutate(id, state => { const item = state.messages.find(value => value.messageId === selected.messageId); if (item?.status === 'submitting') { item.status = 'unknown'; item.error = '投递结果未知，不会自动重放；请检查会话'; } });
        return this.current(id);
      }
    }
  }
}

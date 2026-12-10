import { randomUUID } from 'node:crypto';
import type { Project, Session } from '../../protocol/types.js';
import type { CoordinatorActor, CoordinatorProgress, ProjectCoordinatorState, ProjectMessage } from '../../protocol/project-coordinator.js';
import { HttpError } from '../../util/errors.js';
import type { WebStateStore } from '../infra/storage/web-state.js';
import { projectOverview } from './overview.js';

/** All claims and state transitions use the project row lock. Remote turns run outside it. */
export class ProjectCoordinator {
  constructor(private state: WebStateStore, private startTurn: (id: string, prompt: string, images: string[], requestId: string) => Promise<string>,
    private prepare?: (projectId: string) => Promise<void>,
    private waitForTakeover?: (sessionId: string, turnId: string) => Promise<boolean>) {}
  private empty(): ProjectCoordinatorState { return { generation: 0, reports: [], messages: [], participants: [] }; }
  private async mutate(id: string, fn: (state: ProjectCoordinatorState, project: Project) => void) {
    return this.state.mutateProject(id, project => {
      if (project.removedAt || project.status !== 'active' && project.status !== undefined) throw new HttpError(409, '项目未处于活动状态');
      project.coordinator ??= this.empty();
      fn(project.coordinator, project);
    });
  }
  private async session(projectId: string, sessionId: string, coordinator = false): Promise<Session> {
    const session = await this.state.getSession(sessionId);
    if (!session || session.projectId !== projectId || session.archivedAt) throw new HttpError(400, '目标必须是同项目已有的活动 Session');
    const project = await this.state.getProject(projectId);
    if (!project || (session.settings.executionMode !== 'sandbox' && !project.workspaceId)) throw new HttpError(400, '目标 Session 不可执行');
    if (coordinator && session.agentKind !== 'claude-code') throw new HttpError(400, '一期协调者必须是 Claude Session');
    return session;
  }
  async current(id: string) {
    const project = await this.state.getProject(id);
    if (!project || project.removedAt) throw new HttpError(404, '项目不存在');
    return project.coordinator ?? this.empty();
  }
  async overview(id: string) {
    const project = await this.state.getProject(id);
    if (!project || project.removedAt) throw new HttpError(404, '项目不存在');
    return projectOverview(project, await this.state.listProjectSessions(id));
  }
  async requireSandboxSession(id: string, sessionId: string) {
    const session = await this.session(id, sessionId);
    if (session.settings.executionMode !== 'sandbox') throw new HttpError(400, '调用 Session 必须在项目 Sandbox 中执行');
  }
  async assign(id: string, sessionId: string) {
    await this.session(id, sessionId, true);
    const project = await this.mutate(id, state => {
      if (state.coordinatorSessionId && state.coordinatorSessionId !== sessionId) throw new HttpError(409, '已有协调者，请使用交接');
      if (!state.coordinatorSessionId) { state.coordinatorSessionId = sessionId; state.generation = 1; }
    });
    return project.coordinator!;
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
    const project = await this.mutate(id, state => {
      if (!state.coordinatorSessionId) throw new HttpError(409, '项目尚未指定协调者');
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
        message: `交接项目 ${id} 的协调职责。停止新派单和启动 worker，保持已有 worker 运行。请在 ${documentRef} 记录目标、进度、阻塞、待回复 requestId 和每个在途 worker 的 Session ID。完成后运行 ${cli} project complete ${id} --session ${state.coordinatorSessionId} --generation ${state.generation} --handoff-id ${handoffId}。` });
    });
    this.schedule(id);
    return project.coordinator!.handoff!;
  }
  async complete(id: string, sessionId: string, generation: number, handoffId: string) {
    const pending = (await this.current(id)).handoff;
    if (pending?.handoffId === handoffId) await this.session(id, pending.targetSessionId, true);
    const project = await this.mutate(id, state => {
      this.requireCurrentCoordinator(state, { sessionId, generation });
      const handoff = state.handoff;
      if (!handoff || handoff.handoffId !== handoffId || handoff.generation !== generation) throw new HttpError(409, '交接标识或代际不匹配');
      if (state.messages.some(item => item.kind === 'handoff' && item.requestId === handoffId && item.status !== 'accepted')) throw new HttpError(409, '交接提示尚未确认投递');
      state.coordinatorSessionId = handoff.targetSessionId;
      state.generation++;
      delete state.handoff;
      state.messages.unshift({ messageId: randomUUID(), requestId: handoffId, kind: 'takeover', status: 'queued', createdAt: new Date().toISOString(),
        message: `你现在负责项目 ${id}，代际 ${state.generation}。先读取 ${handoff.documentRef}，核对项目会话及已有 worker，沿用原 worker，禁止重复启动。继续处理待办和请求，汇报时带上 requestId。` });
    });
    this.schedule(id);
    return project.coordinator!;
  }
  async result(id: string, requestId: string) {
    const state = await this.current(id);
    return { requestId, messages: state.messages.filter(item => item.requestId === requestId).map(item => item.status === 'submitting' ? { ...item, status: 'unknown' as const } : item),
      reports: state.reports.filter(item => item.requestId === requestId) };
  }
  private schedule(id: string) { setImmediate(() => { void this.deliver(id, undefined, true).catch(() => {}); }); }
  async resume(id: string, actor?: CoordinatorActor) { return this.deliver(id, actor, false); }
  private async deliver(id: string, actor: CoordinatorActor | undefined, background: boolean) {
    while (true) {
      const delivery: { claim?: ProjectMessage; takeover?: ProjectMessage } = {};
      const project = await this.mutate(id, state => {
        if (actor) this.requireCurrentCoordinator(state, actor);
        if (!state.coordinatorSessionId || state.messages.some(item => item.status === 'submitting')) return;
        // A takeover of unknown outcome cannot be bypassed by later resumes.
        if (state.messages.some(item => item.kind === 'takeover' && item.status === 'unknown')) return;
        const item = state.messages.find(candidate => candidate.status === 'queued' && (!state.handoff || candidate.kind === 'handoff'));
        if (!item) return;
        // ACP accepts a new turn before its worker can handle any further input.
        if (item.kind === 'message' && this.waitForTakeover) {
          delivery.takeover = state.messages.find(candidate => candidate.kind === 'takeover' && candidate.generation === state.generation
            && candidate.status === 'accepted' && !candidate.takeoverReady);
          if (delivery.takeover) return;
        }
        item.status = 'submitting'; item.sessionId = state.coordinatorSessionId; item.generation = state.generation;
        delivery.claim = structuredClone(item);
      });
      const { takeover, claim } = delivery;
      if (takeover) {
        if (!background) {
          this.schedule(id);
          return this.current(id);
        }
        if (!takeover.sessionId || !takeover.turnId || !await this.waitForTakeover?.(takeover.sessionId, takeover.turnId)) return this.current(id);
        await this.mutate(id, state => {
          const item = state.messages.find(value => value.messageId === takeover.messageId);
          if (item?.status === 'accepted') item.takeoverReady = true;
        });
        continue;
      }
      if (!claim) return this.current(id);
      const selected = claim;
      try { await this.prepare?.(id); }
      catch {
        await this.mutate(id, state => { const item = state.messages.find(value => value.messageId === selected.messageId); if (item?.status === 'submitting') { item.status = 'queued'; item.error = '环境尚未就绪；未提交消息，可稍后调用 resume'; delete item.sessionId; delete item.generation; } });
        return this.current(id);
      }
      try {
        const context = `CoCell 项目 ${id}，当前协调者 Session ${selected.sessionId}，代际 ${selected.generation}，requestId ${selected.requestId}。在 Sandbox 中用 co-cell project <命令> ${id} --session ${selected.sessionId}，协调操作带 --generation ${selected.generation}，汇报时带上对应的 --request-id。需要已有 worker 加入时，在给它的 Join prompt 中提供它自己的 CoCell Session ID，沿用原会话。\n\n`;
        // Preserve the full original message if adding instructions would exceed the ACP input limit.
        const prompt = project.executionMode === 'sandbox' && context.length + selected.message.length <= 200_000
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

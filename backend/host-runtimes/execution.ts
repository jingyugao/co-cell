import { createHash } from 'node:crypto';
import { constants as bufferConstants } from 'node:buffer';
import { z } from 'zod';
import type { AgentKind, Session, Settings, Turn } from '../../protocol/types.js';
import type { UserInputRequest } from '../../protocol/user-input-types.js';
import { claudeAcpPermissionMode, normalizePermissionMode } from '../../protocol/permission-modes.js';
import { claudeHistoryCursorPrefix, claudeHistoryFragment, claudeTerminalState, type HostExecutionOperation, type NativeConversationPage } from '../../protocol/runtime-connector.js';
import { HttpError } from '../../util/errors.js';
import { mapAppServerTurn } from '../execution/container-runtime.js';
import { claudeModelDefaults, claudeModelRequest } from '../execution/claude-box.js';
import type { ModelSelection } from '../models/service.js';
import { isNativeCodexModel, nativeCodexModels } from '../models/native-codex.js';
import type { HostGateway } from './gateway.js';
import { claudeBackgroundLog, claudeBackgroundTasks, type ClaudeBackgroundLogRequest } from '../../protocol/claude-background-tasks.js';

export const registeredHostModel = { model: 'WSL 默认', modelEntryId: 'host-connector' };

export function registeredHostSettings(settings: Settings, cwd: string, agentKind?: AgentKind): Settings {
  return { ...settings, ...registeredHostModel, executionMode: 'local', workingDirectory: cwd,
    sandboxMode: 'workspace-write', networkAccessEnabled: false,
    permissionMode: agentKind === 'claude-code' ? normalizePermissionMode(settings.permissionMode, agentKind) : undefined };
}

export function stableHostId(...parts: string[]) {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x40;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const history = z.object({ nativeId: z.uuid().nullable(), turns: z.array(z.unknown()), nextCursor: z.string().nullish(), status: z.string().optional(),
  updatedAt: z.string().optional(), historyRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  questions: z.array(z.object({ turnId: z.string(), request: z.custom<UserInputRequest>() })).optional(), claudeTerminal: claudeTerminalState.optional(), title: z.string().max(100).optional() });
const candidatePage = z.object({ conversations: z.array(z.object({ nativeId: z.uuid(), title: z.string(), updatedAt: z.string() })), nextCursor: z.string().nullish() });
const binding = z.object({ updatedAt: z.string().optional(), nativeId: z.uuid(), title: z.string().optional() });
const acceptedTurn = z.object({ nativeId: z.uuid().optional(), turnId: z.string().min(1) });

function verify<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(502, 'Host Connector 返回无效数据，请核对原生状态');
  return result.data;
}

/** The trusted dispatch and binding store differ, the native conversation protocol does not. */
export abstract class ConnectorSessions {
  protected abstract request(session: Session, operation: HostExecutionOperation, signal?: AbortSignal): Promise<unknown>;
  protected abstract bind(session: Session, nativeId: string): Promise<void>;

  async history(session: Session, cursor?: string, limit?: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const kind = session.agentKind ?? 'codex';
    const wireCursor = kind === 'claude-code' ? claudeHistoryCursorPrefix + (cursor ?? '') : cursor;
    let raw = await this.request(session, { action: 'history', sessionId: session.id, agentKind: kind, cursor: wireCursor, limit }, signal);
    if (kind === 'claude-code' && claudeHistoryFragment.safeParse(raw).success) {
      const chunks: Buffer[] = [];
      let total = 0, fragment = verify(claudeHistoryFragment, raw);
      const nativeId = fragment.nativeId;
      const seen = new Set<string>();
      for (;;) {
        signal?.throwIfAborted();
        if (fragment.nativeId !== nativeId || !/^[A-Za-z0-9+/]*={0,2}$/.test(fragment.fragment)) throw new HttpError(502, 'Host 历史分片无效');
        const bytes = Buffer.from(fragment.fragment, 'base64');
        total += bytes.length;
        if (total > bufferConstants.MAX_LENGTH) throw new HttpError(502, 'Host 历史分片过大');
        chunks.push(bytes);
        if (!fragment.nextFragment) break;
        if (seen.has(fragment.nextFragment)) throw new HttpError(502, 'Host 历史分片循环');
        seen.add(fragment.nextFragment);
        fragment = verify(claudeHistoryFragment, await this.request(session, { action: 'history', sessionId: session.id, agentKind: kind,
          cursor: claudeHistoryCursorPrefix + fragment.nextFragment, limit }, signal));
      }
      let snapshot: any;
      try { snapshot = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(502, 'Host 历史分片无效'); }
      if (snapshot.threadId !== nativeId) throw new HttpError(502, 'Host 历史分片绑定不一致');
      raw = { nativeId, turns: snapshot.turns, nextCursor: snapshot.nextCursor, claudeTerminal: snapshot.claudeTerminal,
        title: snapshot.title, updatedAt: snapshot.updatedAt, historyRevision: snapshot.historyRevision };
    }
    signal?.throwIfAborted();
    const result = verify(history, raw);
    if (session.threadId && session.threadId !== result.nativeId) throw new HttpError(409, 'Host 原生会话绑定与保存记录不符');
    if (!session.threadId && result.nativeId) await this.bind(session, result.nativeId);
    const turns = kind === 'codex' ? result.turns.map(mapAppServerTurn).reverse() : result.turns as Turn[];
    for (const question of result.questions ?? []) {
      const turn = turns.find(value => value.id === question.turnId || value.nativeTurnId === question.turnId);
      if (turn) (turn.userInputRequests ??= []).push(question.request);
    }
    return { ...result, turns };
  }

  async submit(session: Session, prompt: string, requestId: string, selected?: ModelSelection) {
    const result = verify(acceptedTurn, await this.request(session, { action: 'submit', sessionId: session.id, agentKind: session.agentKind ?? 'codex',
      prompt, requestId, ...(selected && { claudeConfig: claudeModelRequest(selected) }),
      ...(session.agentKind === 'claude-code' && { claudePermissionMode: claudeAcpPermissionMode(session.settings.permissionMode) }),
      ...(session.agentKind !== 'claude-code' && isNativeCodexModel(session.settings) && { codexModel: session.settings.model }) }));
    if (result.nativeId) {
      if (session.threadId && session.threadId !== result.nativeId) throw new HttpError(409, 'Host 原生会话绑定与保存记录不符');
      if (!session.threadId) await this.bind(session, result.nativeId);
    }
    return result;
  }

  async answer(session: Session, turnId: string, inputId: string, answers: string[], selected?: ModelSelection) {
    await this.request(session, { action: 'answer', sessionId: session.id, agentKind: session.agentKind ?? 'codex',
      requestId: stableHostId(session.id, turnId, inputId), turnId, inputId, answers,
      ...(selected && { claudeConfig: claudeModelRequest(selected) }),
      ...(session.agentKind === 'claude-code' && { claudePermissionMode: claudeAcpPermissionMode(session.settings.permissionMode) }) });
  }

  async backgroundTasks(session: Session, signal: AbortSignal, log?: ClaudeBackgroundLogRequest) {
    const target = { sessionId: session.id, agentKind: 'claude-code' as const, nativeId: session.threadId ?? undefined };
    if (log) return verify(claudeBackgroundLog, await this.request(session, {
      ...target, action: 'claude-background-log', taskId: log.taskId, cursor: log.cursor,
    }, signal));
    return verify(claudeBackgroundTasks, await this.request(session, { ...target, action: 'claude-background-tasks' }, signal));
  }

  async stop(session: Session, requestId: string) {
    await this.request(session, { action: 'stop', sessionId: session.id, agentKind: session.agentKind ?? 'codex', requestId });
  }

  async reattachClaude(session: Session, terminateExternal: string) {
    return verify(z.object({ claudeTerminal: claudeTerminalState }),
      await this.request(session, { action: 'claude-reattach', sessionId: session.id, agentKind: 'claude-code', terminateExternal }));
  }

}

export class RegisteredHostExecution extends ConnectorSessions {
  constructor(private readonly gateway: HostGateway) { super(); }

  get store() { return this.gateway.store; }

  async claudeDefaults(projectId: string, signal: AbortSignal) {
    return verify(claudeModelDefaults, await this.gateway.dispatch(projectId, { action: 'claude-defaults', agentKind: 'claude-code' }, signal));
  }

  async codexModels(projectId: string, signal: AbortSignal) {
    return verify(nativeCodexModels, await this.gateway.dispatch(projectId, { action: 'codex-models', agentKind: 'codex' }, signal));
  }

  async discover(projectId: string, agentKind: AgentKind, cursor?: string, signal?: AbortSignal): Promise<NativeConversationPage> {
    return verify(candidatePage, await this.gateway.dispatch(projectId, { action: 'discover', agentKind, cursor }, signal));
  }

  async import(projectId: string, sessionId: string, agentKind: AgentKind, sourceNativeId: string, requestId: string) {
    return verify(binding, await this.gateway.dispatch(projectId, { action: 'import', sessionId, agentKind, sourceNativeId, requestId }));
  }

  protected async bind(session: Session, nativeId: string) {
    await this.store.bindConversation(session, nativeId);
  }

  protected request(session: Session, operation: HostExecutionOperation, signal?: AbortSignal) {
    if (!session.projectId) throw new HttpError(403, '会话没有已授权的 Host 项目');
    return this.gateway.dispatch(session.projectId, operation, signal);
  }
}

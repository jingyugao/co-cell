import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentKind, Session, Settings, Turn } from '../../protocol/types.js';
import type { UserInputRequest } from '../../protocol/user-input-types.js';
import { claudeWriterState, type ClaudeWriterState, type HostExecutionOperation, type NativeConversationPage } from '../../protocol/runtime-connector.js';
import { HttpError } from '../../util/errors.js';
import { mapAppServerTurn } from '../execution/container-runtime.js';
import { claudeModelDefaults, claudeModelRequest } from '../execution/claude-box.js';
import type { ModelSelection } from '../models/service.js';
import { isNativeCodexModel, nativeCodexModels } from '../models/native-codex.js';
import type { HostGateway } from './gateway.js';

export const registeredHostModel = { model: 'WSL 默认', modelEntryId: 'host-connector' };

export function registeredHostSettings(settings: Settings, cwd: string): Settings {
  return { ...settings, ...registeredHostModel, executionMode: 'local', workingDirectory: cwd,
    sandboxMode: 'workspace-write', networkAccessEnabled: false };
}

export function stableHostId(...parts: string[]) {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x40;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const history = z.object({ nativeId: z.uuid().nullable(), turns: z.array(z.unknown()), nextCursor: z.string().nullish(), status: z.string().optional(),
  questions: z.array(z.object({ turnId: z.string(), request: z.custom<UserInputRequest>() })).optional(), claudeWriter: claudeWriterState.optional() });
const candidatePage = z.object({ conversations: z.array(z.object({ nativeId: z.uuid(), title: z.string(), updatedAt: z.string() })), nextCursor: z.string().nullish() });
const binding = z.object({ nativeId: z.uuid(), title: z.string().optional() });
const acceptedTurn = z.object({ nativeId: z.uuid().optional(), turnId: z.string().min(1) });

function verify<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(502, 'Host Connector 返回无效数据，请核对原生状态');
  return result.data;
}

export class RegisteredHostExecution {
  constructor(private readonly gateway: HostGateway) {}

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

  async history(session: Session, cursor?: string, limit?: number, signal?: AbortSignal) {
    const kind = session.agentKind ?? 'codex';
    const result = verify(history, await this.request(session, { action: 'history', sessionId: session.id, agentKind: kind, cursor, limit }, signal));
    if (session.threadId && session.threadId !== result.nativeId) throw new HttpError(409, 'Host 原生会话绑定与保存记录不符');
    if (!session.threadId && result.nativeId) await this.store.bindConversation(session, result.nativeId);
    const turns = kind === 'codex' ? result.turns.map(mapAppServerTurn) : result.turns as Turn[];
    for (const question of result.questions ?? []) {
      const turn = turns.find(value => value.id === question.turnId || value.nativeTurnId === question.turnId);
      if (turn) (turn.userInputRequests ??= []).push(question.request);
    }
    return { ...result, turns };
  }

  async submit(session: Session, prompt: string, requestId: string, selected?: ModelSelection) {
    const result = verify(acceptedTurn, await this.request(session, { action: 'submit', sessionId: session.id, agentKind: session.agentKind ?? 'codex',
      prompt, requestId, ...(selected && { claudeConfig: claudeModelRequest(selected) }),
      ...(session.agentKind !== 'claude-code' && isNativeCodexModel(session.settings) && { codexModel: session.settings.model }) }));
    if (result.nativeId) {
      if (session.threadId && session.threadId !== result.nativeId) throw new HttpError(409, 'Host 原生会话绑定与保存记录不符');
      if (!session.threadId) await this.store.bindConversation(session, result.nativeId);
    }
    return result;
  }

  async answer(session: Session, turnId: string, inputId: string, answers: string[], selected?: ModelSelection) {
    await this.request(session, { action: 'answer', sessionId: session.id, agentKind: session.agentKind ?? 'codex',
      requestId: stableHostId(session.id, turnId, inputId), turnId, inputId, answers,
      ...(selected && { claudeConfig: claudeModelRequest(selected) }) });
  }

  async stop(session: Session, requestId: string) {
    await this.request(session, { action: 'stop', sessionId: session.id, agentKind: session.agentKind ?? 'codex', requestId });
  }

  async changeClaudeWriter(session: Session, mode: ClaudeWriterState['mode']) {
    return verify(z.object({ claudeWriter: claudeWriterState }),
      await this.request(session, { action: 'claude-writer', sessionId: session.id, agentKind: 'claude-code', mode }));
  }

  private request(session: Session, operation: HostExecutionOperation, signal?: AbortSignal) {
    if (!session.projectId) throw new HttpError(403, '会话没有已授权的 Host 项目');
    return this.gateway.dispatch(session.projectId, operation, signal);
  }
}

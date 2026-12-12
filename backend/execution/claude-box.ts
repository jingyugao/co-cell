import { randomUUID } from 'node:crypto';
import { writerState, type WriterState } from '../../protocol/takeover.js';
import { z } from 'zod';
import { constants as bufferConstants } from 'node:buffer';
import { anonymousClaudeToken, anthropicBaseUrl, type ModelSelection } from '../models/service.js';
import type { Session, SessionStatus, Turn } from '../../protocol/types.js';
import { HttpError, redactCredentials } from '../../util/errors.js';
import type { ClaudeModelSettings } from '../../deploy/box-wrap/acp/model-settings.mjs';
import { claudeBackgroundLog, claudeBackgroundPath, claudeBackgroundTasks, type ClaudeBackgroundLogRequest } from '../../protocol/claude-background-tasks.js';
import { claudeAcpPermissionMode } from '../../protocol/permission-modes.js';

/** Reserved for the project-local ACP host. Browser previews must never route to this port. */
export const CLAUDE_HOST_PORT = 4501;
export const sandboxClaudeDefault = { model: 'Claude 默认', modelEntryId: 'claude-runtime-default' };
type ServiceAccess = (box: string, port: number) => Promise<{url: string; headers: Record<string, string>}>;
export type ClaudeBoxTransport = (box: string, path: string, options: RequestInit) => Promise<Response | undefined>;
interface Snapshot {
  threadId: string | null;
  status?: SessionStatus;
  turns: Turn[];
  nextCursor?: string | null;
  historyRevision?: string;
  turnCount?: number;
  hasQueuedAnswers?: boolean;
}
const bindingSchema = z.object({ threadId: z.guid().nullable() });
const activitySchema = bindingSchema.extend({ turnId: z.string().optional(), activityAt: z.string().optional(),
  status: z.enum(['idle', 'running', 'completed', 'failed', 'cancelled', 'unknown']) });
const snapshotFragment = bindingSchema.extend({ fragment: z.string().max(700_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  nextFragment: z.string().max(4096).nullable() });
export const claudeModelDefaults = z.object({ model: z.string().min(1).max(200).optional(), supportsPermissionModes: z.boolean().default(false) });

export function claudeModelRequest(selected: ModelSelection) {
  const env = { ANTHROPIC_BASE_URL: anthropicBaseUrl(selected.endpoint), ANTHROPIC_MODEL: selected.model,
    ...(selected.claudeModelAliases?.haiku ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: selected.claudeModelAliases.haiku } : {}),
    ...(selected.claudeModelAliases?.sonnet ? { ANTHROPIC_DEFAULT_SONNET_MODEL: selected.claudeModelAliases.sonnet } : {}),
    ...(selected.claudeModelAliases?.opus ? { ANTHROPIC_DEFAULT_OPUS_MODEL: selected.claudeModelAliases.opus } : {}),
    ...(selected.apiKey && selected.authMode !== 'bearer' ? { ANTHROPIC_API_KEY: selected.apiKey }
      : { ANTHROPIC_AUTH_TOKEN: selected.apiKey || anonymousClaudeToken }) };
  return { model: selected.model, env };
}

export class ClaudeBoxClient {
  constructor(private readonly access: ServiceAccess, private readonly prepareHooks?: (session: Session) => Promise<void>,
    private readonly readLegacyDefaults?: (box: string, signal: AbortSignal) => Promise<ClaudeModelSettings>,
    private readonly transport?: ClaudeBoxTransport) {}

  private async request(box: string, path: string, options: RequestInit = {}, apiKey?: string): Promise<Response> {
    const timeout = AbortSignal.timeout(20_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers = new Headers();
    if (options.body) headers.set('Content-Type', 'application/json');
    new Headers(options.headers).forEach((value, name) => headers.set(name, value));
    const request: RequestInit = { ...options, headers, signal, redirect: 'error' };
    const response = await this.transport?.(box, path, request) ?? await this.legacyRequest(box, path, request);
    if (response.ok || response.status === 304) return response;
    const body = await response.json().catch(() => ({})) as {error?: unknown};
    let detail = typeof body.error === 'string' ? body.error : '';
    if (apiKey) detail = detail.replaceAll(apiKey, '[REDACTED]');
    throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502,
      detail ? redactCredentials(detail).slice(0, 320) : 'Claude 会话宿主不可用，请检查 Sandbox 镜像');
  }

  private async legacyRequest(box: string, path: string, options: RequestInit) {
    const endpoint = await this.access(box, CLAUDE_HOST_PORT);
    const headers = new Headers(endpoint.headers);
    new Headers(options.headers).forEach((value, name) => headers.set(name, value));
    try { return await fetch(endpoint.url.replace(/\/$/, '') + path, { ...options, headers }); }
    catch { throw new HttpError(503, '无法连接 Claude 会话宿主，请检查 Sandbox 镜像及运行状态'); }
  }

  async health(box: string): Promise<{ active: boolean; supportsEffort?: boolean; supportsPermissionModes?: boolean }> {
    const data = await (await this.request(box, '/health')).json();
    if (data.protocol !== 'cocell-claude-acp-v1' || typeof data.active !== 'boolean')
      throw new HttpError(503, '当前 Sandbox 镜像不支持 Claude Code');
    return data;
  }

  async defaultModel(box: string, signal: AbortSignal) {
    return (await this.modelDefaults(box, signal)).model;
  }

  async modelDefaults(box: string, signal: AbortSignal) {
    try {
      const response = await this.request(box, '/model-defaults', { signal });
      return claudeModelDefaults.parse(await response.json());
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404 || !this.readLegacyDefaults) throw error;
      return { model: (await this.readLegacyDefaults(box, signal)).model, supportsPermissionModes: false };
    }
  }

  async backgroundTasks(box: string, session: string, signal: AbortSignal, log?: ClaudeBackgroundLogRequest) {
    const response = await this.request(box, claudeBackgroundPath(session, log), { signal });
    const result = (log ? claudeBackgroundLog : claudeBackgroundTasks).safeParse(await response.json());
    if (!result.success) throw new HttpError(502, 'Claude 后台任务响应无效');
    return result.data;
  }

  async snapshot(box: string, session: string, etag?: string, signal?: AbortSignal,
    page?: { limit: number; cursor?: string }): Promise<{snapshot: Snapshot; etag?: string} | undefined> {
    const path = '/sessions/' + encodeURIComponent(session);
    const query = page ? `?limit=${page.limit}` : '';
    const response = await this.request(box, path + query + (page?.cursor ? `&cursor=${encodeURIComponent(page.cursor)}` : ''),
      { signal, ...(etag ? { headers: { 'If-None-Match': etag } } : {}) });
    if (response.status === 304) return undefined;
    let snapshot = await response.json();
    if (page && snapshot?.fragment !== undefined) {
      const parsed = snapshotFragment.safeParse(snapshot);
      if (!parsed.success) throw new HttpError(502, 'Claude 历史分片无效');
      const threadId = parsed.data.threadId;
      let fragment = parsed.data;
      const chunks: Buffer[] = [];
      const visited = new Set<string>();
      let total = 0;
      const deadline = AbortSignal.timeout(20_000);
      const fragmentSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      for (;;) {
        fragmentSignal.throwIfAborted();
        const bytes = Buffer.from(fragment.fragment, 'base64');
        total += bytes.length;
        if (total > bufferConstants.MAX_LENGTH) throw new HttpError(502, 'Claude 历史分片过大');
        chunks.push(bytes);
        const cursor = fragment.nextFragment;
        if (!cursor) break;
        if (visited.has(cursor)) throw new HttpError(502, 'Claude 历史分片循环');
        visited.add(cursor);
        const next = await this.request(box, path + query + `&cursor=${encodeURIComponent(cursor)}`, { signal: fragmentSignal });
        const chunk = snapshotFragment.safeParse(await next.json());
        if (!chunk.success || chunk.data.threadId !== threadId) throw new HttpError(502, 'Claude 历史分片无效');
        fragment = chunk.data;
      }
      try { snapshot = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new HttpError(502, 'Claude 历史分片无效'); }
      if (snapshot?.threadId !== threadId) throw new HttpError(502, 'Claude 历史分片绑定不一致');
    }
    if (!Array.isArray(snapshot.turns)) throw new HttpError(502, 'Claude 会话快照无效');
    if (page?.cursor && snapshot.nextCursor === undefined) throw new HttpError(409, 'Claude 历史分页位置已变化，请重新加载');
    return { snapshot, etag: response.headers.get('etag') ?? undefined };
  }

  async writerState(box: string, session: string, signal: AbortSignal) {
    return writerState.parse(await (await this.request(box, '/sessions/' + encodeURIComponent(session) + '/writer', { signal })).json());
  }

  async killWriter(box: string, session: string, expected: WriterState, signal: AbortSignal) {
    const response = await this.request(box, '/sessions/' + encodeURIComponent(session) + '/kill-writer',
      { method: 'POST', body: JSON.stringify({ expected }), signal });
    if ((await response.json()).writerExited !== true) throw new HttpError(502, '无法确认 writer 已退出');
  }

  async takeover(box: string, session: Session, selected: ModelSelection, expected: WriterState, prompt: string | undefined, signal: AbortSignal) {
    const id = randomUUID();
    const response = await this.sendModelRequest(box, session, 'takeover', selected, { expected, prompt, id }, signal);
    const state = writerState.parse(await response.json());
    if (prompt && state.submittedTurnId !== id) throw new HttpError(502, 'Claude 提交结果未知');
    return state;
  }

  async binding(box: string, session: string, signal?: AbortSignal) {
    const response = await this.request(box, '/sessions/' + encodeURIComponent(session) + '/binding', { signal });
    const data = await response.json().catch(error => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    });
    const binding = bindingSchema.safeParse(data);
    if (!binding.success) throw new HttpError(502, 'Claude 会话绑定无效');
    return binding.data;
  }

  async activity(box: string, session: string, signal: AbortSignal) {
    const response = await this.request(box, '/sessions/' + encodeURIComponent(session) + '/binding?activity=true', { signal });
    const activity = activitySchema.safeParse(await response.json());
    if (!activity.success) throw new HttpError(502, 'Claude 会话活动响应无效');
    return activity.data;
  }

  async verify(box: string, session: string) {
    const response = await this.request(box, '/sessions/' + encodeURIComponent(session) + '/verify');
    if ((await response.json()).verified !== true) throw new HttpError(502, '恢复后的 Claude 会话无法校验');
  }

  async reserve(box: string, session: string) {
    await this.health(box);
    await (await this.request(box, '/sessions/' + encodeURIComponent(session), { method: 'PUT' })).arrayBuffer();
  }

  async prepare(session: Session) {
    await this.prepareHooks?.(session);
  }

  private async sendModelRequest(box: string, session: Session, action: 'turns' | 'answers' | 'reconcile' | 'takeover',
    selected: ModelSelection | undefined, input: Record<string, unknown>, signal?: AbortSignal) {
    const effort = session.settings.claudeEffort;
    const permissionMode = claudeAcpPermissionMode(session.settings.permissionMode);
    const explicitEffort = Boolean(effort && effort !== 'default');
    const capabilities = explicitEffort || permissionMode ? await this.health(box) : undefined;
    if (explicitEffort && capabilities?.supportsEffort !== true)
      throw new HttpError(409, '当前 Sandbox 镜像不支持设置 Claude 推理强度，请选择默认或升级镜像');
    if (permissionMode && permissionMode !== 'bypassPermissions' && capabilities?.supportsPermissionModes !== true)
      throw new HttpError(409, '当前 Sandbox 运行时不支持选择 Claude 权限模式，请选择沿用默认或升级运行时');
    const body = { ...input, cwd: session.settings.workingDirectory, effort,
      permissionMode: capabilities?.supportsPermissionModes === true ? permissionMode : undefined };
    if (!selected) return this.request(box, '/sessions/' + encodeURIComponent(session.id) + '/' + action, {
      method: 'POST', body: JSON.stringify(body),
    });
    const useRuntimeDefault = session.settings.modelEntryId === sandboxClaudeDefault.modelEntryId;
    let options = selected.installedAgent ? { installedAgent: true } : claudeModelRequest(selected);
    if (useRuntimeDefault && this.readLegacyDefaults) {
      const signal = AbortSignal.timeout(5000);
      try { await (await this.request(box, '/model-defaults', { signal })).arrayBuffer(); }
      catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
        const defaults = await this.readLegacyDefaults(box, signal);
        if (defaults.model || Object.keys(defaults.env).length) {
          const configured = claudeModelRequest(selected);
          const model = defaults.model ?? selected.model;
          options = { model, env: { ...configured.env, ...defaults.env, ANTHROPIC_MODEL: model } };
        }
      }
    }
    return this.request(box, '/sessions/' + encodeURIComponent(session.id) + '/' + action, { method: 'POST',
      signal, body: JSON.stringify({ ...body, ...(useRuntimeDefault && { useRuntimeDefault }), ...options }) }, selected.apiKey);
  }

  async submit(box: string, session: Session, selected: ModelSelection | undefined, id: string, prompt: string, images: string[]) {
    const result = await (await this.sendModelRequest(box, session, 'turns', selected, { id, prompt, images })).json();
    if (!result.turnId || typeof result.turnId !== 'string') throw new HttpError(502, 'Claude 输入接收状态未知，请刷新会话');
    return result.turnId as string;
  }

  async answer(box: string, session: Session, selected: ModelSelection | undefined, turnId: string, requestId: string, answers: string[]) {
    await (await this.sendModelRequest(box, session, 'answers', selected, { ownerTurnId: turnId, requestId, answers })).arrayBuffer();
  }

  async reconcile(box: string, session: Session, selected: ModelSelection) {
    await (await this.sendModelRequest(box, session, 'reconcile', selected, {})).arrayBuffer();
  }

  async stop(box: string, session: string) {
    await (await this.request(box, '/sessions/' + encodeURIComponent(session) + '/stop', { method: 'POST' })).arrayBuffer();
  }
}

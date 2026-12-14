import { createHash } from 'node:crypto';
import type { AgentKind, Session, Settings } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { agentCodexProvider, harnessBaseUrl, harnessModels, type AgentHarnessCredentials } from '../shared-files/agent-harnesses.js';
import type { AgentRuntime } from '../shared-files/agent-runtime.js';
import type { ModelSelection } from './service.js';
import { ModelService } from './service.js';

type Target = Pick<Session, 'projectId' | 'sandbox' | 'agentKind'>;
type ModelSettings = Pick<Settings, 'model' | 'modelEntryId'>;
const entryId = (kind: AgentKind, model: string, models: string[]) => kind === 'codex' && models.length === 1 ? 'agent-codex'
  : `agent-${kind}-` + createHash('sha256').update(model).digest('hex');
const disabled = (kind: AgentKind) => new HttpError(409, '项目 Agent 未启用 ' + (kind === 'codex' ? 'Codex' : 'Claude Code'));

/** Share project and revision selection between the UI, native RPC and ACP. */
export class AgentModels {
  constructor(private readonly legacy: ModelService, private readonly credentials: AgentHarnessCredentials,
    private readonly runtime: Pick<AgentRuntime, 'projectRuntime'>, private readonly central?: (projectId: string) => boolean) {}

  async config(projectId?: string, sandboxId?: string, readSandbox?: AbortSignal): ReturnType<ModelService['sessionModelConfig']> {
    if (projectId && this.central?.(projectId)) sandboxId = undefined;
    const { runtime } = await this.runtime.projectRuntime(projectId, sandboxId, readSandbox);
    if (!runtime || !Object.keys(runtime.harnesses).length) return this.legacy.sessionModelConfig();
    const options = (kind: AgentKind) => {
      const entry = runtime.harnesses[kind];
      if (!entry) return { choices: [], defaults: undefined };
      const models = harnessModels(entry);
      return {
        choices: models.map(model => ({ id: entryId(kind, model, models), model, channelId: 'agent', channelName: '项目 Agent', label: model })),
        defaults: { model: entry.model, modelEntryId: entryId(kind, entry.model, models) },
      };
    };
    const codex = options('codex');
    const claude = options('claude-code');
    return {
      modelOptions: codex.choices,
      defaults: codex.defaults ?? { model: '' },
      claudeModelOptions: claude.choices,
      claudeDefaults: claude.defaults,
    };
  }

  async selection(target: Target, settings: ModelSettings, mode: 'new' | 'update' | 'resume', boxId = target.sandbox?.id): Promise<ModelSelection | undefined> {
    if (target.projectId && this.central?.(target.projectId)) boxId = undefined;
    const { runtime, modelRuntime, installed, installedClaudeModel } = await this.runtime.projectRuntime(target.projectId, boxId);
    const kind = target.agentKind ?? 'codex';
    // Boxes provisioned before Agent runtime installation still use the legacy catalog.
    if (!runtime || !Object.keys(runtime.harnesses).length) {
      return kind === 'codex' ? this.legacy.selection(settings, mode !== 'resume') : this.legacy.claudeSelection(settings, mode !== 'resume');
    }
    const entry = runtime.harnesses[kind];
    if (!entry) throw disabled(kind);
    const claude = kind === 'claude-code';
    const models = harnessModels(entry);
    const enabled = models.includes(settings.model);
    const model = !claude && mode === 'resume' && !enabled ? entry.model : settings.model;
    const id = entryId(kind, model, models);
    if (claude && !enabled) throw new HttpError(mode === 'resume' ? 409 : 400, '此 Claude 模型未在项目 Agent 中启用，请重新选择模型');
    if (mode !== 'resume' && (!enabled || settings.modelEntryId && settings.modelEntryId !== id))
      throw new HttpError(400, claude ? '请选择当前项目 Agent 中的 Claude 模型'
        : models.length === 1 ? '请选择项目 Agent 的默认模型' : '请选择当前项目 Agent 中的 Codex 模型');
    return {
      model,
      modelEntryId: id,
      channelId: 'agent',
      endpoint: harnessBaseUrl(kind, entry.endpoint),
      apiKey: this.credentials.open(kind, entry),
      authMode: entry.authMode,
      claudeModelAliases: entry.claudeModelAliases,
      // The installed ACP shortcut binds the Box default. Other choices use its per-session model request.
      ...(installed && (!claude || model === installedClaudeModel) ? { installedAgent: true } : {}),
      ...(kind === 'codex' && modelRuntime ? { agentProvider: agentCodexProvider(entry) } : {}),
    };
  }
}

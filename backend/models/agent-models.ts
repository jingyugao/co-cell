import type { AgentKind, Session, Settings } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { agentCodexProvider, harnessBaseUrl, type AgentHarnessCredentials } from '../shared-files/agent-harnesses.js';
import type { AgentRuntime } from '../shared-files/agent-runtime.js';
import type { ModelSelection } from './service.js';
import { ModelService } from './service.js';

type Target = Pick<Session, 'projectId' | 'sandbox' | 'agentKind' | 'managedBy'>;
type ModelSettings = Pick<Settings, 'model' | 'modelEntryId'>;
const entryId = (kind: AgentKind) => 'agent-' + kind;
const disabled = (kind: AgentKind) => new HttpError(409, '项目 Agent 未启用 ' + (kind === 'codex' ? 'Codex' : 'Claude Code'));

/** Share project and revision selection between the UI, native RPC and ACP. */
export class AgentModels {
  constructor(private readonly legacy: ModelService, private readonly credentials: AgentHarnessCredentials,
    private readonly runtime: Pick<AgentRuntime, 'projectRuntime'>) {}

  async config(projectId?: string, sandboxId?: string): ReturnType<ModelService['sessionModelConfig']> {
    const { runtime } = await this.runtime.projectRuntime(projectId, sandboxId);
    if (!runtime || !Object.keys(runtime.harnesses).length) return this.legacy.sessionModelConfig();
    const codex = runtime.harnesses.codex;
    const claude = runtime.harnesses['claude-code'];
    const choice = (kind: AgentKind, model: string) => ({
      id: entryId(kind), model, channelId: 'agent', channelName: '项目 Agent', label: model,
    });
    return {
      modelOptions: codex ? [choice('codex', codex.model)] : [],
      defaults: codex ? { model: codex.model, modelEntryId: entryId('codex') } : { model: '' },
      claudeModelOptions: claude ? [choice('claude-code', claude.model)] : [],
      claudeDefaults: claude ? { model: claude.model, modelEntryId: entryId('claude-code') } : undefined,
    };
  }

  async selection(target: Target, settings: ModelSettings, mode: 'new' | 'update' | 'resume', boxId = target.sandbox?.id): Promise<ModelSelection | undefined> {
    const { runtime, modelRuntime, installed } = await this.runtime.projectRuntime(target.projectId, boxId);
    const kind = target.agentKind ?? 'codex';
    const id = entryId(kind);
    // Boxes provisioned before Agent runtime installation still use the legacy catalog.
    if (!runtime || !Object.keys(runtime.harnesses).length) {
      return kind === 'codex' ? this.legacy.selection(settings, mode !== 'resume') : this.legacy.claudeSelection(settings, mode !== 'resume');
    }
    const entry = runtime.harnesses[kind];
    if (!entry) throw disabled(kind);
    if (mode !== 'resume' && (settings.model !== entry.model || settings.modelEntryId && settings.modelEntryId !== id))
      throw new HttpError(400, '请选择项目 Agent 的默认模型');
    return {
      model: entry.model,
      modelEntryId: id,
      channelId: 'agent',
      endpoint: harnessBaseUrl(kind, entry.endpoint),
      apiKey: this.credentials.open(kind, entry),
      authMode: entry.authMode,
      claudeModelAliases: entry.claudeModelAliases,
      ...(installed ? { installedAgent: true } : {}),
      ...(kind === 'codex' && modelRuntime ? { agentProvider: agentCodexProvider(entry) } : {}),
    };
  }

  async workflowSelection(projectId: string, sandboxId: string | undefined, id?: string): Promise<ModelSettings> {
    const { runtime } = await this.runtime.projectRuntime(projectId, sandboxId);
    if (!runtime || !Object.keys(runtime.harnesses).length) return this.legacy.workflowSelection(id);
    const { defaults } = await this.config(projectId, sandboxId);
    if (!defaults.model) throw disabled('codex');
    if (id && id !== defaults.modelEntryId) throw new HttpError(400, '请选择项目 Agent 的默认模型');
    return defaults;
  }
}

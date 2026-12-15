import { createHash } from 'node:crypto';
import { centralChoice, CentralCodexModels, CodexCatalogError } from './central-codex.js';
import type { NativeCodexModel } from '../../packages/agentcore/src/index.mjs';
import type { AgentModelCatalog, AgentModelCatalogInput, AgentModelDefaults, AgentModelDefaultsInput } from '../../protocol/agent-profile-types.js';
import type { AgentKind, CodexModelError, Session, Settings } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { agentCodexProvider, harnessBaseUrl, harnessKinds, harnessModels, type AgentHarnessCredentials } from '../shared-files/agent-harnesses.js';
import type { AgentProfiles } from '../shared-files/agent-profiles.js';
import type { AgentRuntime } from '../shared-files/agent-runtime.js';
import type { ModelSelection } from './service.js';
import { ModelService } from './service.js';

type Source = Awaited<ReturnType<AgentRuntime['projectRuntime']>>;
const preference = (source: Source, kind: AgentKind, original: string) =>
  source.frozen ? original : source.centralModelDefaults?.[kind] ?? original;
type Target = Pick<Session, 'projectId' | 'sandbox' | 'agentKind'>;
type ModelSettings = Pick<Settings, 'model' | 'modelEntryId'>;
const entryId = (kind: AgentKind, model: string, models?: string[]) => kind === 'codex' && models?.length === 1 ? 'agent-codex'
  : `agent-${kind}-` + createHash('sha256').update(model).digest('hex');
const disabled = (kind: AgentKind) => new HttpError(409, '项目 Agent 未启用 ' + (kind === 'codex' ? 'Codex' : 'Claude Code'));

/** Share project and revision selection between the UI, native RPC and ACP. */
export class AgentModels {
  private readonly catalog?: CentralCodexModels;
  constructor(private readonly legacy: ModelService, private readonly credentials: AgentHarnessCredentials,
    private readonly runtime: Pick<AgentRuntime, 'projectRuntime'>, private readonly central?: (projectId: string) => boolean,
    native?: () => Promise<NativeCodexModel[]>) {
    if (native) this.catalog = new CentralCodexModels(credentials, native);
  }

  get centralDefaultsEnabled() { return Boolean(this.central); }

  async modelCatalog(source: Source & { revision: string }, kind: AgentKind): Promise<AgentModelCatalog> {
    if (source.frozen) throw new HttpError(409, 'Agent Release 不可编辑，请构建新版本');
    const { runtime, revision } = source;
    const entry = runtime?.harnesses[kind];
    if (!runtime || !entry) throw disabled(kind);
    const model = this.central ? preference(source, kind, entry.model) : entry.model;
    if (kind === 'codex' && this.central) {
      if (!this.catalog) throw new CodexCatalogError('CODEX_MODELS_UNAVAILABLE');
      const { models, compatible } = await this.catalog.discover(runtime, true);
      return { revision, endpoint: entry.endpoint, models, compatible, model, explicit: !!entry.explicitModels,
        enabled: entry.explicitModels ? harnessModels(entry) : compatible };
    }
    const models = await this.credentials.discoverModels(kind, { endpoint: entry.endpoint }, runtime);
    return { revision, endpoint: entry.endpoint, models, model, explicit: kind !== 'codex' || !!entry.explicitModels,
      enabled: harnessModels(entry) };
  }

  async updateModels(profiles: Pick<AgentProfiles, 'projectHarnesses' | 'saveModelSelection'>,
    id: string, kind: AgentKind, input: AgentModelCatalogInput | AgentModelDefaultsInput) {
    const source = await profiles.projectHarnesses(id);
    if (source.frozen) throw new HttpError(409, 'Agent Release 不可编辑，请构建新版本');
    const { expectedRevision, model } = input;
    if (source.revision !== expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
    const entry = source.runtime?.harnesses[kind];
    if (!entry) throw disabled(kind);
    const preference = { expectedRevision, model: model === entry.model ? null : model };
    const unavailable = () => new HttpError(409, '模型当前不可用，请刷新后重新选择');
    if (!('models' in input)) {
      if (model !== null) {
        const { engines } = await this.centralDefaults(source, kind);
        if (!engines[kind]?.models.includes(model)) throw unavailable();
      }
      return profiles.saveModelSelection(id, kind, preference);
    }

    const selected = new Set(input.models);
    if (!selected.has(input.model)) throw new HttpError(400, '默认模型必须在已选择的模型中');
    const catalog = await this.modelCatalog(source, kind);
    const available = new Set(catalog.compatible ?? catalog.models);
    if (input.models.some(name => !available.has(name))) throw unavailable();
    const preferenceOnly = this.central && catalog.explicit && selected.size === catalog.enabled.length &&
      catalog.enabled.every(name => selected.has(name));
    const saved = await profiles.saveModelSelection(id, kind, preferenceOnly ? preference : { ...input, models: [...selected] });
    if (this.central && kind === 'codex' && source.runtime) this.catalog?.invalidate(source.runtime);
    return saved;
  }

  async centralDefaults(source: Source & { revision: string }, only?: AgentKind): Promise<AgentModelDefaults> {
    if (!this.central) throw new HttpError(409, '尚未启用集中运行时');
    if (source.frozen) throw new HttpError(409, 'Agent Release 不可编辑，请构建新版本');
    const engines: AgentModelDefaults['engines'] = {};
    for (const kind of harnessKinds) {
      const entry = source.runtime?.harnesses[kind];
      if (!entry || only && kind !== only) continue;
      const current = { model: preference(source, kind, entry.model), originalModel: entry.model };
      try {
        const models = kind === 'codex' ? (await this.codexOptions(source)).modelOptions.map(option => option.model) : harnessModels(entry);
        engines[kind] = { ...current, models };
      } catch (error) {
        if (!(error instanceof CodexCatalogError) || only) throw error;
        engines[kind] = { ...current, models: [], error: error.message };
      }
    }
    return { revision: source.revision, engines };
  }

  private async codexOptions(source: Source) {
    const entry = source.runtime?.harnesses.codex;
    if (!entry || !source.runtime) throw new CodexCatalogError();
    // Releases pin a model. Mutable profiles follow live availability within their enabled set.
    const names = source.frozen ? harnessModels(entry) : await this.catalog?.available(source.runtime);
    if (!names) throw new CodexCatalogError('CODEX_MODELS_UNAVAILABLE');
    const modelOptions = names.map(model => ({ id: entryId('codex', model), model, channelId: 'agent', channelName: '项目 Agent', label: model }));
    const model = preference(source, 'codex', entry.model);
    const preferred = modelOptions.find(option => option.model === model);
    return { modelOptions, defaults: preferred ? { model: preferred.model, modelEntryId: preferred.id } : { model: '' } };
  }

  async config(projectId?: string, sandboxId?: string, readSandbox?: AbortSignal, kind?: AgentKind):
    Promise<Awaited<ReturnType<ModelService['sessionModelConfig']>> & { codexModelError?: CodexModelError; restrictNativeCodex?: boolean }> {
    const central = projectId && this.central?.(projectId);
    const source = await this.runtime.projectRuntime(projectId, central ? undefined : sandboxId, readSandbox);
    const { runtime } = source;
    if (!runtime || !Object.keys(runtime.harnesses).length) return this.legacy.sessionModelConfig();
    const options = (kind: AgentKind) => {
      const entry = runtime.harnesses[kind];
      if (!entry) return { choices: [], defaults: undefined };
      const models = harnessModels(entry);
      const model = central ? preference(source, kind, entry.model) : entry.model;
      return {
        choices: models.map(model => ({ id: entryId(kind, model, models), model, channelId: 'agent', channelName: '项目 Agent', label: model })),
        defaults: { model, modelEntryId: entryId(kind, model, models) },
      };
    };
    const claude = options('claude-code');
    if (central && runtime.harnesses.codex && kind !== 'claude-code') {
      const other = { claudeModelOptions: claude.choices, claudeDefaults: claude.defaults };
      try { return { ...other, ...await this.codexOptions(source) }; }
      catch (error) {
        if (!(error instanceof CodexCatalogError) || kind) throw error;
        return { ...other, modelOptions: [], defaults: { model: '' }, codexModelError: { code: error.code, error: error.message } };
      }
    }
    const codex = options('codex');
    return {
      ...(runtime.harnesses.codex?.explicitModels && { restrictNativeCodex: true }),
      modelOptions: codex.choices,
      defaults: codex.defaults ?? { model: '' },
      claudeModelOptions: claude.choices,
      claudeDefaults: claude.defaults,
    };
  }

  async selection(target: Target, settings: ModelSettings, mode: 'new' | 'update' | 'resume', boxId = target.sandbox?.id): Promise<ModelSelection | undefined> {
    const central = target.projectId && this.central?.(target.projectId);
    const source = await this.runtime.projectRuntime(target.projectId, central ? undefined : boxId);
    const { runtime, modelRuntime, installed, installedClaudeModel } = source;
    const kind = target.agentKind ?? 'codex';
    // Boxes provisioned before Agent runtime installation still use the legacy catalog.
    if (!runtime || !Object.keys(runtime.harnesses).length) {
      if (central && kind === 'codex') {
        const choice = centralChoice((await this.legacy.sessionModelConfig()).modelOptions, settings, false);
        return this.legacy.selection({ model: choice.model, modelEntryId: choice.id }, true);
      }
      return kind === 'codex' ? this.legacy.selection(settings, mode !== 'resume') : this.legacy.claudeSelection(settings, mode !== 'resume');
    }
    const entry = runtime.harnesses[kind];
    if (!entry && central && kind === 'codex') throw new CodexCatalogError();
    if (!entry) throw disabled(kind);
    if (central && kind === 'codex') {
      const choice = centralChoice((await this.codexOptions(source)).modelOptions, settings, true);
      return { model: choice.model, modelEntryId: choice.id, channelId: choice.channelId,
        endpoint: harnessBaseUrl(kind, entry.endpoint), apiKey: this.credentials.open(kind, entry) };
    }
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

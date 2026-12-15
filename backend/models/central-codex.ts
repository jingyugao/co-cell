import type { NativeCodexModel } from '../../packages/agentcore/src/index.mjs';
import type { ModelOption } from '../../protocol/model-types.js';
import type { CodexModelError, Settings } from '../../protocol/types.js';
import { abortable } from '../../util/abortable.js';
import { HttpError } from '../../util/errors.js';
import { agentCodexProvider, type AgentHarnessCredentials, type StoredAgentHarnesses } from '../shared-files/agent-harnesses.js';
import { isNativeCodexModel } from './native-codex.js';

export class CodexCatalogError extends HttpError {
  constructor(readonly code: CodexModelError['code'] = 'CODEX_MODEL_UNAVAILABLE') {
    super(code === 'CODEX_MODEL_UNAVAILABLE' ? 409 : 503, code === 'CODEX_MODEL_UNAVAILABLE'
      ? '所选 Codex 模型当前不可用，请刷新列表并重新选择模型'
      : '暂时无法读取 Codex 运行时或渠道模型列表，请稍后重试');
  }
}

// A name alone must never silently switch between channels, including when migrating old native IDs.
export function centralChoice(options: ModelOption[], settings: Pick<Settings, 'model' | 'modelEntryId'>, agent: boolean) {
  const id = settings.modelEntryId;
  const byName = !id || isNativeCodexModel(settings) || (agent && id === 'agent-codex');
  const choices = options.filter(option => option.model === settings.model && (byName || option.id === id));
  if (choices.length !== 1) throw new CodexCatalogError();
  return choices[0];
}

export class CentralCodexModels {
  // Coalesce config, creation and the first turn. Endpoint or encrypted credential changes miss immediately.
  private channels = new Map<string, { expires: number; models: Promise<Set<string>> }>();
  constructor(private credentials: AgentHarnessCredentials, private native: () => Promise<NativeCodexModel[]>) {}

  private channel(runtime: StoredAgentHarnesses) {
    const entry = runtime.harnesses.codex!;
    const key = agentCodexProvider(entry);
    const cached = this.channels.get(key);
    if (cached && cached.expires > Date.now()) return cached.models;
    const models = this.credentials.discoverModels('codex', { endpoint: entry.endpoint }, runtime)
      .then(names => new Set(names)).catch(error => {
        if (this.channels.get(key)?.models === models) this.channels.delete(key);
        throw error;
      });
    if (this.channels.size >= 64) this.channels.delete(this.channels.keys().next().value!);
    this.channels.set(key, { expires: Date.now() + 30_000, models });
    return models;
  }

  async available(runtime: StoredAgentHarnesses) {
    let names: string[];
    try {
      const [native, allowed] = await Promise.all([abortable(this.native(), AbortSignal.timeout(5000)), this.channel(runtime)]);
      names = native.map(option => option.model).filter(name => allowed.has(name));
    } catch { throw new CodexCatalogError('CODEX_MODELS_UNAVAILABLE'); }
    if (!names.length) throw new CodexCatalogError();
    return names;
  }
}

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ModelOption } from '../../protocol/model-types.js';
import type { CodexModelError, Settings } from '../../protocol/types.js';
import type { NativeCodexModel } from '../../packages/agentcore/src/index.mjs';
import { HttpError } from '../../util/errors.js';

export const nativeCodexModels = z.array(z.object({ model: z.string().min(1).max(200), isDefault: z.boolean() })).max(1000);
export const nativeCodexModelId = (model: string) => 'native-codex-' + createHash('sha256').update(model).digest('hex');
export const isNativeCodexModel = (settings: Pick<Settings, 'model' | 'modelEntryId'>) =>
  settings.modelEntryId === nativeCodexModelId(settings.model);

export function nativeCodexOptions(models: NativeCodexModel[]): ModelOption[] {
  return models.map(({ model }) => ({ model, id: nativeCodexModelId(model), channelId: 'native-codex', channelName: 'Codex App Server', label: model }));
}

export const nativeCodexUnavailable = '无法读取当前 Codex 运行时的模型，请稍后重试';

type CodexCatalog = {
  modelOptions: ModelOption[];
  defaults: { model: string; modelEntryId?: string };
  restrictNativeCodex?: boolean;
};
// Undefined means no probe applies (e.g. suspended Box); null indicates a failed probe.
type NativeModels = NativeCodexModel[] | undefined | null;

export function boxCodexOptions(catalog: CodexCatalog, native: NativeModels) {
  const restricted = catalog.restrictNativeCodex;
  const available = new Set(native?.map(option => option.model));
  const modelOptions = restricted && native !== undefined
    ? catalog.modelOptions.filter(option => available.has(option.model))
    : native?.length ? nativeCodexOptions(native).map(option =>
      catalog.modelOptions.find(existing => existing.channelId === 'agent' && existing.model === option.model) ?? option) : catalog.modelOptions;
  const selected = modelOptions.find(option => option.id === catalog.defaults.modelEntryId)
    ?? modelOptions.find(option => option.model === (native?.find(model => model.isDefault)?.model ?? catalog.defaults.model));
  const defaults = selected ? { model: selected.model, modelEntryId: selected.id }
    : restricted ? { model: '', modelEntryId: undefined } : catalog.defaults;
  const error: CodexModelError | undefined = restricted && native === null
    ? { code: 'CODEX_MODELS_UNAVAILABLE', error: nativeCodexUnavailable }
    : restricted && !modelOptions.length
      ? { code: 'CODEX_MODEL_UNAVAILABLE', error: '当前 Codex 运行时没有项目 Agent 已启用的模型' } : undefined;
  return { modelOptions, defaults, ...(error && { codexModelError: error }) };
}

export function validateCodexChoice(catalog: CodexCatalog | undefined, native: NativeModels, requested?: Settings) {
  if (native === null || !native && requested && isNativeCodexModel(requested)) throw new HttpError(503, nativeCodexUnavailable);
  if (catalog?.restrictNativeCodex) {
    const choices = boxCodexOptions(catalog, native);
    if (!requested) {
      if (!choices.defaults.model) throw new HttpError(409, '当前 Codex 运行时没有可用的默认模型，请重新选择');
      return choices.defaults;
    }
    if (!choices.modelOptions.some(option => option.model === requested.model))
      throw new HttpError(400, '当前 Codex 运行时未提供此模型或项目 Agent 未启用此模型');
  } else if (!native?.some(option => option.model === requested?.model)) {
    throw new HttpError(400, '当前 Codex 运行时未提供此模型');
  }
}

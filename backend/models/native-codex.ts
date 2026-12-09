import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ModelOption } from '../../protocol/model-types.js';
import type { Settings } from '../../protocol/types.js';
import type { NativeCodexModel } from '../../packages/agentcore/src/index.mjs';

export const nativeCodexModels = z.array(z.object({ model: z.string().min(1).max(200), isDefault: z.boolean() })).max(1000);
export const nativeCodexModelId = (model: string) => 'native-codex-' + createHash('sha256').update(model).digest('hex');
export const isNativeCodexModel = (settings: Pick<Settings, 'model' | 'modelEntryId'>) =>
  settings.modelEntryId === nativeCodexModelId(settings.model);

export function nativeCodexOptions(models: NativeCodexModel[]): ModelOption[] {
  return models.map(({ model }) => ({ model, id: nativeCodexModelId(model), channelId: 'native-codex', channelName: 'Codex App Server', label: model }));
}

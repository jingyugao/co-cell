import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { AgentConnectionInput, AgentHarnessConfig, AgentHarnesses, AgentHarnessInput, AgentModelDiscoveryRequest } from '../../protocol/agent-profile-types.js';
import type { AgentKind } from '../../protocol/types.js';
import type { SecretCrypto } from '../secrets/crypto.js';
import { anthropicBaseUrl, discoverModelNames, validateEndpoint, type ModelSelection } from '../models/service.js';
import { HttpError } from '../../util/errors.js';
import type { AssetFile } from './github-skill.js';

export const harnessKinds = ['codex', 'claude-code'] as const;

export function harnessBaseUrl(kind: AgentKind, value: string): string {
  const endpoint = new URL(validateEndpoint(value));
  const path = endpoint.pathname.replace(/\/+$/, '');
  const normalized = kind === 'codex' ? endpoint.origin + path.replace(/(?:\/responses)+$/i, '') : anthropicBaseUrl(endpoint.href);
  if (normalized.length > 2048) throw new HttpError(400, 'Endpoint 规范化后不能超过 2048 字符');
  return normalized;
}

const modelName = z.string().trim().min(1).max(200).refine(value => !/[\u0000-\u001f\u007f]/.test(value), '模型名称无效');
export const connectionInput = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  credential: z.string().trim().max(4096).refine(value => !/[\u0000-\u001f\u007f]/.test(value), '凭据格式无效').nullable().optional(),
}).strict();
export const claudeConnectionInput = connectionInput.extend({ authMode: z.enum(['api-key', 'bearer']).optional() });
const modelList = z.array(modelName).min(1).max(500);
export const modelCatalogInput = z.object({ model: modelName, models: modelList });
const modelInput = { model: modelName, models: modelList.optional() };
const hasDefaultModel = (input: { model: string; models?: string[] }) => !input.models || input.models.includes(input.model);
const defaultModelError = '默认模型必须在已选择的模型中';
export const agentHarnessInput = z.object({
  codex: connectionInput.extend(modelInput).refine(hasDefaultModel, defaultModelError).optional(),
  'claude-code': claudeConnectionInput.extend(modelInput).refine(hasDefaultModel, defaultModelError).optional(),
}).strict().refine(input => Boolean(input.codex || input['claude-code']), '至少启用一个执行引擎');

type StoredHarness = Omit<AgentHarnessConfig, 'hasCredential'> & {
  ciphertext?: string;
  // Old Codex model lists were build inputs only, not central runtime restrictions.
  explicitModels?: true;
  claudeModelAliases?: ModelSelection['claudeModelAliases'];
};
export interface StoredAgentHarnesses {
  harnesses: AgentHarnesses<StoredHarness>;
}

export type AgentModelDiscoveryInput = Omit<AgentModelDiscoveryRequest, 'kind' | 'agentId'>;

export function harnessModels(entry: Pick<AgentHarnessConfig, 'model' | 'models'>) {
  return entry.models ?? [entry.model];
}

export type AgentModelManifest = AgentHarnesses<{ model: string; models: string[] }>;
export const agentModelFile = 'models.json';

export function agentModelAsset(runtime?: StoredAgentHarnesses): AssetFile | undefined {
  if (!runtime) return;
  const config: AgentModelManifest = {};
  for (const kind of harnessKinds) {
    const entry = runtime.harnesses[kind];
    if (entry) config[kind] = { model: entry.model, models: harnessModels(entry) };
  }
  if (!Object.keys(config).length) return;
  return { path: agentModelFile, bytes: Buffer.from(JSON.stringify(config) + '\n'), executable: false };
}

export function sameClaudeConnection(a: StoredHarness, b: StoredHarness) {
  return a.endpoint === b.endpoint && (a.authMode ?? 'api-key') === (b.authMode ?? 'api-key') && a.ciphertext === b.ciphertext;
}
export const agentCodexProvider = (entry: StoredHarness) =>
  'cocell_agent_' + createHash('sha256').update(JSON.stringify([entry.endpoint, entry.ciphertext])).digest('hex');

const context = 'agent-harness-credential-v1';

function checkCredentialOrigin(endpoint: string, credential: string | null | undefined, old?: StoredHarness) {
  if (old?.ciphertext && credential !== null && !credential && new URL(endpoint).origin !== new URL(old.endpoint).origin)
    throw new HttpError(400, 'Endpoint 来源已变更，请输入新凭据或清除已保存的凭据');
}

export class AgentHarnessCredentials {
  constructor(private readonly crypto: SecretCrypto, private readonly discover: typeof discoverModelNames = discoverModelNames) {}

  private seal(kind: AgentKind, credential?: string | null, old?: StoredHarness) {
    return credential === null ? undefined : credential
      ? this.crypto.seal(kind, context, Buffer.from(credential)) : old?.ciphertext;
  }

  updateConnection(kind: AgentKind, input: AgentConnectionInput, old: StoredHarness): StoredHarness {
    const endpoint = harnessBaseUrl(kind, input.endpoint);
    const authMode = input.authMode ?? old.authMode;
    const changed = endpoint !== old.endpoint || (authMode ?? 'api-key') !== (old.authMode ?? 'api-key');
    if (changed && old.ciphertext && input.credential !== null && !input.credential)
      throw new HttpError(400, 'Endpoint 或认证方式已变更，请输入新凭据或清除已保存的凭据');
    return { ...old, endpoint, authMode, ciphertext: this.seal(kind, input.credential, old) };
  }

  configure(input: AgentHarnesses<AgentHarnessInput>, previous?: StoredAgentHarnesses): StoredAgentHarnesses {
    const validated = agentHarnessInput.parse(input);
    const harnesses: AgentHarnesses<StoredHarness> = {};
    for (const kind of harnessKinds) {
      const entry = validated[kind];
      if (!entry) continue;
      const old = previous?.harnesses[kind];
      const { model, credential } = entry;
      if (old?.explicitModels) {
        const previousModels = new Set(harnessModels(old));
        const nextModels = entry.models && new Set(entry.models);
        if (!previousModels.has(model) || nextModels && (previousModels.size !== nextModels.size ||
            [...nextModels].some(name => !previousModels.has(name))))
          throw new HttpError(409, '请在管理模型中修改启用范围');
      }
      const endpoint = harnessBaseUrl(kind, entry.endpoint);
      checkCredentialOrigin(endpoint, credential, old);
      const ciphertext = this.seal(kind, credential, old);
      const claude = kind === 'claude-code' ? validated[kind] : undefined;
      harnesses[kind] = { endpoint, model,
        ...(old?.explicitModels ? { models: harnessModels(old), explicitModels: true }
          : entry.models || claude ? { models: [...new Set(entry.models ?? [model])] } : {}),
        ...(claude ? { authMode: claude.authMode ?? old?.authMode ?? 'api-key' } : {}),
        ...(ciphertext ? { ciphertext } : {}),
        ...(old?.claudeModelAliases ? { claudeModelAliases: old.claudeModelAliases } : {}) };
    }
    return { harnesses };
  }

  migrate(defaults: AgentHarnesses<ModelSelection & { models?: string[] }>): StoredAgentHarnesses {
    const harnesses: AgentHarnesses<StoredHarness> = {};
    for (const kind of harnessKinds) {
      const entry = defaults[kind];
      if (!entry) continue;
      const { model, endpoint, authMode, apiKey, claudeModelAliases, models } = entry;
      harnesses[kind] = { model, endpoint: harnessBaseUrl(kind, endpoint), authMode, claudeModelAliases,
        ...(models || kind === 'claude-code' ? { models: [...new Set([model, ...(models ?? [])])] } : {}),
        ...(apiKey ? { ciphertext: this.crypto.seal(kind, context, Buffer.from(apiKey)) } : {}) };
    }
    return { harnesses };
  }

  async discoverModels(kind: AgentKind, input: AgentModelDiscoveryInput, previous?: StoredAgentHarnesses): Promise<string[]> {
    const old = previous?.harnesses[kind];
    const endpoint = harnessBaseUrl(kind, input.endpoint);
    const credential = input.credential === null ? null : input.credential?.trim();
    checkCredentialOrigin(endpoint, credential, old);
    const key = credential === null ? '' : credential || (old ? this.open(kind, old) : '');
    const claude = kind === 'claude-code';
    const models = await this.discover(endpoint, claude ? 'anthropic-messages' : 'responses', key,
      claude ? input.authMode ?? old?.authMode : undefined);
    return [...models].sort();
  }

  open(kind: AgentKind, entry: StoredHarness): string {
    if (!entry.ciphertext) return '';
    try { return this.crypto.open(kind, context, entry.ciphertext).toString('utf8'); }
    catch { throw new HttpError(500, 'Agent 凭据无法解密，请重新配置'); }
  }
}

export function publicHarnesses(runtime: StoredAgentHarnesses | undefined): AgentHarnesses<AgentHarnessConfig> | undefined {
  if (!runtime) return;
  const result: AgentHarnesses<AgentHarnessConfig> = {};
  for (const kind of harnessKinds) {
    const entry = runtime.harnesses[kind];
    if (entry) result[kind] = { endpoint: entry.endpoint, model: entry.model, authMode: entry.authMode, hasCredential: Boolean(entry.ciphertext),
      ...(entry.models ? { models: entry.models } : {}) };
  }
  return result;
}

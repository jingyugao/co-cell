import { createHash } from 'node:crypto';
import type { ThreadOptions } from '../../packages/agentcore/src/index.mjs';
import type { Session } from '../../protocol/types.js';
import { harnessBaseUrl } from '../shared-files/agent-harnesses.js';
import type { ModelSelection, ModelService } from './service.js';
import { isNativeCodexModel } from './native-codex.js';

/** Resolve the selected channel into a provider used directly by the Sandbox. */
export class DirectModelProvider {
  constructor(private models: Pick<ModelService, 'selection'>, private disableLegacyRetries = false,
    private projectSelection?: (session: Pick<Session, 'projectId' | 'sandbox' | 'settings' | 'agentKind'>, boxId?: string) => Promise<ModelSelection | undefined>) {}

  async threadOptions(session: Pick<Session, 'projectId' | 'sandbox' | 'settings' | 'agentKind'>, boxId?: string,
    storeCredential?: (provider: string, credential: string) => Promise<string>): Promise<Pick<ThreadOptions, 'model' | 'modelProvider' | 'providerConfig'>> {
    if (isNativeCodexModel(session.settings)) return { model: session.settings.model };
    return this.channelOptions(session, boxId, storeCredential);
  }

  // Central threads always need an explicit channel, even for a historical native model ID.
  async channelOptions(session: Pick<Session, 'projectId' | 'sandbox' | 'settings' | 'agentKind'>, boxId?: string,
    storeCredential?: (provider: string, credential: string) => Promise<string>): Promise<Pick<ThreadOptions, 'model' | 'modelProvider' | 'providerConfig'>> {
    const selected = this.projectSelection ? await this.projectSelection(session, boxId) : await this.models.selection(session.settings);
    if (!selected) return {};
    const endpoint = harnessBaseUrl('codex', selected.endpoint);
    const retryConfig = selected.channelId === 'legacy-default' && this.disableLegacyRetries
      ? { request_max_retries: 0, stream_max_retries: 0 } : {};
    // Loaded native threads retain their provider. Give each channel configuration
    // an immutable identity so an endpoint, key, or retry change can be detected on resume.
    const provider = selected.agentProvider ?? 'cocell_direct_' +
      createHash('sha256').update(JSON.stringify([selected.channelId, endpoint, selected.apiKey, retryConfig])).digest('hex');
    if (selected.installedAgent) return { model: selected.model, modelProvider: provider };
    let auth;
    if (selected.apiKey) {
      if (selected.agentProvider) {
        auth = { command: '/home/agent/.cocell-harness/bin/node',
          args: ['/home/agent/.cocell-harness/agent-cli.mjs', 'codex-auth', provider] };
      } else {
        if (!storeCredential) throw new Error('Sandbox credential storage is unavailable');
        auth = { command: '/bin/cat', args: [await storeCredential(provider, selected.apiKey)] };
      }
    }
    return { model: selected.model, modelProvider: provider, providerConfig: {
      [`model_providers.${provider}`]: { name: provider, base_url: endpoint,
        wire_api: 'responses', supports_websockets: false, requires_openai_auth: false,
        ...(auth ? { auth } : {}),
        ...retryConfig },
    } };
  }
}

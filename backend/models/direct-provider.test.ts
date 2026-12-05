import assert from 'node:assert/strict';
import test from 'node:test';
import { DirectModelProvider } from './direct-provider.js';
import type { ModelService, ModelSelection } from './service.js';

test('direct providers support channels without authentication and preserve legacy retry settings', async () => {
  const selected: ModelSelection = { model: 'm', modelEntryId: 'entry', channelId: 'legacy-default', endpoint: 'http://channel.invalid/v1/', apiKey: '' };
  const service = { selection: async () => selected } as unknown as ModelService;
  const options = await new DirectModelProvider(service, true).threadOptions({ settings: { model: 'm' } } as Parameters<DirectModelProvider['threadOptions']>[0]);
  const config = Object.values(options.providerConfig!)[0] as Record<string, unknown>;
  assert.equal(config.base_url, 'http://channel.invalid/v1');
  assert.equal(config.requires_openai_auth, false);
  assert.equal(config.experimental_bearer_token, undefined);
  assert.equal(config.request_max_retries, 0);
  assert.equal(config.stream_max_retries, 0);
});

test('unmanaged model configuration remains available when no channel is selected', async () => {
  const service = { selection: async () => undefined } as unknown as ModelService;
  assert.deepEqual(await new DirectModelProvider(service).threadOptions({ settings: { model: 'm' } } as Parameters<DirectModelProvider['threadOptions']>[0]), {});
});

test('an applied Agent provider passes an auth command to App Server with no credential in the config', async () => {
  const selected: ModelSelection = { model: 'm', modelEntryId: 'agent-codex', channelId: 'agent',
    endpoint: 'http://channel.invalid/v1', apiKey: 'fixture-model-token', agentProvider: 'cocell_agent_fixture' };
  const provider = new DirectModelProvider({ selection: async () => undefined }, false, async () => selected);
  const options = await provider.threadOptions({ settings: { model: 'm' } } as Parameters<DirectModelProvider['threadOptions']>[0]);
  assert.equal(options.modelProvider, selected.agentProvider);
  assert.doesNotMatch(JSON.stringify(options), /fixture-model-token/);
  const config = options.providerConfig!['model_providers.cocell_agent_fixture'];
  assert.deepEqual(config, {
    name: selected.agentProvider, base_url: selected.endpoint, wire_api: 'responses',
    requires_openai_auth: false, supports_websockets: false,
    auth: { command: '/home/agent/.cocell-harness/bin/node',
      args: ['/home/agent/.cocell-harness/agent-cli.mjs', 'codex-auth', selected.agentProvider] },
  });
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppConfig, Session, Settings } from '../../protocol/types.js';
import { createApp } from '../app.js';
import type { CentralRuntime } from '../execution/central.js';
import type { SandboxRuntime } from '../execution/container-runtime.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { SessionManager } from '../sessions/manager.js';
import { AgentHarnessCredentials } from '../shared-files/agent-harnesses.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';
import { AgentModels } from './agent-models.js';
import { centralChoice } from './central-codex.js';
import { DirectModelProvider } from './direct-provider.js';
import { nativeCodexModelId } from './native-codex.js';
import type { ModelService } from './service.js';

const native = (model: string) => ({ model, modelEntryId: nativeCodexModelId(model) });
const endpoint = 'https://fixture.invalid/v1';
const secrets = new SecretCrypto(Buffer.alloc(32, 1).toString('base64'));

test('central config, session creation, updates and provider binding use the same effective models', async () => {
  const projectId = crypto.randomUUID();
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/home/agent/workspace', model: 'sol',
    modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const directory = await mkdtemp(join(tmpdir(), 'central-models-'));
  const store = new MemoryWebStateStore();
  const at = new Date().toISOString();
  await store.saveProject({ id: projectId, name: 'Project', type: 1, requirementUrl: null,
    executionMode: 'sandbox', workingDirectory: defaults.workingDirectory, status: 'active', createdAt: at, updatedAt: at });
  const manager = new SessionManager(directory, defaults, store, { async close() {} } as SandboxRuntime);
  const legacy = {} as ModelService;
  let calls = 0;
  const credentials = new AgentHarnessCredentials(secrets, async (url, protocol, key) => {
    assert.equal(url, endpoint);
    assert.equal(protocol, 'responses');
    assert.equal(key, 'fixture-token');
    calls++;
    return ['sol', 'astra', 'channel-only'];
  });
  const runtime = credentials.configure({ codex: { model: 'sol', models: ['sol', 'retired'], endpoint, credential: 'fixture-token' },
    'claude-code': { model: 'claude-alias', endpoint } });
  let models = ['astra', 'sol', 'native-only'];
  const agents = new AgentModels(legacy, credentials, { projectRuntime: async () => ({ runtime }) }, () => true,
    async () => models.map(model => ({ model, isDefault: model === 'astra' })));
  manager.setAgentModels(agents);
  manager.setCentralRuntime({ includes: () => true, history: async () => ({ nativeId: null, turns: [] }) } as unknown as CentralRuntime);
  const app = createApp(manager, { defaults, capabilities: { claudeCode: true } } as AppConfig, ['localhost'],
    undefined, undefined, undefined, undefined, undefined, undefined, legacy, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, agents);
  const request = async (path: string, body?: unknown, status = 200) => {
    const result = await app.request(path, { headers: { host: 'localhost', 'Content-Type': 'application/json' },
      ...(body !== undefined && { method: path === '/api/sessions' ? 'POST' : 'PATCH', body: JSON.stringify(body) }) });
    const data = await result.json();
    assert.equal(result.status, status, JSON.stringify(data));
    return data;
  };
  try {
    await manager.init();
    const config = await request('/api/config?projectId=' + projectId) as AppConfig;
    assert.deepEqual(config.models, ['astra', 'sol']);
    assert.equal(config.defaults.model, 'sol');
    assert.equal(config.claudeModelOptions?.at(-1)?.model, 'claude-alias');
    const session = await request('/api/sessions', { projectId, settings: native('astra') }, 201) as Session;
    assert.equal(session.settings.modelEntryId, config.modelOptions![0].id);
    const provider = new DirectModelProvider(legacy, false, target => agents.selection(target, target.settings, 'resume'));
    const bound = await provider.channelOptions({ ...session, settings: { ...session.settings, ...native('astra') } },
      undefined, async (_, key) => { assert.equal(key, 'fixture-token'); return '/fixture'; });
    assert.equal(bound.model, 'astra');
    assert.ok(bound.modelProvider && bound.providerConfig?.['model_providers.' + bound.modelProvider]);
    assert.doesNotMatch(JSON.stringify(bound), /fixture-token/);
    for (const model of ['channel-only', 'native-only', 'retired']) {
      const error = await request('/api/sessions', { projectId, settings: native(model) }, 409);
      assert.equal(error.code, 'CODEX_MODEL_UNAVAILABLE');
    }
    const path = '/api/sessions/' + session.id;
    const updated = await request(path, { settings: native('sol') });
    assert.equal(updated.settings.modelEntryId, config.defaults.modelEntryId);
    models = ['sol'];
    await assert.rejects(provider.channelOptions(session), { code: 'CODEX_MODEL_UNAVAILABLE' });
    await request(path, { settings: native('astra') }, 409);
    assert.equal(calls, 1);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test('channel errors never enable stale models, frozen releases and Claude keep their own choices', async () => {
  let calls = 0;
  const credentials = new AgentHarnessCredentials(secrets, async () => {
    if (++calls === 1) throw new Error('private upstream error');
    return ['a'];
  });
  const runtime = credentials.configure({ codex: { model: 'pinned', endpoint }, 'claude-code': { model: 'alias', endpoint } });
  const agents = new AgentModels({} as ModelService, credentials, {
    projectRuntime: async id => ({ runtime, frozen: id === 'release' }),
  }, () => true, async () => [{ model: 'a', isDefault: true }]);
  const failed = await agents.config('live');
  assert.equal(failed.codexModelError?.code, 'CODEX_MODELS_UNAVAILABLE');
  assert.deepEqual(failed.modelOptions, []);
  assert.equal(failed.claudeDefaults?.model, 'alias');
  const recovered = await agents.config('live');
  assert.equal(recovered.defaults.model, '');
  assert.equal(recovered.modelOptions[0].model, 'a');
  assert.equal((await agents.config('release')).defaults.model, 'pinned');
  await assert.rejects(agents.selection({ projectId: 'release' }, native('a'), 'new'), { code: 'CODEX_MODEL_UNAVAILABLE' });
  runtime.harnesses.codex!.endpoint = 'https://other.invalid/v1';
  await Promise.all([agents.config('live'), agents.config('live')]);
  assert.equal(calls, 3);
  const a = recovered.modelOptions[0];
  assert.throws(() => centralChoice([a, { ...a, id: 'other' }], native('a'), false), { code: 'CODEX_MODEL_UNAVAILABLE' });
});

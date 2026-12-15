import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { HttpError } from '../../util/errors.js';
import { AgentProfiles } from '../shared-files/agent-profiles.js';
import { AgentRuntime } from '../shared-files/agent-runtime.js';
import { installAgentRoutes } from '../shared-files/agent-routes.js';
import type { AgentModelCatalog, AgentModelDefaults, AgentProfile } from '../../protocol/agent-profile-types.js';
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

test('central preferences use the live Agent catalog without changing builds or pinned session instructions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'central-preference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = new AgentHarnessCredentials(secrets, async (_url, _protocol, key) => {
    assert.equal(key, 'fixture-key');
    return ['sol', 'gpt-6.3-astra', 'channel-only'];
  });
  const profiles = new AgentProfiles(root, undefined, undefined, credentials);
  await profiles.init();
  const profile = await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { endpoint, model: 'sol', models: ['sol'], credential: 'fixture-key' },
    'claude-code': { endpoint, model: 'one', models: ['one', 'two'], credential: 'other-key', authMode: 'bearer' },
  } });
  const build = await profiles.profileRuntime(profile.id);
  const instructions = () => profiles.centralInstructions(profile.id, 'a'.repeat(64));
  const pinned = await instructions();
  const runtime = new AgentRuntime(profiles, async () => profile.id, 'node', credentials);
  let available = true;
  let duringRead: (() => Promise<void>) | undefined;
  const agents = new AgentModels({} as ModelService, credentials, runtime, id => id === 'central', async () => {
    if (!available) throw new Error('private network error');
    await duringRead?.();
    return ['sol', 'gpt-6.3-astra', 'native-only'].map(model => ({ model, isDefault: false }));
  });
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError && error.status === 409 ? 409 : 503));
  installAgentRoutes(app, profiles, agents);
  const path = '/api/agents/default/model-defaults';
  const get = async () => {
    const response = await app.request(path);
    assert.equal(response.status, 200);
    return response.json() as Promise<AgentModelDefaults>;
  };
  const put = async (kind: string, expectedRevision: string, model: string | null, status = 200) => {
    const response = await app.request(path + '/' + kind, { method: 'PUT', body: JSON.stringify({ expectedRevision, model }) });
    const text = await response.text();
    assert.equal(response.status, status, text);
    assert.doesNotMatch(text, /fixture-key|other-key|private network error/);
  };
  const before = await get();
  const listed = await (await app.request('/api/agents')).json();
  assert.equal(listed[0].centralDefaultsEnabled, true);
  const frozenId = crypto.randomUUID();
  await writeFile(join(profiles.root, 'profiles', frozenId + '.json'), JSON.stringify({
    ...profile, id: frozenId, release: { digest: 'sha256:' + profile.revision, harnessRevision: 'b'.repeat(64) },
  }));
  const frozenPath = '/api/agents/' + frozenId + '/model-defaults';
  assert.equal((await app.request(frozenPath)).status, 409);
  assert.equal((await app.request(frozenPath + '/codex', { method: 'PUT',
    body: JSON.stringify({ model: null, expectedRevision: before.revision }) })).status, 409);
  assert.deepEqual(before.engines.codex!.models, ['sol', 'gpt-6.3-astra']);
  await put('codex', before.revision, 'channel-only', 409);
  await put('codex', before.revision, 'gpt-6.3-astra');
  await put('claude-code', before.revision, 'two', 409);
  assert.equal((await agents.config('central')).defaults.model, 'gpt-6.3-astra');
  assert.equal((await agents.config('other')).defaults.model, 'sol');
  assert.equal((await agents.selection({ projectId: 'central' }, native('sol'), 'resume'))!.model, 'sol');
  const after = await get();
  assert.equal(after.engines.codex!.originalModel, 'sol');
  assert.equal(after.engines['claude-code']!.model, 'one');
  available = false;
  await put('codex', after.revision, 'sol', 503);
  await put('claude-code', after.revision, 'two');
  assert.equal((await agents.config('central')).claudeDefaults?.model, 'two');
  assert.deepEqual(await profiles.profileRuntime(profile.id), build);
  assert.equal((await profiles.get(profile.id)).revision, profile.revision);
  assert.equal(await instructions(), pinned);
  const current = await get();
  assert.ok(current.engines.codex!.error);
  await put('codex', current.revision, null);
  available = true;
  assert.equal((await agents.config('central')).defaults.model, 'sol');
  await assert.rejects(profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { endpoint, model: 'sol' },
  } }), /请先恢复/);
  await profiles.update('default', { name: 'New name', description: '' });
  assert.equal((await agents.config('central')).claudeDefaults?.model, 'two');

  // A concurrent preference update during channel discovery must win without losing the other engine.
  const { revision } = await get();
  duringRead = () => put('claude-code', revision, null);
  await put('codex', revision, 'gpt-6.3-astra', 409);
  assert.equal((await profiles.get(profile.id)).centralModelDefaults, undefined);
});

test('Agent model catalog verifies the saved channel, limits central sessions and rejects stale selections', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let upstream = ['a', 'b', 'c', 'channel-only'];
  let duringRead: (() => Promise<void>) | undefined;
  const credentials = new AgentHarnessCredentials(secrets, async (_url, protocol, key, mode) => {
    if (protocol === 'anthropic-messages') {
      assert.equal(key, 'fixture-claude');
      assert.equal(mode, 'bearer');
      return ['one', 'two'];
    }
    assert.equal(key, 'fixture-codex');
    await duringRead?.();
    if (upstream.includes('offline')) throw new Error('private failure');
    return upstream;
  });
  const profiles = new AgentProfiles(root, undefined, undefined, credentials);
  await profiles.init();
  const claude = { endpoint, model: 'one', authMode: 'bearer' as const };
  const original = await profiles.update('default', { name: 'Agent', description: '', harnesses: {
    codex: { endpoint, credential: 'fixture-codex', model: 'retired', models: ['retired'] },
    'claude-code': { ...claude, credential: 'fixture-claude' },
  } });
  const runtime = new AgentRuntime(profiles, async () => 'default', 'node', credentials);
  const agents = new AgentModels({} as ModelService, credentials, runtime, id => id === 'central',
    async () => ['a', 'b', 'c', 'native-only'].map(model => ({ model, isDefault: false })));
  const app = new Hono();
  app.onError((error, c) => c.json({}, error instanceof HttpError ? error.status as 400 : 500));
  installAgentRoutes(app, profiles, agents);
  const base = '/api/agents/default/models/';
  async function get(kind = 'codex'): Promise<AgentModelCatalog> {
    const response = await app.request(base + kind);
    assert.equal(response.status, 200);
    return response.json();
  }
  async function put(expectedRevision: string, models: string[], model: string, status = 200, kind = 'codex'): Promise<AgentProfile> {
    const response = await app.request(base + kind, { method: 'PUT', body: JSON.stringify({ expectedRevision, models, model }) });
    assert.equal(response.status, status);
    const text = await response.text();
    assert.doesNotMatch(text, /fixture-(codex|claude)|ciphertext/);
    return JSON.parse(text);
  }
  const live = await get();
  assert.deepEqual(live, { revision: live.revision, endpoint, models: upstream, compatible: ['a', 'b', 'c'],
    enabled: ['a', 'b', 'c'], explicit: false, model: 'retired' });
  await put(live.revision, ['a'], 'b', 400);
  await put(live.revision, ['channel-only'], 'channel-only', 409);
  const cached = await agents.config('central');
  upstream = [];
  assert.deepEqual((await get()).models, []);
  assert.deepEqual(await agents.config('central'), cached);
  upstream = ['offline'];
  await put(live.revision, ['a'], 'a', 503);
  assert.deepEqual(await agents.config('central'), cached);
  assert.deepEqual(await profiles.get('default'), original);
  upstream = ['a', 'b', 'c'];
  const first = await put(live.revision, ['a', 'b'], 'a');
  assert.deepEqual(first.harnesses?.['claude-code'], original.harnesses?.['claude-code']);
  assert.deepEqual((await agents.config('central')).modelOptions.map(option => option.model), ['a', 'b']);
  await assert.rejects(agents.selection({ projectId: 'central' }, native('c'), 'new'), { code: 'CODEX_MODEL_UNAVAILABLE' });
  const selected = await get();
  assert.equal(selected.explicit, true);
  const preferred = await put(selected.revision, ['b', 'a'], 'b');
  assert.equal(preferred.revision, first.revision);
  assert.equal(preferred.centralModelDefaults?.codex, 'b');
  assert.equal((await agents.config('other')).defaults.model, 'a');
  const beforeRace = await get();
  duringRead = async () => { await put(beforeRace.revision, ['two'], 'two', 200, 'claude-code'); };
  await put(beforeRace.revision, ['a'], 'a', 409);
  duringRead = undefined;
  assert.equal((await agents.config('central')).defaults.model, 'b');
  assert.equal((await agents.config('central')).claudeDefaults?.model, 'two');
  upstream = ['a', 'c'];
  const expired = await get();
  assert.deepEqual(expired.enabled, ['a', 'b']);
  await put(expired.revision, expired.enabled, 'a', 409);
  const narrowed = await put(expired.revision, ['a'], 'a');
  assert.equal(narrowed.centralModelDefaults, undefined);
  const patch = (models?: string[]) => profiles.update('default', { name: 'Agent', description: '',
    harnesses: { codex: { endpoint: endpoint + '/other', models, model: 'a' }, 'claude-code': { ...claude, model: 'two' } } });
  await assert.rejects(patch(['a', 'c']), /管理模型/);
  await patch();
  assert.deepEqual((await get()).enabled, ['a']);
  assert.deepEqual((await agents.config('central')).modelOptions.map(option => option.model), ['a']);
  assert.deepEqual((await get('claude-code')).enabled, ['two']);
});

test('installed Box native model IDs respect explicit Agent selections without restricting legacy sessions', async t => {
  const projectId = crypto.randomUUID();
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/home/agent/workspace', model: 'a',
    modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const directory = await mkdtemp(join(tmpdir(), 'box-catalog-'));
  const store = new MemoryWebStateStore();
  const at = new Date().toISOString();
  const sandbox = { id: 'box', template: 'base', status: 'ready' as const, workingDirectory: defaults.workingDirectory };
  await store.saveProject({ id: projectId, name: 'Project', type: 1, requirementUrl: null,
    executionMode: 'sandbox', workingDirectory: defaults.workingDirectory, status: 'active', sandbox, createdAt: at, updatedAt: at });
  let names = ['b', 'a'];
  let reads = 0, offline = false, paused = false;
  const manager = new SessionManager(directory, defaults, store, {
    async close() {}, async querySandbox() { return paused ? { ...sandbox, status: 'paused' } : sandbox; },
    async codexModels() {
      reads++;
      if (offline) throw new Error('unavailable');
      return names.map(model => ({ model, isDefault: model === 'b' }));
    },
  } as unknown as SandboxRuntime);
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const legacy = {} as ModelService;
  const credentials = new AgentHarnessCredentials(secrets, async () => names);
  const runtime = credentials.configure({ codex: { model: 'a', models: ['a'], endpoint } });
  const agents = new AgentModels(legacy, credentials, { projectRuntime: async () => ({ runtime, installed: true }) });
  manager.setAgentModels(agents);
  const app = createApp(manager, { defaults, capabilities: {} } as AppConfig, ['localhost'], undefined,
    undefined, undefined, undefined, undefined, undefined, legacy, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, agents);
  await manager.init();
  const get = async () => (await app.request('/api/config?projectId=' + projectId, { headers: { host: 'localhost' } })).json();
  const submit = async (settings?: Partial<Settings>, id?: string) => app.request('/api/sessions' + (id ? '/' + id : ''), {
    headers: { host: 'localhost', 'Content-Type': 'application/json' }, method: id ? 'PATCH' : 'POST',
    body: JSON.stringify({ ...(!id && { projectId }), settings }),
  });
  assert.deepEqual((await get()).models, names);
  const old = await submit(native('b'));
  assert.equal(old.status, 201);
  const oldId = (await old.json()).id;
  runtime.harnesses.codex!.explicitModels = true;
  assert.deepEqual((await get()).models, ['a']);
  assert.equal((await submit(native('b'))).status, 400);
  reads = 0;
  const allowed = await submit(native('a'));
  assert.equal(allowed.status, 201);
  assert.equal(reads, 1);
  assert.equal((await submit(native('b'), (await allowed.json()).id)).status, 400);
  const agent = { model: 'a', modelEntryId: 'agent-codex' };
  assert.equal((await submit(agent)).status, 201);
  assert.equal((await submit()).status, 201);
  names = ['b'];
  const empty = await get();
  assert.deepEqual(empty.models, []);
  assert.equal(empty.defaults.model, '');
  assert.equal(empty.capabilities.codex, false);
  assert.equal(empty.codexModelError.code, 'CODEX_MODEL_UNAVAILABLE');
  assert.equal((await submit()).status, 409);
  for (const input of [agent, { model: 'a' }, native('a')]) {
    assert.equal((await submit(input)).status, 400);
    assert.equal((await submit(input, oldId)).status, 400);
  }
  names = [];
  assert.equal((await submit()).status, 409);
  offline = true;
  const unavailable = await get();
  assert.equal(unavailable.codexModelError.code, 'CODEX_MODELS_UNAVAILABLE');
  assert.equal(unavailable.capabilities.codex, false);
  assert.equal((await submit()).status, 503);
  assert.equal((await submit(agent, oldId)).status, 503);
  // A paused Box keeps its pinned Agent choices without reading the native model list.
  paused = true;
  reads = 0;
  assert.deepEqual((await get()).models, ['a']);
  assert.equal((await submit()).status, 201);
  assert.equal((await submit(native('a'))).status, 503);
  assert.equal(reads, 0);
  paused = offline = false;
  runtime.harnesses.codex!.models = ['a', 'b'];
  names = ['b'];
  const fallback = await get();
  assert.equal(fallback.defaults.model, 'b');
  const created = await submit();
  assert.equal(created.status, 201);
  assert.equal((await created.json()).settings.modelEntryId, fallback.defaults.modelEntryId);
});

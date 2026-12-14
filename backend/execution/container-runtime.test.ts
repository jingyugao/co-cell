import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SandboxLifecycle, type SandboxProvider } from '@co-cell/sandbox';
import { ContainerCodexRuntime } from './container-runtime.js';
import type { ProjectSandboxes } from '../sandboxes/project-sandboxes.js';
import type { AppConfig, Session } from '../../protocol/types.js';
import type { SandboxState } from '../../protocol/sandbox-types.js';
import { AppServerReader } from './app-server-reader.js';
import { CodexAppServerClient } from '../../packages/agentcore/src/index.mjs';
import { permissionModes } from '../../protocol/permission-modes.js';
import { createApp } from '../app.js';
import { RuntimeLog } from '../infra/diagnostics/runtime-log.js';
import type { SandboxInventoryReader } from '../sandboxes/inventory.js';
import { SessionManager } from '../sessions/manager.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';

test('managed Codex permissions reach thread setup and override an existing turn policy', async t => {
  const resumed: Array<Record<string, unknown>> = [];
  t.mock.method(CodexAppServerClient.prototype, 'connect', async () => {});
  t.mock.method(CodexAppServerClient.prototype, 'request', async (method: string, params: Record<string, unknown>) => {
    assert.equal(method, 'thread/resume');
    resumed.push(params);
    return { thread: { id: 'same-thread' } };
  });
  const reader = new AppServerReader(async () => ({ url: 'ws://test' }), error => assert.fail(String(error)));
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: '', appServerReader: reader,
    paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false });
  t.mock.method(runtime as any, 'acquire', async () => ({ metadata: { id: 'box-one' } }));
  t.mock.method(runtime as any, 'prepareEnvironment', async () => {});
  const cases = [undefined, ...permissionModes.codex, 'unsupported' as const];
  const readOnly = { type: 'readOnly', networkAccess: false };
  const workspaceWrite = { type: 'workspaceWrite', writableRoots: [], networkAccess: false,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  const fullAccess = { type: 'dangerFullAccess' };
  const modes = ['danger-full-access', 'danger-full-access', 'read-only', 'workspace-write', 'danger-full-access', 'danger-full-access'];
  const policies = [undefined, fullAccess, readOnly, workspaceWrite, fullAccess, fullAccess];
  try {
    for (const [i, permissionMode] of cases.entries()) {
      const session = { threadId: 'same-thread', settings: { workingDirectory: '/workspace',
        model: 'fixture', webSearchMode: 'disabled', permissionMode } } as Session;
      const prepared = await runtime.prepareNativeSession(session, new AbortController().signal, async () => {});
      assert.equal(prepared.threadId, 'same-thread');
      assert.equal(prepared.threadOptions.sandbox, modes[i]);
      assert.equal(prepared.threadOptions.approvalPolicy, 'never');
      assert.equal(prepared.threadOptions.config['sandbox_workspace_write.network_access'], modes[i] === 'danger-full-access');
      assert.deepEqual(resumed.at(-1), { ...prepared.threadOptions, threadId: 'same-thread', excludeTurns: true });
      assert.deepEqual(prepared.turnOptions.sandboxPolicy, policies[i]);
      assert.equal(prepared.turnOptions.approvalPolicy, policies[i] ? 'never' : undefined);
    }
  } finally { await runtime.close(); }
});

test('Codex connection and turn submission reject provider conflicts without rebinding the session', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-provider-conflict-'));
  const logDirectory = join(directory, 'logs');
  const logger = new RuntimeLog({ directory: logDirectory });
  const methods: string[] = [];
  let selectedProvider = 'selected';
  let resumedId = 'original';
  t.mock.method(CodexAppServerClient.prototype, 'connect', async () => {});
  t.mock.method(CodexAppServerClient.prototype, 'request', async (method: string, params: { threadId: string }) => {
    methods.push(method);
    if (method === 'thread/fork') return { thread: { id: 'implicit-fork' }, modelProvider: selectedProvider };
    assert.equal(method, 'thread/resume');
    assert.equal(params.threadId, 'original');
    return { thread: { id: resumedId }, modelProvider: 'original-provider' };
  });
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider, logger,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: '',
    paths: { root: '/workspace', node: '/node' }, appServer: async () => ({ url: 'ws://test' }),
    prepareRemote: async () => false, resolveModel: async () => ({ modelProvider: selectedProvider }),
  });
  t.mock.method(runtime as any, 'acquire', async () => ({ sandbox: {}, metadata: { id: 'box-one' } }));
  t.mock.method(runtime as any, 'prepareEnvironment', async () => {});
  t.mock.method(runtime, 'querySandbox', async (value: SandboxState) => ({ ...value, status: 'ready' }));
  const state = new MemoryWebStateStore();
  const now = new Date().toISOString();
  const session: Session = { id: 'session-one', projectId: 'project-one', threadId: 'original', title: 'Test', status: 'idle', turns: [], archivedAt: null,
    createdAt: now, updatedAt: now, startedAt: now,
    settings: { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test', modelReasoningEffort: 'low',
      sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true },
  };
  const manager = new SessionManager(directory, session.settings, state, runtime);
  try {
    await state.saveProject({ id: 'project-one', name: 'Test', requirementUrl: null, status: 'active', executionMode: 'sandbox',
      workingDirectory: '/workspace', createdAt: now, updatedAt: now,
      sandbox: { id: 'box-one', template: 'test', status: 'ready', workingDirectory: '/workspace' } });
    await state.saveSession(session);
    await manager.init();
    const app = createApp(manager, { defaults: session.settings } as AppConfig, ['localhost'], {} as SandboxInventoryReader);
    const post = (path: string, body?: object) => app.request(`/api/sessions/${session.id}/${path}`, {
      method: 'POST', headers: { Host: 'localhost', 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    for (const path of ['connection', 'turns']) {
      const response = await post(path, path === 'turns' ? { prompt: 'should not be sent' } : undefined);
      const { error, ...detail } = await response.json();
      assert.equal(response.status, 409, error);
      assert.match(error, /"original".*"selected".*"original-provider"/);
      assert.deepEqual(detail, { code: 'CODEX_THREAD_PROVIDER_MISMATCH', threadId: 'original',
        expectedProvider: 'selected', actualProvider: 'original-provider' });
      assert.equal((await state.getSession(session.id))?.threadId, 'original');
    }
    assert.deepEqual(methods, ['thread/resume', 'thread/resume']);
    selectedProvider = 'original-provider';
    const resumed = await post('connection');
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json()).threadId, 'original');
    resumedId = 'unexpected-thread';
    assert.equal((await post('connection')).status, 502);
    assert.equal((await state.getSession(session.id))?.threadId, 'original');

    await logger.flush();
    const [file] = await readdir(logDirectory);
    const entries = (await readFile(join(logDirectory, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(entries.length, 2);
    for (const { timestamp, ...entry } of entries) {
      assert.ok(Number.isFinite(Date.parse(timestamp)));
      assert.deepEqual(entry, { event: 'session.thread_provider_mismatch', sessionId: session.id, projectId: session.projectId, sandboxId: 'box-one',
        sourceThreadId: 'original', targetThreadId: null, reason: 'CODEX_THREAD_PROVIDER_MISMATCH',
        expectedProvider: 'selected', actualProvider: 'original-provider' });
    }
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test('turns reuse the read transport and keep native success when remote usage cleanup fails', async t => {
  let connects = 0, releases = 0;
  t.mock.method(CodexAppServerClient.prototype, 'connect', async () => { connects++; });
  t.mock.method(CodexAppServerClient.prototype, 'request', async () => ({ thread: { id: 'thread-one' } }));
  t.mock.method(CodexAppServerClient.prototype, 'turnStart', async function (this: CodexAppServerClient) {
    this.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-one', turn: { id: 'native-one', status: 'completed' } } });
    return { turn: { id: 'native-one' } };
  });
  const reader = new AppServerReader(async () => ({ url: 'ws://test' }), error => assert.fail(String(error)));
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: '', appServerReader: reader,
    appServer: async () => ({ url: 'ws://test' }),
    paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false });
  // Keep real execution/stream/cleanup behavior; isolate provider setup.
  t.mock.method(runtime as any, 'acquire', async () => ({ metadata: { id: 'box-one' },
    releaseRemote: async () => { releases++; throw new Error('remote cleanup failed'); } }));
  t.mock.method(runtime as any, 'prepareEnvironment', async () => {});
  const session = { threadId: 'thread-one', settings: { workingDirectory: '/workspace' } } as Session;
  try {
    await reader.read('box-one', async () => {});
    for (let index = 0; index < 2; index++) {
      const events = [];
      for await (const event of runtime.run(session, { id: `turn-${index}`, prompt: 'hello', images: [], status: 'running', items: [], startedAt: new Date().toISOString() },
        new AbortController().signal, async () => {})) events.push(event);
      assert.equal(events.at(-1)?.type, 'turn.completed');
    }
    assert.equal(connects, 1);
    assert.equal(releases, 2);
  } finally { await runtime.close(); }
});

test('history surfaces Cellbox BUSY and redacts secrets without a local maintenance fence', async () => {
  const reader = new AppServerReader(async () => { throw Object.assign(new Error('Cellbox BUSY test-secret'), { code: 'BUSY' }); }, () => {});
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: 'test-secret', appServerReader: reader,
    paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false });
  const release = await reader.extension.pre!({ action: 'checkpoint', resourceKey: 'p', sandboxId: 'box-one' });
  const session = { threadId: 'thread-one', sandbox: { id: 'box-one' } } as Session;
  try {
    for (const request of [() => runtime.history(session), () => runtime.subagents(session)]) {
      await assert.rejects(request(), error => error instanceof Error && 'code' in error && error.code === 'BUSY' && !error.message.includes('test-secret'));
    }
  } finally { release?.(); await runtime.close(); }
});

test('interrupt sends a remote native turn interruption without recovering the turn', async () => {
  let address: unknown;
  let rpc: unknown;
  const reader = {
    read: async (sandboxId: string, action: (client: { turnInterrupt(params: unknown): Promise<void> }) => Promise<void>) => {
      address = sandboxId;
      return action({ turnInterrupt: async params => { rpc = params; } });
    },
    close: async () => {},
  } as unknown as AppServerReader;
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: 'test-secret', appServerReader: reader,
    paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false });

  await runtime.interrupt({ threadId: 'thread-one', sandbox: { id: 'box-one' } } as Session,
    { id: 'turn-one', nativeTurnId: 'native-turn-one' } as Session['turns'][number]);

  assert.equal(address, 'box-one');
  assert.deepEqual(rpc, { threadId: 'thread-one', turnId: 'native-turn-one' });
  await runtime.close();
});

test('health verification checks the mounted App Server without executing in the Box', async () => {
  let probes = 0;
  const reader = { waitUntilReady: async () => { probes++; throw new Error('probe failed'); } } as unknown as AppServerReader;
  const provider = {
    getInfo: async () => ({ sandboxId: 'box-one', state: 'running', metadata: { ownerKey: 'project:one' } }),
    connect: async () => { assert.fail('health verification must not resume a box'); },
    connectForSetup: async () => { assert.fail('health verification must not execute in the box'); },
  } as unknown as SandboxProvider;
  const runtime = new ContainerCodexRuntime({ provider, sandboxes: {} as ProjectSandboxes, apiKey: '',
    paths: { root: '/workspace', node: '/node' }, appServer: async () => ({ url: 'ws://test' }), appServerReader: reader,
    prepareRemote: async () => { assert.fail('health verification must not initialize or distribute configuration'); },
  });
  await assert.rejects(runtime.verifySandbox({ id: 'box-one', ownerKey: 'project:other', template: 'image', status: 'starting', workingDirectory: '/workspace' }, 50), /所有者不匹配/);
  await assert.rejects(runtime.verifySandbox({ id: 'box-one', template: 'image', status: 'starting', workingDirectory: '/workspace' }, 50), /probe failed/);
  assert.equal(probes, 1);
});

test('explicit resume waits for Guest and App Server ports without a readiness probe', async () => {
  let calls = 0;
  const events: string[] = [];
  const provider = {
    async resume(id, options) {
      calls++;
      assert.equal(id, 'resume-box');
      assert.deepEqual(options?.waitPorts, [40000, 4500]);
      options?.onProgress?.({ stage: 'ports_listening', sandboxId: id, waitPorts: options.waitPorts });
    },
    async getInfo() { assert.fail('resume must not wait on an additional health query'); },
  } satisfies Partial<SandboxProvider>;
  const runtime = new ContainerCodexRuntime({ provider: provider as unknown as SandboxProvider,
    sandboxes: { refresh: async () => {} } as unknown as ProjectSandboxes, apiKey: '',
    paths: { root: '/workspace', node: '/node' },
    prepareRemote: async () => { assert.fail('resume must not prepare the environment'); },
  });
  await runtime.resume({ id: 'project', projectId: 'project', updatedAt: new Date().toISOString(), settings: { workingDirectory: '/workspace' },
    sandbox: { id: 'resume-box', template: 'test', workingDirectory: '/workspace', status: 'paused' } }, undefined,
    event => { events.push(event.stage); });
  assert.equal(calls, 1);
  assert.deepEqual(events, ['ports_listening']);
});

test('Connector resume waits for both engines after provisioning and release invokes Box revocation hooks', async () => {
  const calls: string[] = [];
  const lifecycle = new SandboxLifecycle([{ name: 'runtime-config', async post({ action }) { calls.push(action); } }]);
  const provider = {
    async resume(_id, options) {
      assert.deepEqual(options?.waitPorts, [40000]);
      calls.push('guest');
    },
    async release(sandboxId) {
      calls.push('release');
      return { sandboxId, startedAt: new Date(0), state: 'unknown', metadata: { phase: 'deleted' } };
    },
  } satisfies Partial<SandboxProvider>;
  const runtime = new ContainerCodexRuntime({ provider: provider as unknown as SandboxProvider,
    sandboxes: { refresh: async () => {}, lifecycle } as unknown as ProjectSandboxes,
    apiKey: '', paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false,
    appServerReader: { waitUntilReady: async () => { calls.push('codex'); }, closeIdle: async () => {} } as unknown as AppServerReader,
    connector: {
      binding: async boxId => ({ boxId, projectId: 'project', boxGeneration: 2, runtimeId: 'runtime' }),
      waitClaude: async () => { calls.push('claude'); },
    },
  });
  const target = { id: 'project', projectId: 'project', updatedAt: new Date().toISOString(), settings: { workingDirectory: '/workspace' },
    sandbox: { id: 'box-one', template: 'test', workingDirectory: '/workspace', status: 'paused' as const } };
  await runtime.resume(target);
  assert.deepEqual(calls, ['guest', 'resume', 'codex', 'claude']);
  assert.equal((await runtime.release(target)).phase, 'deleted');
  assert.deepEqual(calls.slice(-2), ['release', 'destroy']);
});

test('native preview access releases remote usage once on close or failed acquisition', async t => {
  let releases = 0;
  let fail = false;
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: '',
    paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false,
    serviceAccess: async (id, port) => {
      assert.equal(id, 'preview-box'); assert.equal(port, 8080);
      if (fail) throw new Error('service access failed');
      return { url: 'http://localhost:8080/internal/', headers: { 'X-Cellbox-Client-ID': 'internal' } };
    },
  });
  t.mock.method(runtime as any, 'acquire', async () => ({ sandbox: { sandboxId: 'preview-box' },
    metadata: { id: 'preview-box' }, releaseRemote: async () => { releases++; } }));
  const target = { id: 'project', updatedAt: new Date().toISOString(), settings: { workingDirectory: '/workspace' } };
  const access = await runtime.openServiceAccess(target, 8080, new AbortController().signal);
  assert.equal(releases, 0);
  assert.equal(access.url, 'http://localhost:8080/internal/');
  await access.release(); await access.release();
  assert.equal(releases, 1);
  fail = true;
  await assert.rejects(runtime.openServiceAccess(target, 8080, new AbortController().signal), /service access failed/);
  assert.equal(releases, 2);
  await runtime.close();
});

test('legacy service proxy preserves compression headers alongside raw compressed bytes', async t => {
  const { createServer } = await import('node:http');
  const { gzipSync } = await import('node:zlib');
  const bytes = gzipSync('legacy preview content');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': String(bytes.length) });
    res.end(bytes);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as import('node:net').AddressInfo).port;
  let releases = 0;
  const runtime = new ContainerCodexRuntime({ provider: {} as SandboxProvider,
    sandboxes: { close: async () => {} } as unknown as ProjectSandboxes, apiKey: '',
    paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false,
    serviceAccess: async () => ({ url: `http://127.0.0.1:${port}/`, headers: {} }),
  });
  t.mock.method(runtime as any, 'acquire', async () => ({ sandbox: { sandboxId: 'preview-box' },
    metadata: { id: 'preview-box' }, releaseRemote: async () => { releases++; } }));
  try {
    const response = await runtime.service({ id: 'project', updatedAt: new Date().toISOString(), settings: { workingDirectory: '/workspace' } },
      port, '/gzip', new Request('https://cocell.example.test/gzip'));
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    assert.equal(response.headers.get('content-length'), String(bytes.length));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(releases, 1);
  } finally { await runtime.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('central resume waits for Guest, reconciles the release and verifies only exec-server', async () => {
  const calls: string[] = [];
  const lifecycle = new SandboxLifecycle([{ name: 'runtime-config', async post({ action }) { calls.push(action); } }]);
  const provider = { async resume(_id, options) {
    assert.deepEqual(options?.waitPorts, [40000]);
    calls.push('guest');
  } } satisfies Partial<SandboxProvider>;
  const runtime = new ContainerCodexRuntime({ provider: provider as unknown as SandboxProvider,
    sandboxes: { refresh: async () => {}, lifecycle } as unknown as ProjectSandboxes,
    apiKey: '', paths: { root: '/workspace', node: '/node' }, prepareRemote: async () => false,
    centralRuntime: id => id === 'project', verifyCentral: async id => { calls.push(id); },
    appServerReader: { waitUntilReady: assert.fail } as unknown as AppServerReader,
  });
  await runtime.resume({ id: 'project', projectId: 'project', updatedAt: new Date().toISOString(), settings: { workingDirectory: '/workspace' },
    sandbox: { id: 'box-one', template: 'test', workingDirectory: '/workspace', status: 'paused' } });
  assert.deepEqual(calls, ['guest', 'resume', 'box-one']);
});

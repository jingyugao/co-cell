import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';
import test from 'node:test';
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SandboxLifecycle } from '@co-cell/sandbox';
import type { CellboxSandboxProvider } from '../../packages/sandbox/src/providers/cellbox/index.js';
import { CellboxError } from '../../packages/sandbox/src/providers/cellbox/index.js';
import type { SecretService } from '../secrets/service.js';
import { selectedExecution } from './central-runtime.js';
import { SandboxRuntimeConfig } from './runtime-config.js';
import type { BoxConnectorRuntime } from '../host-runtimes/box-runtime.js';
import type { BoxCredential, BoxRoute } from '../../protocol/cellbox-connector.mjs';

function fixture(batch = false) {
  let generation = 1;
  let registeredGeneration = 1;
  let publications = 0;
  const acknowledgements = new Map<string, Record<string, string>>();
  const writes: Array<{ slot: string; bytes: string }> = [];
  const batches: string[][] = [];
  const repository = {
    runtime: async () => ({ projectId: 'project-one', generation: registeredGeneration }),
    runtimeConfig: async (boxId: string, gen: number) => ({ ...acknowledgements.get(`${boxId}:${gen}`) }),
    markRuntimeConfig: async (boxId: string, gen: number, slot: string, digest: string) => {
      const key = `${boxId}:${gen}`;
      acknowledgements.set(key, { ...acknowledgements.get(key), [slot]: digest });
    },
    markRuntimeConfigs: async (boxId: string, gen: number, digests: Record<string, string>) => {
      const key = `${boxId}:${gen}`;
      acknowledgements.set(key, { ...acknowledgements.get(key), ...digests });
    },
    forgetRuntime: async (boxId: string) => { for (const key of acknowledgements.keys()) if (key.startsWith(`${boxId}:`)) acknowledgements.delete(key); },
  };
  const provider = { client: {
    getBox: async () => ({ phase: 'running', generation, capabilities: { protectedTools: true, credentialBatch: batch, mountedDebugHome: true } }),
    writeCredential: async (_id: string, slot: string, bytes: Uint8Array) => { writes.push({ slot, bytes: Buffer.from(bytes).toString() }); },
    writeCredentials: async (_id: string, gen: number, slots: Record<string, Uint8Array>) => {
      if (gen !== generation) throw new CellboxError('STALE_GENERATION', 'Runtime changed');
      batches.push(Object.keys(slots));
      for (const [slot, bytes] of Object.entries(slots)) writes.push({ slot, bytes: Buffer.from(bytes).toString() });
    },
  } } as unknown as CellboxSandboxProvider;
  const secrets = { repository, homes: {}, publishHome: async () => { publications++; }, registerRuntime: async (_id: string, projectId: string, gen: number) => {
    assert.equal(projectId, 'project-one'); registeredGeneration = gen; return `runtime-${gen}`;
  }, runtimeCatalogToken: () => undefined, runtimeBootstrapToken: (boxId: string) => 'bootstrap-' + boxId } as unknown as SecretService;
  const options = { provider, secrets, toolBrokerUrl: 'http://broker.example.test' };
  const lifecycle = () => new SandboxLifecycle([new SandboxRuntimeConfig(options).extension]);
  const reconcile = (host = lifecycle()) => host.run({ action: 'reconcile', resourceKey: 'project:project-one', sandboxId: 'box-one' }, async () => {});
  return { provider, options, lifecycle, reconcile, acknowledgements, writes, batches,
    setGeneration: (value: number) => { generation = value; }, publications: () => publications };
}

test('lifecycle publishes only native HOME descriptors and durable acknowledgements deduplicate restarts', async () => {
  const fake = fixture(true);
  await fake.lifecycle().run({ action: 'create', resourceKey: 'project:project-one', sandboxId: 'box-one' }, async () => {});
  assert.deepEqual(JSON.parse(fake.writes[0].bytes), { mode: 'home', boxId: 'box-one', url: fake.options.toolBrokerUrl });
  await fake.reconcile();
  assert.equal(fake.writes.length, 1);
  fake.options.toolBrokerUrl = 'http://new-broker.example.test';
  await fake.lifecycle().run({ action: 'restore', resourceKey: 'project:project-one', sandboxId: 'box-one' }, async () => {});
  assert.equal(JSON.parse(fake.writes[1].bytes).url, fake.options.toolBrokerUrl);
  fake.setGeneration(2);
  await fake.reconcile();
  assert.equal(fake.writes.length, 2);
  assert.equal(fake.acknowledgements.has('box-one:2'), false, 'Keep the stable provisioning revision');
  assert.deepEqual(fake.batches, [['cocell_tool_runtime'], ['cocell_tool_runtime']]);
  await fake.lifecycle().run({ action: 'destroy', resourceKey: 'project:project-one', sandboxId: 'box-one' }, async () => {});
  assert.equal(fake.acknowledgements.size, 0);
  assert.equal(fake.publications(), 0, 'Sandbox lifecycle must not rewrite shared CLI files');
});

test('runtime credentials require a Sandbox with mounted HOME support', async () => {
  const fake = fixture();
  fake.provider.client.getBox = async () => ({ phase: 'running', generation: 1, capabilities: { protectedTools: true } }) as never;
  await assert.rejects(fake.reconcile(), error => error instanceof Error &&
    (error as Error & { cause?: Error }).cause?.message === 'Mounted HOME credentials are required; rebuild the Sandbox with a current Cellbox image');
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.publications(), 0);
});

test('cold rebuild restores a lost native HOME descriptor while retaining its provisioning revision', async () => {
  const fake = fixture(true);
  await fake.reconcile();
  const descriptor = fake.writes[0].bytes;
  fake.setGeneration(2);
  await fake.reconcile();
  assert.equal(fake.writes.length, 1, 'Ordinary reconnect keeps deduplication');
  await fake.lifecycle().run({ action: 'reconcile', resourceKey: 'project:project-one', sandboxId: 'box-one',
    metadata: { restoreRuntimeConfig: 'true' } }, async () => {});
  assert.equal(fake.writes.length, 2);
  assert.equal(fake.writes[1].bytes, descriptor);
  assert.equal(fake.acknowledgements.has('box-one:2'), false);
  assert.equal(fake.publications(), 0);
});

test('archive OSS slots remain independent from native HOME credentials and retry only unacknowledged slots', async () => {
  const fake = fixture();
  const originalWrite = fake.provider.client.writeCredential.bind(fake.provider.client);
  let fail = true;
  fake.provider.client.writeCredential = async (id, slot, bytes) => {
    if (slot === 'cocell_oss_secret_key' && fail) { fail = false; throw new Error('transport failed'); }
    await originalWrite(id, slot, bytes);
  };
  await fake.reconcile();
  await assert.rejects(new SandboxRuntimeConfig(fake.options).ensureArchiveCredentials('box-one'), /transport failed/);
  assert.deepEqual(fake.writes.map(write => write.slot), ['cocell_tool_runtime', 'cocell_oss_access_key']);
  await new SandboxRuntimeConfig(fake.options).ensureArchiveCredentials('box-one');
  assert.deepEqual(fake.writes.map(write => write.slot), ['cocell_tool_runtime', 'cocell_oss_access_key', 'cocell_oss_secret_key']);
});

test('archive OSS slots batch when supported and a failed batch is retried without acknowledgement', async () => {
  const fake = fixture(true);
  await fake.reconcile();
  const write = fake.provider.client.writeCredentials.bind(fake.provider.client);
  let fail = true;
  fake.provider.client.writeCredentials = async (id, generation, slots) => {
    if (Object.keys(slots).some(slot => slot.startsWith('cocell_oss_')) && fail) { fail = false; throw new CellboxError('UNKNOWN_OUTCOME', 'Interrupted batch'); }
    return write(id, generation, slots);
  };
  const runtime = new SandboxRuntimeConfig(fake.options);
  await assert.rejects(runtime.ensureArchiveCredentials('box-one'), /Interrupted batch/);
  assert.deepEqual(Object.keys(fake.acknowledgements.get('box-one:1')!), ['cocell_tool_runtime']);
  await runtime.ensureArchiveCredentials('box-one');
  assert.deepEqual(fake.batches.at(-1), ['cocell_oss_access_key', 'cocell_oss_secret_key']);
});

test('a stale credential batch cannot activate a Sandbox', async () => {
  const fake = fixture(true);
  fake.provider.client.writeCredentials = async () => { throw new CellboxError('STALE_GENERATION', 'Runtime changed'); };
  let activated = false;
  await assert.rejects(fake.lifecycle().run({ action: 'activate', resourceKey: 'project:project-one', sandboxId: 'box-one' },
    async () => { activated = true; }), /runtime-config pre failed/);
  assert.equal(activated, false);
  assert.equal(fake.acknowledgements.size, 0);
});

test('a generation change during delivery is not acknowledged and activation waits for setup', async () => {
  const fake = fixture();
  const originalWrite = fake.provider.client.writeCredential.bind(fake.provider.client);
  fake.provider.client.writeCredential = async (id, slot, bytes) => {
    await originalWrite(id, slot, bytes);
    fake.setGeneration(2);
  };
  let activated = false;
  await assert.rejects(fake.lifecycle().run({ action: 'activate', resourceKey: 'project:project-one', sandboxId: 'box-one' },
    async () => { activated = true; }), /runtime-config pre failed/);
  assert.equal(activated, false);
  assert.equal(fake.acknowledgements.size, 0);
  fake.provider.client.writeCredential = originalWrite;
  await fake.reconcile();
  assert.deepEqual(JSON.parse(fake.writes[1].bytes), { mode: 'home', boxId: 'box-one', url: fake.options.toolBrokerUrl });
  assert.equal(fake.acknowledgements.has('box-one:2'), false);
});

test('an aborted queued runtime configuration never starts after the active one finishes', async () => {
  const fake = fixture();
  const runtime = new SandboxRuntimeConfig(fake.options);
  const lifecycle = new SandboxLifecycle([runtime.extension]);
  let releaseRead!: () => void, enteredRead!: () => void;
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  const entered = new Promise<void>(resolve => { enteredRead = resolve; });
  const getBox = fake.provider.client.getBox.bind(fake.provider.client);
  let reads = 0;
  fake.provider.client.getBox = async (id, signal) => {
    if (++reads === 1) { enteredRead(); await readGate; }
    return getBox(id, signal);
  };
  try {
    const first = lifecycle.run({ action: 'reconcile', resourceKey: 'project:project-one', sandboxId: 'box-one' }, async () => {});
    await entered;
    const controller = new AbortController();
    const queued = lifecycle.run({ action: 'connect', resourceKey: 'project:project-one', sandboxId: 'box-one', signal: controller.signal }, async () => {});
    controller.abort();
    await assert.rejects(queued, /abort/i);
    releaseRead();
    await first;
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(reads, 2);
    assert.equal(fake.writes.length, 1);
    assert.equal(fake.acknowledgements.size, 1);
  } finally { releaseRead(); }
});

test('ordinary Box creation starts the published Harness and retries retain the original selection', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'cocell-harness-'));
  const first = 'a'.repeat(64), next = 'b'.repeat(64), revisions: string[] = [];
  try {
    for (const revision of [first, next]) {
      const dir = join(root, 'harness', 'versions', revision);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'launch'), '', { mode: 0o755 });
      await mkdir(join(dir, 'protected'));
      await writeFile(join(dir, 'protected/setup'), '', { mode: 0o755 });
      await writeFile(join(dir, 'apply-agent.mjs'), '');
    }
    const provider = { client: {
      getBox: async () => ({ phase: 'running', capabilities: { workloadReleases: true } }),
      updateWorkload: async (_id: string, revision: string) => { revisions.push(revision); },
    } } as unknown as CellboxSandboxProvider;
    const lifecycle = new SandboxLifecycle([new SandboxRuntimeConfig({ provider, sharedDataRoot: root }).extension]);
    for (const [box, published] of [['one', first], ['one', next], ['two', next]]) {
      await writeFile(join(root, 'harness', 'current'), published);
      await lifecycle.run({ action: 'create', resourceKey: box, sandboxId: box }, async () => {});
    }
    assert.deepEqual(revisions, [first, first, next]);

    const { CellboxRuntimeIntegration } = await import('./cellbox-runtime.js');
    const runtime = new CellboxRuntimeIntegration({ provider, profileId: 'test', sharedDataRoot: root,
      agentRuntime: { upgradeSelection: async (_box: string, revision?: string) => ({ modelRuntime: true, revision }) } as unknown as NonNullable<ConstructorParameters<typeof SandboxRuntimeConfig>[0]['agentRuntime']> });
    const pin = join(root, 'harness', 'boxes', 'one');
    const { readFile } = await import('node:fs/promises');
    await assert.rejects(runtime.upgradeHarness('one', next), /无法读取 Sandbox 已安装的 Agent 运行配置/);
    assert.equal((await readFile(pin, 'utf8')).trim(), first);
    assert.deepEqual(revisions, [first, first, next]);

    const release = join(root, 'harness', 'versions', next);
    await mkdir(join(release, 'agent-cli'));
    await writeFile(join(release, 'agent-cli.mjs'), '');
    for (const name of ['codex', 'claude']) await writeFile(join(release, 'agent-cli', name), '', { mode: 0o755 });
    assert.equal(await runtime.upgradeHarness('one', next), next);
    assert.equal((await readFile(pin, 'utf8')).trim(), next);
    assert.deepEqual(revisions, [first, first, next, next]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('staged creation requires an Agent install and rejoins an activation with a lost response', async () => {
  const { ProjectSandboxes } = await import('./project-sandboxes.js');
  type Provider = ConstructorParameters<typeof ProjectSandboxes>[0];
  type Handle = Awaited<ReturnType<Provider['create']>>;
  let phase = 'staged';
  let failInstall = true;
  let installed = false;
  let activations = 0;
  let attempts = 0;
  let boxId: string;
  const provider = {
    prepareCreate: async (_template: string, metadata: Record<string, string>) => metadata,
    create: async (_template: string, options: Parameters<Provider['create']>[1]) => {
      assert.equal(options.metadata?.cellboxStaged, 'true');
      boxId = options.sandboxId!;
      return { sandboxId: boxId, commands: { run: async (command: string) => {
        assert(command.includes('cat "$root/boxes/' + boxId + '"'));
        assert(command.endsWith('"$root/versions/$rev/bin/node" --version'));
        assert(!command.includes('current'));
        return { exitCode: 0 };
      } } } as unknown as Handle;
    },
    getInfo: async () => ({ sandboxId: boxId, state: phase === 'staged' ? 'unknown' : 'running', metadata: { phase } }),
    client: { getBox: async () => ({ phase, capabilities: {} }) },
    activateBox: async () => { activations++; phase = 'running'; throw new Error('lost activation response'); },
  };
  const runtime = new SandboxRuntimeConfig({
    provider: provider as unknown as CellboxSandboxProvider,
    agentRuntime: {
      install: async () => { attempts++; if (failInstall) throw new Error('fixture failed'); installed = true; },
      requireInstalled: async () => { if (!installed) throw new Error('Agent is not installed'); },
    } as unknown as NonNullable<ConstructorParameters<typeof SandboxRuntimeConfig>[0]['agentRuntime']>,
  });
  const projects = new ProjectSandboxes(provider as unknown as Provider, 'base', undefined,
    new SandboxLifecycle([runtime.extension]), undefined, undefined, true);
  const target: Parameters<typeof projects.acquire>[0] = {
    id: 'project-one', projectId: 'project-one', settings: { workingDirectory: '/home/agent/workspace' }, updatedAt: '',
  };
  const saved: string[] = [];
  const create = () => projects.acquire(target, { create: true, save: async state => { saved.push(state.status); } });
  await assert.rejects(create(), (error: Error) => (error.cause as Error | undefined)?.message === 'fixture failed');
  const pendingId = target.sandbox?.id;
  assert(pendingId);
  assert.equal(activations, 0);
  assert.deepEqual(saved, ['starting']);
  await assert.rejects(projects.acquire(target), /Sandbox 尚未完成创建/);
  await assert.rejects(projects.lifecycle.run({ action: 'activate', resourceKey: 'project:project-one', sandboxId: pendingId },
    () => provider.activateBox()), (error: Error) => (error.cause as Error | undefined)?.message === 'Agent is not installed');
  assert.equal(activations, 0);
  failInstall = false;
  await assert.rejects(create(), (error: Error) => (error.cause as Error | undefined)?.message === 'lost activation response');
  assert.equal((await create()).record.id, pendingId);
  assert.equal(activations, 1);
  assert.equal(attempts, 2);
  assert.deepEqual(saved, ['starting', 'ready']);
});

test('Connector rollout provisions staged Boxes before activation and rotates the private source on resume', async t => {
  const sharedDataRoot = await mkdtemp(join(tmpdir(), 'cocell-connector-lifecycle-'));
  t.after(() => rm(sharedDataRoot, { recursive: true, force: true }));
  const revision = 'a'.repeat(64);
  const release = join(sharedDataRoot, 'harness', 'versions', revision);
  await mkdir(join(release, 'protected'), { recursive: true });
  await mkdir(join(release, 'product/cocell'), { recursive: true });
  await Promise.all(['launch', 'protected/setup', 'apply-agent.mjs', 'product/cocell/cellbox-connector.mjs']
    .map(path => writeFile(join(release, path), '', { mode: 0o755 })));

  const fake = fixture(true);
  let phase = 'running', generation = 1;
  fake.provider.client.getBox = async () => ({ phase, generation, harnessRevision: revision,
    capabilities: { protectedTools: true, credentialBatch: true, mountedDebugHome: true, workloadReleases: true } }) as never;
  const issued = new Map<string, BoxCredential>();
  const revoked: string[] = [];
  const connector = {
    enablesNewBox: (projectId: string) => projectId === 'project-one', binding: async (id: string) => issued.get(id),
    async provision(route: BoxRoute) {
      const config = { ...route, url: 'https://gateway.example.test', credential: String(route.boxGeneration).repeat(43) };
      issued.set(route.boxId, config);
      return config;
    },
    async revoke(boxId: string) { revoked.push(boxId); },
  } as unknown as BoxConnectorRuntime;
  const lifecycle = new SandboxLifecycle([new SandboxRuntimeConfig({ ...fake.options, sharedDataRoot, connector }).extension]);
  const context = { resourceKey: 'project:project-one' };
  await lifecycle.run({ ...context, action: 'reconcile', sandboxId: 'box-existing' }, async () => {});
  assert.equal(issued.size, 0);
  assert.equal(JSON.parse(fake.writes[0].bytes).connector, undefined);
  assert.equal(JSON.parse(fake.writes[0].bytes).bootstrapToken, undefined);
  phase = 'staged';
  const sandboxId = 'box-new';
  const source = join(sharedDataRoot, 'runtime', 'tool-configs', sandboxId + '.json');
  const marker = join(sharedDataRoot, 'runtime', 'connectors', sandboxId);
  await lifecycle.run({ ...context, action: 'restore', sandboxId }, async () => {});
  assert.equal((await stat(source)).mode & 0o777, 0o600);
  assert.equal(await readFile(marker, 'utf8'), '');
  await lifecycle.run({ ...context, action: 'activate', sandboxId }, async () => {
    const descriptor = JSON.parse(await readFile(source, 'utf8'));
    assert.equal(descriptor.connector.boxGeneration, 1);
    assert.equal(descriptor.bootstrapToken, 'bootstrap-' + sandboxId);
    assert.equal(JSON.parse(fake.writes.at(-1)!.bytes).connector.boxId, sandboxId);
  });
  assert.equal(fake.writes.length, 2, 'Activation did not reissue the same generation');
  await lifecycle.run({ ...context, action: 'resume', sandboxId }, async () => {
    fake.setGeneration(++generation);
    phase = 'running';
  });
  const resumed = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(resumed.connector.boxGeneration, 2);
  assert.equal(resumed.bootstrapToken, 'bootstrap-' + sandboxId);
  assert.equal(JSON.parse(fake.writes.at(-1)!.bytes).connector.credential, '2'.repeat(43));
  await lifecycle.run({ ...context, action: 'destroy', sandboxId }, async () => {});
  assert.deepEqual(revoked, [sandboxId]);
  await assert.rejects(access(source), { code: 'ENOENT' });
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

async function executionFixture(shared: string, revision: string, tools = false) {
  const root = join(shared, 'harness/versions', revision);
  for (const path of ['bin', 'protected']) await mkdir(join(root, path), { recursive: true, mode: 0o755 });
  for (const file of ['launch', 'bin/node', 'bin/codex-exec-server', 'protected/setup', 'exec-only.mjs',
    ...(tools ? ['protected/cocell-proxy', 'bin/co-cell'] : [])])
    await writeFile(join(root, file), '', { mode: 0o755 });
  return root;
}

test('central projects pin only the executor, activate staged boxes and retry failed switches without credentials', async t => {
  const shared = await mkdtemp(join(tmpdir(), 'central-runtime-'));
  const previous = process.env.COCELL_EXEC_RELEASE;
  const revision = 'a'.repeat(64);
  process.env.COCELL_EXEC_RELEASE = revision;
  t.after(async () => {
    if (previous === undefined) delete process.env.COCELL_EXEC_RELEASE;
    else process.env.COCELL_EXEC_RELEASE = previous;
    await rm(shared, { recursive: true, force: true });
  });
  await executionFixture(shared, revision);
  const fake = fixture();
  const id = 'box-one';
  const pin = join(shared, 'harness/boxes', id);
  const calls: string[] = [];
  let phase = 'staged', fail = true;
  Object.assign(fake.provider.client, {
    getBox: async () => ({ id, phase, capabilities: { protectedTools: true, workloadReleases: true } }),
    async updateWorkload(box: string, version: string) {
      assert.equal(box, id);
      assert.equal(version, revision);
      calls.push('switch');
      if (fail) throw Error('lost switch response');
    },
  });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  server.on('connection', (_, req) => assert.equal(req.headers['x-cellbox-client-id'], 'internal'));
  Object.assign(fake.provider, { async getServiceAccess(box: string, port: number) {
    assert.equal(box, id);
    assert.equal(port, 39001);
    return { url: `http://127.0.0.1:${address.port}/`, headers: { 'X-Cellbox-Client-ID': 'internal' } };
  }, async activateBox() {
    assert.equal((await readFile(pin, 'utf8')).trim(), revision);
    calls.push('activate');
    phase = 'running';
  } });
  const lifecycle = new SandboxLifecycle([new SandboxRuntimeConfig({ ...fake.options, sharedDataRoot: shared,
    centralRuntime: project => project === 'project-one',
    preserveOnConnect: boxId => boxId === id,
    agentRuntime: { install: assert.fail, selectForBox: assert.fail, requireInstalled: assert.fail } as never,
  }).extension]);
  const context = { resourceKey: 'project:project-one', sandboxId: id };
  await lifecycle.run({ ...context, action: 'create' }, async () => {});
  assert.equal(await selectedExecution(shared, id), true);
  await writeFile(pin, 'b'.repeat(64));
  await assert.rejects(selectedExecution(shared, id), /ENOENT/);
  await lifecycle.run({ ...context, action: 'connect' }, async () => {});
  assert.equal(await readFile(pin, 'utf8'), 'b'.repeat(64));
  await assert.rejects(fake.reconcile(lifecycle), (error: Error) => error.cause instanceof Error && error.cause.message === 'lost switch response');
  fail = false;
  await lifecycle.run({ ...context, action: 'resume' }, async () => {});
  assert.equal((await readFile(pin, 'utf8')).trim(), revision);
  // The OSS helper can run while staged, but its full release must never launch.
  const engine = 'b'.repeat(64);
  const helper = join(shared, 'harness/versions', engine);
  await mkdir(join(helper, 'protected'), { recursive: true });
  for (const file of ['launch', 'protected/setup', 'apply-agent.mjs', 'protected/cocell-archive-restore'])
    await writeFile(join(helper, file), '', { mode: 0o755 });
  const previousEngine = process.env.COCELL_ENGINE_RELEASE;
  t.after(() => {
    if (previousEngine === undefined) delete process.env.COCELL_ENGINE_RELEASE;
    else process.env.COCELL_ENGINE_RELEASE = previousEngine;
  });
  process.env.COCELL_ENGINE_RELEASE = engine;
  phase = 'staged';
  await lifecycle.run({ ...context, action: 'create', metadata: { deferAgentInstall: 'true' } }, async () => {});
  assert.equal((await readFile(pin, 'utf8')).trim(), engine);
  assert.equal(await selectedExecution(shared, id), false);
  await lifecycle.run({ ...context, action: 'restore' }, async () => {});
  await lifecycle.run({ ...context, resourceKey: 'project:project-one:oss-restore:example', action: 'activate' }, async () => {
    assert.equal((await readFile(pin, 'utf8')).trim(), revision);
  });
  assert.deepEqual(calls, ['activate', 'switch', 'switch']);
  assert.deepEqual(fake.writes, []);
  assert.equal(fake.publications(), 0);
});

test('central tool rollout preserves old pins, prepares only the HOME descriptor before switching and permits rollback', async t => {
  const shared = await mkdtemp(join(tmpdir(), 'central-tools-'));
  const original = process.env.COCELL_EXEC_RELEASE;
  const old = '1'.repeat(64), current = '2'.repeat(64);
  process.env.COCELL_EXEC_RELEASE = current;
  t.after(async () => {
    if (original === undefined) delete process.env.COCELL_EXEC_RELEASE;
    else process.env.COCELL_EXEC_RELEASE = original;
    await rm(shared, { recursive: true, force: true });
  });
  const box = 'box-one', project = 'project-one';
  const pin = join(shared, 'harness/boxes', box);
  await mkdir(join(shared, 'harness/boxes'), { recursive: true });
  await writeFile(pin, old);
  await executionFixture(shared, old);
  const release = await executionFixture(shared, current, true);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const fake = fixture(true);
  const switches: string[] = [];
  let owner = 'project:' + project;
  Object.assign(fake.provider, { getServiceAccess: async () => ({ url: 'http://127.0.0.1:' + address.port }) });
  Object.assign(fake.provider.client, {
    getBox: async () => ({ id: box, ownerKey: owner, phase: 'running', generation: 1, capabilities: {
      workloadReleases: true, protectedTools: true, mountedDebugHome: true, credentialBatch: true,
    } }),
    updateWorkload: async (_id: string, revision: string) => {
      if (revision === current) assert.equal(fake.writes[0]?.slot, 'cocell_tool_runtime');
      switches.push(revision);
    },
  });
  let registered = false;
  Object.assign(fake.options.secrets.repository, { runtime: async () => registered ? { projectId: project, generation: 1 } : undefined });
  Object.assign(fake.options.secrets, { registerRuntime: async (id: string, projectId: string, generation: number) => {
    assert.deepEqual([id, projectId, generation], [box, project, 1]);
    registered = true;
  } });
  const runtime = new SandboxRuntimeConfig({ ...fake.options, sharedDataRoot: shared, centralRuntime: id => id === project,
    agentRuntime: { install: assert.fail, selectForBox: assert.fail, requireInstalled: assert.fail } as never,
  });
  const lifecycle = new SandboxLifecycle([runtime.extension]);
  await fake.reconcile(lifecycle);
  assert.deepEqual(switches, [old]);
  assert.equal(registered, false);
  assert.equal(fake.writes.length, 0);
  await assert.rejects(runtime.refreshExecution(box, project, old), /指定/);
  await chmod(release, 0o775);
  await assert.rejects(runtime.refreshExecution(box, project), /Untrusted execution release/);
  await chmod(release, 0o755);
  owner = 'project:another-project';
  await assert.rejects(runtime.refreshExecution(box, project), /所属项目/);
  assert.equal(registered, false);
  owner = 'project:' + project;
  const write = fake.provider.client.writeCredentials;
  fake.provider.client.writeCredentials = async () => { throw Error('slot unavailable'); };
  await assert.rejects(runtime.refreshExecution(box, project), /slot unavailable/);
  assert.equal(registered, true);
  assert.equal((await readFile(pin, 'utf8')).trim(), old);
  assert.deepEqual(switches, [old]);
  fake.provider.client.writeCredentials = write;
  assert.equal(await runtime.refreshExecution(box, project, current), current);
  await fake.reconcile(lifecycle);
  assert.deepEqual(fake.batches, [['cocell_tool_runtime']]);
  assert.deepEqual(JSON.parse(fake.writes[0].bytes), { mode: 'home', boxId: box, url: fake.options.toolBrokerUrl });
  const source = join(shared, 'runtime/tool-configs', box + '.json');
  assert.equal(await readFile(source, 'utf8'), fake.writes[0].bytes);
  assert.equal((await stat(source)).mode & 0o777, 0o600);
  await runtime.ensureArchiveCredentials(box);
  assert.deepEqual(fake.batches[1], ['cocell_oss_access_key', 'cocell_oss_secret_key']);
  process.env.COCELL_EXEC_RELEASE = old;
  await fake.reconcile(lifecycle);
  assert.equal((await readFile(pin, 'utf8')).trim(), current);
  await runtime.refreshExecution(box, project, old);
  assert.equal((await readFile(pin, 'utf8')).trim(), old);
  assert.equal(fake.batches.length, 2);
  assert.equal(fake.publications(), 0);
});

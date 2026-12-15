import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import type { AppConfig, Project, Session, Settings } from '../../protocol/types.js';
import type { SandboxRuntime } from '../execution/container-runtime.js';
import type { ProjectService } from '../projects/service.js';
import { installProjectsRoutes } from '../projects/routes.js';
import { installSessionsRoutes } from './routes.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';
import { SessionManager } from './manager.js';

test('five projects use one fresh batch query; session lists do not query the runtime', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-batch-list-'));
  const state = new MemoryWebStateStore();
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test',
    modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const at = '2026-10-01T00:00:00.000Z';
  for (let i = 0; i < 5; i++) {
    const project: Project = { id: `project-${i}`, name: `Project ${i}`, executionMode: 'sandbox',
      workingDirectory: defaults.workingDirectory, requirementUrl: null, status: 'active', archivedAt: null,
      createdAt: at, updatedAt: at, sandbox: { id: `box-${i}`, template: 'base', status: 'ready', workingDirectory: defaults.workingDirectory } };
    await state.saveProject(project);
    await state.saveSession({ id: `session-${i}`, projectId: project.id, title: 'Session', threadId: null,
      settings: defaults, status: 'idle', startedAt: at, createdAt: at, updatedAt: at, archivedAt: null, turns: [], sandbox: project.sandbox } satisfies Session);
  }
  let batches = 0, failure = false;
  let status: 'ready' | 'paused' = 'ready';
  const runtime = { async close() {}, async querySandbox() { assert.fail('list performed a per-box query'); },
    async querySandboxes(sandboxes: NonNullable<Project['sandbox']>[]) {
      batches++;
      assert.equal(sandboxes.length, 5);
      if (failure) throw new Error('batch unavailable');
      return sandboxes.map(sandbox => ({ ...sandbox, status }));
    } } as unknown as SandboxRuntime;
  const manager = new SessionManager(directory, defaults, state, runtime);
  const app = new Hono();
  installProjectsRoutes(app, manager);
  installSessionsRoutes(app, manager, { defaults } as AppConfig);
  try {
    await manager.init();
    batches = 0;
    const storedBeforeReads = await state.listProjects();
    const readProjects = async () => {
      const response = await app.request('/api/projects');
      assert.equal(response.status, 200);
      return await response.json() as Project[];
    };
    assert.ok((await readProjects()).every(project => project.sandbox?.status === 'ready'));
    assert.equal(batches, 1);
    const sessions = await app.request('/api/sessions');
    assert.equal(sessions.status, 200);
    assert.equal((await sessions.json() as Session[]).length, 5);
    assert.equal(batches, 1, 'session list adds no runtime reads');
    status = 'paused';
    assert.ok((await readProjects()).every(project => project.sandbox?.status === 'paused'));
    assert.equal(batches, 2, 'refresh reads the source again without caching');
    failure = true;
    assert.ok((await readProjects()).every(project => project.sandbox?.status === 'unknown'));
    assert.equal(batches, 3, 'failure does not fall back to per-box queries');
    assert.deepEqual(await state.listProjects(), storedBeforeReads, 'reads do not persist observations');
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test('project list and detail query live sandbox state without mutating lifecycle state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-project-list-'));
  const id = 'project-1';
  const workingDirectory = '/workspace';
  const state = new MemoryWebStateStore();
  const project: Project = { id, name: 'Project', type: 1, requirementUrl: null,
    executionMode: 'sandbox', workingDirectory, status: 'active', completedAt: null, archivedAt: null,
    sandbox: { id: 'sandbox-1', template: 'base', status: 'ready', workingDirectory },
    createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z' };
  await state.saveProject(project);
  let providerStatus: 'ready' | 'paused' | 'unavailable' = 'paused';
  let queryFailure = false;
  let queries = 0, inspections = 0, rebuilds = 0, resumes = 0, verifications = 0, preparations = 0;
  const observe = async (sandbox: NonNullable<Project['sandbox']>) => {
    queries++;
    if (queryFailure) throw new Error('provider query failed');
    return { ...sandbox, status: providerStatus };
  };
  const runtime = { async close() {}, querySandbox: observe,
  async querySandboxes(sandboxes: NonNullable<Project['sandbox']>[]) { return Promise.all(sandboxes.map(observe)); },
  async inspect() { inspections++; }, async rebuild() { rebuilds++; }, async resume() { resumes++; },
  async verifySandbox() { verifications++; }, async prepare() { preparations++; } } as unknown as SandboxRuntime;
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory, model: 'test', modelReasoningEffort: 'low',
    sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const manager = new SessionManager(directory, defaults, state, runtime);
  const app = new Hono(); installProjectsRoutes(app, manager);
  const saveProject = state.saveProject.bind(state);
  let writes = 0;
  state.saveProject = async value => { writes++; await saveProject(value); };
  try {
    await manager.init();
    writes = 0;
    const queriesBeforePoll = queries;
    const lifecycleCallsBeforePoll = { inspections, rebuilds, resumes, verifications, preparations };
    const projects = (manager as unknown as { projects: ProjectService }).projects;
    const pendingOperation = { id: 'archive-op-1', kind: 'archive' as const, phase: '校验归档', status: 'running' as const,
      updatedAt: new Date().toISOString() };
    await projects.updateSandboxOperation(id, pendingOperation);
    const list = await manager.listProjectsWithArchives();
    assert.equal(list.length, 1);
    assert.equal(list[0].sandbox?.status, 'paused', 'provider state replaces stale saved status in list response');
    assert.equal(projects.get(id).sandbox?.status, 'unknown', 'internal metadata keeps status transient');
    assert.deepEqual(projects.get(id).sandboxOperation, pendingOperation, 'reads preserve real pending operation metadata');
    assert.equal(writes, 0);
    assert.deepEqual({ inspections, rebuilds, resumes, verifications, preparations }, lifecycleCallsBeforePoll);

    providerStatus = 'unavailable';
    queryFailure = true;
    const failedList = await manager.listProjectsWithArchives();
    assert.equal(failedList[0].sandbox?.status, 'unknown', 'query errors are represented as unknown');
    const detail = await app.request(`/api/projects/${id}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json() as Project).sandbox?.status, 'unknown', 'single-project reads also fail closed to unknown');
    assert.equal(writes, 0);
    assert.deepEqual({ inspections, rebuilds, resumes, verifications, preparations }, lifecycleCallsBeforePoll);

    queryFailure = false;
    providerStatus = 'ready';
    const releaseTask = projects.startSession(id, 'active-task');
    try {
      const activeList = await manager.listProjectsWithArchives();
      assert.equal(activeList[0].sandbox?.status, 'ready', 'polling remains live while a project task is active');
      const activeDetail = await app.request(`/api/projects/${id}`);
      assert.equal((await activeDetail.json() as Project).sandbox?.status, 'ready');
    } finally { releaseTask(); }
    assert.equal(writes, 0);
    assert.deepEqual({ inspections, rebuilds, resumes, verifications, preparations }, lifecycleCallsBeforePoll);
    assert.equal(queries - queriesBeforePoll, 5);
  } finally {
    await manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('new sessions and restarted projects retain their selected image version', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-project-image-'));
  const state = new MemoryWebStateStore();
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/home/agent/workspace', model: 'test', modelReasoningEffort: 'low',
    sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const runtime = { async close() {}, async rebuild(target: Parameters<SandboxRuntime['rebuild']>[0], save: Parameters<SandboxRuntime['rebuild']>[1]) {
    assert.deepEqual(target.imageSelection, selection);
    await save({ id: 'python-box', template: 'default', status: 'ready', workingDirectory: defaults.workingDirectory });
  }, async verifySandbox() {} } as unknown as SandboxRuntime;
  const selection = { imageId: 'python', imageName: 'Python', category: '开发', versionId: 'v1', version: 'v1',
    importedImageId: 'imported-v1', image: 'registry/python@sha256:pinned' };
  let manager = new SessionManager(directory, defaults, state, runtime);
  try {
    await manager.init();
    const project = await manager.createProject({ name: 'Python project', imageSelection: selection });
    await (manager as unknown as { sandboxOperations: { close(): Promise<void> } }).sandboxOperations.close();
    const session = await manager.create({ projectId: project.id });
    assert.deepEqual(session.imageSelection, selection);
    assert.deepEqual((await state.listProjects())[0].imageSelection, selection);
    await manager.close();
    manager = new SessionManager(directory, defaults, state, runtime);
    await manager.init();
    assert.deepEqual(manager.get(session.id).imageSelection, selection);
    assert.deepEqual(manager.getProject(project.id).imageSelection, selection);
    const sibling = await manager.create({ projectId: project.id });
    assert.deepEqual(sibling.imageSelection, selection);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test('central routing covers unbound and restoring Sandboxes while isolating Host and system projects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-central-list-'));
  const state = new MemoryWebStateStore();
  const at = '2026-10-01T00:00:00.000Z';
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test',
    modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const base: Project = { id: 'new', name: 'Dev', executionMode: 'sandbox', workingDirectory: defaults.workingDirectory,
    requirementUrl: null, status: 'active', archivedAt: null, createdAt: at, updatedAt: at };
  await state.saveProject(base);
  await state.saveProject({ ...base, id: 'restore', status: 'archived', archivedAt: at });
  await state.saveProject({ ...base, id: 'special', name: ' SYSTEM ' });
  await state.saveProject({ ...base, id: 'host', executionMode: 'local', workspaceId: 'workspace' });
  const manager = new SessionManager(directory, defaults, state);
  try {
    await manager.init();
    assert.deepEqual(['new', 'restore', 'special', 'host', 'missing'].map(id => manager.supportsCentralRuntime(id)),
      [true, true, false, false, false]);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test('completed projects retain the selected engine across sweeps and switch only when reactivated', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-completed-'));
  const state = new MemoryWebStateStore();
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test',
    modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  const at = '2026-10-01T00:00:00.000Z';
  let now = Date.parse(at), busy = true, failSwitch = true;
  const calls: string[] = [];
  for (const id of ['legacy', 'central', 'broken', 'paused', 'current']) {
    await state.saveProject({ id, name: id, executionMode: 'sandbox', workingDirectory: '/workspace',
      requirementUrl: null, status: id === 'current' ? 'active' : 'completed', completedAt: id === 'paused' ? '2026-10-02T00:00:00.000Z' : at, createdAt: at, updatedAt: at,
      sandbox: { id, template: 'test', status: 'unknown', workingDirectory: '/workspace' } });
  }
  const observe = (box: NonNullable<Project['sandbox']>) => ({ ...box, status: box.id === 'paused' ? 'paused' : 'ready' });
  const runtime = {
    async close() {}, async prepareNativeSession() {}, async openNativeConnection() {},
    async querySandbox(box: NonNullable<Project['sandbox']>) { return observe(box); },
    async querySandboxes(boxes: NonNullable<Project['sandbox']>[]) { return boxes.map(observe); },
    async hasActiveThreads(box: NonNullable<Project['sandbox']>) { calls.push('old:' + box.id); return busy; },
    async upgradeHarness(id: string) {
      assert.equal(manager.isCentralBox(id), true);
      calls.push('switch:' + id);
      if (failSwitch) throw new Error('switch unavailable');
    },
  } as unknown as SandboxRuntime;
  const manager = new SessionManager(directory, defaults, state, runtime, undefined, undefined, undefined,
    { now: () => now, archivedReclaimAfterMs: 1000 });
  manager.setCentralRuntime({
    includes: (id: string) => manager.supportsCentralRuntime(id),
    async busy(id: string) { calls.push('new:' + id); return busy; },
  } as unknown as Parameters<SessionManager['setCentralRuntime']>[0], async id => {
    if (id === 'broken') throw new Error('missing release');
    return id === 'central' || id === 'current';
  });
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  await manager.init();
  await manager.sweepSandboxLifecycle();
  assert.equal(manager.isCentralBox('legacy'), false);
  assert.equal(manager.isCentralBox('central'), true);
  assert.equal(manager.isCompletedBox('current'), false);
  assert.equal(manager.isCompletedBox('broken'), true);
  now += 2000;
  await manager.sweepSandboxLifecycle();
  assert.deepEqual(calls.sort(), ['new:central', 'old:legacy']);
  await assert.rejects(manager.updateProject('legacy', { status: 'active' }), /运行中的任务/);
  assert.equal(manager.getProject('legacy').status, 'completed');
  await assert.rejects(manager.updateProject('broken', { status: 'active' }), /无法确认/);
  busy = false;
  await assert.rejects(manager.updateProject('legacy', { status: 'active' }), /switch unavailable/);
  assert.equal(manager.getProject('legacy').status, 'completed');
  assert.equal(manager.isCentralBox('legacy'), false);
  failSwitch = false;
  calls.length = 0;
  for (const id of ['legacy', 'central', 'paused']) {
    await manager.updateProject(id, { status: 'active' });
    assert.equal(manager.isCentralBox(id), true);
  }
  assert.deepEqual(calls, ['old:legacy', 'switch:legacy']);
  await manager.updateProject('current', { status: 'completed' });
  assert.equal(manager.isCompletedBox('current'), true);
  assert.equal(manager.isCentralBox('current'), true);
});

test('central refresh rejects busy sessions and fences the executor until even a failed switch finishes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-refresh-'));
  const state = new MemoryWebStateStore();
  const at = new Date().toISOString();
  const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test',
    modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  await state.saveProject({ id: 'one', name: 'Dev', executionMode: 'sandbox', workingDirectory: '/workspace',
    requirementUrl: null, status: 'active', createdAt: at, updatedAt: at,
    sandbox: { id: 'box', template: 'test', status: 'ready', workingDirectory: '/workspace' } });
  const calls: string[] = [];
  let busy = true;
  const manager = new SessionManager(directory, defaults, state, {
    async close() {},
    async upgradeHarness() { calls.push('refresh'); throw Error('switch failed'); },
  } as unknown as SandboxRuntime);
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  manager.setCentralRuntime({
    includes: () => true,
    busy: async () => busy,
    async fence(box: string) { calls.push('lock:' + box); return () => calls.push('unlock'); },
  } as unknown as Parameters<SessionManager['setCentralRuntime']>[0]);
  await manager.init();
  await assert.rejects(manager.refreshProjectSandboxRuntime('one'), /运行中的任务/);
  assert.deepEqual(calls, []);
  busy = false;
  await assert.rejects(manager.refreshProjectSandboxRuntime('one'), /switch failed/);
  assert.deepEqual(calls, ['lock:box', 'refresh', 'unlock']);
});

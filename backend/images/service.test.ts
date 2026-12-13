import { Hono } from 'hono';
import { installProjectsRoutes } from '../projects/routes.js';
import { HttpError } from '../../util/errors.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CellboxClient, CellboxError, type CellboxOperation, type CellboxTemplate, type CellboxTemplateRevision } from '../../packages/sandbox/src/providers/cellbox/client.js';
import type { DefaultImageSelection } from '../../protocol/image-types.js';
import type { Project } from '../../protocol/types.js';
import type { ImageRecord } from './store.js';
import { MemoryCoordinator } from '../infra/storage/coordination.js';
import { ImageCatalog } from './service.js';

function fixture(seed: ImageRecord[] = []) {
  const documents = new Map(seed.map(record => [record.id, structuredClone(record)]));
  const templates = new Map<string, CellboxTemplate>();
  const revisions = new Map<string, CellboxTemplateRevision>();
  const operations = new Map<string, CellboxOperation>();
  const builds: Array<{ templateId: string; input: Record<string, unknown> }> = [];
  const templateUpdates: Array<{ id: string; input: Record<string, unknown> }> = [];
  const defaultWrites: Array<DefaultImageSelection | undefined> = [];
  let defaultSelection: DefaultImageSelection | undefined;
  let unknownNextBuild = false;
  const store = {
    listImages: async () => structuredClone([...documents.values()]),
    saveImage: async (record: ImageRecord) => { documents.set(record.id, structuredClone(record)); },
    loadDefaultImage: async () => structuredClone(defaultSelection),
    saveDefaultImage: async (selection: DefaultImageSelection | undefined, record?: ImageRecord) => {
      defaultSelection = structuredClone(selection);
      defaultWrites.push(structuredClone(selection));
      if (record) documents.set(record.id, structuredClone(record));
    },
  };
  const client = {
    async listTemplates() { return [...templates.values()]; },
    async getTemplate(id: string) { const value = templates.get(id); if (!value) throw new CellboxError('NOT_FOUND', 'template missing'); return value; },
    async createTemplate(input: { name: string; description?: string }) {
      const value: CellboxTemplate = { id: `template-${templates.size + 1}`, ...input, defaultWarmSlots: 0,
        generation: 1, createdAt: '2026-10-18T00:00:00.000Z', updatedAt: '2026-10-18T00:00:00.000Z' };
      templates.set(value.id, value); return value;
    },
    async updateTemplate(id: string, input: Record<string, unknown>) { templateUpdates.push({ id, input }); return templates.get(id)!; },
    async listTemplateRevisions(id: string) { return [...revisions.values()].filter(value => value.templateId === id); },
    async createTemplateRevision(templateId: string, input: Record<string, unknown>) {
      if (unknownNextBuild) { unknownNextBuild = false; throw new CellboxError('UNKNOWN_OUTCOME', 'response lost'); }
      const index = builds.length + 1;
      builds.push({ templateId, input });
      const operation: CellboxOperation = { id: `build-${index}`, kind: 'template-build', targetId: templateId,
        status: 'running', version: 1, createdAt: '2026-10-18T00:00:00.000Z' };
      operations.set(operation.id, operation);
      const revision: CellboxTemplateRevision = { id: `revision-${index}`, templateId, templateName: templates.get(templateId)!.name,
        userVersion: String(input.userVersion), revision: index, version: `${input.userVersion}-r${index}`, profileId: String(input.profileId),
        baseImage: String(input.baseImage), resolvedBaseImage: String(input.baseImage), image: String(input.baseImage),
        runCommand: String(input.runCommand), platform: 'linux/amd64', cpu: 2, memoryMiB: 2048,
        warmSlots: 0, status: 'active', generation: 1, buildOperationId: operation.id,
        createdAt: '2026-10-18T00:00:00.000Z', updatedAt: '2026-10-18T00:00:00.000Z' };
      revisions.set(revision.id, revision);
      return operation;
    },
    async getTemplateRevision(id: string) { const value = revisions.get(id); if (!value) throw new CellboxError('NOT_FOUND', 'revision missing'); return value; },
    async updateTemplateRevision(id: string, input: { status: 'active' | 'retired'; expectedGeneration: number }) {
      const value = revisions.get(id)!;
      const updated = { ...value, status: input.status, generation: value.generation + 1, updatedAt: '2026-10-18T01:00:00.000Z' };
      revisions.set(id, updated); return updated;
    },
    async getOperation(id: string) { const value = operations.get(id); if (!value) throw new CellboxError('NOT_FOUND', 'operation missing'); return value; },
  } as unknown as CellboxClient;
  const registry = {
    listTags: async () => ({ tags: ['v1', 'v2'] }),
    resolveTag: async (_repository: string, tag: string) => `sha256:${(tag === 'v1' ? '1' : '2').repeat(64)}`,
  };
  const coordinator = new MemoryCoordinator();
  const catalog = (options: { defaultTemplateId?: string; defaultRevisionId?: string } = {}) => new ImageCatalog(store, client, 'profile-test', registry, undefined, { coordinator, ...options });
  return { catalog, coordinator, client, documents, templates, revisions, operations, builds, templateUpdates, defaultWrites,
    setUnknownNextBuild() { unknownNextBuild = true; },
    completeBuild(id: string) {
      const operation = operations.get(id)!;
      operation.status = 'succeeded';
      operation.result = { revisionId: operation.id.replace('build-', 'revision-') };
    },
  };
}

test('catalog creates a Cellbox template and each explicit sync submits one new revision build', async () => {
  const f = fixture();
  const catalog = f.catalog();
  const repository = await catalog.addRepository({ name: 'Node 开发', category: '开发', repository: 'team/node' });
  assert.equal(repository.templateStatus, 'ready');
  assert.equal(f.templates.size, 1);

  const first = await catalog.sync(repository.id, { tag: 'v1' });
  assert.equal(f.builds.length, 1);
  assert.equal(f.builds[0].input.baseImage, `docker.io/team/node@sha256:${'1'.repeat(64)}`);
  assert.equal(f.builds[0].input.buildCommand, undefined);
  assert.match(String(f.builds[0].input.runCommand), /--entrypoint \/opt\/cellbox\/bin\/cellbox-container-agent .* mounted-workload$/);
  assert.equal(first.versions[0].status, 'running');
  f.completeBuild('build-1');
  const ready = await catalog.list();
  const selected = ready.find(image => image.id === repository.id)!.versions.find(version => version.revisionId === 'revision-1')!;
  assert.equal(selected.status, 'succeeded');
  assert.equal(selected.projectReady, true);
  const revision = f.revisions.get(selected.revisionId!)!;
  f.revisions.set(revision.id, { ...revision, image: `example.invalid/prepared@sha256:${'3'.repeat(64)}` });
  assert.equal((await catalog.list()).find(image => image.id === repository.id)!.versions[0].projectReady, false);
  await assert.rejects(catalog.resolve(repository.id, revision.id), /未配置 CoCell 启动器/);

  await catalog.sync(repository.id, { tag: 'v1' });
  assert.equal(f.builds.length, 2, 'a deliberate second submit is a new build, even for the same tag');
  assert.notEqual(f.builds[0].input, f.builds[1].input);
});

test('unknown build submission is shown as unknown and is never replayed', async () => {
  const f = fixture();
  const catalog = f.catalog();
  const repository = await catalog.addRepository({ name: 'Python', category: '开发', repository: 'team/python' });
  f.setUnknownNextBuild();
  const result = await catalog.sync(repository.id, { tag: 'v1' });
  assert.equal(result.versions[0].status, 'unknown');
  assert.match(result.versions[0].error!, /response lost/);
  await assert.rejects(catalog.retry(repository.id, result.versions[0].id), /不会自动重放/);
  assert.equal(f.builds.length, 0);
  await catalog.sync(repository.id, { tag: 'v1' });
  assert.equal(f.builds.length, 1, 'a new user submission creates one distinct operation');
});

test('startup changes an interrupted submitting record to unknown without sending a request', async () => {
  const f = fixture();
  f.documents.set('interrupted-template', { id: 'interrupted-template', name: 'Pending', category: '开发',
    origin: 'managed', repository: 'team/pending', versions: [], templateStatus: 'submitting' });
  f.documents.set('interrupted-build', { id: 'interrupted-build', name: 'Build', category: '开发',
    origin: 'managed', templateId: 'template-existing', repository: 'team/build', templateStatus: 'ready',
    versions: [{ id: 'pending-version', templateId: 'template-existing', version: 'v1', source: 'team/build:v1',
      status: 'submitting', createdAt: '2026-10-18T00:00:00.000Z' }] });
  const result = await f.catalog().list();
  assert.equal(result.find(image => image.id === 'interrupted-template')?.templateStatus, 'unknown');
  assert.equal(result.find(image => image.id === 'interrupted-build')?.versions[0].status, 'unknown');
  assert.equal(f.builds.length, 0);
});

test('CoCell default selection is local and does not change Cellbox stable or warm settings', async () => {
  const f = fixture();
  const catalog = f.catalog();
  const repository = await catalog.addRepository({ name: 'Go', category: '开发', repository: 'team/go' });
  const submitted = await catalog.sync(repository.id, { tag: 'v1' });
  f.completeBuild(submitted.versions[0].operationId!);
  const version = (await catalog.list()).find(image => image.id === repository.id)!.versions.find(value => value.revisionId)!;
  await catalog.setDefault(repository.id, version.id);
  assert.deepEqual(f.defaultWrites.at(-1), { templateId: repository.templateId, revisionId: version.revisionId });
  assert.equal(f.documents.get(repository.id)?.defaultVersionId, undefined, 'global default does not become a repository restore default');
  assert.deepEqual(f.templateUpdates, []);
});

test('restore follows stable while latest follows new builds without updating the default', async () => {
  const f = fixture();
  const catalog = f.catalog();
  const repository = await catalog.addRepository({ name: 'Node', category: '开发', repository: 'team/node' });

  const first = await catalog.sync(repository.id, { tag: 'v1' });
  f.completeBuild(first.versions[0].operationId!);
  f.templates.get(repository.templateId!)!.stableRevisionId = 'revision-1';
  await catalog.setDefault(repository.id, 'revision-1');

  const second = await catalog.sync(repository.id, { tag: 'v2' });
  f.completeBuild(second.versions[0].operationId!);
  f.templates.get(repository.templateId!)!.stableRevisionId = 'revision-2';
  const record = f.documents.get(repository.id)!;
  record.defaultVersionId = 'revision-1'; // stale pre-migration repository default
  f.documents.set(repository.id, record);

  const listed = (await catalog.list()).find(image => image.id === repository.id)!;
  assert.equal(listed.defaultVersionId, 'revision-2');
  const originalSelection = await catalog.resolve(repository.id, 'revision-1');
  const restored = await catalog.acquireRestoreSelection({ id: 'project-one', imageSelection: originalSelection } as Project);
  assert.equal(restored.selection.revisionId, 'revision-2');

  const globalDefault = await catalog.acquireDefaultSelection();
  assert.equal(globalDefault.selection.revisionId, 'revision-1');
  const latest = await catalog.acquireLatestSelection();
  assert.equal(latest.selection.revisionId, 'revision-2');
  assert.equal(latest.selection.selectionPolicy, 'latest');
  const third = await catalog.sync(repository.id, { tag: 'v3' });
  f.completeBuild(third.versions[0].operationId!);
  assert.equal((await catalog.acquireLatestSelection()).selection.revisionId, 'revision-3');
  await catalog.setDeprecated(repository.id, 'revision-3', true);
  assert.equal((await catalog.acquireLatestSelection()).selection.revisionId, 'revision-2');
  assert.equal((await catalog.acquireRestoreSelection({ id: 'project-one', imageSelection: originalSelection } as Project)).selection.revisionId, 'revision-2');
  assert.equal(f.defaultWrites.length, 1, 'new publications must not require updating the saved default');
  assert.deepEqual(f.defaultWrites.at(-1), { templateId: repository.templateId, revisionId: 'revision-1' });
  assert.deepEqual(f.templateUpdates, []);
});

test('legacy imported image is visible for migration and cannot resolve as a revision', async () => {
  const old: ImageRecord = { id: 'old-repo', name: '旧仓库', category: '开发', origin: 'managed', repository: 'team/old',
    versions: [{ id: 'old-image', version: 'v1', source: 'team/old:v1', importedImageId: 'img-old', image: 'team/old@sha256:abc',
      status: 'succeeded', createdAt: '2025-01-01T00:00:00.000Z' }] };
  const f = fixture([old]);
  const catalog = f.catalog();
  const listed = await catalog.list();
  assert.equal(listed.find(image => image.id === old.id)?.migrationRequired, true);
  await assert.rejects(catalog.resolve(old.id, 'old-image'), /尚未迁移/);
});

test('request-scoped private registry credentials are explicitly unsupported and are not persisted', async () => {
  const f = fixture();
  const catalog = f.catalog();
  const repository = await catalog.addRepository({ name: '私有镜像', category: '开发', repository: 'team/private', registryAuthRequired: true });
  await assert.rejects(catalog.sync(repository.id, { tag: 'v1', registryAuth: { username: 'user', password: 'secret' } }), /UNSUPPORTED/);
  assert.equal(JSON.stringify([...f.documents.values()]).includes('secret'), false);
  assert.equal(f.builds.length, 0);
});


test('configured revision and template selectors resolve the actual default without rewriting stable', async () => {
  const f = fixture();
  const owner = f.catalog();
  const repository = await owner.addRepository({ name: 'System', category: '系统', repository: 'team/system' });
  await owner.sync(repository.id, { tag: 'v1' });
  f.completeBuild('build-1');
  f.templates.get(repository.templateId!)!.stableRevisionId = 'revision-1';
  for (const options of [{ defaultRevisionId: 'revision-1' }, { defaultTemplateId: repository.templateId! }]) {
    const selected = await f.catalog(options).acquireDefaultSelection();
    assert.equal(selected.selection.revisionId, 'revision-1');
    assert.equal(selected.selection.templateId, repository.templateId);
  }
  assert.deepEqual(f.defaultWrites, []);
  assert.deepEqual(f.templateUpdates, []);
});

test('default and explicit project creation preserve a deployment pin and reject revision drift before persistence', async () => {
  const f = fixture();
  const owner = f.catalog();
  const old = await owner.addRepository({ name: 'Old', category: '开发', repository: 'team/old' });
  await owner.sync(old.id, { tag: 'v1' });
  f.completeBuild('build-1');
  await owner.setDefault(old.id, 'revision-1');
  const current = await owner.addRepository({ name: 'System', category: '系统', repository: 'team/system' });
  await owner.sync(current.id, { tag: 'v1' });
  f.completeBuild('build-2');
  await owner.sync(current.id, { tag: 'v2' });
  f.completeBuild('build-3');

  const catalog = f.catalog({ defaultTemplateId: '', defaultRevisionId: 'revision-2' });
  const app = new Hono();
  let creates = 0;
  installProjectsRoutes(app, {
    assertSandboxConfigured() {},
    async createProject(input: Project) { creates++; return input; },
  } as never, undefined, catalog);
  app.onError(error => new Response(error.message, { status: error instanceof HttpError ? error.status : 500 }));
  const create = (image = {}) => app.request('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'test', ...image }),
    headers: { 'Content-Type': 'application/json' } });
  const explicit = { imageId: current.id, imageVersionId: 'revision-2' };
  for (const input of [{}, explicit]) {
    const response = await create(input);
    assert.equal(response.status, 201);
    const { imageSelection } = await response.json() as Project;
    assert.equal(imageSelection?.revisionId, 'revision-2');
    assert.equal(imageSelection?.versionId, 'revision-2');
    assert.equal(imageSelection?.templateId, current.templateId);
    assert.equal(imageSelection?.selectionPolicy, undefined);
  }
  assert.deepEqual((await catalog.list()).flatMap(image => image.versions.filter(v => v.isDefault).map(v => v.id)), ['revision-2']);
  assert.equal((await catalog.acquireLatestSelection(current.id)).selection.revisionId, 'revision-3');

  const getRevision = f.client.getTemplateRevision;
  f.client.getTemplateRevision = async () => f.revisions.get('revision-3')!;
  const drift = await create(explicit);
  assert.equal(drift.status, 502);
  assert.match(await drift.text(), /revision-2.*revision-3/);
  assert.equal((await create()).status, 503);
  f.client.getTemplateRevision = getRevision;
  f.revisions.delete('revision-2');
  const missing = await create();
  assert.equal(missing.status, 503);
  assert.match(await missing.text(), /revision-2/);
  assert.equal(creates, 2);
  assert.equal((await catalog.acquireSelection(current.id, 'revision-3')).selection?.revisionId, 'revision-3');
  await assert.rejects(catalog.setDefault(old.id, 'revision-1'), { status: 409 });
  assert.equal(f.defaultWrites.length, 1);
});

async function pinnedCatalog() {
  const f = fixture();
  const catalog = f.catalog({ defaultRevisionId: 'revision-1' });
  const { id } = await catalog.addRepository({ name: 'System', category: '系统', repository: 'team/system' });
  for (const index of [1, 2]) {
    await catalog.sync(id, { tag: `v${index}` });
    f.completeBuild(`build-${index}`);
  }
  await catalog.list();
  const writes: string[] = [];
  const update = f.client.updateTemplateRevision;
  f.client.updateTemplateRevision = (revisionId, input) => {
    writes.push(revisionId);
    return update(revisionId, input);
  };
  return { catalog, id, client: f.client, writes };
}

test('a transient default lookup miss cannot allow retirement of the configured revision', async () => {
  const { catalog, id, client, writes } = await pinnedCatalog();
  const get = client.getTemplateRevision;
  let missed = false;
  client.getTemplateRevision = async revisionId => {
    if (revisionId === 'revision-1' && !missed) {
      missed = true;
      throw new CellboxError('NOT_FOUND', 'temporary lookup miss');
    }
    return get(revisionId);
  };
  await assert.rejects(catalog.setDeprecated(id, 'revision-1', true), { status: 409 });
  assert.equal(missed, true);
  assert.deepEqual(writes, []);
  await catalog.setDeprecated(id, 'revision-2', true);
  assert.deepEqual(writes, ['revision-2']);
  assert.equal((await get('revision-2')).status, 'retired');
});

test('retirement rejects a mismatched revision or template before updating Cellbox', async () => {
  const { catalog, id, client, writes } = await pinnedCatalog();
  const get = client.getTemplateRevision;
  const otherTemplate = { ...await get('revision-2'), templateId: 'other' };
  for (const mismatch of [await get('revision-1'), otherTemplate]) {
    client.getTemplateRevision = async revisionId => revisionId === 'revision-2' ? mismatch : get(revisionId);
    await assert.rejects(catalog.setDeprecated(id, 'revision-2', true), { status: 502 });
    assert.deepEqual(writes, []);
  }
});

function barrier() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

for (const first of ['retire', 'select'] as const) {
  test(`concurrent default selection and retirement conflict across catalogs (${first} first)`, async () => {
    const f = fixture();
    const owner = f.catalog();
    const peer = f.catalog();
    const { id } = await owner.addRepository({ name: 'Node', category: '开发', repository: 'team/node' });
    for (const index of [1, 2]) {
      await owner.sync(id, { tag: `v${index}` });
      f.completeBuild(`build-${index}`);
    }
    await owner.setDefault(id, 'revision-1');

    // Pause the first writer after it reads the current default and revision.
    const entered = barrier();
    const resume = barrier();
    const get = f.client.getTemplateRevision;
    f.client.getTemplateRevision = async revisionId => {
      const revision = await get(revisionId);
      f.client.getTemplateRevision = get;
      entered.open();
      await resume.wait;
      return revision;
    };
    const retire = () => owner.setDeprecated(id, 'revision-2', true);
    const select = () => peer.setDefault(id, 'revision-2');
    const [winner, loser] = first === 'retire' ? [retire, select] : [select, retire];
    const pending = winner();
    await entered.wait;
    try { await assert.rejects(loser(), { status: 409 }); }
    finally { resume.open(); await pending; }

    const expected = first === 'retire' ? 'revision-1' : 'revision-2';
    assert.equal((await peer.acquireDefaultSelection()).selection.revisionId, expected);
    assert.equal(f.revisions.get('revision-2')!.status, first === 'retire' ? 'retired' : 'active');
    await assert.rejects(loser(), { status: 409 });
    await owner.setDefault(id, 'revision-1'); // A rejected change must release the lease.
  });
}

test('losing the image lease during validation prevents the default write', async () => {
  const f = fixture();
  const catalog = f.catalog();
  const { id } = await catalog.addRepository({ name: 'Node', category: '开发', repository: 'team/node' });
  await catalog.sync(id, { tag: 'v1' });
  f.completeBuild('build-1');
  await catalog.list();
  const get = f.client.getTemplateRevision;
  f.client.getTemplateRevision = async revisionId => {
    await f.coordinator.close();
    return get(revisionId);
  };
  await assert.rejects(catalog.setDefault(id, 'revision-1'), /Coordinator is closed/);
  assert.deepEqual(f.defaultWrites, []);
});

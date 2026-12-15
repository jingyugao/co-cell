import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';
import { publishSharedDirectory } from './mount.js';
import { SharedFiles } from './service.js';
import { loadSharedMountConfig } from './config.js';
import { MemoryCoordinator } from '../infra/storage/coordination.js';
import { Hono } from 'hono';
import { installAgentRoutes } from './agent-routes.js';
import { AgentHarnessCredentials } from './agent-harnesses.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { ModelService, type discoverModelNames } from '../models/service.js';
import type { StoredModelCatalog } from '../models/repository.js';
import { HttpError } from '../../util/errors.js';
import { AgentModels } from '../models/agent-models.js';
import { AgentProfiles, assetFiles } from './agent-profiles.js';
import { AgentRuntime } from './agent-runtime.js';
import { SkillCatalog } from '../skills/catalog.js';
import { CellboxClient } from '../../packages/sandbox/src/providers/cellbox/index.js';
import { workspaceContext, environmentInstructions } from '../execution/workspace-context.js';
import { createApp } from '../app.js';
import type { AppConfig } from '../../protocol/types.js';

test('mounted shared files migrate once, retain edits/deletions and publish readable atomic configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-shared-'));
  const legacy = join(root, 'data'), shared = join(root, 'shared');
  const config = { version: 1, appServerArgs: [], env: { CODEX_API_KEY: 'first' } };
  try {
    await mkdir(join(legacy, 'docs'), { recursive: true });
    await writeFile(join(legacy, 'AGENTS.md'), 'instructions');
    await writeFile(join(legacy, 'docs', 'old.txt'), 'document', { mode: 0o600 });
    await writeFile(join(legacy, 'private.json'), 'not shared');
    const mounts = join(root, 'mounts.json');
    await writeFile(mounts, JSON.stringify({ sharedDirectory: { enabled: true, hostPath: '/srv/shared', nodeName: 'test-node' } }));
    assert.equal(await loadSharedMountConfig(mounts), true);
    await writeFile(mounts, JSON.stringify({ sharedDirectory: { enabled: true, hostPath: '/', nodeName: '' } }));
    await assert.rejects(loadSharedMountConfig(mounts), /hostPath and nodeName/);
    await publishSharedDirectory(shared, legacy, config, 'http://cocell.example');
    assert.equal(await readFile(join(shared, 'AGENTS.md'), 'utf8'), 'instructions');
    assert.equal(await stat(join(shared, 'private.json')).catch(() => null), null);
    assert.equal((await stat(join(shared, 'docs', 'old.txt'))).mode & 0o777, 0o644);
    const files = new SharedFiles(shared, true);
    const old = await files.read('docs/old.txt');
    await files.delete(old.path, old.version);
    await files.write('docs/nested/new.txt', 'new content');
    assert.equal((await stat(join(shared, 'docs', 'nested', 'new.txt'))).mode & 0o777, 0o644);
    await publishSharedDirectory(shared, legacy, { ...config, env: { CODEX_API_KEY: 'second' } }, 'http://cocell.example:3001');
    assert.equal(await stat(join(shared, 'docs', 'old.txt')).catch(() => null), null);
    assert.equal((await files.read('docs/nested/new.txt')).content, 'new content');
    assert.equal(JSON.parse(await readFile(join(shared, 'runtime', 'config.json'), 'utf8')).env.CODEX_API_KEY, 'second');
    assert.equal(await readFile(join(shared, 'runtime', 'api-proxy-origin'), 'utf8'), 'http://cocell.example:3001\n');
    assert.equal((await stat(join(shared, 'runtime', 'api-proxy-origin'))).mode & 0o777, 0o644);
    await assert.rejects(files.read('runtime/config.json'), /路径须为/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('shared file version checks serialize writes across API instances', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-shared-lock-'));
  const coordinator = new MemoryCoordinator();
  try {
    const first = new SharedFiles(root, false, coordinator), second = new SharedFiles(root, false, coordinator);
    const initial = await first.write('docs/guide.md', 'initial');
    const results = await Promise.allSettled([
      first.write('docs/guide.md', 'first writer', initial.version),
      second.write('docs/guide.md', 'second writer', initial.version),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.ok(rejected && rejected.status === 'rejected');
    assert.match(String(rejected.reason), /已被修改/);
    assert.ok(['first writer', 'second writer'].includes((await first.read('docs/guide.md')).content));
  } finally {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Agent profiles migrate effective rules once, publish isolated revisions and reject stale edits', async () => {
  const { AgentProfiles } = await import('./agent-profiles.js');
  const { profileFiles } = await import('./agent-routes.js');
  const root = await mkdtemp(join(tmpdir(), 'cocell-agents-'));
  try {
    const sha = 'a'.repeat(64), assets = join(root,'harness/versions',sha,'assets');
    await mkdir(join(assets,'skills/review'),{recursive:true});
    await writeFile(join(root,'AGENTS.md'),'legacy');
    await writeFile(join(assets,'AGENTS.md'),'bundled');
    await writeFile(join(assets,'skills/review/SKILL.md'),'review');
    await writeFile(join(root,'harness/current'),sha);
    let rejectPublish = false;
    const catalog = new AgentProfiles(root,undefined,async () => { if (rejectPublish) throw Error('OSS unavailable'); });
    await Promise.all([catalog.init(),catalog.init()]);
    const initial = await catalog.get('default'), clone = await catalog.create('研发','',initial.id);
    const files = profileFiles(catalog,clone.id), original = await files.read('AGENTS.md');
    assert.equal(original.content,'bundled');
    const results = await Promise.allSettled(['first','second'].map(content => files.write('AGENTS.md',content,original.version)));
    assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
    assert.equal(await readFile(join(catalog.assets(initial.revision),'AGENTS.md'),'utf8'),'bundled');
    assert.equal(await readFile(join(catalog.assets(initial.revision), 'skills/review/SKILL.md'), 'utf8'), 'review');
    const current = await catalog.get(clone.id);
    assert.equal(current.coCellSkillEnabled, true);
    const selected = await catalog.setCoCellSkill(clone.id, false, current.revision);
    assert.notEqual(selected.revision, current.revision);
    assert.equal(selected.coCellSkillEnabled, false);
    const builtin = join(root, 'harness/versions', sha, 'product/cocell/skills/builtin');
    await mkdir(builtin, { recursive: true });
    await writeFile(join(builtin, 'SKILL.md'), '---\ndescription: bundled helper\n---\nprivate body');
    const context = await catalog.centralInstructions(initial.id, sha);
    assert.ok(context.includes('/var/lib/cellbox/shared/agents/versions/' + initial.revision + '/assets/skills/review/SKILL.md'));
    assert.ok(context.includes('bundled helper') && !context.includes('private body') && !context.includes(root));
    const isolated = await catalog.centralInstructions(clone.id, sha);
    assert.ok(isolated.includes(selected.revision) && !isolated.includes('bundled') && !isolated.includes(initial.revision));
    assert.equal(await catalog.coCellSkillEnabled(current.revision), true);
    await assert.rejects(catalog.setCoCellSkill(clone.id, true, current.revision), /Agent 已修改/);
    const copied = await catalog.create('copy', '', clone.id);
    assert.equal(copied.revision, selected.revision);
    assert.equal(copied.coCellSkillEnabled, selected.coCellSkillEnabled);
    rejectPublish = true;
    await assert.rejects(files.write('docs/failure.md','draft'),/OSS unavailable/);
    assert.deepEqual(await catalog.get(clone.id), selected);
    const reopened = new AgentProfiles(root);
    await reopened.init();
    assert.equal((await reopened.get('default')).revision,initial.revision);
    assert.deepEqual(await reopened.get(clone.id), selected);
    rejectPublish = false;
    assert.equal((await catalog.setCoCellSkill(clone.id, true, selected.revision)).revision, current.revision);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('saved Agent revisions hash and publish a generated, credential-free deployment manifest', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 5).toString('base64')));
  const published = new Map<string, Buffer | undefined>();
  const profiles = new AgentProfiles(root, undefined, async (revision, files) => {
    published.set(revision, files.find(file => file.path === 'agent.yaml')?.bytes);
  }, credentials);
  await profiles.init();
  const initial = await profiles.get('default');
  const files = await assetFiles(profiles.assets(initial.revision));
  const saved = await readFile(join(profiles.assets(initial.revision), 'agent.yaml'));
  const manifest = parseYaml(saved.toString());
  const hook = { name: 'cocell-exec-link', handler: 'hooks/codex-exec-link.mjs', timeoutSeconds: 5 };
  assert.deepEqual(manifest, {
    apiVersion: 'agents.cellbox.io/v1alpha2', kind: 'AgentConfiguration', metadata: { name: 'cocell-default' },
    spec: { cmd: ['co-cell', 'serve'], agents: {
      codex: { port: 4500, hooks: { sessionStart: [hook], stop: [hook], sessionEnd: [{ ...hook, timeoutSeconds: 3 }] } },
      claudeCode: { port: 4501 },
    } },
  });
  assert.deepEqual(manifest, parseYaml(await readFile(new URL('../../deploy/box-wrap/agent.yaml', import.meta.url), 'utf8')));
  assert.deepEqual(published.get(initial.revision), saved);
  const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
  assert.equal(initial.revision, sha256(JSON.stringify(files.map(file => [file.path, file.executable, sha256(file.bytes)]))));

  const profile = await profiles.create('Agent with credentials', '', undefined, true, {
    codex: { endpoint: 'https://models.example/v1', model: 'private-model', credential: 'fixture-private-key' },
  });
  assert.ok(profile.harnesses?.codex?.hasCredential);
  assert.deepEqual(published.get(profile.revision), saved);
  const edited = await profiles.edit(profile.id, async assets => {
    await writeFile(join(assets, 'agent.yaml'), 'kind: injected\n');
    await chmod(join(assets, 'agent.yaml'), 0o755);
  });
  assert.equal(edited.revision, profile.revision);
  const external = join(root, 'external.yaml');
  await writeFile(external, 'unrelated');
  const next = await profiles.edit(profile.id, async assets => {
    await rm(join(assets, 'agent.yaml'));
    await symlink(external, join(assets, 'agent.yaml'));
    await writeFile(join(assets, 'docs/new.md'), 'new revision');
  });
  assert.notEqual(next.revision, profile.revision);
  assert.deepEqual(published.get(next.revision), saved);
  assert.deepEqual(await readFile(join(profiles.assets(next.revision), 'agent.yaml')), saved);
  assert.equal(await readFile(external, 'utf8'), 'unrelated');
});

test('Agent revisions pin Skill metadata and bytes across updates, copies, and unbinds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-bindings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const coordinator = new MemoryCoordinator();
  t.after(() => coordinator.close());
  const skills = new SkillCatalog(root, { coordinator });
  let rejectPublish = false;
  const agents = new AgentProfiles(root, coordinator, async () => {
    if (rejectPublish) throw new Error('OSS unavailable');
  }, undefined, skills);
  await agents.init();
  const initial = await agents.get('default');
  const input = { name: 'review', description: 'Original description', content: 'original bytes\n' };
  const first = await skills.create(input);
  const second = await skills.create(input);
  const helper = await skills.create({ ...input, name: 'helper' });
  const bound = await agents.bindSkill(initial.id, { skillId: first.id, expectedRevision: initial.revision });
  assert.notEqual(bound.revision, initial.revision);
  assert.deepEqual(bound.skills, [{ skillId: first.id, revision: first.revision, latestRevision: first.revision,
    name: input.name, description: input.description, source: { kind: 'local' }, updateAvailable: false }]);
  await assert.rejects(agents.bindSkill(initial.id, { skillId: second.id, expectedRevision: bound.revision }), /同名/);
  await assert.rejects(agents.unbindSkill(initial.id, first.id, initial.revision), /Agent 已修改/);
  const without = await agents.unbindSkill(initial.id, first.id, bound.revision);
  assert.deepEqual(without.skills, []);
  assert.deepEqual(await readdir(join(agents.assets(without.revision), 'skills')), []);
  const swapped = await agents.bindSkill(initial.id, { skillId: second.id, expectedRevision: without.revision });
  assert.notEqual(swapped.revision, bound.revision);
  assert.deepEqual(await assetFiles(agents.assets(swapped.revision)), await assetFiles(agents.assets(bound.revision)));

  const both = await agents.bindSkill(initial.id, { skillId: helper.id, expectedRevision: swapped.revision });
  const copy = await agents.create('Copy', '', initial.id);
  assert.equal(copy.revision, both.revision);
  assert.deepEqual(copy.skills, both.skills);
  const putFirst = await agents.unbindSkill(copy.id, second.id, copy.revision);
  assert.equal((await agents.bindSkill(copy.id, { skillId: second.id, expectedRevision: putFirst.revision })).revision, both.revision);

  const described = await skills.update(second.id, { ...input, description: 'New description', expectedRevision: second.revision });
  const original = await agents.get(initial.id);
  assert.equal(original.revision, both.revision);
  assert.deepEqual(original.skills.find(skill => skill.skillId === second.id), { ...bound.skills[0], skillId: second.id,
    latestRevision: described.revision, updateAvailable: true });
  assert.equal((await agents.bindSkill(initial.id, { skillId: second.id, expectedRevision: both.revision })).revision, both.revision);
  const rebound = await agents.updateSkill(initial.id, second.id, both.revision);
  assert.notEqual(rebound.revision, both.revision);
  assert.deepEqual(await assetFiles(agents.assets(rebound.revision)), await assetFiles(agents.assets(both.revision)));

  const renamed = await skills.update(second.id, { ...input, name: 'renamed', content: 'changed\n', expectedRevision: described.revision });
  const oldName = (await agents.get(copy.id)).skills.find(skill => skill.skillId === second.id);
  assert.equal(oldName?.name, 'review');
  assert.equal(oldName?.latestRevision, renamed.revision);
  const historical = await agents.create('Historical', '');
  const pinned = await agents.bindSkill(historical.id, { skillId: second.id, revision: second.revision, expectedRevision: historical.revision });
  assert.deepEqual(pinned.skills.map(skill => [skill.name, skill.revision]), [['review', second.revision]]);
  rejectPublish = true;
  await assert.rejects(agents.updateSkill(initial.id, second.id, rebound.revision), /OSS unavailable/);
  assert.equal((await agents.get(initial.id)).revision, rebound.revision);
  rejectPublish = false;
  const updated = await agents.updateSkill(initial.id, second.id, rebound.revision);
  assert.equal(updated.skills.find(skill => skill.skillId === second.id)?.name, 'renamed');
  assert.deepEqual((await readdir(join(agents.assets(updated.revision), 'skills'))).sort(), ['helper', 'renamed']);
  assert.equal(await readFile(join(agents.assets(updated.revision), 'skills/renamed/SKILL.md'), 'utf8'), 'changed\n');
  assert.equal(await readFile(join(agents.assets(both.revision), 'skills/review/SKILL.md'), 'utf8'), input.content);
  assert.equal((await agents.get(copy.id)).revision, both.revision);
});

test('Agent binding routes require revisions and Skill deletion observes current bindings', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-skill-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const coordinator = new MemoryCoordinator();
  t.after(() => coordinator.close());
  const skills = new SkillCatalog(root, { coordinator });
  let duringPublish: (() => Promise<void>) | undefined;
  const agents = new AgentProfiles(root, coordinator, async () => { await duringPublish?.(); }, undefined, skills);
  await agents.init();
  const app = createApp({ dataDirectory: root } as never, {} as AppConfig, ['localhost'],
    { read: async () => ({ enabled: true, fetchedAt: '', sandboxes: [] }) },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, agents, undefined, undefined, skills);
  const request = (method: string, path: string, body?: unknown) => app.request(path, {
    method, headers: { host: 'localhost', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const skill = await skills.create({ name: 'sample', description: '', content: 'sample\n' });
  const { revision } = await agents.get('default');
  const base = '/api/agents/default';
  assert.equal((await request('POST', `${base}/remote-skills`, { name: 'sample', repository: 'https://github.com/example/repo',
    expectedRevision: '0'.repeat(64) })).status, 410);
  assert.equal((await request('DELETE', `${base}/skills/sample`, { expectedRevision: revision })).status, 410);
  assert.equal((await request('POST', `${base}/skill-bindings`, { skillId: skill.id })).status, 400);
  assert.equal((await request('POST', `${base}/skill-bindings`, { skillId: 'builtin:cocell', expectedRevision: revision })).status, 403);
  const added = await request('POST', `${base}/skill-bindings`, { skillId: skill.id, revision: skill.revision, expectedRevision: revision });
  assert.equal(added.status, 200);
  const bound = await added.json();
  assert.equal(bound.skills[0].revision, skill.revision);

  const path = 'skills/sample/SKILL.md';
  assert.deepEqual((await (await request('GET', `${base}/files`)).json()).files.map((file: { path: string }) => file.path), ['AGENTS.md']);
  assert.equal((await request('GET', `${base}/files/content?path=${path}`)).status, 400);
  assert.equal((await request('GET', `/api/shared-files/content?path=${path}`)).status, 400);
  assert.equal((await request('POST', `${base}/files`, { path, content: 'bypass' })).status, 400);
  assert.equal((await request('PUT', `${base}/files`, { path, content: 'bypass', version: skill.revision })).status, 400);
  assert.equal((await request('DELETE', `${base}/files`, { path, version: skill.revision })).status, 400);

  const edited = await skills.update(skill.id, { name: skill.name, description: '', content: 'new\n', expectedRevision: skill.revision });
  const endpoint = `${base}/skill-bindings/${skill.id}`;
  assert.equal((await request('PUT', endpoint, { expectedRevision: revision })).status, 409);
  const advanced = await request('PUT', endpoint, { expectedRevision: bound.revision });
  assert.equal(advanced.status, 200);
  const updated = await advanced.json();
  assert.equal(updated.skills[0].revision, edited.revision);
  const copy = await agents.create('Copy', '', 'default');
  const removeSkill = () => request('DELETE', `/api/skills/${skill.id}`, { expectedRevision: edited.revision });
  assert.equal((await removeSkill()).status, 409);
  assert.equal((await request('DELETE', endpoint, { expectedRevision: updated.revision })).status, 200);
  assert.equal((await removeSkill()).status, 409);
  await agents.unbindSkill(copy.id, skill.id, copy.revision);
  assert.equal((await removeSkill()).status, 200);
  assert.equal(await readFile(join(agents.assets(bound.revision), path), 'utf8'), 'sample\n');
  assert.equal(await readFile(join(agents.assets(updated.revision), path), 'utf8'), 'new\n');

  const pending = await skills.create({ name: 'pending', description: '', content: 'pending' });
  const previous = await agents.get('default');
  duringPublish = async () => {
    const result = await request('DELETE', `/api/skills/${pending.id}`, { expectedRevision: pending.revision });
    assert.equal(result.status, 200);
  };
  assert.equal((await request('POST', `${base}/skill-bindings`, { skillId: pending.id,
    expectedRevision: previous.revision })).status, 404);
  assert.deepEqual(await agents.get('default'), previous);
});

test('legacy Agent initialization reuses registered packages after interrupted publication', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-legacy-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const coordinator = new MemoryCoordinator();
  t.after(() => coordinator.close());
  const legacy = new AgentProfiles(root, coordinator);
  await legacy.init();
  const instructions = Buffer.from('\ufeff# Rules\r\n\r\nSee docs/legacy.bin.\r\n');
  const binary = Buffer.from([0xff, 0, 0x42]);
  await legacy.edit('default', async assets => {
    await writeFile(join(assets, 'AGENTS.md'), instructions);
    await writeFile(join(assets, 'docs/legacy.bin'), binary, { mode: 0o755 });
    for (const name of ['local-review', 'remote-review']) {
      const dir = join(assets, 'skills', name);
      await mkdir(join(dir, 'nested'), { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), '---\r\ndescription: From legacy\r\n---\r\n');
      await writeFile(join(dir, 'nested/asset.bin'), binary, { mode: 0o755 });
    }
  });
  const recordPath = join(legacy.root, 'profiles/default.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  delete record.skillBindings;
  const source = { name: 'remote-review', repository: 'https://github.com/example/repo.git/', directory: '/skills/review/',
    ref: 'release', commit: 'b'.repeat(40) };
  await writeFile(recordPath, JSON.stringify({ ...record, remoteSkills: [source] }));
  const before = await legacy.get('default');
  const copy = await legacy.create('Legacy copy', '', before.id);
  const previousFiles = await assetFiles(legacy.assets(before.revision));
  const skills = new SkillCatalog(root, { coordinator, importer: async () => { throw Error('unexpected refetch'); } });
  const failing = new AgentProfiles(root, coordinator, async () => { throw Error('OSS unavailable'); }, undefined, skills);
  await assert.rejects(failing.init(), /OSS unavailable/);
  assert.equal((await legacy.get('default')).revision, before.revision);
  const registered = await skills.list();
  assert.equal(registered.length, 2);
  const local = registered.find(skill => skill.source.kind === 'local')!;
  await skills.update(local.id, { name: local.name, description: 'Edit before retry', content: 'new', expectedRevision: local.revision });

  const agents = new AgentProfiles(root, coordinator, undefined, undefined, skills);
  const replica = new AgentProfiles(root, coordinator, undefined, undefined, new SkillCatalog(root, { coordinator }));
  await Promise.all([agents.init(), replica.init()]);
  const migrated = await agents.get('default');
  assert.notEqual(migrated.revision, before.revision);
  assert.equal((await agents.get(copy.id)).revision, migrated.revision);
  assert.deepEqual(await assetFiles(agents.assets(migrated.revision)), previousFiles);
  assert.deepEqual(await assetFiles(agents.assets(before.revision)), previousFiles);
  const migratedLocal = migrated.skills.find(skill => skill.skillId === local.id);
  assert.equal(migratedLocal?.revision, local.revision);
  assert.equal(migratedLocal?.description, 'From legacy');
  assert.equal(migratedLocal?.updateAvailable, true);
  assert.deepEqual(migrated.skills.find(skill => skill.name === source.name)?.source, { kind: 'github',
    repository: 'https://github.com/example/repo', directory: 'skills/review', ref: source.ref, commit: source.commit });
  await agents.init();
  assert.equal((await agents.get('default')).revision, migrated.revision);
  assert.equal((await skills.list()).length, 2);
  const docEdit = await agents.edit('default', assets => writeFile(join(assets, 'docs/new.md'), 'new doc'));
  assert.deepEqual((await assetFiles(agents.assets(docEdit.revision))).filter(file => file.path !== 'docs/new.md'), previousFiles);
  assert.deepEqual(docEdit.skills, migrated.skills);
});

test('Agent model discovery routes validate kind and preserve the Claude request contract', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const discover = t.mock.fn<typeof discoverModelNames>(async () => ['vendor/z', 'vendor/a']);
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 5).toString('base64')), discover);
  const agents = new AgentProfiles(root, undefined, undefined, credentials);
  await agents.init();
  const agent = await agents.create('Discovery fixture', '', undefined, undefined, {
    codex: { endpoint: 'https://models.example/codex/v1', model: 'codex', credential: 'fixture-codex-key' },
    'claude-code': { endpoint: 'https://models.example/claude', model: 'claude', credential: 'fixture-claude-key' },
  });
  const app = createApp({ dataDirectory: root } as never, {} as AppConfig, ['localhost'],
    { read: async () => ({ enabled: true, fetchedAt: '', sandboxes: [] }) },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, agents);
  const request = (route: string, body: unknown) => app.request(`/api/agents/${route}`, {
    method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const codex = { agentId: agent.id, endpoint: 'https://models.example/codex/v1/responses/', credential: '' };
  const claude = { agentId: agent.id, endpoint: 'https://models.example/claude/v1/messages/', authMode: 'bearer' };

  for (const [route, body] of [
    ['discover-models', { ...codex, kind: 'codex' }],
    ['discover-models', { ...codex, kind: 'codex', endpoint: 'https://other.example/v1', credential: null }],
    ['discover-models', { kind: 'codex', endpoint: 'https://other.example/v1', credential: 'fixture-new-key' }],
    ['discover-models', { ...claude, kind: 'claude-code' }],
    ['discover-claude-models', claude],
  ] as const) {
    const response = await request(route, body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { models: ['vendor/a', 'vendor/z'] });
  }
  assert.equal((await request('discover-models', codex)).status, 400);
  assert.equal((await request('discover-models', { ...codex, kind: 'other' })).status, 400);
  assert.deepEqual(discover.mock.calls.map(call => call.arguments), [
    ['https://models.example/codex/v1', 'responses', 'fixture-codex-key', undefined],
    ['https://other.example/v1', 'responses', '', undefined],
    ['https://other.example/v1', 'responses', 'fixture-new-key', undefined],
    ['https://models.example/claude', 'anthropic-messages', 'fixture-claude-key', 'bearer'],
    ['https://models.example/claude', 'anthropic-messages', 'fixture-claude-key', 'bearer'],
  ]);
  assert.deepEqual(await agents.get(agent.id), agent);
});

test('connection PATCH changes only the chosen engine and never reuses credentials for a different target', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-connection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 5).toString('base64')),
    async () => assert.fail('connection edits must not contact the provider'));
  const profiles = new AgentProfiles(root, undefined, undefined, credentials);
  await profiles.init();
  const endpoint = 'https://models.example';
  await profiles.migrateModels({ agentMigrationDefaults: async () => ({
    codex: { endpoint, model: 'codex', modelEntryId: 'id', channelId: 'code', apiKey: 'fixture-codex' },
    'claude-code': { endpoint, model: 'one', models: ['one', 'two'], modelEntryId: 'two', channelId: 'chat',
      apiKey: 'fixture-claude', authMode: 'api-key', claudeModelAliases: { sonnet: 'two' } },
  }) });
  await profiles.saveModelSelection('default', 'claude-code', {
    expectedRevision: (await profiles.projectHarnesses('default')).revision, model: 'one', models: ['one', 'two'],
  });
  const original = await profiles.saveModelSelection('default', 'claude-code', {
    expectedRevision: (await profiles.projectHarnesses('default')).revision, model: 'two',
  });
  const before = (await profiles.profileRuntime('default'))!.harnesses;
  await profiles.update('default', { name: 'Renamed', description: 'Concurrent edit' });
  const app = createApp({ dataDirectory: root } as never, {} as AppConfig, ['localhost'],
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, profiles);
  const patch = async (kind: string, changes: object, status: number, id = 'default') => {
    const res = await app.request('/api/agents/' + id + '/connections/' + kind, {
      method: 'PATCH', headers: { host: 'localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, expectedRevision: original.revision, ...changes }),
    });
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.doesNotMatch(text, /fixture-|ciphertext/);
    return JSON.parse(text);
  };
  const frozen = crypto.randomUUID();
  await writeFile(join(profiles.root, 'profiles', frozen + '.json'), JSON.stringify({
    ...original, id: frozen, release: { digest: 'sha256:' + original.revision, harnessRevision: 'b'.repeat(64) },
  }));
  await patch('codex', { credential: null }, 409, frozen);
  await patch('codex', { authMode: 'bearer' }, 400);
  await patch('codex', { model: 'other' }, 400);
  await patch('codex', { endpoint: endpoint + '/other' }, 400);
  await patch('claude-code', { authMode: 'bearer', credential: ' ' }, 400);
  await patch('claude-code', { endpoint: 'https://other.example' }, 400);
  const changed = await patch('claude-code', { endpoint: endpoint + '/other/v1/messages', authMode: 'bearer', credential: 'fixture-new' }, 200);
  assert.equal(changed.name, 'Renamed');
  assert.equal(changed.description, 'Concurrent edit');
  assert.equal(changed.centralModelDefaults['claude-code'], 'two');
  const after = (await profiles.profileRuntime('default'))!.harnesses;
  assert.deepEqual(after.codex, before.codex);
  assert.equal(credentials.open('claude-code', after['claude-code']!), 'fixture-new');
  assert.deepEqual(after['claude-code'], { ...before['claude-code'], endpoint: endpoint + '/other', authMode: 'bearer',
    ciphertext: after['claude-code']!.ciphertext });
  await patch('codex', { credential: null }, 409);
  const cleared = await patch('codex', { expectedRevision: changed.revision, credential: null }, 200);
  assert.equal(cleared.harnesses.codex.hasCredential, false);
  assert.equal(cleared.harnesses['claude-code'].hasCredential, true);
});

test('Agent installation metadata reads only the current Box pin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-installation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profiles = new AgentProfiles(root);
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 5).toString('base64')));
  const runtime = new AgentRuntime(profiles, async () => assert.fail('read the selected profile'), '/harness/bin/node',
    credentials, async () => assert.fail('read a file from the Sandbox'));
  const box = { id: 'installed-box', status: 'paused', template: 'default', workingDirectory: '/workspace' } as const;
  const project = { id: 'project', sandbox: box };
  const installation = { agentId: 'installed-agent', revision: 'a'.repeat(64) };
  const pins = join(profiles.root, 'boxes');
  await mkdir(pins, { recursive: true });
  const pin = join(pins, `${box.id}.json`);
  const legacyPin = JSON.stringify({ projectId: project.id, ...installation });
  const installedPin = JSON.stringify({ projectId: project.id, ...installation, installed: true,
    modelsDigest: 'b'.repeat(64), refreshedCodexCwd: '/workspace' });
  await writeFile(pin, installedPin);

  await t.test('no Sandbox or current Box ID has no installation', async () => {
    assert.equal(await runtime.installationFor({ id: project.id }), undefined);
    assert.equal(await runtime.installationFor({ ...project, sandbox: { ...box, id: '' } }), undefined);
  });
  await t.test('a Box without a pin has no installation', async () => {
    assert.equal(await runtime.installationFor({ ...project, sandbox: { ...box, id: 'missing-box' } }), undefined);
  });
  await t.test('only the pinned Agent ID and revision are returned', async () => {
    assert.deepEqual(await runtime.installationFor(project), installation);
    assert.equal(await readFile(pin, 'utf8'), installedPin);
  });
  await t.test('a mismatched pin throws 409', async () => {
    await assert.rejects(async () => runtime.installationFor({ ...project, id: 'other-project' }),
      { status: 409, message: 'Sandbox 的 Agent 安装记录与项目不匹配' });
  });
  await t.test('legacy installation pins are readable', async () => {
    await writeFile(pin, legacyPin);
    assert.deepEqual(await runtime.installationFor(project), installation);
  });
  await t.test('invalid installation fields are omitted', async () => {
    for (const fields of [{ agentId: installation.agentId }, { ...installation, revision: { private: 'fixture' } }]) {
      await writeFile(pin, JSON.stringify({ projectId: project.id, ...fields }));
      assert.equal(await runtime.installationFor(project), undefined);
    }
  });
});

test('Agent migration and credential edits affect new Boxes while installed Boxes keep their revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-agent-models-'));
  const crypto = new SecretCrypto(Buffer.alloc(32, 5).toString('base64'));
  let stored: StoredModelCatalog | null = null;
  const models = new ModelService({ init: async () => {}, load: async () => stored,
    save: async (_revision, next) => { stored = next; return true; } }, crypto,
  { endpoint: 'https://codex.example/v1', model: 'codex-old', apiKey: 'fixture-codex-token', models: [] });
  await models.init();
  const old = await models.catalog();
  await models.update({ ...old, claudeDefaultModelId: 'claude-model', channels: [...old.channels, {
    id: 'claude', name: 'Claude', protocol: 'anthropic-messages', authMode: 'bearer', enabled: true,
    endpoint: 'https://claude.example/v1', apiKey: 'fixture-claude-token',
    models: [{ id: 'claude-model', model: 'claude-old', visible: true }],
  }] });
  const credentials = new AgentHarnessCredentials(crypto);
  const { AgentProfiles } = await import('./agent-profiles.js');
  const profiles = new AgentProfiles(root, undefined, undefined, credentials);
  let agentId = 'default';
  const runtime = new AgentRuntime(profiles, async () => agentId, '/harness/bin/node', credentials);
  const agentModels = new AgentModels(models, credentials, runtime);
  const app = new Hono();
  app.onError((error, c) => {
    if (!(error instanceof HttpError)) throw error;
    return c.json({ error: error.message }, error.status as 400);
  });
  installAgentRoutes(app, profiles);
  try {
    await profiles.init();
    const before = await profiles.get('default');
    await profiles.migrateModels(models);
    const migrated = await profiles.get('default');
    assert.notEqual(migrated.revision, before.revision);
    assert.equal(migrated.harnesses?.codex?.hasCredential, true);
    assert.equal(migrated.harnesses?.['claude-code']?.authMode, 'bearer');
    assert.deepEqual(await readdir(profiles.assets(migrated.revision)), await readdir(profiles.assets(before.revision)));
    const cipher = await readFile(join(profiles.assets(migrated.revision), '../runtime.json'), 'utf8');
    assert.doesNotMatch(cipher, /fixture-(codex|claude)-token/);
    assert.doesNotMatch(await (await app.request('/api/agents')).text(), /fixture-(codex|claude)-token|ciphertext/);
    assert.equal((await stat(join(profiles.assets(migrated.revision), '../runtime.json'))).mode & 0o777, 0o600);

    const projected = new Map<string, { revision: string; harnesses: Record<string, { credential: string }> }>();
    const box = (id: string, failInstall = false) => ({
      sandboxId: id,
      files: { write: async () => {} },
      commands: { run: async (command: string, options: { envs?: Record<string, string> }) => {
        if (options.envs) {
          assert.doesNotMatch(command, /fixture-(codex|claude)-token/);
          if (failInstall) return { exitCode: 1 };
          projected.set(id, JSON.parse(Buffer.from(Object.values(options.envs).join(''), 'base64').toString('utf8')));
        }
        return { exitCode: 0 };
      } },
    }) as unknown as Parameters<typeof runtime.install>[0];
    const signal = AbortSignal.timeout(3000);
    await runtime.install(box('old-box'), 'project', signal);
    const cwd = '/home/agent/workspace';
    let skillReloads = 0;
    const reloadSkills = async () => {
      if (++skillReloads === 1) throw new Error('Codex not ready');
    };
    await assert.rejects(runtime.refreshCodexSkills('old-box', 'project', cwd, reloadSkills), /Codex not ready/);
    const edit = (endpoint: string, credential: string | null) => app.request('/api/agents/default', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: migrated.name, description: '', expectedRevision: migrated.revision, harnesses: {
        codex: { endpoint, model: 'codex-new', credential },
        'claude-code': { endpoint: 'https://claude.example/proxy/v1/messages/', model: 'claude-new', credential: null },
      } }),
    });
    const crossOrigin = await edit('https://elsewhere.example/v1', '');
    assert.equal(crossOrigin.status, 400);
    assert.equal((await profiles.get('default')).revision, migrated.revision);
    assert.equal((await edit('https://codex.example/' + '测'.repeat(400), '')).status, 400);
    const response = await edit('https://codex.example/new/v1/responses/', '');
    assert.equal(response.status, 200);
    const updated = await response.json();
    assert.notEqual(updated.revision, migrated.revision);
    assert.equal(updated.harnesses.codex.hasCredential, true);
    assert.equal(updated.harnesses['claude-code'].hasCredential, false);
    assert.equal(updated.harnesses.codex.endpoint, 'https://codex.example/new/v1');
    assert.equal(updated.harnesses['claude-code'].endpoint, 'https://claude.example/proxy');
    await assert.rejects(runtime.install(box('failed-box', true), 'project', signal), /无法在 Sandbox 中安装 Agent 运行配置/);
    assert.equal(projected.has('failed-box'), false);
    assert.deepEqual(await runtime.projectRuntime('project', 'failed-box'), {});
    assert.equal(await runtime.install(box('old-box'), 'project', signal), migrated.revision);
    await runtime.install(box('rebuilt-box'), 'project', signal);
    assert.equal(projected.get('rebuilt-box')?.revision, updated.revision);
    assert.equal(projected.get('rebuilt-box')?.harnesses.codex?.credential, 'fixture-codex-token');
    assert.equal(projected.get('rebuilt-box')?.harnesses['claude-code']?.credential, '');
    const other = await profiles.create('Alternate', '', 'default', false, {
      codex: { endpoint: 'https://alternate.example/v1', model: 'codex-alternate', credential: 'alternate-fixture' },
    });
    agentId = other.id;
    await runtime.refreshCodexSkills('old-box', 'project', cwd, reloadSkills);
    await runtime.refreshCodexSkills('old-box', 'project', cwd, reloadSkills);
    assert.equal(skillReloads, 2);
    assert.equal(projected.get('old-box')?.revision, migrated.revision);
    assert.equal((await agentModels.config('project', 'old-box')).defaults.model, 'codex-old');
    assert.equal((await agentModels.config('project', 'rebuilt-box')).defaults.model, 'codex-new');
    assert.equal((await agentModels.config('project', 'pre-agent-box')).defaults.model, 'codex-old');
    await runtime.install(box('new-box'), 'project', signal);
    assert.equal(projected.get('new-box')?.revision, other.revision);
    const target = { projectId: 'project' };
    const settings = { model: 'codex-old', modelEntryId: old.defaultModelId! };
    const resolved = await agentModels.selection(target, settings, 'resume', 'new-box');
    assert.equal(resolved?.model, 'codex-alternate');
    assert.match(resolved?.agentProvider ?? '', /^cocell_agent_/);
    await assert.rejects(agentModels.selection(target, settings, 'new', 'new-box'), /请选择项目 Agent 的默认模型/);
    await profiles.migrateModels(models);
    assert.equal((await profiles.get('default')).revision, updated.revision);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('remote rules follow cwd and refresh without changing trusted instructions or loading skill bodies', async () => {
  const files = new Map([
    ['AGENTS.md', 'root'], ['app/AGENTS.override.md', 'near'], ['app/AGENTS.md', 'ignored'],
    ['app/CLAUDE.md', 'x'.repeat(9000)], ['app/nested/AGENTS.md', 'unrelated'], ['other/AGENTS.md', 'unrelated'],
    ['.agents/skills/build/SKILL.md', 'shadowed'], ['app/.claude/skills/build/SKILL.md', 'shadowed'],
    ['app/.agents/skills/build/SKILL.md', '---\ndescription: build here\n---\nprivate skill body'],
    ['.claude/skills/check/SKILL.md', '---\ndescription: run checks\n---\nmore private content'],
  ]);
  const client = new CellboxClient({ baseUrl: 'http://localhost', fetch: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.method, 'GET');
    if (url.pathname === '/v1/boxes/box-a') return Response.json({ id: 'box-a', phase: 'running', workspace: '/work', ownerKey: 'project:a' });
    assert.equal(url.pathname, '/v1/boxes/box-a/files');
    const path = url.searchParams.get('path')!;
    if (url.searchParams.has('list')) {
      const prefix = path === '.' ? '' : path + '/';
      const children = new Map();
      for (const key of files.keys()) if (key.startsWith(prefix)) {
        const [name, child] = key.slice(prefix.length).split('/');
        children.set(name, { name, directory: !!child });
      }
      return Response.json([...children.values()]);
    }
    assert.match(new Headers(init?.headers).get('range')!, /^bytes=0-(4096|8192)$/);
    const text = files.get(path)!;
    assert.doesNotMatch(text, /ignored|unrelated|shadowed/);
    return new Response(text);
  } });
  const read = () => workspaceContext(client, 'box-a', '/work/app', key => key === 'project:a', AbortSignal.timeout(2000));
  const result = await read();
  assert.doesNotMatch(result, /private/);
  const { rules, skills, incomplete } = JSON.parse(result);
  assert.match(incomplete, /omitted/);
  assert.deepEqual(rules, [{ path: '/work/AGENTS.md', text: 'root' },
    { path: '/work/app/CLAUDE.md', text: 'x'.repeat(8192), truncated: true },
    { path: '/work/app/AGENTS.override.md', text: 'near' }]);
  assert.deepEqual(skills, [
    { name: 'build', path: '/work/app/.agents/skills/build/SKILL.md', description: 'build here' },
    { name: 'check', path: '/work/.claude/skills/check/SKILL.md', description: 'run checks' },
  ]);
  files.set('app/AGENTS.override.md', 'updated rule');
  assert.match(await read(), /updated rule/);
  assert.doesNotMatch(environmentInstructions('/work/app'), /updated rule/);
  files.clear();
  for (let i = 0; i < 17; ++i) files.set('app/.agents/skills/task-' + i + '/SKILL.md', 'not injected');
  const limited = JSON.parse(await read());
  assert.equal(limited.skills.length, 16);
  assert.match(limited.incomplete, /omitted/);
  files.clear();
  assert.deepEqual(JSON.parse(await read()), { rules: [], skills: [] });
});

test('remote discovery rejects stale owners, out-of-scope directories and unavailable Boxes', async () => {
  let status = 200, reads = 0;
  const client = new CellboxClient({ baseUrl: 'http://localhost', fetch: async input => {
    if (!String(input).includes('/files')) return Response.json({ id: 'box-a', phase: 'running', workspace: '/work', ownerKey: 'project:a' });
    reads++;
    if (String(input).includes('skills')) return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400 });
    return Response.json([{ name: '.claude', directory: true }], { status });
  } });
  const read = (cwd: string, owner: string) => workspaceContext(client, 'box-a', cwd, key => key === owner, AbortSignal.timeout(2000));
  await assert.rejects(read('/work', 'project:b'), /不可用/);
  await assert.rejects(read('/work-other', 'project:a'), /不在绑定/);
  assert.equal(reads, 0);
  assert.deepEqual(JSON.parse(await read('/work', 'project:a')), { rules: [], skills: [] });
  status = 503;
  await assert.rejects(read('/work', 'project:a'), /503/);
});

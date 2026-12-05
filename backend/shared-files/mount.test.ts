import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publishSharedDirectory } from './mount.js';
import { SharedFiles } from './service.js';
import { loadSharedMountConfig } from './config.js';
import { MemoryCoordinator } from '../infra/storage/coordination.js';
import { Hono } from 'hono';
import { installAgentRoutes } from './agent-routes.js';
import { AgentHarnessCredentials } from './agent-harnesses.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { ModelService } from '../models/service.js';
import type { StoredModelCatalog } from '../models/repository.js';
import { HttpError } from '../../util/errors.js';
import { AgentModels } from '../models/agent-models.js';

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
    assert.equal((await catalog.files(initial).read('skills/review/SKILL.md')).content,'review');
    const current = await catalog.get(clone.id);
    assert.equal(current.coCellSkillEnabled, true);
    const selected = await catalog.setCoCellSkill(clone.id, false, current.revision);
    assert.notEqual(selected.revision, current.revision);
    assert.equal(selected.coCellSkillEnabled, false);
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
  const { AgentRuntime } = await import('./agent-runtime.js');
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

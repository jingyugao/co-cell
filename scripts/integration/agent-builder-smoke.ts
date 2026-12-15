/** Explicit, offline, local browser-to-worker smoke. Run with pnpm exec tsx scripts/integration/agent-builder-smoke.ts. */
import assert from 'node:assert/strict';
import { execFile as callbackExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';
import { AgentBuilder } from '../../backend/agent-builder/service.js';
import { draftDigest, freezeDraftFiles } from '../../backend/agent-builder/drafts.js';
import { installAgentBuilderRoutes } from '../../backend/agent-builder/routes.js';
import { AgentHarnessCredentials } from '../../backend/shared-files/agent-harnesses.js';
import { AgentProfiles } from '../../backend/shared-files/agent-profiles.js';
import { installAgentRoutes } from '../../backend/shared-files/agent-routes.js';
import { SecretCrypto } from '../../backend/secrets/crypto.js';
import { SkillCatalog } from '../../backend/skills/catalog.js';
import { HttpError } from '../../util/errors.js';
import { verifyBuiltBox } from './agent-builder-box.js';

const execFile = promisify(callbackExecFile);
const source = resolve(process.env.COCELL_AGENT_SMOKE_BASE ?? 'deploy/box-wrap/artifacts/cocell-harness.tar.gz');
const cellbox = resolve(process.env.COCELL_AGENT_SMOKE_CELLBOX ?? '../cell-box');
const scratch = await mkdtemp(join(tmpdir(), 'cocell-agent-smoke-'));
await chmod(scratch, 0o755);
const shared = join(scratch, 'shared');
const spool = join(scratch, 'spool');
const records = join(scratch, 'records');
const market = join(scratch, 'market');
const ociLayout = join(scratch, 'module-layout');
const moduleRegistry = 'registry.example';
const moduleType = 'application/vnd.cocell.agent.module.v1';
const config = join(scratch, 'worker.json');
const started = Date.now();
const hash = createHash('sha256');
for await (const chunk of createReadStream(source)) hash.update(chunk as Buffer);
const baseDigest = hash.digest('hex');
const workerArgs = ['--user', '--map-root-user', '--net', 'uv', 'run', '--no-project', 'python',
  resolve('deploy/scripts/cellbox/agent_build_worker.py'), '--config', config, '--once'];
const pack = (layer: string, args: string[]) => execFile('uv', ['run', '--no-project', 'python',
  resolve('deploy/scripts/cellbox/agent_module_pack.py'), '--output', join(scratch, layer), ...args], { timeout: 120_000 });
async function moduleSource(tag: string, layer: string, annotations: string[] = []) {
  const { stdout } = await execFile('oras', ['push', '--oci-layout', ociLayout + ':' + tag, '--format', 'json',
    '--artifact-type', moduleType, ...annotations, layer + ':' + moduleType + '.tar'], { cwd: scratch, timeout: 30_000 });
  const { digest } = JSON.parse(stdout);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  return moduleRegistry + '/modules/' + tag + '@' + digest;
}
let vite: Awaited<ReturnType<typeof createServer>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let builder: AgentBuilder | undefined;
try {
  await Promise.all([mkdir(join(shared, 'harness/versions'), { recursive: true }), mkdir(spool), mkdir(records),
    mkdir(join(market, '.claude-plugin'), { recursive: true }), mkdir(join(market, 'plugins/demo/.claude-plugin'), { recursive: true })]);
  for (const path of [shared, join(shared, 'harness'), join(shared, 'harness/versions')]) await chmod(path, 0o755);
  await writeFile(join(market, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'fixture-market', owner: { name: 'fixture' },
    plugins: [{ name: 'demo', source: './plugins/demo', version: '1.0.0' }] }));
  await writeFile(join(market, 'plugins/demo/.claude-plugin/plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
  await writeFile(config, JSON.stringify({ spool, shared, records, bases: { base: { bundle: source, sha256: baseDigest } }, marketplaces: { 'fixture-market': market } }), { mode: 0o644 });
  await execFile('unshare', workerArgs, { timeout: 30_000 });
  await Promise.all([
    pack('platform.tar', ['--base', source, '--version', 'smoke']),
    pack('business.tar', ['--directory', resolve('scripts/integration/fixtures/agent-module')]),
  ]);
  const platformSource = await moduleSource('platform', 'platform.tar');
  const businessSource = await moduleSource('business', 'business.tar');
  const importsYaml = (business: string) => `- alias: cocell\n  source: ${platformSource}\n- alias: team\n  source: ${business}\n`;
  const skills = new SkillCatalog(shared);
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 1).toString('base64')));
  const profiles = new AgentProfiles(shared, undefined, undefined, credentials, skills, records);
  await profiles.init();
  const skill = await skills.create({ name: 'fixture-skill', description: 'Offline skill', content: '---\nname: fixture-skill\ndescription: Offline skill\n---\nOnly offline content.\n' });
  await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { model: 'offline-codex', endpoint: 'https://example.invalid', credential: 'fixture' },
    'claude-code': { model: 'offline-claude', endpoint: 'https://example.invalid', credential: 'fixture' },
  } });
  const objects = new Map<string, Buffer>();
  builder = new AgentBuilder(profiles, { catalog: skills, modules: { registries: [moduleRegistry], ociLayout } }, spool, undefined, {
    async get(key) { const bytes = objects.get(key); assert(bytes, key); return bytes; },
    async put(key, bytes) { assert(!objects.has(key), key); objects.set(key, bytes); },
  });
  await builder.init();
  const options = await builder.options();
  assert(options.configured, 'The offline worker must advertise a healthy registered base');
  assert.equal(options.moduleImports, true);
  assert.deepEqual(options.bases, [{ name: 'base', digest: baseDigest }]);
  builder.start(error => console.error('Reconciliation error', error));
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 400 : 500));
  installAgentRoutes(app, profiles);
  installAgentBuilderRoutes(app, builder);
  app.get('/api/images', c => c.json([]));
  vite = await createServer({ configFile: resolve('vite.config.ts'), server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  const address = vite.httpServer!.address();
  assert(address && typeof address !== 'string');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const response = await app.fetch(new Request(request.url(), { method: request.method(), headers: request.headers(),
      ...(request.postData() ? { body: request.postData() } : {}) }));
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.route('**/__agent-builder-smoke', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="root"></div>' }));
  await page.goto(`http://127.0.0.1:${address.port}/__agent-builder-smoke`);
  await page.evaluate(async () => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountAgentManagement } = await import('/fe/features/shared-files/AgentBuilder.test-fixture.tsx');
    mountAgentManagement(document.getElementById('root'));
  });
  await page.getByRole('button', { name: '新建草稿', exact: true }).click();
  const rules = 'Offline smoke instructions.\n';
  const codexConfig = 'model_reasoning_effort = "high"\n';
  const claudeSettings = '{"permissions":{}}\n';
  const agentYaml = (name: string) => `name: ${name}\nmodels:\n  codex: offline-codex\n  claude-code: offline-claude\nmultiAgent: false\n`;
  const mine = page.getByRole('region', { name: '我的文件' });
  const edit = async (path: string, content: string, create = false) => {
    await mine.getByRole('button', { name: create ? '新建文件' : path, exact: true }).click();
    if (create) await page.getByLabel('文件路径').fill(path);
    await page.getByLabel('文件内容').fill(content);
    await page.getByRole('button', { name: create ? '创建文件' : '保存文件', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '草稿已保存' })).toBeVisible();
  };
  await edit('Agentfile', `FROM base\nRUN claude plugin install demo@fixture-market\nRUN cocell skill install catalog:${skill.id}\nCOPY AGENTS.md AGENTS.md\n`);
  await edit('agent.yaml', agentYaml('Offline Agent Release'));
  await edit('AGENTS.md', rules);
  await edit('imports.yaml', importsYaml(businessSource), true);
  await edit('codex/config.toml', codexConfig, true);
  await edit('claude/settings.json', claudeSettings, true);
  await edit('skills/local-demo/SKILL.md', '# Local Skill\n', true);
  await edit('hooks/start.sh', '#!/bin/sh\n', true);
  await edit('plugins/local/.claude-plugin/plugin.json', '{"name":"local"}\n', true);
  await page.getByRole('button', { name: '构建并验证' }).click();
  await page.getByText('输入已就绪，等待隔离 worker').waitFor({ timeout: 60_000 });
  const workerStart = Date.now();
  await execFile('unshare', workerArgs, { timeout: 12 * 60_000, maxBuffer: 2 * 1024 * 1024 });
  const workerSeconds = (Date.now() - workerStart) / 1000;
  await page.getByText('Release 已生成，可在项目中选择', { exact: false }).waitFor({ timeout: 60_000 }).catch(async error => {
    const [current] = await builder!.drafts();
    console.error((await builder!.builds(current.id))[0]);
    throw error;
  });
  const [summary] = await builder.drafts();
  const draft = await builder.draft(summary.id);
  const [build] = await builder.builds(draft.id);
  assert.equal(build.status, 'succeeded', build.error);
  assert(build.release);
  const release = build.release;
  const exported = await app.request(`/api/agents/${release.id}/release`);
  assert.equal(exported.status, 200);
  const manifest = await exported.text();
  assert.equal('sha256:' + createHash('sha256').update(manifest).digest('hex'), release.digest);
  assert.equal(JSON.parse(manifest).baseDigest, baseDigest);
  assert.deepEqual(JSON.parse(manifest).models, draft.models);
  assert.equal(JSON.parse(manifest).draftDigest, draftDigest(freezeDraftFiles(draft.files)));
  assert.deepEqual(JSON.parse(manifest).pins, release.pins);
  const assembly = JSON.parse(manifest).assembly;
  assert.deepEqual(assembly.modules.map(({ alias, source }: { alias: string; source: string }) => [alias, source]),
    [['cocell', platformSource], ['team', businessSource]]);
  assert.doesNotMatch(manifest, /ciphertext|example\.invalid/);
  const versionRoot = join(shared, 'harness/versions', release.harnessRevision);
  for (const file of assembly.configs) {
    const bytes = await readFile(join(versionRoot, 'assets/native', file.path));
    assert.equal('sha256:' + createHash('sha256').update(bytes).digest('hex'), file.digest);
  }
  const native = {
    codexConfig: await readFile(join(versionRoot, 'assets/native/codex/config.toml'), 'utf8'),
    claudeSettings: await readFile(join(versionRoot, 'assets/native/claude/settings.json'), 'utf8'),
    codexHooks: await readFile(join(versionRoot, 'assets/native/codex/hooks.json'), 'utf8'),
  };
  const sol = await readFile(join(versionRoot, 'assets/native/codex/sol.config.toml'), 'utf8');
  const terra = await readFile(join(versionRoot, 'assets/native/codex/terra.config.toml'), 'utf8');
  assert.match(sol, /"?model"? = "gpt-6\.2-sol"\s+"?model_reasoning_effort"? = "xhigh"/);
  assert.match(terra, /"?model"? = "gpt-6\.1-terra"\s+"?model_reasoning_effort"? = "high"/);
  assert.match(native.codexConfig, /example-fixture/);
  assert.match(native.codexConfig, /model_reasoning_effort.*high/);
  assert.equal(await readFile(join(versionRoot, 'assets/AGENTS.md'), 'utf8'), rules);
  for (const [path, content] of Object.entries(draft.files))
    assert.equal(await readFile(join(versionRoot, 'assets/draft', path), 'utf8'), content);
  assert.equal(await readFile(join(versionRoot, 'assets/skills/local-demo/SKILL.md'), 'utf8'), '# Local Skill\n');
  assert.match(await readFile(join(versionRoot, 'assets/skills/fixture-skill/SKILL.md'), 'utf8'), /Only offline content/);
  assert.equal(JSON.parse(await readFile(join(versionRoot, 'plugins/fixture-market/demo/.claude-plugin/plugin.json'), 'utf8')).name, 'demo');
  const patch = await app.request(`/api/agents/${release.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Changed', description: '' }) });
  assert.equal(patch.status, 409);
  const original = await profiles.get(release.id);
  await edit('agent.yaml', agentYaml('Changed draft'));
  let [edited] = await builder.drafts();
  assert.equal(edited.name, 'Changed draft');
  assert.notEqual(edited.version, draft.version);
  assert.deepEqual(await profiles.get(release.id), original);
  assert.equal(await (await app.request(`/api/agents/${release.id}/release`)).text(), manifest);
  assert.equal(await readFile(join(versionRoot, 'assets/draft/agent.yaml'), 'utf8'), agentYaml('Offline Agent Release'));
  const releaseView = page.getByRole('region', { name: '可用 Agent', exact: true });
  await expect(releaseView.getByText('Offline Agent Release')).toBeVisible();
  await releaseView.getByText('Offline Agent Release').click();
  await expect(page.getByRole('link', { name: '查看 Release 清单' })).toHaveAttribute('href', `/api/agents/${release.id}/release`);
  await page.goto(`http://127.0.0.1:${address.port}/__agent-builder-smoke`);
  await page.evaluate(async () => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountProjects } = await import('/fe/features/shared-files/AgentBuilder.test-fixture.tsx');
    mountProjects(document.getElementById('root'));
  });
  await page.getByRole('button', { name: '＋ 创建项目' }).click();
  await page.getByLabel('项目 Agent').selectOption(release.id);
  assert.match(await page.getByLabel('项目 Agent').locator('option:checked').innerText(), /Offline Agent Release/);
  await verifyBuiltBox(shared, profiles, credentials, release.id, native);
  const guest = join(scratch, 'guest.test');
  await execFile('go', ['test', '-c', '-o', guest, './internal/guest'], { cwd: cellbox,
    env: { ...process.env, GOPROXY: 'off', GOTOOLCHAIN: 'local' }, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
  const selected = `/releases/versions/${release.harnessRevision}`;
  const guestResult = await execFile('bwrap', ['--die-with-parent', '--new-session', '--unshare-net', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--ro-bind', join(shared, 'harness'), '/releases', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
    '--unshare-user', '--uid', '0', '--gid', '0', '--ro-bind', guest, '/guest.test',
    '--setenv', 'CELLBOX_TEST_CLAUDE_PLUGIN_RELEASE', selected, '/guest.test', '-test.run=^TestPackagedClaudePluginRelease$', '-test.v'],
    { timeout: 30_000, maxBuffer: 1024 * 1024 });
  const encoded = /PLUGIN_SETTINGS=(\S+)/.exec(guestResult.stdout)?.[1];
  assert(encoded, guestResult.stdout);
  const policy = JSON.parse(Buffer.from(encoded, 'base64').toString());
  assert.equal(policy.enabledPlugins['demo@fixture-market'], true);
  assert.equal(policy.extraKnownMarketplaces['fixture-market'].source.path, selected + '/plugins/fixture-market');
  assert.equal(policy.enabledPlugins['example-business@cocell-module-team'], true);
  // Drive both reconciliation orders deterministically with the same real API, worker and shared filesystem.
  await builder.close();
  // Change only the pinned OCI manifest digest. The layer and the first Release remain byte-identical.
  const changedSource = await moduleSource('business', 'business.tar', ['--annotation', 'org.opencontainers.image.description=repacked']);
  assert.notEqual(changedSource, businessSource);
  const changedDraft = await builder.draft(edited.id);
  edited = await builder.saveFiles({ ...changedDraft.files, 'agent.yaml': draft.files['agent.yaml'],
    'imports.yaml': importsYaml(changedSource) }, edited.id, edited.version);
  const changed = await builder.build(edited.id, edited.version);
  await builder.reconcile();
  await execFile('unshare', workerArgs, { timeout: 12 * 60_000, maxBuffer: 2 * 1024 * 1024 });
  await builder.reconcile();
  const changedBuild = await builder.getBuild(changed.id);
  assert.equal(changedBuild.status, 'succeeded', changedBuild.error);
  assert.notEqual(changedBuild.release!.digest, release.digest);
  assert.notEqual(changedBuild.release!.harnessRevision, release.harnessRevision);
  assert.equal(await (await app.request(`/api/agents/${release.id}/release`)).text(), manifest);
  const beforeTimeouts = (await profiles.list()).map(profile => profile.id).sort();
  const versions = join(shared, 'harness/versions');
  const beforeVersions = (await readdir(versions)).sort();
  const timeoutOutcomes: Record<string, string> = {};
  for (const first of ['worker', 'api'] as const) {
    const job = await builder.build(edited.id, edited.version);
    await builder.reconcile();
    const jobDir = join(spool, job.id);
    const old = new Date(Date.now() - 46 * 60_000);
    await utimes(join(jobDir, 'request.json'), old, old);
    if (first === 'api') await builder.reconcile();
    await execFile('unshare', workerArgs, { timeout: 30_000 });
    const workerError = first === 'worker' ? JSON.parse(await readFile(join(jobDir, 'status.json'), 'utf8')).error : undefined;
    await builder.reconcile();
    const result = await builder.getBuild(job.id);
    assert.equal(result.status, 'failed');
    assert.equal(result.release, undefined);
    if (first === 'worker') assert.equal(result.error, workerError);
    assert.match(result.error ?? '', first === 'worker' ? /deadline/ : /超时/);
    assert.deepEqual(await builder.build(edited.id, edited.version, job.id), result);
    assert.deepEqual((await profiles.list()).map(profile => profile.id).sort(), beforeTimeouts);
    assert.deepEqual((await readdir(versions)).sort(), beforeVersions);
    await assert.rejects(readdir(jobDir), { code: 'ENOENT' });
    timeoutOutcomes[first] = result.error!;
  }
  console.log(JSON.stringify({ result: 'PASS', baseDigest, release: release.digest, releaseId: release.id,
    harnessRevision: release.harnessRevision, changedRelease: changedBuild.release!.digest,
    assembly, pins: release.pins, workerSeconds, timeoutOutcomes, totalSeconds: (Date.now() - started) / 1000 }, null, 2));
} finally {
  await builder?.close();
  await browser?.close();
  await vite?.close();
  await rm(scratch, { recursive: true, force: true });
}

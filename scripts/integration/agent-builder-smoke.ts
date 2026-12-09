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
const config = join(scratch, 'worker.json');
const started = Date.now();
const hash = createHash('sha256');
for await (const chunk of createReadStream(source)) hash.update(chunk as Buffer);
const baseDigest = hash.digest('hex');
const workerArgs = ['--user', '--map-root-user', '--net', 'uv', 'run', '--no-project', 'python',
  resolve('deploy/scripts/cellbox/agent_build_worker.py'), '--config', config, '--once'];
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
  const skills = new SkillCatalog(shared);
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 1).toString('base64')));
  const profiles = new AgentProfiles(shared, undefined, undefined, credentials, skills, records);
  await profiles.init();
  const skill = await skills.create({ name: 'fixture-skill', description: 'Offline skill', content: '---\nname: fixture-skill\ndescription: Offline skill\n---\nOnly offline content.\n' });
  await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { model: 'offline-codex', endpoint: 'https://example.invalid', credential: 'fixture' },
    'claude-code': { model: 'offline-claude', endpoint: 'https://example.invalid', credential: 'fixture' },
  } });
  builder = new AgentBuilder(profiles, { catalog: skills }, spool);
  await builder.init();
  const options = await builder.options();
  assert(options.configured, 'The offline worker must advertise a healthy registered base');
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
  await page.getByRole('button', { name: '构建 Agent' }).click();
  await expect(page.getByLabel('基础 Harness')).toHaveValue('base');
  await page.getByLabel('Agent 名称').fill('Offline Agent Release');
  await page.getByLabel('Codex', { exact: true }).check();
  await page.getByLabel('Claude Code', { exact: true }).check();
  await page.getByRole('button', { name: '添加 Plugin' }).click();
  await page.getByLabel('来源').fill('demo@fixture-market');
  await page.getByRole('button', { name: '添加 Skill' }).click();
  await page.getByLabel('来源').last().fill(`catalog:${skill.id}`);
  await page.getByRole('button', { name: '添加 指令' }).click();
  await page.getByLabel('来源').last().fill('AGENTS.md');
  await page.getByLabel('AGENTS.md', { exact: true }).fill('Offline smoke instructions.\n');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await page.getByText('草稿已保存。').waitFor();
  await page.getByRole('button', { name: '构建并验证' }).click();
  await page.getByText('输入已就绪，等待隔离 worker').waitFor({ timeout: 60_000 });
  const workerStart = Date.now();
  await execFile('unshare', workerArgs, { timeout: 12 * 60_000, maxBuffer: 2 * 1024 * 1024 });
  const workerSeconds = (Date.now() - workerStart) / 1000;
  await page.getByText('Release 已生成，可在项目中选择', { exact: false }).waitFor({ timeout: 60_000 });
  const [draft] = await builder.drafts();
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
  assert.deepEqual(JSON.parse(manifest).pins, release.pins);
  assert.doesNotMatch(manifest, /ciphertext|example\.invalid/);
  const versionRoot = join(shared, 'harness/versions', release.harnessRevision);
  assert.equal(await readFile(join(versionRoot, 'assets/AGENTS.md'), 'utf8'), 'Offline smoke instructions.\n');
  assert.match(await readFile(join(versionRoot, 'assets/skills/fixture-skill/SKILL.md'), 'utf8'), /Only offline content/);
  assert.equal(JSON.parse(await readFile(join(versionRoot, 'plugins/fixture-market/demo/.claude-plugin/plugin.json'), 'utf8')).name, 'demo');
  const patch = await app.request(`/api/agents/${release.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Changed', description: '' }) });
  assert.equal(patch.status, 409);
  const original = await profiles.get(release.id);
  await page.getByLabel('Agent 名称').fill('Changed draft');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await page.getByText('草稿已保存。').waitFor();
  const [edited] = await builder.drafts();
  assert.equal(edited.name, 'Changed draft');
  assert.notEqual(edited.version, draft.version);
  assert.deepEqual(await profiles.get(release.id), original);
  await page.getByRole('button', { name: '返回 Agent 管理' }).click();
  await page.getByRole('button', { name: 'Offline Agent Release' }).click();
  const releaseView = page.getByRole('region', { name: 'Agent Release' });
  await expect(releaseView.getByText(release.digest)).toBeVisible();
  await expect(releaseView.getByRole('link', { name: '查看 Release 清单' })).toHaveAttribute('href', `/api/agents/${release.id}/release`);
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
  await verifyBuiltBox(shared, profiles, credentials, release.id);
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
  // Drive both reconciliation orders deterministically with the same real API, worker and shared filesystem.
  await builder.close();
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
    harnessRevision: release.harnessRevision, pins: release.pins, workerSeconds, timeoutOutcomes, totalSeconds: (Date.now() - started) / 1000 }, null, 2));
} finally {
  await builder?.close();
  await browser?.close();
  await vite?.close();
  await rm(scratch, { recursive: true, force: true });
}

/** Local API, real Docker/BuildKit worker and signed OSS requests to a loopback fixture. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { AgentBuilder } from '../../backend/agent-builder/service.js';
import { agentDraftObjects } from '../../backend/agent-builder/drafts.js';
import { installAgentBuilderRoutes } from '../../backend/agent-builder/routes.js';
import { agentReleaseOssPublisher } from '../../backend/shared-files/agent-oss.js';
import { AgentHarnessCredentials } from '../../backend/shared-files/agent-harnesses.js';
import { AgentProfiles } from '../../backend/shared-files/agent-profiles.js';
import { SecretCrypto } from '../../backend/secrets/crypto.js';
import { SkillCatalog } from '../../backend/skills/catalog.js';
import { HttpError } from '../../util/errors.js';
import { verifyBuiltBox } from './agent-builder-box.js';
import type { AgentBuild, AgentBuildDraft } from '../../protocol/agent-builder.js';

const exec = promisify(execFile);
const scratch = await mkdtemp(join(tmpdir(), 'cocell-docker-smoke-'));
const shared = join(scratch, 'shared');
const spool = join(scratch, 'spool');
const records = join(scratch, 'records');
const base = resolve(process.env.COCELL_AGENT_SMOKE_BASE ?? 'deploy/box-wrap/artifacts/cocell-harness.tar.gz');
const image = process.env.COCELL_AGENT_SMOKE_BUILDER ?? 'cocell-agent-builder:dev';
const socket = process.env.COCELL_AGENT_SMOKE_DOCKER_SOCKET ?? '/run/docker.sock';
const config = join(scratch, 'worker.json');
const fixtureSecret = 'cocell-build-secret-fixture-canary';
const secretFile = join(scratch, 'canary');
const files = new Map<string, Buffer>();
const uploads = new Map<string, string>();
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const server = createServer(async (req, res) => {
  try {
    const path = req.url!;
    if (req.method === 'GET') {
      const object = files.get(path);
      res.writeHead(object ? 200 : 404).end(object);
      return;
    }
    assert.equal(req.method, 'PUT');
    const stamp = req.headers['x-amz-date'] as string;
    const supplied = req.headers['x-amz-content-sha256'] as string;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonical = ['PUT', path, '', 'host:' + req.headers.host + '\nx-amz-content-sha256:' + supplied +
      '\nx-amz-date:' + stamp + '\n', signedHeaders, supplied].join('\n');
    const date = stamp.slice(0, 8);
    const scope = date + '/us-east-1/s3/aws4_request';
    const key = hmac(hmac(hmac(hmac('AWS4fixture-secret', date), 'us-east-1'), 's3'), 'aws4_request');
    const signature = hmac(key, ['AWS4-HMAC-SHA256', stamp, scope, sha(canonical)].join('\n')).toString('hex');
    assert.equal(req.headers.authorization, 'AWS4-HMAC-SHA256 Credential=fixture/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature);
    const hash = createHash('sha256');
    const buffered: Buffer[] = [];
    let received = 0;
    for await (const chunk of req) {
      hash.update(chunk);
      received += chunk.length;
      if (!path.endsWith('.tar.gz')) buffered.push(chunk);
    }
    assert.equal(received, Number(req.headers['content-length']));
    const digest = hash.digest('hex');
    assert.equal(digest, supplied);
    if (path.includes('/releases/')) {
      assert.equal(path.split('/').at(-1)?.split('.')[0], digest);
      uploads.set(path, digest);
    }
    if (buffered.length) files.set(path, Buffer.concat(buffered));
    res.writeHead(200).end();
  } catch (error) {
    console.error(error);
    res.writeHead(400).end();
  }
});
function worker() {
  return exec('unshare', ['--user', '--map-root-user', '--net', 'uv', 'run', '--no-project', 'python',
    resolve('deploy/scripts/cellbox/agent_build_worker.py'), '--config', config, '--once'], { timeout: 180_000 });
}
const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 400 : 500));
async function request<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  const res = await app.request('/api/agent-builder' + path, { method, ...(body === undefined ? {} : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) });
  assert(res.ok, await res.clone().text());
  return await res.json() as T;
}

const agentYaml = (secrets = false) => 'name: Docker smoke\nmodels:\n  codex: smoke-codex\n  claude-code: smoke-claude\n' +
  'build:\n  mode: docker\n  base: base\n' + (secrets ? '  secrets: [canary]\n' : '');
const rules = 'Docker smoke instructions.\n';
const codexConfig = 'model_reasoning_effort = "high"\n';
const claudeSettings = '{"permissions":{}}\n';
const agentfile = `FROM ${image} AS build
COPY AGENTS.md /out/AGENTS.md
COPY codex/config.toml /out/codex/config.toml
COPY claude/settings.json /out/claude/settings.json
COPY skills/demo /draft/skills/demo
COPY plugins/fixture /draft/market
RUN co-cell skill install /draft/skills/demo
RUN claude plugin marketplace add /draft/market && claude plugin install demo@docker-fixture && co-cell plugin export demo@docker-fixture
RUN co-cell fetch https://www.rfc-editor.org/rfc/rfc20.txt /out/docs/rfc20.txt 714d11bfcbc001f98cd8a92291a19e3f670c2236ad02771092e0eea826acd13a
FROM scratch AS release
COPY --from=build /out/ /
`;
try {
  await Promise.all([mkdir(join(shared, 'harness/versions'), { recursive: true }), mkdir(spool), mkdir(records)]);
  const hash = createHash('sha256');
  for await (const data of createReadStream(base)) hash.update(data);
  const baseDigest = hash.digest('hex');
  await writeFile(secretFile, fixtureSecret, { mode: 0o600 });
  await writeFile(config, JSON.stringify({ spool, shared, records, bases: { base: { bundle: base, sha256: baseDigest } },
    docker: { socket, secrets: { canary: secretFile } } }), { mode: 0o600 });
  await worker();
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const oss = { bucket: 'smoke-fixture', endpoint: 'http://127.0.0.1:' + address.port, region: 'us-east-1',
    accessKey: 'fixture', secretKey: 'fixture-secret' };
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 1).toString('base64')));
  const skills = new SkillCatalog(shared);
  const profiles = new AgentProfiles(shared, undefined, undefined, credentials, skills, records, agentReleaseOssPublisher(oss));
  await profiles.init();
  await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { model: 'smoke-codex', endpoint: 'https://example.invalid', credential: 'fixture' },
    'claude-code': { model: 'smoke-claude', endpoint: 'https://example.invalid', credential: 'fixture' },
  } });
  const builder = new AgentBuilder(profiles, { catalog: skills }, spool, undefined, agentDraftObjects(oss));
  await builder.init();
  installAgentBuilderRoutes(app, builder);
  assert((await builder.options()).dockerBuilds);
  const save = (files: Record<string, string>) => request<AgentBuildDraft>('/drafts', { files });
  const submit = async (draft: AgentBuildDraft) => {
    const job = await request<AgentBuild>('/drafts/' + draft.id + '/builds', { expectedVersion: draft.version });
    await builder.reconcile();
    return job.id;
  };
  const draft = await save({ Agentfile: agentfile, 'agent.yaml': agentYaml(), 'AGENTS.md': rules,
    'codex/config.toml': codexConfig, 'claude/settings.json': claudeSettings, 'skills/demo/SKILL.md': '# Docker Skill\n',
    'plugins/fixture/.claude-plugin/marketplace.json': JSON.stringify({ name: 'docker-fixture', owner: { name: 'fixture' },
      plugins: [{ name: 'demo', source: './plugins/demo', version: '1.0.0' }] }),
    'plugins/fixture/plugins/demo/.claude-plugin/plugin.json': '{"name":"demo","version":"1.0.0"}',
  });
  const id = await submit(draft);
  await worker();
  assert.deepEqual((await profiles.list()).map(p => p.id), ['default']);
  await builder.reconcile();
  const build = await builder.getBuild(id);
  assert.equal(build.status, 'succeeded', JSON.stringify(build));
  const release = build.release!;
  const manifest = await profiles.releaseManifest(release.id);
  const revision = sha(manifest);
  assert.equal(release.digest, 'sha256:' + revision);
  assert.equal(JSON.parse(manifest).builder, 'docker');
  assert.equal(JSON.parse(manifest).baseDigest, baseDigest);
  assert.equal(uploads.get('/smoke-fixture/agents/releases/harness/' + release.harnessRevision + '.tar.gz'), release.harnessRevision);
  assert.equal(files.get('/smoke-fixture/agents/releases/' + revision + '.json')?.toString(), manifest);
  const root = join(shared, 'harness/versions', release.harnessRevision);
  const tree = ['assets/AGENTS.md', 'assets/docs/rfc20.txt', 'assets/draft/codex/config.toml',
    'assets/skills/demo/SKILL.md', 'plugins/docker-fixture/demo/.claude-plugin/plugin.json'];
  assert.equal(await readFile(join(root, 'assets/AGENTS.md'), 'utf8'), rules);
  assert.equal(sha(await readFile(join(root, 'assets/docs/rfc20.txt'))), '714d11bfcbc001f98cd8a92291a19e3f670c2236ad02771092e0eea826acd13a');
  assert.equal(await readFile(join(root, 'assets/skills/demo/SKILL.md'), 'utf8'), '# Docker Skill\n');
  assert.equal(JSON.parse(await readFile(join(root, tree[4]), 'utf8')).name, 'demo');
  const edited = await request<AgentBuildDraft>('/drafts/' + draft.id,
    { expectedVersion: draft.version, files: { ...draft.files, 'AGENTS.md': 'Changed draft\n' } }, 'PUT');
  assert.notEqual(edited.version, draft.version);
  assert.equal(await profiles.releaseManifest(release.id), manifest);
  assert.equal(await readFile(join(root, 'assets/AGENTS.md'), 'utf8'), rules);
  console.log(JSON.stringify({ result: 'release', baseDigest, release, tree, logs: build.logs }, null, 2));
  await verifyBuiltBox(shared, profiles, credentials, release.id, { codexConfig, claudeSettings });
  console.log('offline Box binding and native configuration passed');

  const versions = join(shared, 'harness/versions');
  const initialVersions = await readdir(versions);
  for (const [test, step, error, secrets] of [
    ['download', 'RUN co-cell fetch https://www.rfc-editor.org/rfc/cocell-nonexistent-file.txt /out/docs/missing', /HTTP 404/, false],
    ['digest', 'RUN co-cell fetch https://www.rfc-editor.org/rfc/rfc20.txt /out/docs/invalid ' + '0'.repeat(64), /digest mismatch/, false],
    ['secret', 'RUN --mount=type=secret,id=canary,required cp /run/secrets/canary /out/AGENTS.md', /contains a BuildKit secret/, true],
  ] as const) {
    const id = await submit(await save({ 'agent.yaml': agentYaml(secrets), 'AGENTS.md': rules,
      Agentfile: `FROM ${image} AS build\nCOPY AGENTS.md /out/AGENTS.md\n${step}\nFROM scratch AS release\nCOPY --from=build /out/ /\n` }));
    await worker();
    await builder.reconcile();
    const result = await builder.getBuild(id);
    assert.equal(result.status, 'failed');
    assert.match(result.logs.join('\n'), error);
    assert(!JSON.stringify(result).includes(fixtureSecret));
    assert.deepEqual(await readdir(versions), initialVersions);
    console.log(test, result.error);
  }
  const slow = await save({ 'agent.yaml': agentYaml(), 'AGENTS.md': rules,
    Agentfile: `FROM ${image} AS build\nRUN sleep 600\nFROM scratch AS release\nCOPY --from=build /draft /docs\nCOPY AGENTS.md /AGENTS.md\n` });
  const timeout = await submit(slow);
  const old = new Date(Date.now() - (45 * 60 - 40) * 1000);
  await utimes(join(spool, timeout, 'request.json'), old, old);
  await worker();
  await builder.reconcile();
  const timedOut = await builder.getBuild(timeout);
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.error ?? '', /deadline/);
  assert.match(timedOut.logs.join('\n'), /RUN sleep 600/);
  console.log('timeout', timedOut.error);
  const cancel = await submit(slow);
  const working = worker();
  try {
    const until = Date.now() + 45_000;
    for (;;) {
      const snapshot = await readFile(join(spool, cancel, 'status.json'), 'utf8').catch(() => '');
      if (snapshot.includes('RUN sleep 600')) break;
      assert(Date.now() < until, 'BuildKit did not start the cancellable step');
      await delay(250);
    }
    const cancelled = await request<AgentBuild>('/builds/' + cancel + '/cancel', {});
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.release, undefined);
    assert.deepEqual(await request<AgentBuild>('/builds/' + cancel + '/cancel', {}), cancelled);
  } finally { await working; }
  assert.deepEqual(await readdir(versions), initialVersions);
  assert.equal(uploads.size, 2);
  console.log('cancel stopped the active worker; original Release and OSS objects unchanged');
} finally {
  server.close();
  await rm(scratch, { recursive: true, force: true });
}

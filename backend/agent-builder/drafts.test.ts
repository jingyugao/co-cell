import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { HttpError } from '../../util/errors.js';
import { AgentHarnessCredentials } from '../shared-files/agent-harnesses.js';
import { AgentProfiles } from '../shared-files/agent-profiles.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { SkillCatalog } from '../skills/catalog.js';
import { agentDraftObjects } from './drafts.js';
import { installAgentBuilderRoutes } from './routes.js';
import { AgentBuilder } from './service.js';

test('file drafts round-trip through OSS, freeze both engines for builds, and reject reserved paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-file-draft-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const objects = new Map<string, Buffer>();
  let rejectPut = false;
  const server = createServer(async (req, res) => {
    assert.match(req.headers.authorization ?? '', /^AWS4-HMAC-SHA256 /);
    const key = req.url!;
    if (req.method === 'PUT') {
      if (rejectPut) { res.writeHead(503).end(); return; }
      assert(!objects.has(key), 'Draft updates use a fresh revision key');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200).end();
    } else if (objects.has(key)) res.end(objects.get(key));
    else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const oss = agentDraftObjects({ endpoint: 'http://127.0.0.1:' + address.port, bucket: 'agent-test',
    accessKey: 'fixture', secretKey: 'fixture', region: 'us-east-1' })!;
  const catalog = new SkillCatalog(root);
  const profiles = new AgentProfiles(root, undefined, undefined,
    new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 4).toString('base64'))), catalog);
  await profiles.init();
  await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { endpoint: 'https://codex.invalid', model: 'codex-offline', credential: 'private-codex' },
    'claude-code': { endpoint: 'https://claude.invalid', model: 'claude-offline', credential: 'private-claude' },
  } });
  const spool = join(root, 'spool');
  await mkdir(spool);
  const baseDigest = 'b'.repeat(64);
  await writeFile(join(spool, 'worker.json'), JSON.stringify({ seenAt: new Date().toISOString(),
    bases: [{ name: 'base', digest: baseDigest }], marketplaces: [], fileDrafts: true }));
  const useBuilder = async () => {
    const builder = new AgentBuilder(profiles, { catalog: new SkillCatalog(root) }, spool, undefined, oss);
    await builder.init();
    const app = new Hono();
    app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 400 : 500));
    installAgentBuilderRoutes(app, builder);
    return { app, builder };
  };
  const { app, builder } = await useBuilder();
  const url = '/api/agent-builder';
  const send = (method: string, path: string, body: object) => app.request(url + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const builtins = await (await app.request(url + '/builtin')).json() as { paths: string[] };
  assert(builtins.paths.includes('deploy/box-wrap/harness-entry.mjs'));
  assert(builtins.paths.includes('deploy/box-wrap/runtime-packages.json'));
  const builtinPath = 'deploy/box-wrap/skills/co-cell/SKILL.md';
  const builtin = url + '/builtin/content?path=' + encodeURIComponent(builtinPath);
  const original = await (await app.request(builtin)).json();
  assert.match(original.content, /co-cell/);
  assert.equal((await send('PUT', '/builtin/content', { path: builtinPath, content: 'overwrite' })).status, 404);
  assert.equal((await app.request(url + '/builtin/content?path=' + encodeURIComponent('deploy/box-wrap/../../.env'))).status, 404);

  const files = {
    Agentfile: 'FROM base\nCOPY AGENTS.md AGENTS.md\n',
    'agent.yaml': 'name: Example\nmodels:\n  codex: codex-offline\n  claude-code: claude-offline\nmultiAgent: true\n',
    'AGENTS.md': 'First 说明\n',
    'codex/config.toml': 'model_reasoning_effort = "high"\n',
    'claude/settings.json': '{"permissions":{}}\n',
    'skills/demo/SKILL.md': '# Demo',
    'plugins/demo/.claude-plugin/plugin.json': '{"name":"demo"}',
    'hooks/stop.sh': '#!/bin/sh\n',
  };
  for (const path of ['../Agentfile', 'docs/../../agent.yaml', '/agent.yaml', 'hooks\\stop.sh',
    'skills/co-cell/SKILL.md', 'skills/CO-CELL/SKILL.md', 'deploy/box-wrap/agent.yaml', 'hooks/%2e%2e/other']) {
    const rejected = await send('POST', '/drafts', { files: { ...files, [path]: 'invalid' } });
    assert.equal(rejected.status, 422, path);
  }
  assert.equal(objects.size, 0);
  const created = await send('POST', '/drafts', { files });
  assert.equal(created.status, 201);
  const draft = await created.json();
  const path = '/drafts/' + draft.id;
  const key = '/agent-test/agents/drafts/' + draft.id + '/revisions/' + draft.version + '.json';
  const bytes = objects.get(key)!;
  assert.deepEqual(JSON.parse(bytes.toString()), files);
  assert.doesNotMatch(await readFile(join(profiles.root, 'builder/drafts', draft.id + '.json'), 'utf8'), /First/);
  const build = await builder.build(draft.id, draft.version);

  const nextFiles: Record<string, string> = { ...files, 'AGENTS.md': 'Second', 'hooks/finish.sh': files['hooks/stop.sh'], 'docs/new.md': 'New' };
  delete nextFiles['hooks/stop.sh'];
  delete nextFiles['plugins/demo/.claude-plugin/plugin.json'];
  rejectPut = true;
  assert.equal((await send('PUT', path, { files: nextFiles, expectedVersion: draft.version })).status, 502);
  rejectPut = false;
  const updated = await send('PUT', path, { files: nextFiles, expectedVersion: draft.version });
  assert.equal(updated.status, 200);
  assert.equal((await send('PUT', path, { files, expectedVersion: draft.version })).status, 409);
  const reloaded = await useBuilder();
  assert.deepEqual((await (await reloaded.app.request(url + path)).json()).files, nextFiles);
  assert.deepEqual(objects.get(key), bytes);
  assert.deepEqual(await (await app.request(builtin)).json(), original);

  await reloaded.builder.reconcile();
  const request = JSON.parse(await readFile(join(spool, build.id, 'request.json'), 'utf8'));
  assert.equal(request.baseDigest, baseDigest);
  assert.deepEqual(request.models, { codex: 'codex-offline', 'claude-code': 'claude-offline' });
  assert.deepEqual(request.draftFiles, files);
  assert.equal(request.draftDigest, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(Buffer.from(request.steps[0].content, 'base64').toString(), files['AGENTS.md']);
  assert.doesNotMatch(JSON.stringify(request), /private-(codex|claude)/);

  const currentKey = '/agent-test/agents/drafts/' + draft.id + '/revisions/' + (await updated.json()).version + '.json';
  const currentBytes = objects.get(currentKey)!;
  objects.set(currentKey, Buffer.from('{}'));
  await assert.rejects(builder.draft(draft.id), /OSS 摘要不符/);
  objects.set(currentKey, currentBytes);

  const legacy = await profiles.create('Legacy', 'Migrated', 'default', false, {
    codex: { endpoint: 'https://legacy.invalid', model: 'legacy-model', credential: 'private-legacy' },
  });
  const legacyRules = await profiles.edit(legacy.id, async assets => {
    await writeFile(join(assets, 'AGENTS.md'), '旧规则\n');
    await writeFile(join(assets, 'docs/旧文档.md'), '原文\n');
  });
  const skill = await catalog.create({ name: 'legacy-skill', description: '', content: '# Pinned skill\n' });
  const bound = await profiles.bindSkill(legacy.id, { skillId: skill.id, expectedRevision: legacyRules.revision });
  const imported = await send('POST', '/drafts/import-profile/' + legacy.id, {});
  assert.equal(imported.status, 201);
  const copy = await imported.json();
  assert.equal(copy.files['AGENTS.md'], '旧规则\n');
  assert.equal(copy.files['docs/旧文档.md'], '原文\n');
  assert.equal(copy.files['skills/legacy-skill/SKILL.md'], '# Pinned skill\n');
  assert.deepEqual(copy.models, { codex: 'legacy-model' });
  assert.doesNotMatch(JSON.stringify(copy), /private-legacy|legacy\.invalid/);
  await builder.build(copy.id, copy.version);
  assert.deepEqual(await profiles.get(legacy.id), bound);
});

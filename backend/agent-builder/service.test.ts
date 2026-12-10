import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { AgentProfiles } from '../shared-files/agent-profiles.js';
import { AgentHarnessCredentials } from '../shared-files/agent-harnesses.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { SkillCatalog } from '../skills/catalog.js';
import { AgentBuilder } from './service.js';
import { draftDigest, freezeDraftFiles, type AgentDraftObjects } from './drafts.js';

function memoryObjects(): AgentDraftObjects {
  const objects = new Map<string, Buffer>();
  return { async get(key) { return objects.get(key)!; }, async put(key, bytes) { objects.set(key, bytes); } };
}

test('a populated Skill catalog is available for the first Agent build without becoming default Agent assets', async t => {
  const shared = await mkdtemp(join(tmpdir(), 'agent-existing-skills-'));
  t.after(() => rm(shared, { recursive: true, force: true }));
  const skills = new SkillCatalog(shared);
  const skill = await skills.create({ name: 'first', description: '', content: '# First' });
  const profiles = new AgentProfiles(shared, undefined, undefined, undefined, skills);
  await profiles.init();
  assert.deepEqual((await profiles.get('default')).skills, []);
  assert.equal((await skills.snapshotForBuild(skill.id, skill.revision)).files[0].bytes.toString(), '# First');
});

test('draft edits are independent, queued input pins the model channel, and worker failure never publishes a profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-draft-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 1).toString('base64')));
  const profiles = new AgentProfiles(root, undefined, undefined, credentials);
  await profiles.init();
  await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { model: 'unit-model', endpoint: 'https://unit.invalid', credential: 'only-in-private-runtime' },
  } });
  const spool = join(root, 'spool');
  const builder = new AgentBuilder(profiles, { catalog: new SkillCatalog(root) }, spool, undefined, memoryObjects());
  await builder.init();
  const input = { name: 'Example', description: 'Draft', agentfile: 'FROM team\nCOPY AGENTS.md AGENTS.md\n',
    files: { 'AGENTS.md': 'First rules' }, models: { codex: 'unit-model' }, multiAgent: false };
  const draft = await builder.save(input);
  await assert.rejects(builder.build(draft.id, draft.version), /worker|构建器/i);
  await mkdir(spool, { recursive: true });
  await writeFile(join(spool, 'worker.json'), JSON.stringify({ bases: [{ name: 'team', digest: 'a'.repeat(64) }],
    marketplaces: [], fileDrafts: true, seenAt: new Date().toISOString() }));
  const requestId = 'abcdefff-1234-4567-8123-456789012345';
  const job = await builder.build(draft.id, draft.version, requestId);
  assert.equal((await builder.build(draft.id, draft.version, requestId)).id, job.id);
  const changed = await builder.save({ ...input, files: { 'AGENTS.md': 'Second rules' } }, draft.id, draft.version);
  assert.notEqual(changed.version, draft.version);
  await assert.rejects(builder.build(draft.id, changed.version, requestId), /请求 ID/);
  await assert.rejects(builder.save(input, draft.id, draft.version), /已修改/);
  await builder.reconcile();
  const request = await readFile(join(spool, job.id, 'request.json'), 'utf8');
  assert.equal(Buffer.from(JSON.parse(request).steps[0].content, 'base64').toString(), 'First rules');
  assert.doesNotMatch(request, /only-in-private-runtime|unit.invalid|ciphertext/);
  await writeFile(join(spool, job.id, 'status.json'), JSON.stringify({ state: 'failed', logs: ['fixture installation rejected'], error: 'digest mismatch' }));
  // A worker can finish while the API is stopped for longer than the queue timeout.
  const pendingPath = join(profiles.root, 'builder/pending', job.id + '.json');
  const pending = JSON.parse(await readFile(pendingPath, 'utf8'));
  pending.build.createdAt = '2000-01-01T00:00:00Z';
  await writeFile(pendingPath, JSON.stringify(pending));
  await builder.reconcile();
  const result = await builder.getBuild(job.id);
  assert.equal(result.status, 'failed');
  assert.match(result.logs.join('\n'), /digest mismatch/);
  assert.equal(result.release, undefined);
  assert.deepEqual((await profiles.list()).map(p => p.id), ['default']);
  assert.equal((await builder.builds(draft.id))[0].id, job.id);
});

test('build deadline and durable publication recovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-deadline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = join(root, 'records');
  await mkdir(join(records, '.receipts'), { recursive: true });
  const profiles = new AgentProfiles(root, undefined, undefined,
    new AgentHarnessCredentials(new SecretCrypto(Buffer.alloc(32, 7).toString('base64'))), undefined, records);
  await profiles.init();
  await profiles.update('default', { name: 'Default', description: '', harnesses: {
    codex: { model: 'offline', endpoint: 'https://unit.invalid', credential: 'fixture' },
  } });
  const spool = join(root, 'spool');
  await mkdir(spool);
  await writeFile(join(spool, 'worker.json'), JSON.stringify({ bases: [{ name: 'base', digest: 'a'.repeat(64) }],
    marketplaces: [], fileDrafts: true, seenAt: new Date().toISOString() }));
  const options = { catalog: new SkillCatalog(root) };
  const objects = memoryObjects();
  const builder = new AgentBuilder(profiles, options, spool, undefined, objects);
  await builder.init();
  const draft = await builder.save({ name: 'Deadline', description: '', agentfile: 'FROM base',
    files: {}, models: { codex: 'offline' }, multiAgent: false });
  const submit = async () => {
    const job = await builder.build(draft.id, draft.version);
    await builder.reconcile();
    const dir = join(spool, job.id);
    const status = join(dir, 'status.json');
    const request = join(dir, 'request.json');
    await writeFile(status, JSON.stringify({ state: 'running', logs: ['recent progress'] }));
    const old = new Date(Date.now() - 46 * 60_000);
    await utimes(request, old, old);
    return { job, dir, status, request, old };
  };
  const restarted = new AgentBuilder(profiles, options, spool, undefined, objects);
  await t.test('cancelled work cannot be resurrected before or after writing a request', async () => {
    for (const prepared of [false, true]) {
      const job = await builder.build(draft.id, draft.version);
      if (prepared) await builder.reconcile();
      const cancelled = await builder.cancelBuild(job.id);
      assert.equal(cancelled.status, 'cancelled');
      await restarted.reconcile();
      assert.deepEqual(await restarted.build(draft.id, draft.version, job.id), cancelled);
      await assert.rejects(stat(join(spool, job.id)), { code: 'ENOENT' });
    }
  });
  await t.test('fresh progress does not extend the input deadline or change a retried result', async () => {
    const expired = await submit();
    await builder.reconcile();
    const timeout = await builder.getBuild(expired.job.id);
    assert.equal(timeout.status, 'failed');
    assert.match(timeout.error ?? '', /超时/);
    assert.equal(timeout.release, undefined);
    await assert.rejects(stat(expired.dir), { code: 'ENOENT' });
    assert.deepEqual(await builder.build(draft.id, draft.version, expired.job.id), timeout);
  });

  await t.test('a publisher holding the lock keeps its explicit terminal outcome', async () => {
    const committing = await submit();
    await utimes(committing.status, committing.old, committing.old);
    const handle = await open(committing.request, 'r+');
    try {
      // The publisher holds this same open-file-description lock for the atomic rename and acknowledgement.
      const [code] = await once(spawn('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] }), 'exit');
      assert.equal(code, 0);
      await builder.reconcile();
      assert.equal((await builder.getBuild(committing.job.id)).status, 'running');
      await writeFile(committing.status, JSON.stringify({ state: 'failed', logs: ['publisher stopped'], error: 'verified worker error' }));
    } finally { await handle.close(); }
    await restarted.reconcile();
    const result = await restarted.getBuild(committing.job.id);
    assert.equal(result.error, 'verified worker error');
    assert.deepEqual(await restarted.build(draft.id, draft.version, committing.job.id), result);
    assert.deepEqual((await profiles.list()).map(p => p.id), ['default']);
  });

  await t.test('restart after cancellation preserves the timeout', async () => {
    // A crash after the API's cancellation rename must never recreate the input on restart.
    const cancelled = await submit();
    await rename(cancelled.request, join(cancelled.dir, 'cancelled.json'));
    await restarted.reconcile();
    assert.match((await restarted.getBuild(cancelled.job.id)).error ?? '', /超时/);
  });

  // Only the verified directory that actually moved into versions can complete an unacknowledged publication.
  const digest = 'b'.repeat(64);
  const harness = join(root, 'harness/versions', digest);
  for (const file of ['launch', 'protected/setup', 'apply-agent.mjs', 'agent-cli.mjs', 'agent-cli/codex',
    'agent-cli/claude', 'agent.yaml', 'assets/AGENTS.md']) {
    const path = join(harness, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '', { mode: 0o755 });
  }
  const inode = (await stat(harness, { bigint: true })).ino;
  const channel = (await profiles.profileRuntime('default'))!.harnesses.codex!;
  const runtime = JSON.stringify({ harnesses: { codex: { ...channel, model: 'offline', models: ['offline'] } } });
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const manifest = JSON.stringify({ format: 1, name: draft.name, description: draft.description, harnessRevision: digest,
    base: 'base', baseDigest: 'a'.repeat(64), agentfile: draft.agentfile, multiAgent: false, models: draft.models, pins: [], draftDigest: draftDigest(freezeDraftFiles(draft.files)), runtimeDigest: sha(runtime) });
  const seal = sha(manifest);
  const id = [seal.slice(0, 8), seal.slice(8, 12), '8' + seal.slice(13, 16), (8 | (parseInt(seal[16], 16) & 3)).toString(16) + seal.slice(17, 20), seal.slice(20, 32)].join('-');
  const receipt = { state: 'publishing', logs: ['verified before rename'], harnessRevision: digest, pins: [], releaseDigest: seal, publicationInode: String(inode) };
  await t.test('a queue success alone cannot create an immutable release', async () => {
    const forged = await submit();
    await writeFile(forged.status, JSON.stringify({ ...receipt, state: 'succeeded' }));
    await restarted.reconcile();
    assert.equal((await builder.getBuild(forged.job.id)).status, 'failed');
    assert.deepEqual((await profiles.list()).map(p => p.id), ['default']);
  });
  await t.test('an explicit worker success survives downtime beyond both timestamps', async () => {
    const done = await submit();
    await mkdir(join(records, id));
    await writeFile(join(records, id, 'release.json'), manifest);
    await writeFile(join(records, id, 'runtime.json'), runtime);
    await writeFile(done.status, JSON.stringify({ ...receipt, state: 'succeeded' }));
    await utimes(done.status, done.old, done.old);
    await restarted.reconcile();
    const completed = await restarted.getBuild(done.job.id);
    assert.equal(completed.status, 'succeeded', completed.error);
    assert.deepEqual(await restarted.build(draft.id, draft.version, done.job.id), completed);
  });

  await t.test('an unrelated tree at the same digest cannot complete an interrupted commit', async () => {
    const interrupted = await submit();
    await writeFile(interrupted.status, JSON.stringify({ ...receipt, publicationInode: String(inode + 1n) }));
    await restarted.reconcile();
    assert.equal((await restarted.getBuild(interrupted.job.id)).status, 'failed');
  });

  await t.test('the committed tree survives a missing acknowledgement and metadata I/O failure', async () => {
    const published = await submit();
    const justPublished = new Date();
    await utimes(published.request, justPublished, justPublished);
    await writeFile(published.status, JSON.stringify({ ...receipt, publicationInode: String(inode) }));
    await writeFile(join(records, '.receipts', published.job.id), JSON.stringify(receipt));
    // Local metadata I/O can fail after the worker has committed. Preserve the receipt and retry.
    const publish = t.mock.method(profiles, 'publishRelease', async () => { throw Object.assign(new Error('storage offline'), { code: 'EIO' }); });
    await assert.rejects(restarted.reconcile(), /storage offline/);
    assert.equal(JSON.parse(await readFile(published.status, 'utf8')).state, 'publishing');
    publish.mock.restore();
    await restarted.reconcile();
    const recovered = await restarted.getBuild(published.job.id);
    assert.equal(recovered.status, 'succeeded', recovered.error);
    assert.equal(recovered.release?.harnessRevision, digest);
    assert.deepEqual(await restarted.build(draft.id, draft.version, published.job.id), recovered);
  });

});

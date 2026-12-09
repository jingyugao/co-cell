import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import type { SkillSummary } from '../../protocol/skill-types.js';
import { HttpError } from '../../util/errors.js';
import { MemoryCoordinator } from '../infra/storage/coordination.js';
import { maxBytes, maxFiles, type AssetFile } from '../shared-files/github-skill.js';
import { HarnessBuiltinSkills } from './builtin.js';
import { SkillCatalog } from './catalog.js';
import { installSkillRoutes } from './routes.js';

const id = '18ccfa98-d461-40e9-b883-dcbaf9b5b71f';
const local = { name: 'example-skill', description: 'Example', content: '# Skill\n' };
const github = { name: 'example-skill', repository: 'https://github.com/example/project', directory: 'skills/example', ref: 'main' };
const commit = 'a'.repeat(40);
const markdown: AssetFile = { path: 'SKILL.md', bytes: Buffer.from('---\ndescription: Imported skill\n---\n'), executable: false };
const status = (code: number) => (error: unknown) => error instanceof HttpError && error.status === code;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'skill-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('creates and reads a local Skill and retains immutable metadata and text revisions', async t => {
  const shared = await fixture(t);
  const catalog = new SkillCatalog(shared);
  assert.deepEqual(await catalog.list(), []);
  const created = await catalog.create({ ...local, id });
  assert.equal(created.id, id);
  assert.match(created.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(created.source, { kind: 'local' });
  const reopened = new SkillCatalog(shared);
  assert.deepEqual(await reopened.list(), [created]);
  assert.deepEqual(await reopened.read(id, 'SKILL.md'), { path: 'SKILL.md', content: local.content });
  assert.deepEqual((await reopened.get(id)).files, [{ path: 'SKILL.md', size: Buffer.byteLength(local.content), editable: true, executable: false }]);
  await assert.rejects(catalog.create({ ...local, id }), status(409));

  const renamed = await catalog.update(id, { ...local, name: 'renamed-skill', expectedRevision: created.revision });
  const described = await catalog.update(id, { ...local, name: renamed.name, description: 'New description', expectedRevision: renamed.revision });
  const edited = await catalog.update(id, { name: renamed.name, description: described.description, content: '# Edited\n', expectedRevision: described.revision });
  assert.equal(new Set([created.revision, renamed.revision, described.revision, edited.revision]).size, 4);
  assert.equal((await catalog.get(id, created.revision)).name, local.name);
  assert.equal((await catalog.get(id, renamed.revision)).description, local.description);
  assert.equal((await catalog.get(id)).description, described.description);
  assert.equal((await catalog.read(id, 'SKILL.md', created.revision)).content, local.content);
  assert.equal((await catalog.read(id, 'SKILL.md')).content, '# Edited\n');
  const sibling = await catalog.create(local);
  assert.equal(sibling.revision, created.revision);
  assert.notEqual(sibling.id, id);
  await assert.rejects(catalog.snapshot(sibling.id, edited.revision), status(404));
});

test('writes and deletes nested text, keeps historical files, and rejects concurrent stale writes', async t => {
  const catalog = new SkillCatalog(await fixture(t));
  const skill = await catalog.create(local);
  const path = 'references/nested/notes.md';
  const content = '\uFEFF中文\n';
  const [added, stale] = await Promise.allSettled([
    catalog.writeFile(skill.id, { path, content, expectedRevision: skill.revision }),
    catalog.writeFile(skill.id, { path, content: 'stale', expectedRevision: skill.revision }),
  ]);
  assert.equal(added.status, 'fulfilled');
  assert.equal(stale.status, 'rejected');
  assert.ok(status(409)(stale.reason));
  const current = added.value;
  assert.deepEqual(await catalog.read(skill.id, path), { path, content });
  await assert.rejects(catalog.delete(skill.id, skill.revision), status(409));
  await assert.rejects(catalog.deleteFile(skill.id, { path: 'SKILL.md', expectedRevision: current.revision }), status(422));
  const removed = await catalog.deleteFile(skill.id, { path, expectedRevision: current.revision });
  assert.equal(removed.revision, skill.revision);
  await assert.rejects(catalog.read(skill.id, path), status(404));
  assert.deepEqual(await catalog.read(skill.id, path, current.revision), { path, content });
});

test('validates GitHub sources at the catalog boundary and pins each refresh to the returned commit', async t => {
  let calls = 0;
  const catalog = new SkillCatalog(await fixture(t), { importer: async input => {
    calls++;
    return { source: { ...input, commit: input.ref === 'invalid-commit' ? 'bad' : commit }, files: [markdown] };
  } });
  const invalidInputs = [{ ...github, name: '../unsafe' }, { ...github, repository: 'https://example.com/repo' },
    { ...github, directory: '../unsafe' }, { ...github, ref: '..' }, { ...github, ref: '\ud800' }];
  for (const input of invalidInputs) {
    await assert.rejects(catalog.importGithub(input), status(400));
  }
  assert.equal(calls, 0);
  await assert.rejects(catalog.importGithub({ ...github, ref: 'invalid-commit' }), status(422));
  const skill = await catalog.importGithub(github);
  assert.equal(skill.description, 'Imported skill');
  assert.deepEqual(skill.source, { kind: 'github', repository: github.repository, directory: github.directory, ref: 'main', commit });
  const refreshed = await catalog.updateGithub(skill.id, { ref: 'release', expectedRevision: skill.revision });
  assert.notEqual(refreshed.revision, skill.revision);
  assert.deepEqual((await catalog.snapshot(skill.id, skill.revision)).source, skill.source);
  assert.deepEqual(refreshed.source, { ...skill.source, ref: 'release' });
  await assert.rejects(catalog.updateGithub(skill.id, { ref: 'stale', expectedRevision: skill.revision }), status(409));
  assert.equal(calls, 3);
  await assert.rejects(catalog.writeFile(skill.id, { path: 'SKILL.md', content: 'changed', expectedRevision: refreshed.revision }), status(403));
});

test('registers complete packages once across replicas, including revisions no longer current', async t => {
  const shared = await fixture(t);
  const coordinator = new MemoryCoordinator();
  t.after(() => coordinator.close());
  const catalog = new SkillCatalog(shared, { coordinator });
  const replica = new SkillCatalog(shared, { coordinator });
  const binary = { path: 'assets/run.bin', bytes: Buffer.from([0xff, 0, 0x7f]), executable: true };
  const input = { name: local.name, description: local.description, source: { kind: 'local' } as const,
    files: [markdown, binary] };
  const [registered, same] = await Promise.all([
    catalog.registerPackage({ ...input, id }),
    replica.registerPackage({ ...input, files: [binary, markdown] }),
  ]);
  assert.equal(registered.id, id);
  assert.deepEqual(same, registered);
  assert.deepEqual((await catalog.snapshot(registered.id, registered.revision)).files, input.files);
  const current = await catalog.update(registered.id, { ...local, expectedRevision: registered.revision });
  assert.deepEqual((await catalog.list()).map(skill => skill.revision), [current.revision]);
  assert.deepEqual(await replica.registerPackage(input), registered);
  assert.deepEqual((await replica.list()).map(skill => skill.revision), [current.revision]);

  const githubSource = { kind: 'github', repository: `${github.repository}.git/`, directory: `/${github.directory}/`,
    ref: github.ref, commit } as const;
  const remote = await catalog.registerPackage({ ...input, source: githubSource });
  assert.notEqual(remote.id, registered.id);
  assert.deepEqual(remote.source, { kind: 'github', repository: github.repository, directory: github.directory, ref: github.ref, commit });
  assert.deepEqual((await catalog.snapshot(remote.id, remote.revision)).files, input.files);
  await assert.rejects(catalog.registerPackage({ ...input, source: { ...githubSource, commit: 'bad' } }), status(422));
  await assert.rejects(catalog.registerPackage({ ...input, files: [binary] }), status(422));
  await assert.rejects(catalog.registerPackage({ ...input, files: [markdown, { ...binary, path: '../escape' }] }), status(422));
  assert.equal((await catalog.list()).length, 2);
});

test('rejects invalid packages and unsafe paths without publishing a Skill', async t => {
  const file = (path: string): AssetFile => ({ ...markdown, path });
  let files: AssetFile[] = [];
  const catalog = new SkillCatalog(await fixture(t), { importer: async input => ({ source: { ...input, commit }, files }) });
  const unsafe = ['../outside', '/absolute', 'nested/../escape', 'nested//file', 'dir\\file', 'C:/file', '.git/config', 'nul\0file', '中'.repeat(86)];
  for (const invalid of [[], ...unsafe.map(path => [markdown, file(path)]), [markdown, markdown], [markdown, file('a'), file('a/b')]]) {
    files = invalid;
    await assert.rejects(catalog.importGithub(github), status(422));
  }
  files = [markdown, ...Array.from({ length: maxFiles }, (_, index) => file(`refs/${index}.md`))];
  await assert.rejects(catalog.importGithub(github), status(413));
  files = [markdown, { ...file('blob.bin'), bytes: Buffer.alloc(maxBytes) }];
  await assert.rejects(catalog.importGithub(github), status(413));
  assert.deepEqual(await catalog.list(), []);

  const skill = await catalog.create(local);
  for (const path of unsafe) {
    await assert.rejects(catalog.writeFile(skill.id, { path, content: '', expectedRevision: skill.revision }), status(400));
  }
  assert.deepEqual(await catalog.list(), [skill]);
});

test('text edits preserve binary files and executable bits from an existing local package', async t => {
  const shared = await fixture(t);
  const catalog = new SkillCatalog(shared);
  const skill = await catalog.create(local);
  // Use the same on-disk format a local package publisher will use for complete imports.
  const binary = Buffer.from([0xff, 0x00, 0x42]);
  const script = Buffer.from('#!/bin/sh\n');
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const files = [
    ['SKILL.md', Buffer.from(local.content), false, true],
    ['assets/blob.bin', binary, false, false],
    ['scripts/run.sh', script, true, true],
  ] as const;
  const manifest = { name: skill.name, description: skill.description, source: skill.source,
    files: files.map(([path, bytes, executable, text]) => ({ path, size: bytes.length, executable, text, sha256: hash(bytes) })) };
  const revision = hash(JSON.stringify(manifest));
  const version = join(shared, 'skills/versions', revision);
  for (const [path, bytes, executable] of files) {
    const destination = join(version, 'files', path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes, { mode: executable ? 0o755 : 0o644 });
  }
  await writeFile(join(version, 'manifest.json'), JSON.stringify(manifest));
  const record = join(shared, 'skills/profiles', skill.id + '.json');
  const profile = JSON.parse(await readFile(record, 'utf8'));
  await writeFile(record, JSON.stringify({ ...profile, revision, revisions: { ...profile.revisions, [revision]: skill.updatedAt } }));

  assert.equal((await catalog.get(skill.id)).files.find(file => file.path === 'assets/blob.bin')?.editable, false);
  await assert.rejects(catalog.read(skill.id, 'assets/blob.bin'), status(415));
  for (const action of [
    () => catalog.writeFile(skill.id, { path: 'assets/blob.bin', content: 'replacement', expectedRevision: revision }),
    () => catalog.deleteFile(skill.id, { path: 'assets/blob.bin', expectedRevision: revision }),
  ]) await assert.rejects(action(), status(415));
  const updated = await catalog.writeFile(skill.id, { path: 'scripts/run.sh', content: '#!/bin/sh\n# edited\n', expectedRevision: revision });
  const snapshot = await catalog.snapshot(skill.id, updated.revision);
  assert.deepEqual(snapshot.files.find(file => file.path === 'assets/blob.bin')?.bytes, binary);
  assert.equal(snapshot.files.find(file => file.path === 'scripts/run.sh')?.executable, true);
  assert.equal((await stat(join(shared, 'skills/versions', updated.revision, 'files/scripts/run.sh'))).mode & 0o111, 0o111);
  assert.deepEqual((await catalog.snapshot(skill.id, revision)).files.find(file => file.path === 'scripts/run.sh')?.bytes, script);
});

test('reads only release-owned built-ins and rejects their mutations and custom snapshots', async t => {
  const shared = await fixture(t);
  const release = async (revision: string, content: string) => {
    const root = join(shared, 'harness/versions', revision);
    await mkdir(join(root, 'protected'), { recursive: true });
    await mkdir(join(root, 'product/cocell/skills/co-cell'), { recursive: true });
    await mkdir(join(root, 'assets/skills/custom'), { recursive: true });
    for (const path of ['launch', 'protected/setup', 'apply-agent.mjs']) await writeFile(join(root, path), '', { mode: 0o755 });
    await writeFile(join(root, 'product/cocell/skills/co-cell/SKILL.md'), content);
    await writeFile(join(root, 'assets/skills/custom/SKILL.md'), '# Custom\n');
    await writeFile(join(shared, 'harness/current'), revision + '\n');
  };
  const revision = '1'.repeat(64);
  const content = '---\nname: co-cell\ndescription: A built-in Skill\n---\n# CoCell\n';
  const builtin = 'builtin:co-cell';
  await release(revision, content);
  const catalog = new SkillCatalog(shared, { builtin: new HarnessBuiltinSkills(shared) });
  const skills = await catalog.list();
  assert.equal(skills.length, 1);
  const [skill] = skills;
  assert.deepEqual({ id: skill.id, revision: skill.revision, source: skill.source, description: skill.description },
    { id: builtin, revision, source: { kind: 'builtin' }, description: 'A built-in Skill' });
  assert.deepEqual(await catalog.read(builtin, 'SKILL.md'), { path: 'SKILL.md', content });
  assert.equal((await catalog.get(builtin)).files[0].editable, false);
  await assert.rejects(catalog.get('builtin:custom'), status(404));
  for (const action of [
    () => catalog.update(builtin, { ...local, expectedRevision: revision }),
    () => catalog.writeFile(builtin, { path: 'new.md', content: '', expectedRevision: revision }),
    () => catalog.deleteFile(builtin, { path: 'SKILL.md', expectedRevision: revision }),
    () => catalog.updateGithub(builtin, { ref: 'main', expectedRevision: revision }),
    () => catalog.delete(builtin, revision),
    () => catalog.snapshot(builtin, revision),
  ]) await assert.rejects(action(), status(403));
  await release('2'.repeat(64), '# New built-in\n');
  assert.equal((await catalog.get(builtin)).revision, '2'.repeat(64));
  assert.equal((await catalog.read(builtin, 'SKILL.md', revision)).content, content);
  const pinned = await catalog.snapshotForBuild(builtin, revision);
  assert.deepEqual(pinned.source, { kind: 'builtin' });
  assert.equal(pinned.files.find(file => file.path === 'SKILL.md')?.bytes.toString(), content);
});

test('serves the Skill API and checks injected usage before removing a custom Skill', async t => {
  const catalog = new SkillCatalog(await fixture(t), {
    importer: async input => ({ source: { ...input, commit }, files: [markdown] }),
  });
  const app = new Hono();
  app.onError((error, c) => {
    if (!(error instanceof HttpError)) throw error;
    return c.json({ error: error.message }, error.status as 400);
  });
  let bound: string | undefined = id;
  installSkillRoutes(app, catalog, async skillId => bound === skillId);
  const request = (method: string, path: string, input: unknown) => app.request(path,
    { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const created = await request('POST', '/api/skills', { ...local, id });
  assert.equal(created.status, 201);
  const skill: SkillSummary = await created.json();
  const base = `/api/skills/${id}`;
  const updated = await request('PUT', base + '/files', { path: 'docs/guide.md', content: 'Guide', expectedRevision: skill.revision });
  assert.equal(updated.status, 200);
  const current: SkillSummary = await updated.json();
  assert.deepEqual(await (await app.request('/api/skills')).json(), [current]);
  assert.equal((await app.request(`${base}?revision=${skill.revision}`)).status, 200);
  assert.deepEqual(await (await app.request(`${base}/files/content?path=docs/guide.md`)).json(), { path: 'docs/guide.md', content: 'Guide' });
  const renamed = await request('PATCH', base, { ...local, name: 'renamed-skill', expectedRevision: current.revision });
  assert.equal(renamed.status, 200);
  const renamedSkill: SkillSummary = await renamed.json();
  const removed = await request('DELETE', base + '/files', { path: 'docs/guide.md', expectedRevision: renamedSkill.revision });
  assert.equal(removed.status, 200);
  const withoutFile: SkillSummary = await removed.json();
  assert.equal((await app.request(`${base}/files/content?path=docs/guide.md`)).status, 404);

  const imported = await request('POST', '/api/skills/github', github);
  assert.equal(imported.status, 201);
  const remote: SkillSummary = await imported.json();
  const refreshed = await request('PUT', `/api/skills/${remote.id}/github`, { ref: 'release', expectedRevision: remote.revision });
  assert.equal(refreshed.status, 200);
  const refreshedSkill: SkillSummary = await refreshed.json();
  assert.notEqual(refreshedSkill.revision, remote.revision);

  assert.equal((await request('DELETE', base, { expectedRevision: withoutFile.revision })).status, 409);
  assert.equal((await app.request(base)).status, 200);
  bound = undefined;
  assert.equal((await request('DELETE', base, { expectedRevision: withoutFile.revision })).status, 200);
  assert.equal((await app.request(base)).status, 404);
});

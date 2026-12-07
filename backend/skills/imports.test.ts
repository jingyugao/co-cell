import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AppConfig } from '../../protocol/types.js';
import type { SkillSummary, SkillImportUpload } from '../../protocol/skill-types.js';
import { createApp } from '../app.js';
import { MemoryCoordinator } from '../infra/storage/coordination.js';
import type { SandboxInventoryReader } from '../sandboxes/inventory.js';
import type { SessionManager } from '../sessions/manager.js';
import { maxBytes } from '../shared-files/github-skill.js';
import { SkillCatalog } from './catalog.js';
import { SkillImports } from './imports.js';

// A deflated ZIP with bundle/SKILL.md and bundle/assets/data.bin.
const zip = Buffer.from(
  'UEsDBBQAAAAIAK94h10nXy+0EwAAABEAAAAPAAAAYnVuZGxlL1NLSUxMLm1kU1YILcjJT0xJTVEIzs7MyeECAFBLAwQUAAAACACveIdd325hrAUAAAADAAAAFgAAAGJ1bmRsZS9hc3NldHMvZGF0YS5iaW77z9AAAFBLAQIUAxQAAAAIAK94h10nXy+0EwAAABEAAAAPAAAAAAAAAAAAAACAAQAAAABidW5kbGUvU0tJTEwubWRQSwECFAMUAAAACACveIdd325hrAUAAAADAAAAFgAAAAAAAAAAAAAAgAFAAAAAYnVuZGxlL2Fzc2V0cy9kYXRhLmJpblBLBQYAAAAAAgACAIEAAAB5AAAAAAA=',
  'base64',
);
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const input = { name: 'uploaded-skill', description: 'From ZIP' };
const local = { ...input, content: '# Original\n' };
const objectKey = (id: string) => '/private-bucket/skill-imports/' + id + '.zip';
const oss = { endpoint: 'https://oss.example.test', bucket: 'private-bucket', region: 'us-east-1', accessKey: 'test', secretKey: 'secret' };
const host = { host: 'localhost' };

async function fixture(t: TestContext) {
  const shared = await mkdtemp(join(tmpdir(), 'skill-imports-'));
  const coordinator = new MemoryCoordinator();
  t.after(async () => {
    await coordinator.close();
    await rm(shared, { recursive: true, force: true });
  });
  const catalog = new SkillCatalog(shared, { coordinator });
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  let deleteStatus = 204;
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const path = url.pathname;
    assert.equal(url.origin, oss.endpoint);
    assert.match(path, /^\/private-bucket\/skill-imports\/[a-f0-9-]{36}\.zip$/);
    const { method, signal } = options;
    const headers = new Headers(options.headers);
    assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=test\//);
    assert.ok(signal);
    assert.equal(headers.has('x-amz-acl'), false);
    calls.push(method + ' ' + path);
    if (method === 'PUT') {
      assert.ok(options.body instanceof Uint8Array);
      const bytes = Buffer.from(options.body);
      assert.equal(headers.get('x-amz-content-sha256'), sha256(bytes));
      objects.set(path, bytes);
      return new Response(null, { status: 200 });
    }
    if (method === 'DELETE') {
      if (deleteStatus === 204) objects.delete(path);
      return new Response(null, { status: deleteStatus });
    }
    assert.equal(method, 'GET');
    const bytes = objects.get(path);
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  });
  function open(configured = true) {
    const imports = new SkillImports(shared, catalog, { coordinator, oss: configured ? oss : undefined });
    return createApp({} as SessionManager, {} as AppConfig, ['localhost'], {} as SandboxInventoryReader,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      catalog, imports);
  }
  return { catalog, open, objects, calls, failCleanup: () => { deleteStatus = 503; } };
}

type App = ReturnType<typeof createApp>;
function upload(app: App, bytes = zip) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/zip' }), 'skill.zip');
  return app.request('/api/skill-imports', { method: 'POST', headers: host, body: form });
}

async function stage(app: App, bytes = zip): Promise<SkillImportUpload> {
  const response = await upload(app, bytes);
  assert.equal(response.status, 201);
  const result = await response.json() as SkillImportUpload;
  assert.match(result.importId, /^[a-f0-9-]{36}$/);
  assert.equal(result.sha256, sha256(bytes));
  return result;
}

function complete(app: App, importId: string, options = {}): Promise<Response> {
  return Promise.resolve(app.request('/api/skills/import-zip', {
    method: 'POST', headers: { ...host, 'content-type': 'application/json' },
    body: JSON.stringify({ importId, ...input, ...options }),
  }));
}

async function result(response: Response, status: number): Promise<SkillSummary> {
  assert.equal(response.status, status);
  return response.json() as Promise<SkillSummary>;
}

test('creates from private OSS and returns the original receipt across instances after deletion', async t => {
  const { catalog, open, objects, calls } = await fixture(t);
  const app = open();
  const { importId } = await stage(app);
  assert.deepEqual(objects.get(objectKey(importId)), zip);
  const [first, retry] = await Promise.all([
    complete(app, importId, { description: '  From ZIP  ' }), complete(open(), importId),
  ]);
  const created = await result(first, 201);
  assert.deepEqual(await result(retry, 201), created);
  assert.equal(created.id, importId);
  assert.equal(created.description, input.description);
  assert.equal(await catalog.read(importId, 'SKILL.md').then(file => file.content), '# Uploaded Skill\n');
  assert.deepEqual((await catalog.snapshot(importId, created.revision)).files.find(file => file.path === 'assets/data.bin')?.bytes,
    Buffer.from([255, 0, 128]));
  assert.deepEqual(calls, ['PUT', 'GET', 'DELETE'].map(method => method + ' ' + objectKey(importId)));
  assert.equal(objects.size, 0);
  await catalog.update(importId, { ...local, expectedRevision: created.revision });
  assert.deepEqual(await result(await complete(open(false), importId), 201), created);
  assert.equal((await complete(app, importId, { description: 'Different' })).status, 409);
  assert.equal(calls.length, 3);
});

test('reports missing OSS configuration and leaves abandoned uploads for bucket expiry', async t => {
  const { catalog, open, objects, calls } = await fixture(t);
  assert.equal((await upload(open(false))).status, 503);
  assert.deepEqual(calls, []);
  const app = open();
  const { importId } = await stage(app, Buffer.alloc(maxBytes));
  assert.equal(objects.get(objectKey(importId))?.length, maxBytes);
  assert.equal((await complete(open(false), importId)).status, 503);
  assert.equal((await upload(app, Buffer.alloc(maxBytes + 1))).status, 413);
  assert.equal((await upload(app, Buffer.alloc(maxBytes + 128 * 1024))).status, 413);
  assert.deepEqual(await catalog.list(), []);
  assert.deepEqual(calls, ['PUT ' + objectKey(importId)]);
  objects.delete(objectKey(importId));
  assert.equal((await complete(open(), importId)).status, 404);
  assert.deepEqual(calls, ['PUT ' + objectKey(importId), 'GET ' + objectKey(importId)]);
  assert.deepEqual(await catalog.list(), []);
});

test('replays a create interrupted before receipt completion using the import ID', async t => {
  const { catalog, open, objects, calls } = await fixture(t);
  const app = open();
  const sibling = await stage(app);
  await result(await complete(app, sibling.importId), 201);
  const { importId } = await stage(app);
  const register = catalog.registerPackage.bind(catalog);
  t.mock.method(console, 'error', () => {});
  t.mock.method(catalog, 'registerPackage', async (...args: Parameters<typeof register>) => {
    await register(...args);
    throw new Error('Interrupted before receipt completion');
  }, { times: 1 });
  assert.equal((await complete(app, importId)).status, 500);
  assert.ok(objects.has(objectKey(importId)));
  assert.equal((await complete(open(), importId, { name: 'another-name' })).status, 409);
  const resumed = await result(await complete(open(), importId), 201);
  assert.equal(resumed.id, importId);
  assert.deepEqual(new Set((await catalog.list()).map(skill => skill.id)), new Set([sibling.importId, importId]));
  assert.equal(calls.filter(call => call === 'DELETE ' + objectKey(importId)).length, 1);
});

test('replaces a local package and replays across a revision change after completion', async t => {
  const { catalog, open, objects, calls } = await fixture(t);
  const app = open();
  const initial = await catalog.create(local);
  const edited = await catalog.writeFile(initial.id, { path: 'old.txt', content: 'obsolete', expectedRevision: initial.revision });
  const { importId } = await stage(app);
  const update = { skillId: initial.id, expectedRevision: edited.revision };
  const replace = catalog.replaceLocalPackage.bind(catalog);
  t.mock.method(console, 'error', () => {});
  t.mock.method(catalog, 'replaceLocalPackage', async (...args: Parameters<typeof replace>) => {
    await replace(...args);
    throw new Error('Interrupted before receipt completion');
  }, { times: 1 });
  assert.equal((await complete(app, importId, update)).status, 500);
  assert.ok(objects.has(objectKey(importId)));
  const updated = await result(await complete(open(), importId, update), 200);
  assert.equal(updated.id, initial.id);
  assert.notEqual(updated.revision, edited.revision);
  assert.deepEqual((await catalog.get(initial.id)).files.map(file => file.path), ['SKILL.md', 'assets/data.bin']);
  assert.equal((await catalog.read(initial.id, 'old.txt', edited.revision)).content, 'obsolete');
  assert.equal(objects.size, 0);
  await catalog.update(initial.id, { ...local, expectedRevision: updated.revision });
  assert.deepEqual(await result(await complete(open(), importId, update), 200), updated);
  assert.equal((await complete(open(), importId, { ...update, expectedRevision: updated.revision })).status, 409);
  assert.equal(calls.filter(call => call.startsWith('GET')).length, 2);
});

test('rejects a stale Skill revision and a GitHub target before cleanup', async t => {
  const { catalog, open, objects, calls } = await fixture(t);
  const app = open();
  const initial = await catalog.create(local);
  const edited = await catalog.update(initial.id, { ...local, content: '# Concurrent edit', expectedRevision: initial.revision });
  const { importId } = await stage(app);
  assert.equal((await complete(app, importId, { skillId: initial.id })).status, 400);
  assert.equal((await complete(app, importId, { skillId: initial.id, expectedRevision: initial.revision })).status, 409);
  assert.equal((await catalog.get(initial.id)).revision, edited.revision);
  const github = await catalog.registerPackage({ ...input, files: [{ path: 'SKILL.md', bytes: zip, executable: false }],
    source: { kind: 'github', repository: 'https://github.com/example/project', directory: '', ref: 'main', commit: 'a'.repeat(40) } });
  const remote = await stage(app);
  assert.equal((await complete(app, remote.importId, { skillId: github.id, expectedRevision: github.revision })).status, 403);
  assert.equal(objects.size, 2);
  assert.ok(calls.every(call => !call.startsWith('DELETE')));
});

test('logs OSS cleanup failure and keeps the successful result durable', async t => {
  const { open, calls, objects, failCleanup } = await fixture(t);
  const app = open();
  const warn = t.mock.method(console, 'warn', () => {});
  const { importId } = await stage(app);
  failCleanup();
  const created = await result(await complete(app, importId), 201);
  assert.ok(objects.has(objectKey(importId)));
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(await result(await complete(open(), importId), 201), created);
  assert.equal(calls.length, 3);
});

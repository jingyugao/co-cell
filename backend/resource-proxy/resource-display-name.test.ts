import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Pool } from 'mysql2/promise';
import { ZodError } from 'zod';
import { HttpError } from '../../util/errors.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { projectApiResourceNamesSql } from '../secrets/role-repository.js';
import { installApiResourceRoutes } from './routes.js';
import { ApiResourceStore } from './store.js';

const path = '/api/proxy-resources';
const revision = '8f5fc565-4506-4258-8ece-d51df11189e6';
const settings = { name: 'ds', description: 'Scheduling', endpoint: 'https://scheduler.example/', authHeader: 'Authorization', authScheme: 'Bearer' };
const testKey = new SecretCrypto(Buffer.alloc(32).toString('base64'));
const sealedKey = testKey.seal('api-proxy:ds', '1', Buffer.from('test-key'));
const sealedHeaders = [{ name: 'X-Tenant', sealed: testKey.seal('api-proxy:ds', 'header:x-tenant', Buffer.from('test-tenant')) }];
const dsRow = { name: settings.name, description: settings.description, endpoint: settings.endpoint, auth_header: settings.authHeader,
  auth_scheme: settings.authScheme, sealed_key: sealedKey, extra_headers: sealedHeaders, display_name: '', revision };

function fixture(query: (sql: string, args: unknown[]) => unknown) {
  const store = new ApiResourceStore({ query: async (sql: string, args: unknown[]) => [query(sql, args)] } as unknown as Pool, testKey);
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof ZodError) return c.body(null, 400);
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status as ContentfulStatusCode);
    throw error;
  });
  installApiResourceRoutes(app, store);
  const write = (method: 'POST' | 'PUT', body: object) => app.request(method === 'POST' ? path : path + '/ds', {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { app, store, write };
}

test('the management API round-trips display names and old editors keep them when they omit the field', async () => {
  const row = { ...dsRow };
  const { app, write, store } = fixture((sql, args) => {
    if (sql.startsWith('SELECT') && sql.includes(projectApiResourceNamesSql)) {
      assert.deepEqual(args, ['project-with-grant']);
      return [row];
    }
    if (sql.startsWith('SELECT') && sql.includes('WHERE name=? AND revision=?')) {
      return args[0] === row.name && args[1] === row.revision ? [row] : [];
    }
    if (sql.startsWith('SELECT') && sql.includes('ORDER BY name')) return [row];
    assert.match(sql, /^UPDATE api_proxy_resources SET display_name=\?.*WHERE name=\? AND revision=\?$/s);
    assert.deepEqual(args.slice(1, 7), [row.description, row.endpoint, row.auth_header, row.auth_scheme, row.sealed_key, JSON.stringify(row.extra_headers)]);
    assert.deepEqual(args.slice(8), [row.name, row.revision]);
    row.display_name = String(args[0]);
    row.revision = String(args[7]);
    return { affectedRows: 1 };
  });
  assert.equal((await (await app.request(path)).json())[0].displayName, '');
  assert.deepEqual(await store.available('project-with-grant'), [{ name: 'ds', displayName: 'ds', description: settings.description }]);

  const edited = await write('PUT', { ...settings, revision, displayName: '  DolphinScheduler  ' });
  assert.equal(edited.status, 200);
  const saved = await edited.json();
  assert.deepEqual(saved, { ...settings, displayName: 'DolphinScheduler', headerNames: ['X-Tenant'], revision: row.revision });
  assert.notEqual(saved.revision, revision);
  assert.deepEqual(await (await app.request(path)).json(), [saved]);
  assert.deepEqual(await store.available('project-with-grant'), [{ name: 'ds', displayName: 'DolphinScheduler', description: settings.description }]);
  assert.equal((await write('PUT', { ...settings, revision, displayName: '' })).status, 409);

  const legacy = await write('PUT', { ...settings, revision: saved.revision });
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).displayName, 'DolphinScheduler');
  const cleared = await write('PUT', { ...settings, revision: row.revision, displayName: '   ' });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).displayName, '');
  assert.equal((await store.available('project-with-grant'))[0].displayName, 'ds');
});

test('creation preserves case in a display name while writes reject invalid labels and changes to the service name', async () => {
  const { write } = fixture((sql, args) => {
    assert.match(sql, /^INSERT INTO api_proxy_resources\s+\(display_name,/);
    assert.deepEqual(args.slice(0, 2), ['Dolphin Scheduler', 'Scheduling']);
    assert.equal(args.at(-1), 'ds');
    return { affectedRows: 1 };
  });
  const input = { ...settings, apiKey: 'test-key' };
  for (const displayName of ['a'.repeat(101), 'scheduler\n', 'scheduler\tlabel', 'scheduler\u0000', 123]) {
    assert.equal((await write('POST', { ...input, displayName })).status, 400);
  }
  assert.equal((await write('POST', { ...input, name: 'DolphinScheduler' })).status, 400);
  assert.equal((await write('PUT', { ...settings, revision, name: 'new-id', displayName: 'DolphinScheduler' })).status, 400);
  const response = await write('POST', { ...input, displayName: 'Dolphin Scheduler' });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).displayName, 'Dolphin Scheduler');
});

test('discovery and forwarding still authorize by project grant and service name', async () => {
  const row = { ...dsRow, display_name: 'scheduler' };
  const { store } = fixture((sql, args) => {
    assert.ok(sql.includes(`name IN (${projectApiResourceNamesSql})`));
    if (args.length === 1) return args[0] === 'project-with-grant' ? [row] : [];
    assert.match(sql, /WHERE name=\? AND name IN/);
    return args[0] === 'ds' && args[1] === 'project-with-grant' ? [row] : [];
  });
  assert.deepEqual(await store.available('project-without-grant'), []);
  await assert.rejects(store.upstream('project-without-grant', 'ds'), { status: 403 });
  await assert.rejects(store.upstream('project-with-grant', 'scheduler'), { status: 403 });
  const upstream = await store.upstream('project-with-grant', 'ds');
  assert.equal(upstream.endpoint, settings.endpoint);
  assert.equal(upstream.headers.authorization, 'Bearer test-key');
  assert.equal(upstream.headers['x-tenant'], 'test-tenant');
});

import { getEventListeners } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, Session } from '../../../protocol/types.js';
import { MySqlCoordinator } from './coordination.js';
import { createWebStateStore, MySqlWebStateStore } from './web-state.js';
import { PROJECT_COLUMNS, projectFromRow, projectValues, SESSION_COLUMNS, sessionFromRow, sessionValues } from './relational-records.js';

test('metadata storage requires MYSQL_URL and rejects invalid URLs without exposing credentials', () => {
  for (const value of [undefined, '', ' \t\n']) {
    assert.throws(() => createWebStateStore(value), /MYSQL_URL is required/);
  }
  for (const value of ['file:///tmp/state', 'postgres://user:secret@localhost/db', 'mysql://localhost', 'mysql://user:secret@host:invalid/db']) {
    assert.throws(() => createWebStateStore(value), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /MYSQL_URL must be a valid mysql:\/\/ URL/);
      assert.equal(error.message.includes('secret'), false);
      return true;
    });
  }
});

test('configured metadata storage is MySQL without connecting until initialization', async () => {
  const store = createWebStateStore('mysql://user:unused@database.invalid/cocell');
  assert.ok(store instanceof MySqlWebStateStore);
  await store.close();
});

test('database initialization failure propagates instead of falling back to local files', async () => {
  const store = Object.create(MySqlWebStateStore.prototype) as MySqlWebStateStore;
  Object.assign(store, { previewGrants: { async init() {} } });
  const failure = new Error('Database unavailable');
  (store as unknown as { pool: { query: () => Promise<unknown> } }).pool = {
    async query() { throw failure; },
  };
  await assert.rejects(store.init(), error => error === failure);
});

const now = '2026-09-24T00:00:00.000Z';

test('session engine survives relational round trips and legacy rows default to Codex', () => {
  const session: Session = {
    id: 'session', agentKind: 'claude-code', threadId: null, title: 'task',
    settings: { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'claude',
      modelReasoningEffort: 'medium', claudeEffort: 'xhigh', permissionMode: 'acceptEdits',
      sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true },
    status: 'idle', startedAt: now, createdAt: now, updatedAt: now, archivedAt: null, turns: [],
  };
  const columns = SESSION_COLUMNS.split(',').map(column => column.trim());
  const values = sessionValues(session);
  assert.equal(values.length, columns.length);
  const row = Object.fromEntries(columns.map((column, index) => [column, values[index]]));
  assert.equal(sessionFromRow(row).agentKind, 'claude-code');
  assert.equal(row.model_reasoning_effort, 'medium:xhigh');
  assert.equal(sessionFromRow(row).settings.modelReasoningEffort, 'medium');
  assert.equal(sessionFromRow(row).settings.claudeEffort, 'xhigh');
  assert.equal(row.permission_mode, 'acceptEdits');
  assert.equal(sessionFromRow(row).settings.permissionMode, 'acceptEdits');
  assert.equal(sessionFromRow({ ...row, permission_mode: null }).settings.permissionMode, undefined);
  assert.equal(sessionFromRow({ ...row, permission_mode: 'invalid' }).settings.permissionMode, 'default');
  assert.equal(sessionFromRow({ ...row, agent_kind: 'codex' }).settings.permissionMode, 'default');
  assert.equal(sessionFromRow({ ...row, execution_mode: 'local' }).settings.permissionMode, undefined);
  assert.equal(sessionFromRow({ ...row, model_reasoning_effort: 'medium:default' }).settings.claudeEffort, 'default');
  const legacy = sessionFromRow({ ...row, model_reasoning_effort: 'medium' });
  assert.equal(legacy.settings.modelReasoningEffort, 'medium');
  assert.equal(legacy.settings.claudeEffort, undefined);
  assert.equal(sessionValues(legacy)[columns.indexOf('model_reasoning_effort')], 'medium');
  const defaultValues = sessionValues({ ...session, settings: { ...session.settings, claudeEffort: undefined } });
  assert.equal(defaultValues[columns.indexOf('model_reasoning_effort')], 'medium');
  const resetValues = sessionValues({ ...session, settings: { ...session.settings, claudeEffort: 'default' } });
  assert.equal(resetValues[columns.indexOf('model_reasoning_effort')], 'medium:default');
  const codexValues = sessionValues({ ...session, agentKind: 'codex' });
  assert.equal(codexValues[columns.indexOf('model_reasoning_effort')], 'medium');
  assert.equal(sessionFromRow({ ...row, agent_kind: 'codex', model_reasoning_effort: 'medium' }).settings.claudeEffort, undefined);
  for (const modelReasoningEffort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const) {
    for (const claudeEffort of ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const value = sessionValues({ ...session, settings: { ...session.settings, modelReasoningEffort, claudeEffort } })[columns.indexOf('model_reasoning_effort')];
      assert.ok(typeof value === 'string' && value.length <= 20);
    }
  }
  assert.equal(sessionFromRow({ ...row, agent_kind: undefined }).agentKind, 'codex');
});

function rowFromProjectWrite(sql: string, values: unknown[] = []): Record<string, unknown> {
  const match = /^INSERT INTO projects \(([^)]+)\)/.exec(sql);
  assert.ok(match, 'Expected a relational project upsert');
  const columns = match[1].split(',');
  assert.equal(values.length, columns.length);
  return Object.fromEntries(columns.map((column, index) => [column, values[index]]));
}

test('baseline project writes merge the latest row and retain the latest image selector across reloads', async () => {
  const baseline: Project = { id: 'merge-project', name: 'before', type: 1, status: 'active', requirementUrl: null,
    executionMode: 'sandbox', workingDirectory: '/workspace', createdAt: now, updatedAt: now,
    imageSelection: { selectionPolicy: 'latest', imageId: 'mybox', imageName: 'mybox', category: 'development',
      versionId: 'revision-1', version: '1.0.4-r1', templateId: 'template-1', revisionId: 'revision-1', image: 'mybox@sha256:built' } };
  let stored: Record<string, unknown> = { id: baseline.id, name: baseline.name, type: 1, status: 'active',
    requirement_url: null, requirement_status: 'written by another instance', execution_mode: 'sandbox',
    working_directory: '/workspace', created_at: now, updated_at: now,
    image_catalog_id: 'mybox', image_name: 'mybox', image_category: 'development', image_version_id: 'latest',
    image_version: '1.0.4-r1', template_id: 'template-1', revision_id: 'revision-1', image_reference: 'mybox@sha256:built' };
  const statements: string[] = [];
  const connection = {
    async beginTransaction() { statements.push('begin'); },
    async commit() { statements.push('commit'); },
    async rollback() { statements.push('rollback'); },
    release() { statements.push('release'); },
    async query(sql: string, values?: unknown[]) {
      statements.push(sql);
      if (sql.includes('FOR UPDATE')) {
        assert.match(sql, /^SELECT .* FROM projects WHERE id=\? FOR UPDATE$/s);
        assert.deepEqual(values, [baseline.id]);
        return [[structuredClone(stored)], []];
      }
      stored = rowFromProjectWrite(sql, values);
      return [[], []];
    },
  };
  const store = Object.create(MySqlWebStateStore.prototype) as MySqlWebStateStore;
  Object.assign(store, { pool: { getConnection: async () => connection } });
  await store.saveProject({ ...baseline, name: 'after' }, baseline);
  assert.equal(stored.name, 'after');
  assert.equal(stored.requirement_status, 'written by another instance');
  assert.equal(stored.image_version_id, 'latest');
  assert.equal(stored.revision_id, 'revision-1');
  assert.deepEqual(projectFromRow(stored).imageSelection, baseline.imageSelection);
  assert.equal(projectFromRow({ ...stored, image_version_id: 'revision-1' }).imageSelection?.selectionPolicy, undefined);
  assert.equal(statements[0], 'begin');
  assert.deepEqual(statements.slice(-2), ['commit', 'release']);
});

test('project coordinator state survives a relational project round trip', () => {
  const coordinator = { coordinatorSessionId: 'session', generation: 1, reports: [], messages: [], participants: [] };
  const project: Project = { id: 'project', name: 'test', requirementUrl: null, executionMode: 'sandbox', workingDirectory: '/workspace', createdAt: now, updatedAt: now, coordinator };
  const columns = PROJECT_COLUMNS.split(',').map(value => value.trim());
  const row = Object.fromEntries(columns.map((column, index) => [column, projectValues(project)[index]]));
  assert.deepEqual(projectFromRow(row).coordinator, coordinator);
});

test('project mutation uses the latest locked row, skips no-op writes, and rolls back callback failures', async () => {
  const id = 'mutate-project';
  let stored: Record<string, unknown> = { id, name: 'latest name', type: 1, status: 'active', requirement_url: null,
    requirement_status: 'externally refreshed', execution_mode: 'sandbox', working_directory: '/latest',
    created_at: now, updated_at: now };
  let writes = 0, rollbacks = 0, commits = 0, releases = 0;
  const statements: string[] = [];
  const connection = {
    async beginTransaction() { statements.push('begin'); },
    async commit() { commits++; statements.push('commit'); },
    async rollback() { rollbacks++; statements.push('rollback'); },
    release() { releases++; },
    async query(sql: string, values?: unknown[]) {
      statements.push(sql);
      if (sql.includes('FOR UPDATE')) {
        assert.match(sql, /^SELECT .* FROM projects WHERE id = \? FOR UPDATE$/s);
        assert.deepEqual(values, [id]);
        return [[structuredClone(stored)], []];
      }
      writes++;
      stored = rowFromProjectWrite(sql, values);
      return [[], []];
    },
  };
  const store = Object.create(MySqlWebStateStore.prototype) as MySqlWebStateStore;
  Object.assign(store, { pool: { getConnection: async () => connection } });

  const agent = '47af0b44-9909-46d0-a09b-bfc19ad04cbe';
  assert.equal(projectFromRow(stored).agentProfileId, 'default');
  const result = await store.mutateProject(id, current => { current.name = 'callback name'; current.agentProfileId = agent; });
  assert.equal(stored.agent_profile_id, agent);
  assert.equal(projectFromRow(stored).agentProfileId, agent);
  assert.equal(result.name, 'callback name');
  assert.equal(stored.name, 'callback name');
  assert.equal(stored.requirement_status, 'externally refreshed');
  assert.equal(stored.working_directory, '/latest');
  assert.equal(statements[0], 'begin');
  assert.match(statements[2], /^INSERT INTO projects/);
  assert.equal(statements[3], 'commit');
  assert.equal(writes, 1);

  const priorStored = structuredClone(stored);
  statements.length = 0;
  const noOp = await store.mutateProject(id, () => {});
  assert.equal(noOp.name, priorStored.name);
  assert.equal(writes, 1, 'a no-op mutation commits without issuing a project write');
  assert.equal(commits, 2);
  assert.equal(rollbacks, 0);

  const failure = new Error('callback rejected');
  statements.length = 0;
  await assert.rejects(store.mutateProject(id, () => { throw failure; }), error => error === failure);
  assert.deepEqual(stored, priorStored);
  assert.equal(writes, 1, 'a rejected callback never reaches the upsert');
  assert.equal(rollbacks, 1);
  assert.equal(commits, 2);
  assert.equal(releases, 3, 'each transaction releases its dedicated connection');
  assert.equal(statements.at(-1), 'rollback');
});

test('a delayed default write cannot use a lease after the lock connection is reused', async () => {
  const writes: unknown[] = [];
  let connections = 0;
  const coordinator = new MySqlCoordinator('mysql://user@db.invalid/cocell', {
    connectionFactory: async () => {
      connections++;
      return {
        async query(sql, values) {
          if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
          if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []];
          assert.match(sql, /INSERT INTO image_settings/);
          writes.push(JSON.parse(String(values?.[0])));
          return [[], []];
        },
        async end() {},
      };
    },
  });
  const store = Object.create(MySqlWebStateStore.prototype) as MySqlWebStateStore;
  const selection = { templateId: 'template', revisionId: 'A' };
  try {
    const first = await coordinator.tryAcquire('images:default-revision');
    assert.ok(first);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const delayed = gate.then(() => store.saveDefaultImage({ ...selection, revisionId: 'B' }, first));
    await first.release();
    const next = await coordinator.tryAcquire('images:default-revision');
    assert.ok(next);
    assert.equal(connections, 1);
    resume();
    await assert.rejects(delayed, /lease is no longer held/);
    await store.saveDefaultImage(selection, next);
    assert.deepEqual(writes, [selection]);
    assert.equal(getEventListeners(next.signal, 'abort').length, 0);
  } finally { await coordinator.close(); }
});

for (const cause of ['heartbeat timeout', 'shutdown']) {
  test(`default write reports unknown outcome on ${cause} even when the driver never settles`, async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    let writes = 0;
    let disposed = false;
    const coordinator = new MySqlCoordinator('mysql://user@db.invalid/cocell', {
      heartbeatMs: 10, heartbeatTimeoutMs: 20,
      connectionFactory: async () => ({
        async query(sql) {
          if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
          if (sql.includes('INSERT INTO image_settings')) writes++;
          return new Promise(() => {}); // The write and all later commands on this connection stall.
        },
        destroy() { disposed = true; },
        async end() {},
      }),
    });
    const store = Object.create(MySqlWebStateStore.prototype) as MySqlWebStateStore;
    const lease = await coordinator.tryAcquire('images:default-revision');
    assert.ok(lease);
    const pending = store.saveDefaultImage({ templateId: 'template', revisionId: 'B' }, lease);
    assert.equal(writes, 1);
    if (cause === 'shutdown') void coordinator.close();
    else { t.mock.timers.tick(10); t.mock.timers.tick(20); }
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve));
    await assert.rejects(Promise.race([pending, nextTurn]), /outcome is unknown/);
    await coordinator.close();
    assert.equal(disposed, true);
    assert.equal(getEventListeners(lease.signal, 'abort').length, 0);
    assert.equal(writes, 1);
  });
}

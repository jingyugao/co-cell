import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import type { Pool } from 'mysql2/promise';
import WebSocket, { WebSocketServer } from 'ws';
import { connectorV1 as v1, type HostRuntimeSummary, type WorkspaceRegistration } from '../../protocol/runtime-connector.js';
import type { AppConfig, Project, Session, Turn } from '../../protocol/types.js';
import { createApp } from '../app.js';
import { PROJECT_COLUMNS, SESSION_COLUMNS } from '../infra/storage/relational-records.js';
import { MySqlWebStateStore } from '../infra/storage/web-state.js';
import { SessionManager } from '../sessions/manager.js';
import { HostGateway } from './gateway.js';
import { createGatewayPeer, gatewayApp, gatewayUpgrades } from './gateway-peer.js';
import { RegisteredHostExecution } from './execution.js';
import { HostRuntimeStore } from './store.js';
import { ModelService } from '../models/service.js';
import type { StoredModelCatalog } from '../models/repository.js';
import { SecretCrypto } from '../secrets/crypto.js';
import { boxConnector } from '../../protocol/cellbox-connector.mjs';
import { runBoxConnector } from '../../deploy/box-wrap/cellbox-connector.mjs';
import { AppServerReader } from '../execution/app-server-reader.js';
import { ClaudeBoxClient } from '../execution/claude-box.js';
import { createNativeRelay } from '../execution/native-relay.js';
import { BoxConnectorRuntime } from './box-runtime.js';
import { runTakeover } from '../sessions/takeover.js';

// Run the repository's actual DML on a private database. SQLite serializes these
// transactions in place of InnoDB row locks. No operator database is contacted.
function database() {
  const db = new DatabaseSync(':memory:');
  const columns = PROJECT_COLUMNS.split(',').map(column => column.trim());
  db.exec('CREATE TABLE projects (' + columns.map(c => c + (c === 'id' ? ' TEXT PRIMARY KEY' : c === 'workspace_id' ? ' TEXT UNIQUE' : '')).join(',') + ')');
  const sessionColumns = SESSION_COLUMNS.split(',').map(column => column.trim());
  db.exec('CREATE TABLE sessions (' + sessionColumns.map(column => column + (column === 'id' ? ' TEXT PRIMARY KEY' : '')).join(',') + ')');
  db.exec(`CREATE TABLE session_turns (id,session_id,target_turn_id,type,input_text,images_json,native_turn_id,codex_accepted,turn_status,
    input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens,sdk_input_tokens,
    sdk_cached_input_tokens,sdk_cache_write_input_tokens,sdk_output_tokens,sdk_reasoning_output_tokens,started_at,completed_at,error)`);
  // The normal Project DELETE checks for optional tables and detaches dependent rows.
  db.function('GREATEST', (left, right) => left! > right! ? left : right);
  db.function('DATABASE', () => 'main');
  db.exec(`ATTACH DATABASE ':memory:' AS information_schema;
    CREATE TABLE information_schema.TABLES (TABLE_SCHEMA TEXT, TABLE_NAME TEXT);
    CREATE TABLE project_defect_repairs (project_id TEXT);`);
  function query(sql: string, args: SQLInputValue[] = []) {
    const local = sql.replace(/ FOR UPDATE\b/g, '').replace(/ ENGINE=InnoDB[^;]*$/i, '')
      .replace(/ ON DUPLICATE KEY UPDATE (.+)$/, (_, updates: string) =>
        ' ON CONFLICT(id) DO UPDATE SET ' + updates.replace(/VALUES\((\w+)\)/g, 'excluded.$1'));
    const statement = db.prepare(local);
    try {
      if (local.trimStart().startsWith('SELECT')) return [statement.all(...args), []];
      return [{ affectedRows: Number(statement.run(...args).changes) }, []];
    } catch (error) {
      if ((error as Error).message.startsWith('UNIQUE constraint failed:')) Object.assign(error as Error, { code: 'ER_DUP_ENTRY' });
      throw error;
    }
  }
  let tail = Promise.resolve();
  async function getConnection() {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    return { release, query, beginTransaction: async () => db.exec('BEGIN'), commit: async () => db.exec('COMMIT'), rollback: async () => db.exec('ROLLBACK') };
  }
  const pool = { getConnection, async execute(sql: string, args?: SQLInputValue[]) {
    const connection = await getConnection();
    try { return query(sql.replace(/BINARY title=BINARY \?/, 'title=?'), args); } finally { connection.release(); }
  }, async query(sql: string, args?: SQLInputValue[]) {
    const connection = await getConnection();
    try { return query(sql, args); } finally { connection.release(); }
  } } as unknown as Pool;
  const state = Object.assign(Object.create(MySqlWebStateStore.prototype) as MySqlWebStateStore, { pool });
  return { db, pool, state };
}

const operator = 'test-operator-'.repeat(4);
async function fixture(models?: ModelService) {
  const { db, pool, state } = database();
  let now = Date.now();
  const store = new HostRuntimeStore(pool, () => now);
  await store.init();
  const directory = await mkdtemp(join(tmpdir(), 'cocell-connector-'));
  const defaults: AppConfig['defaults'] = { model: 'test', executionMode: 'local', workingDirectory: directory, modelReasoningEffort: 'medium',
    sandboxMode: 'workspace-write', webSearchMode: 'disabled', networkAccessEnabled: false };
  // No runtime adapters or engines are installed. Project reads use the normal relational store.
  const effects: string[] = [];
  const reserve = async () => { effects.push('image'); throw new Error('unexpected image reservation'); };
  const manager = new SessionManager(directory, defaults, state, undefined, undefined, undefined, undefined,
    { onProjectCreate: async () => { effects.push('role'); } });
  if (models) manager.setModelService(models);
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let gateway = new HostGateway(store, url, undefined, undefined, false);
  const gateways = [gateway];
  function listener() {
    manager.setRegisteredHostExecution(new RegisteredHostExecution(gateway));
    const access = { publicUrl: url, token: operator, projects: () => [], hostGateway: gateway };
    return getRequestListener(createApp(manager, { defaults } as AppConfig, [], undefined, undefined, undefined, access,
      { acquireSelection: reserve, acquireLatestSelection: reserve } as never, undefined, models).fetch);
  }
  let serve = listener();
  server.on('request', (req, res) => serve(req, res));
  server.on('upgrade', (req, socket, head) => { void gateway.upgrade(req, socket, head); });
  function request(path: string, method = 'GET', token?: string, body?: unknown) {
    return fetch(url + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function code() {
    const res = await request(v1.pairingCodes, 'POST', operator);
    assert.equal(res.status, 201);
    return (await res.json()).code as string;
  }
  const pair = (code: string) => request(v1.register, 'POST', undefined, { code, name: 'development host' });
  const workspace = (token: string, path: string) => request(v1.workspaces, 'POST', token, { path });
  function socket(token: string, protocol: string = v1.subprotocol) {
    return new WebSocket(url.replace('http:', 'ws:') + v1.connect, protocol, { headers: { authorization: 'Bearer ' + token } });
  }
  return { manager, effects, directory, db, store, url, request, code, pair, workspace, socket, get gateway() { return gateway; }, advance(ms: number) { now += ms; },
    async restartGateway(keepPrevious = false) {
      if (!keepPrevious) await gateway.close();
      gateway = new HostGateway(new HostRuntimeStore(pool, () => now), url, undefined, undefined, false);
      gateways.push(gateway);
      serve = listener();
    },
    async close() {
      await Promise.all(gateways.map(g => g.close()));
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('Host-only rejects managed creation before image selection, role assignment or durable writes', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const project = { name: 'Managed' };
  assert.equal((await f.request('/api/projects', 'POST', operator, { ...project, imageId: 'partial' })).status, 400);
  for (const [path, body] of [
    ['/api/projects', project],
    ['/api/projects', { ...project, runtimeType: 'cellbox' }],
    ['/api/projects', { ...project, imageId: 'image', imageVersionId: 'version' }],
    ['/api/sessions', { settings: { executionMode: 'sandbox' } }],
    ['/api/sessions', { settings: { executionMode: 'local' } }],
    ['/api/sessions', {}],
  ] as const) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await f.request(path, 'POST', operator, body);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { code: 'SANDBOX_NOT_CONFIGURED',
        error: '当前 CoCell 未配置 Sandbox。请登记 Host Runtime 工作区后创建会话。' });
    }
  }
  await assert.rejects(f.manager.createProject(project), { code: 'SANDBOX_NOT_CONFIGURED' });
  assert.deepEqual(f.effects, []);
  for (const table of ['projects', 'sessions', 'session_turns'])
    assert.equal(f.db.prepare('SELECT * FROM ' + table).all().length, 0);
});

test('imported WSL sessions persist engine-specific settings and submit them over the authorized connector', async t => {
  let catalog: StoredModelCatalog | null = null;
  const models = new ModelService({ init: async () => {}, load: async () => structuredClone(catalog),
    save: async (_revision, next) => { catalog = structuredClone(next); return true; } },
  new SecretCrypto(Buffer.alloc(32, 3).toString('base64')), { model: 'irrelevant', models: [] });
  await models.init();
  await models.update({ revision: 1, defaultModelId: null, claudeDefaultModelId: 'claude-entry', channels: [
    { id: 'managed', name: 'Managed', protocol: 'anthropic-messages', endpoint: 'https://provider.test/v1/messages',
      apiKey: 'synthetic-provider-key', authMode: 'bearer', enabled: true,
      models: [{ id: 'claude-entry', model: 'managed-claude', visible: true }, { id: 'hidden', model: 'hidden', visible: false }] },
  ] });
  const f = await fixture(models);
  t.after(() => f.close());
  const { credential } = await (await f.pair(await f.code())).json();
  const workspace = await (await f.workspace(credential, '/repo/models')).json() as WorkspaceRegistration;
  const ws = new WebSocket(f.url.replace('http:', 'ws:') + v1.connect, v1.subprotocol,
    { headers: { authorization: 'Bearer ' + credential, [v1.executionHeader]: '1', [v1.modelsHeader]: '1', [v1.backgroundTasksHeader]: '1' } });
  const { generation } = JSON.parse((await once(ws, 'message'))[0].toString());
  ws.send(JSON.stringify({ type: 'heartbeat', generation, engines: ['codex', 'claude-code'],
    workspace: { workspaceId: workspace.workspaceId, projectId: workspace.projectId, path: workspace.path } }));
  await once(ws, 'message');
  const ids = { codex: '146d790c-2d23-4537-98a5-55033dc8a193', 'claude-code': 'b700757a-276e-4947-b4b0-0a514a84eb45' };
  const submitted: any[] = [];
  const terminateExternal = 'a'.repeat(64);
  let terminal: { status: string; terminateExternal?: string } = { status: 'idle' };
  const reattachRequests: unknown[] = [];
  let claudeNextCursor: string | null = 'before:first';
  let holdHistory = false;
  let historyRevision = '1'.repeat(64);
  let holdFragment = false;
  let requestedFragment = false;
  const backgroundReads: any[] = [];
  const fragmentCursor = 'fragment:00000000-0000-4000-8000-000000000001:524288';
  const olderTurn = { id: 'older', prompt: 'older page', images: [], status: 'completed', items: [], startedAt: '2025-01-01T00:00:00Z' };
  const claudeTurns: Turn[] = [{ id: 'first', prompt: 'real first question', images: [], status: 'completed', items: [], startedAt: '2026-01-01T00:00:00Z' }];
  ws.on('message', raw => {
    const { id, operation } = JSON.parse(raw.toString());
    if (holdHistory && operation.action === 'history') return;
    const nativeId = ids[operation.agentKind as keyof typeof ids];
    if (holdFragment && operation.action === 'history') {
      if (operation.cursor.endsWith(fragmentCursor)) { requestedFragment = true; return; }
      ws.send(JSON.stringify({ type: 'executionResult', generation, id, ok: true,
        result: { nativeId, fragment: 'eA==', nextFragment: fragmentCursor } }));
      return;
    }
    if (operation.action === 'submit') submitted.push(operation);
    if (operation.action.startsWith('claude-background-')) backgroundReads.push(operation);
    if (operation.action === 'claude-reattach') {
      reattachRequests.push(operation.terminateExternal);
      terminal = { status: 'idle' };
    }
    const result = operation.action === 'claude-defaults' ? { model: 'host-claude' }
      : operation.action === 'codex-models' ? [{ model: 'host-codex', isDefault: true }, { model: 'codex-alternate', isDefault: false }]
      : operation.action === 'claude-background-tasks' ? { status: 'available', tasks: [{ id: 'job-1', status: 'running' }] }
      : operation.action === 'claude-background-log' ? { status: 'available', text: 'increment', cursor: 'next', reset: false }
      : operation.action === 'import' ? { nativeId, ...(operation.agentKind === 'claude-code' && { title: '<local-command-caveat>bad title' }) } : operation.action === 'submit' ? { nativeId, turnId: 'synthetic-turn' }
      : operation.action === 'claude-reattach' ? { claudeTerminal: terminal }
      : { nativeId, turns: operation.agentKind === 'claude-code' ? operation.cursor?.endsWith('before:first') ? [olderTurn] : claudeTurns : [],
        nextCursor: operation.agentKind === 'claude-code' && !operation.cursor?.endsWith('before:first') ? claudeNextCursor : null,
        title: operation.agentKind === 'claude-code' ? 'real first question' : undefined, status: 'notLoaded', claudeTerminal: operation.agentKind === 'claude-code' ? terminal : undefined,
        historyRevision: operation.agentKind === 'claude-code' ? historyRevision : undefined };
    ws.send(JSON.stringify({ type: 'executionResult', generation, id, ok: true, result }));
  });
  const response = await f.request('/api/config?projectId=' + workspace.projectId, 'GET', operator);
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.ok(!raw.includes('synthetic-provider-key'));
  const config = JSON.parse(raw);
  assert.deepEqual(config.claudeModelOptions.map((item: { model: string }) => item.model), ['host-claude', 'managed-claude']);
  assert.deepEqual(config.modelOptions.map((item: { model: string }) => item.model), ['host-codex', 'host-codex', 'codex-alternate']);
  const { results } = await (await f.request(`/api/projects/${workspace.projectId}/native-conversations/batch`, 'POST', operator, {
    confirmed: true, conversations: Object.entries(ids).map(([agentKind, sourceNativeId]) => ({ agentKind, sourceNativeId, requestId: sourceNativeId })),
  })).json();
  for (const { session } of results) {
    const claude = session.agentKind === 'claude-code';
    const option = claude ? config.claudeModelOptions[1] : config.modelOptions[2];
    const path = '/api/sessions/' + session.id;
    if (!claude)
      assert.equal((await f.request(path + '/claude-reattach', 'POST', operator, { terminateExternal })).status, 404);
    if (claude) {
      const refreshed = await (await f.request(path, 'GET', operator)).json();
      assert.deepEqual(refreshed.claudeTerminal, terminal);
      assert.deepEqual(await (await f.request(path + '/background-tasks', 'GET', operator)).json(),
        { status: 'available', tasks: [{ id: 'job-1', status: 'running' }] });
      assert.deepEqual(await (await f.request(path + '/background-tasks/job-1/logs?cursor=prior', 'GET', operator)).json(),
        { status: 'available', text: 'increment', cursor: 'next', reset: false });
      assert.deepEqual(backgroundReads.map(({ action, taskId, cursor, nativeId }) => [action, taskId, cursor, nativeId]), [
        ['claude-background-tasks', undefined, undefined, ids['claude-code']],
        ['claude-background-log', 'job-1', 'prior', ids['claude-code']],
      ]);
      assert.equal(refreshed.title, 'real first question');
      assert.equal(f.db.prepare('SELECT title FROM sessions WHERE id=?').get(session.id)?.title, 'real first question');
      const controller = new AbortController();
      const stream = await fetch(f.url + path + '/events', { headers: { authorization: 'Bearer ' + operator }, signal: controller.signal });
      const reader = stream.body!.getReader();
      try {
        await reader.read();
        const completedAt = new Date(Date.now() + 60_000).toISOString();
        claudeTurns.push({ id: 'terminal', prompt: 'terminal continuation', images: [], status: 'completed', items: [],
          startedAt: new Date(Date.parse(completedAt) - 1_000).toISOString(), completedAt });
        const [overview] = await (await f.request('/api/projects/overview?id=' + workspace.projectId, 'GET', operator)).json();
        assert.equal(overview.runtime.status, 'online');
        assert.equal(overview.activity, 'not_observed');
        assert.equal(Date.parse(overview.lastActivityAt), Date.parse(completedAt));
        assert.equal((await f.manager.listStored()).find(item => item.id === session.id)?.updatedAt, completedAt);
        const next = async () => {
          for (;;) {
            const event = await reader.read();
            if (event.done) throw new Error('SSE ended before the terminal update');
            const text = new TextDecoder().decode(event.value);
            if (text.includes('terminal continuation')) {
              assert.ok(text.includes('"updatedAt":"' + completedAt + '"'));
              return;
            }
          }
        };
        await Promise.race([next(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE update timed out')), 4000))]);
        await t.test('SSE forwards a notification and its later incomplete report', async () => {
          const notice: Turn = { id: 'notice', prompt: '后台任务通知', images: [], status: 'completed', items: [],
            startedAt: '2026-01-01T00:00:02Z', turnOrigin: 'task_notification',
            taskNotification: { reporting: 'incomplete', report: '' } };
          claudeTurns.push(notice);
          const waitFor = async (value: string) => {
            for (;;) {
              const event = await reader.read();
              if (event.done) throw new Error('SSE ended before the notification update');
              if (new TextDecoder().decode(event.value).includes(value)) return;
            }
          };
          await Promise.race([waitFor('后台任务通知'), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE notification timed out')), 4000))]);
          notice.taskNotification!.report = 'notification report';
          await Promise.race([waitFor('notification report'), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE report timed out')), 4000))]);
        });
        claudeNextCursor = 'before:changed';
        const cursorUpdate = async () => {
          for (;;) {
            const event = await reader.read();
            if (event.done) throw new Error('SSE ended before the cursor update');
            if (new TextDecoder().decode(event.value).includes('before:changed')) return;
          }
        };
        await Promise.race([cursorUpdate(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE cursor update timed out')), 4000))]);
        await t.test('SSE emits a Claude revision without any first-page change', async () => {
          historyRevision = '2'.repeat(64);
          const revisionUpdate = async () => {
            for (;;) {
              const event = await reader.read();
              if (event.done) throw new Error('SSE ended before the history revision update');
              if (new TextDecoder().decode(event.value).includes(historyRevision)) return;
            }
          };
          await Promise.race([revisionUpdate(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE history revision timed out')), 3500))]);
        });
      } finally { controller.abort(); await reader.cancel().catch(() => {}); }
      claudeNextCursor = 'before:first';
      const paged = await (await f.request(path, 'GET', operator)).json();
      assert.equal(paged.historyNextCursor, 'before:first');
      const older = await (await f.request(path + '/turns?cursor=before%3Afirst', 'GET', operator)).json();
      assert.equal(older.turns[0].prompt, 'older page');
      assert.equal(older.nextCursor, null);
      // Abort real HTTP requests after they occupy every Gateway slot. A later
      // operation must be admitted even when the Connector never replies.
      holdHistory = true;
      const controllers = Array.from({ length: 8 }, () => new AbortController());
      const requests = controllers.map(controller => fetch(f.url + path + '/turns?cursor=before%3Afirst', {
        headers: { authorization: 'Bearer ' + operator }, signal: controller.signal,
      }).catch(() => undefined));
      const pendingCount = () => [...(f.gateway as any).current.values()].reduce((sum: number, connection: any) => sum + connection.pending.size, 0);
      const waitFor = async (condition: () => boolean) => {
        const deadline = Date.now() + 2000;
        while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.ok(condition(), 'Gateway pending requests did not reach expected count');
      };
      try {
        await waitFor(() => pendingCount() === 8);
        controllers.forEach(controller => controller.abort());
        await Promise.all(requests);
        await waitFor(() => pendingCount() === 0);
      } finally { controllers.forEach(controller => controller.abort()); holdHistory = false; }
      for (const endpoint of [path, path + '/events']) {
        await t.test(`disconnecting ${endpoint.endsWith('/events') ? 'SSE' : 'initial history'} releases the held Gateway fragment`, async () => {
          holdFragment = true;
          requestedFragment = false;
          const controller = new AbortController();
          const response = fetch(f.url + endpoint, { headers: { authorization: 'Bearer ' + operator }, signal: controller.signal })
            .then(value => endpoint.endsWith('/events') ? value.text() : undefined).catch(() => undefined);
          try {
            await waitFor(() => requestedFragment && pendingCount() > 0);
            controller.abort();
            await response;
            await waitFor(() => pendingCount() === 0);
          } finally { controller.abort(); holdFragment = false; }
        });
      }
      terminal = { status: 'occupied', terminateExternal };
      const occupied = await (await f.request(path, 'GET', operator)).json();
      assert.deepEqual(occupied.claudeTerminal, terminal);
      // The v1 history reply needs only nativeId. The existing Session fields
      // already carry the native binding and its registered working directory.
      assert.equal(occupied.threadId, ids['claude-code']);
      assert.equal(occupied.settings.workingDirectory, workspace.path);
      assert.equal(occupied.settings.executionMode, 'local');
      assert.equal((await f.request(path + '/claude-reattach', 'POST', operator, {})).status, 400);
      const reattached = await f.request(path + '/claude-reattach', 'POST', operator, {
        terminateExternal: occupied.claudeTerminal.terminateExternal,
      });
      assert.equal(reattached.status, 200);
      assert.deepEqual((await reattached.json()).claudeTerminal, { status: 'idle' });
      assert.deepEqual(reattachRequests, [terminateExternal]);
    }
    assert.equal(session.settings.modelEntryId, 'host-connector');
    const rejected = await f.request(path, 'PATCH', operator, { settings: { model: 'hidden', modelEntryId: 'hidden' } });
    assert.equal(rejected.status, 400);
    const settings = { model: option.model, modelEntryId: option.id };
    const patched = await f.request(path, 'PATCH', operator, { settings });
    assert.equal(patched.status, 200);
    assert.equal((await patched.json()).settings.modelEntryId, option.id);
    assert.equal(f.db.prepare('SELECT model_entry_id FROM sessions WHERE id=?').get(session.id)?.model_entry_id, option.id);
    const turn = await f.request(path + '/turns', 'POST', operator, { prompt: 'synthetic connector response' });
    assert.equal(turn.status, 202);
    if (claude) assert.deepEqual(submitted.at(-1).claudeConfig, { model: option.model, env: {
      ANTHROPIC_BASE_URL: 'https://provider.test', ANTHROPIC_MODEL: option.model, ANTHROPIC_AUTH_TOKEN: 'synthetic-provider-key',
    } });
    else assert.equal(submitted.at(-1).codexModel, option.model);
    const reset = await f.request(path, 'PATCH', operator, { settings: { model: 'WSL 默认', modelEntryId: 'host-connector' } });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).settings.modelEntryId, 'host-connector');
  }
});

test('Gateway addresses an authorized Workspace and fences in-flight operations on reconnect and revoke', async t => {
  const f = await fixture();
  t.after(() => f.close());
  assert.equal(typeof f.gateway.dispatch, 'function');
  const one = await (await f.pair(await f.code())).json();
  const two = await (await f.pair(await f.code())).json();
  const workspace = await (await f.workspace(one.credential, '/repo/one')).json();
  const other = await (await f.workspace(two.credential, '/repo/two')).json();
  const location = (token: string) => new WebSocket(f.url.replace('http:', 'ws:') + v1.connect, v1.subprotocol,
    { headers: { authorization: 'Bearer ' + token, 'x-cocell-connector-execution': '1' } });
  const ws = location(one.credential);
  const first = JSON.parse((await once(ws, 'message'))[0].toString());
  const announce = (socket: WebSocket, generation: number, grant: WorkspaceRegistration) => {
    socket.send(JSON.stringify({ type: 'heartbeat', generation, engines: ['codex', 'claude-code'],
      workspace: { workspaceId: grant.workspaceId, projectId: grant.projectId, path: grant.path } }));
    return once(socket, 'message');
  };
  await announce(ws, first.generation, workspace);
  await assert.rejects(f.gateway.dispatch(workspace.projectId, { action: 'claude-background-tasks', agentKind: 'claude-code',
    sessionId: '77c913e5-df9d-4872-99e7-1d122e44e04b' }), { code: 'BACKGROUND_TASKS_UNSUPPORTED' });
  await assert.rejects(f.gateway.dispatch(other.projectId, { action: 'discover', agentKind: 'codex' }), { code: 'RUNTIME_OFFLINE' });

  const nextFrame = once(ws, 'message');
  const requested = f.gateway.dispatch(workspace.projectId, { action: 'discover', agentKind: 'codex' });
  const [raw] = await nextFrame;
  const frame = JSON.parse(raw.toString());
  assert.equal(frame.workspace.projectId, workspace.projectId);
  assert.equal(frame.workspace.path, '/repo/one');
  assert.equal(frame.generation, first.generation);
  ws.send(JSON.stringify({ type: 'executionResult', generation: first.generation, id: frame.id, ok: true, result: { conversations: [] } }));
  assert.deepEqual(await requested, { conversations: [] });

  const mutationFrame = once(ws, 'message');
  const mutation = f.gateway.dispatch(workspace.projectId, { action: 'submit', agentKind: 'codex',
    sessionId: '77c913e5-df9d-4872-99e7-1d122e44e04b', requestId: 'e1e0c25b-f391-4e2b-81fa-047540ac8a23', prompt: 'test' });
  const unknown = assert.rejects(mutation, { code: 'RESULT_UNKNOWN' });
  await mutationFrame;
  const replacement = location(one.credential);
  const second = JSON.parse((await once(replacement, 'message'))[0].toString());
  assert.ok(second.generation > first.generation);
  await announce(replacement, second.generation, workspace);
  await unknown;
  await f.gateway.revoke(one.runtimeId);
  await assert.rejects(f.gateway.dispatch(workspace.projectId, { action: 'discover', agentKind: 'codex' }), { code: 'UNAUTHORIZED' });
});

test('concurrent first-page reads share one Connector request with independent cancellation', { timeout: 5_000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { credential } = await (await f.pair(await f.code())).json();
  const { projectId, workspaceId, path } = await (await f.workspace(credential, '/repo/one')).json();
  const ws = new WebSocket(f.url.replace('http:', 'ws:') + v1.connect, v1.subprotocol,
    { headers: { authorization: 'Bearer ' + credential, [v1.executionHeader]: '1' } });
  const { generation } = JSON.parse((await once(ws, 'message'))[0].toString());
  ws.send(JSON.stringify({ type: 'heartbeat', generation, engines: ['claude-code'], workspace: { projectId, workspaceId, path } }));
  await once(ws, 'message');

  const operation = { action: 'history', agentKind: 'claude-code', sessionId: randomUUID(), limit: 1 } as const;
  const cancel = new AbortController();
  const frames: string[] = [];
  const completedAt = '2026-12-10T15:44:53.058Z';
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  ws.on('message', async raw => {
    const input = JSON.parse(raw.toString());
    assert.deepEqual(input.operation, operation);
    frames.push(input.id);
    await held;
    ws.send(JSON.stringify({ type: 'executionResult', generation, id: input.id, ok: true, result: { completedAt } }));
  });
  const cancelled = assert.rejects(f.gateway.dispatch(projectId, operation, cancel.signal));
  const results = Promise.allSettled(Array.from({ length: 10 }, () => f.gateway.dispatch(projectId, operation)));
  await once(ws, 'message');
  cancel.abort();
  await cancelled;
  release();
  assert.deepEqual(await results, Array.from({ length: 10 }, () => ({ status: 'fulfilled', value: { completedAt } })));
  assert.equal(frames.length, 1);
  assert.deepEqual(await f.gateway.dispatch(projectId, operation), { completedAt });
  assert.equal(frames.length, 2, 'a later read observes fresh history');
});

test('confirmed batch direct import binds both engines, reopens native bindings and preserves session titles', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { credential } = await (await f.pair(await f.code())).json();
  const workspace = await (await f.workspace(credential, '/repo/one')).json();
  const ws = new WebSocket(f.url.replace('http:', 'ws:') + v1.connect, v1.subprotocol,
    { headers: { authorization: 'Bearer ' + credential, [v1.executionHeader]: '1' } });
  const { generation } = JSON.parse((await once(ws, 'message'))[0].toString());
  ws.send(JSON.stringify({ type: 'heartbeat', generation, engines: ['codex', 'claude-code'],
    workspace: { workspaceId: workspace.workspaceId, projectId: workspace.projectId, path: workspace.path } }));
  await once(ws, 'message');
  const nativeId = '11c913e5-df9d-4872-99e7-1d122e44e04b';
  const other = '22c913e5-df9d-4872-99e7-1d122e44e04b';
  const active = '33c913e5-df9d-4872-99e7-1d122e44e04b';
  const turnId = '66c913e5-df9d-4872-99e7-1d122e44e04b';
  let terminalAt = '2025-03-01T00:00:00.000Z';
  const actions: string[] = [];
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    const operation = frame.operation;
    actions.push(operation.action);
    const envelope = { type: 'executionResult', generation, id: frame.id };
    const result = operation.action === 'discover' ? { conversations: [{ nativeId, title: '  ' + '标题'.repeat(65), updatedAt: '2026-12-09' }] }
      : operation.action === 'import' ? { nativeId: operation.sourceNativeId, title: 'Existing', updatedAt: operation.agentKind === 'codex' ? '2025-02-01T00:00:00.000Z' : '2025-01-01T00:00:00.000Z' }
      : operation.action === 'submit' ? { nativeId, turnId }
      : { nativeId: operation.agentKind === 'claude-code' ? other : nativeId, updatedAt: terminalAt, turns: [], nextCursor: null, status: 'notLoaded' };
    ws.send(JSON.stringify(operation.sourceNativeId === active
      ? { ...envelope, ok: false, status: 409, code: 'SESSION_ACTIVE', message: '原生会话运行中' }
      : { ...envelope, ok: true, result }));
  });
  const path = `/api/projects/${workspace.projectId}/native-conversations`;
  const page = await f.request(path + '?agentKind=codex', 'GET', operator);
  assert.equal(page.status, 200);
  const [candidate] = (await page.json()).conversations;
  assert.equal(candidate.nativeId, nativeId);
  assert.equal(candidate.title, '标题'.repeat(50));
  const body = { agentKind: 'codex', sourceNativeId: nativeId, title: candidate.title, requestId: '11c0c25b-f391-4e2b-81fa-047540ac8a23' };
  const claude = { agentKind: 'claude-code', sourceNativeId: other, requestId: '22c0c25b-f391-4e2b-81fa-047540ac8a23' };
  const submit = (conversations: object[], confirmed = true, token = operator) => f.request(path + '/batch', 'POST', token, { conversations, confirmed });
  assert.equal((await submit([body], false)).status, 400);
  assert.equal((await submit([body], true, credential)).status, 401);
  const first = await submit([body, claude]);
  assert.equal(first.status, 201);
  const { results } = await first.json();
  assert.deepEqual(results.map((item: { session: { threadId: string } }) => item.session.threadId), [nativeId, other]);
  assert.equal(results[0].session.title, candidate.title);
  assert.equal(results[1].session.title, 'Existing');
  const same = await submit([body, claude]);
  assert.equal(same.status, 201);
  assert.deepEqual((await same.json()).results.map((item: { session: { id: string } }) => item.session.id), results.map((item: { session: { id: string } }) => item.session.id));
  assert.deepEqual(actions, ['discover', 'import', 'import']);
  const conflicts = await submit([
    { ...body, sourceNativeId: other },
    { ...body, requestId: '44c0c25b-f391-4e2b-81fa-047540ac8a23' },
    { ...body, sourceNativeId: active, requestId: '33c0c25b-f391-4e2b-81fa-047540ac8a23' },
  ]);
  const [conflict, reopened, occupied] = (await conflicts.json()).results;
  assert.equal(conflict.code, 'REQUEST_CONFLICT');
  assert.equal(reopened.session.id, results[0].session.id);
  assert.equal(reopened.existing, true);
  assert.equal(occupied.code, 'SESSION_ACTIVE');
  assert.deepEqual(actions, ['discover', 'import', 'import', 'import']);
  assert.deepEqual(f.db.prepare('SELECT native_id,import_mode FROM host_conversation_bindings ORDER BY native_id').all().map(row => ({ ...row })),
    [nativeId, other].map(native_id => ({ native_id, import_mode: 'direct' })));

  const list = async () => (await (await f.request('/api/sessions', 'GET', operator)).json()) as Session[];
  const id = results[1].session.id;
  assert.deepEqual((await list()).map(item => item.threadId), [nativeId, other]);
  const activity = await f.request('/api/sessions/activity?id=' + id, 'GET', operator);
  assert.equal((await activity.json())[0].updatedAt, terminalAt);
  assert.deepEqual((await list()).map(item => [item.threadId, item.updatedAt]), [[other, terminalAt], [nativeId, '2025-02-01T00:00:00.000Z']]);
  terminalAt = '2025-01-01T00:00:00.000Z';
  const detail = await f.request('/api/sessions/' + id, 'GET', operator);
  assert.equal((await detail.json()).updatedAt, '2025-03-01T00:00:00.000Z');
  assert.equal((await f.request('/api/sessions/' + id + '/stop', 'POST', operator)).status, 200);
  assert.ok((await list())[0].updatedAt > '2025-03-01T00:00:00.000Z');

  const executed = await f.request(`/api/sessions/${results[0].session.id}/turns`, 'POST', operator, {
    prompt: 'text only', clientRequestId: '55c0c25b-f391-4e2b-81fa-047540ac8a23',
  });
  assert.equal(executed.status, 202);
  assert.equal((await executed.json()).turnId, turnId);
  assert.equal((await f.request(`/api/sessions/${results[0].session.id}/stop`, 'POST', operator)).status, 200);
  assert.deepEqual(actions.slice(-2), ['submit', 'stop']);

  const again = { ...body, requestId: randomUUID() };
  const second = await (await f.workspace(credential, '/repo/two')).json();
  const cross = await f.request(`/api/projects/${second.projectId}/native-conversations/batch`, 'POST', operator,
    { confirmed: true, conversations: [again] });
  assert.equal((await cross.json()).results[0].code, 'BINDING_CONFLICT');
  f.db.prepare('UPDATE sessions SET title=?, archived_at=? WHERE id=?').run('已改名', '2026-12-10', reopened.session.id);
  const refreshed = await f.request(path + '?agentKind=codex', 'GET', operator);
  assert.equal((await refreshed.json()).conversations[0].title, '已改名');
  const archived = (await (await submit([again])).json()).results[0].session;
  assert.equal(archived.title, '已改名');
  assert.ok(archived.archivedAt);
  f.db.prepare('DELETE FROM sessions WHERE id=?').run(reopened.session.id);
  assert.equal((await (await submit([again])).json()).results[0].code, 'BINDING_REMOVED');

  const newSession = { projectId: workspace.projectId, agentKind: 'codex', clientRequestId: '66c0c25b-f391-4e2b-81fa-047540ac8a23' };
  const created = await f.request('/api/sessions', 'POST', operator, newSession);
  assert.equal(created.status, 201);
  const stored = await created.json();
  assert.equal(stored.settings.workingDirectory, '/repo/one');
  assert.equal((await (await f.request('/api/sessions', 'POST', operator, newSession)).json()).id, stored.id);
});

test('the internal Gateway requires its scoped token before routing', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const app = gatewayApp(f.gateway, operator);
  assert.equal((await app.request('/internal/host-gateway/execute', { method: 'POST', headers: { authorization: 'Bearer ' + operator } })).status, 401);
  const server = createServer(getRequestListener(app.fetch));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const peer = createGatewayPeer('http://127.0.0.1:' + (server.address() as AddressInfo).port, operator);
  await assert.rejects(peer.dispatch('11c913e5-df9d-4872-99e7-1d122e44e04b', { action: 'discover', agentKind: 'codex' }), { code: 'WORKSPACE_DENIED' });
});

test('typed Connector registration exposes a read-only WSL project and keeps Cellbox under operator control', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const code = await f.code();
  assert.equal((await f.request(v1.register, 'POST', undefined, { code, name: 'host', runtimeType: 'cellbox' })).status, 400);
  const paired = await f.request(v1.register, 'POST', undefined, { code, name: 'host', runtimeType: 'wsl' });
  assert.equal(paired.status, 201);
  const { credential } = await paired.json();
  assert.equal((await f.request(v1.workspaces, 'POST', credential, { path: '/work', runtimeType: 'cellbox' })).status, 400);
  const registered = await f.request(v1.workspaces, 'POST', credential, { path: '/work', runtimeType: 'wsl' });
  assert.equal(registered.status, 200);
  const grant = await registered.json();
  assert.equal(grant.runtimeType, 'wsl');
  const legacyGrant = await (await f.workspace(credential, '/work')).json();
  assert.equal(legacyGrant.projectId, grant.projectId);
  assert.equal(Object.hasOwn(legacyGrant, 'runtimeType'), false);

  const projectPath = '/api/projects/' + grant.projectId;
  assert.equal((await f.request(projectPath, 'GET', credential)).status, 401);
  for (const [path, method] of [[projectPath, 'GET'], [projectPath + '/open', 'POST']]) {
    const res = await f.request(path, method, operator);
    assert.equal(res.status, 200);
    const project = await res.json();
    assert.equal(project.runtimeType, 'wsl');
    assert.equal(project.type, 1);
    assert.equal(project.hostExecution, 'unavailable');
    assert.equal(project.hostRuntime.status, 'offline');
  }
  for (const operation of ['sandbox/checkpoint', 'sandbox/release', 'sandbox/resume', 'sandbox/create', 'sandbox/restore', 'sandbox/rebuild', 'sandbox/refresh-runtime', 'backup']) {
    assert.equal((await f.request(`${projectPath}/${operation}`, 'POST', operator)).status, 400, operation);
  }
  assert.equal((await f.request(projectPath + '/sandbox/ensure-awake', 'POST', operator)).status, 409);
  const config = await (await f.request('/api/config?projectId=' + grant.projectId, 'GET', operator)).json();
  assert.deepEqual(config.capabilities, { codex: false, claudeCode: false, nativeWebSocket: false, sandboxPreviews: false });
  const updated = await (await f.request(projectPath, 'PATCH', operator, { name: 'WSL project' })).json();
  assert.equal(updated.runtimeType, 'wsl');
  assert.equal(updated.hostRuntime.status, 'offline');
  assert.equal((await f.request('/api/sessions', 'POST', operator, { projectId: grant.projectId })).status, 403);
  assert.equal((await f.request('/api/projects', 'POST', credential, { name: 'Box', runtimeType: 'cellbox' })).status, 401);
  assert.equal((await f.request(projectPath, 'PATCH', operator, { runtimeType: 'cellbox' })).status, 400);
});

test('one-use pairing, exact Runtime workspace grants, generation fencing and revocation', async t => {
  const f = await fixture();
  t.after(() => f.close());
  assert.equal((await f.request(v1.pairingCodes, 'POST')).status, 401);
  assert.equal((await f.pair('invalid')).status, 401);
  const expired = await f.code();
  f.advance(10 * 60_000);
  assert.equal((await f.pair(expired)).status, 401);
  const code = await f.code();
  assert.equal(f.db.prepare('SELECT code_hash FROM host_pairing_codes').all().some(row => row.code_hash === code), false);
  const attempts = await Promise.all([f.pair(code), f.pair(code)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 401]);
  const { credential, runtimeId } = await attempts.find(r => r.ok)!.json();
  assert.notEqual(f.db.prepare('SELECT credential_hash FROM host_runtimes').get()?.credential_hash, credential);
  assert.equal((await f.request(v1.workspaces, 'POST', credential, { path: '/work', projectId: runtimeId })).status, 400);
  assert.equal((await f.request(v1.register, 'POST', undefined, { code, name: 'host', kind: 'sandbox' })).status, 400);
  assert.equal((await f.request(v1.pairingCodes, 'POST', credential)).status, 401);
  assert.equal((await f.workspace(operator, '/work')).status, 401);
  assert.equal((await f.workspace(credential, '/work/../etc')).status, 400);
  const registrations = await Promise.all([f.workspace(credential, '/work'), f.workspace(credential, '/work')]);
  const [grant, same] = await Promise.all(registrations.map(r => r.json()));
  assert.equal(grant.runtimeId, runtimeId);
  assert.deepEqual(grant, same);
  const other = await (await f.pair(await f.code())).json();
  const otherGrant = await (await f.workspace(other.credential, '/work')).json();
  assert.notEqual(otherGrant.workspaceId, grant.workspaceId);
  const projects = await (await f.request('/api/projects', 'GET', operator)).json();
  assert.equal(projects.length, 2);
  assert.equal(projects.find((p: { id: string }) => p.id === grant.projectId).workspaceId, grant.workspaceId);
  assert.equal((await f.request('/api/sessions', 'POST', operator, { projectId: grant.projectId })).status, 403);
  assert.equal((await f.request('/api/projects/' + grant.projectId + '/files?path=/elsewhere', 'GET', operator)).status, 403);
  const incompatible = f.socket(credential, 'cocell.connector.v3');
  incompatible.on('error', () => {});
  const [, rejection] = await once(incompatible, 'unexpected-response');
  assert.equal(rejection.statusCode, 426);
  rejection.resume(); incompatible.terminate();

  const ws = f.socket(credential);
  const connected = JSON.parse(String((await once(ws, 'message'))[0]));
  assert.equal(connected.runtimeId, runtimeId);
  assert.equal(connected.generation, 1);
  const heartbeat = (ws: WebSocket, generation: number, workspace: unknown) => ws.send(JSON.stringify({ type: 'heartbeat', generation, workspace }));
  heartbeat(ws, 1, { workspaceId: grant.workspaceId, path: '/work' });
  assert.equal(JSON.parse(String((await once(ws, 'message'))[0])).type, 'heartbeatAck');
  assert.equal((await f.request('/api/projects/' + grant.projectId, 'DELETE', operator)).status, 200);
  const replacement = await (await f.workspace(credential, '/work')).json();
  assert.equal(replacement.workspaceId, grant.workspaceId);
  assert.notEqual(replacement.projectId, grant.projectId);
  heartbeat(ws, 1, { workspaceId: grant.workspaceId, projectId: grant.projectId, path: '/work' });
  assert.deepEqual(JSON.parse(String((await once(ws, 'message'))[0])), { type: 'heartbeatAck', generation: 1,
    rejectedWorkspace: { code: 'WORKSPACE_UNREGISTERED', workspaceId: grant.workspaceId, projectId: grant.projectId } });
  heartbeat(ws, 1, { workspaceId: replacement.workspaceId, projectId: replacement.projectId, path: '/work' });
  assert.deepEqual(JSON.parse(String((await once(ws, 'message'))[0])), { type: 'heartbeatAck', generation: 1 });
  const superseded = once(ws, 'close');
  const second = f.socket(credential);
  const next = JSON.parse(String((await once(second, 'message'))[0]));
  assert.equal(next.generation, 2);
  assert.equal((await superseded)[0], 4009);
  heartbeat(second, 1, { workspaceId: grant.workspaceId, path: '/work' });
  assert.equal((await once(second, 'close'))[0], 4009);
  for (const forbidden of [{ workspaceId: grant.workspaceId, path: '/elsewhere' }, { workspaceId: otherGrant.workspaceId, path: '/work' }]) {
    const probe = f.socket(credential);
    const hello = JSON.parse(String((await once(probe, 'message'))[0]));
    heartbeat(probe, hello.generation, forbidden);
    assert.equal((await once(probe, 'close'))[0], 4003);
  }
  const live = f.socket(credential);
  await once(live, 'message');
  const closed = once(live, 'close');
  assert.equal((await f.request('/api/runtimes/' + runtimeId + '/credential', 'DELETE', operator)).status, 204);
  assert.equal((await closed)[0], 4001);
  assert.equal((await f.workspace(credential, '/later')).status, 401);
  const denied = f.socket(credential);
  denied.on('error', () => {});
  const [, unauthorized] = await once(denied, 'unexpected-response');
  assert.equal(unauthorized.statusCode, 401);
  unauthorized.resume(); denied.terminate();
  const list = await (await f.request('/api/runtimes', 'GET', operator)).text();
  assert.equal(list.includes(credential), false);
  assert.equal(JSON.parse(list).find((r: HostRuntimeSummary) => r.id === runtimeId).status, 'revoked');
  assert.equal((await f.workspace(other.credential, '/still-active')).ok, true);
});

test('another gateway fences old heartbeats and disconnects; an expired heartbeat requires a fresh generation', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { runtimeId, credential } = await (await f.pair(await f.code())).json();
  const status = async () => (await (await f.request('/api/runtimes', 'GET', operator)).json())[0];
  const first = f.socket(credential);
  await once(first, 'message');
  await f.restartGateway(true);
  const next = f.socket(credential);
  const { generation } = JSON.parse(String((await once(next, 'message'))[0]));
  assert.equal(generation, 2);
  first.send(JSON.stringify({ type: 'heartbeat', generation: 1 }));
  assert.equal((await once(first, 'close'))[0], 4009);
  next.send(JSON.stringify({ type: 'heartbeat', generation }));
  await once(next, 'message');
  assert.equal((await status()).status, 'online');
  f.advance(v1.timeoutMs + 1);
  assert.equal((await status()).status, 'offline');
  next.send(JSON.stringify({ type: 'heartbeat', generation }));
  const expiry = await Promise.race([once(next, 'close').then(([code]) => code), once(next, 'message').then(() => 'accepted')]);
  assert.equal(expiry, 4008);
  const live = f.socket(credential);
  const afterTimeout = JSON.parse(String((await once(live, 'message'))[0]));
  assert.equal(afterTimeout.generation, 3);
  await f.restartGateway(true);
  assert.equal((await f.request('/api/runtimes/' + runtimeId + '/credential', 'DELETE', operator)).status, 204);
  live.send(JSON.stringify({ type: 'heartbeat', generation: 3 }));
  assert.equal((await once(live, 'close'))[0], 4001);
});

test('real CLI registers a symlink once, stays paired across gateway restart, and exits on revocation', { timeout: 25_000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cli = 'scripts/cocell.ts', home = join(f.directory, 'config'), path = join(f.directory, 'src');
  await mkdir(path);
  await symlink(path, join(f.directory, 'alias'));
  await writeFile(join(f.directory, 'file'), '');
  const env = { ...process.env, COCELL_CONNECTOR_HOME: home, COCELL_SERVER_URL: f.url, COCELL_PAIRING_CODE: await f.code() };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 6000 });
  await assert.rejects(run('register', join(f.directory, 'file')));
  const [alias, canonical] = await Promise.all([join(f.directory, 'alias'), path].map(dir => run('register', dir, '--name', 'Example')));
  const first = JSON.parse(alias.stdout);
  assert.deepEqual(JSON.parse(canonical.stdout), first);
  assert.equal(first.path, path);
  env.COCELL_PAIRING_CODE = '';
  assert.deepEqual(JSON.parse((await run('register', path)).stdout), first);
  assert.equal((await stat(join(home, 'identity.json'))).mode & 0o777, 0o600);
  const credential = JSON.parse(await readFile(join(home, 'identity.json'), 'utf8')).credential;
  await assert.rejects(run('register', path, '--server', 'http://127.0.0.1:1'), /另一个 CoCell 服务/);
  assert.equal((await run('register', f.directory)).stdout.includes(credential), false);
  const child = spawn(process.execPath, [cli, 'up'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  t.after(() => { child.kill(); });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  for (const generation of [1, 2]) {
    await t.waitFor(() => assert.ok(output.includes('generation=' + generation), 'CLI announced the expected generation'), { timeout: 8000 });
    const runtimes = await (await f.request('/api/runtimes', 'GET', operator)).json() as HostRuntimeSummary[];
    assert.equal(runtimes.length, 1);
    assert.equal(runtimes[0].id, first.runtimeId);
    assert.equal(runtimes[0].generation, generation);
    assert.equal(runtimes[0].status, 'online');
    if (generation === 1) {
      const seen = runtimes[0].lastSeenAt;
      f.advance(1000);
      await t.waitFor(async () => {
        const [runtime] = await (await f.request('/api/runtimes', 'GET', operator)).json();
        assert.equal(runtime.generation, 1);
        assert.notEqual(runtime.lastSeenAt, seen);
      }, { timeout: v1.heartbeatMs + 3000, interval: 150 });
      await f.restartGateway();
    }
  }
  const list = await (await f.request('/api/projects', 'GET', operator)).json();
  assert.equal(list.length, 2);
  assert.equal(list.find((p: { id: string }) => p.id === first.projectId).hostRuntime.status, 'online');
  await f.request('/api/runtimes/' + first.runtimeId + '/credential', 'DELETE', operator);
  assert.equal((await exit)[0], 1);
  assert.equal(output.includes(credential), false);
  assert.equal((await stat(path)).isDirectory(), true);
});

async function hostCli(f: Awaited<ReturnType<typeof fixture>>) {
  const home = join(f.directory, 'config'), receipts = join(home, 'workspaces');
  const env = { ...process.env, COCELL_CONNECTOR_HOME: home, COCELL_SERVER_URL: f.url, COCELL_PAIRING_CODE: await f.code() };
  const register = async (path: string): Promise<WorkspaceRegistration> =>
    JSON.parse((await promisify(execFile)(process.execPath, ['scripts/cocell.ts', 'register', path], { env, timeout: 6000 })).stdout);
  const up = () => spawn(process.execPath, ['scripts/cocell.ts', 'up'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { receipts, register, up };
}

test('WSL completion and archival preserve the binding while writes stay disabled', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { runtimeId, credential } = await (await f.pair(await f.code())).json();
  const [first, second] = await Promise.all(['/first', '/second'].map(async path =>
    await (await f.workspace(credential, path)).json() as WorkspaceRegistration));
  const projectPath = `/api/projects/${first.projectId}`;
  const ws = f.socket(credential);
  const connected = JSON.parse(String((await once(ws, 'message'))[0]));
  const claims = async ({ workspaceId, projectId, path }: WorkspaceRegistration) => {
    const reply = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'heartbeat', generation: connected.generation, workspace: { workspaceId, projectId, path } }));
    return JSON.parse(String((await reply)[0]));
  };

  const completed = await f.request(projectPath, 'PATCH', operator, { status: 'completed' });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).workspaceBindingStatus, 'bound');
  assert.equal((await claims(first)).rejectedWorkspace, undefined);
  assert.equal((await f.workspace(credential, '/first')).status, 200);
  assert.equal((await f.request(`${projectPath}/archive`, 'POST', credential)).status, 401);
  assert.equal((await f.request(`${projectPath}/archive`, 'POST', operator, { useExistingBackup: true })).status, 400);

  const response = await f.request(`${projectPath}/archive`, 'POST', operator);
  assert.equal(response.status, 200);
  const archived = await response.json();
  assert.equal(archived.status, 'archived');
  assert.equal(archived.workspaceBindingStatus, 'bound');
  assert.equal(archived.hostRuntime.status, 'online');
  assert.equal(archived.sandboxOperation, undefined);
  assert.equal((await claims(first)).rejectedWorkspace, undefined);
  assert.equal((await claims(second)).rejectedWorkspace, undefined);
  assert.equal((await f.workspace(credential, '/first')).status, 200);
  await f.store.executionScope(first.projectId, false);
  await assert.rejects(f.store.executionScope(first.projectId, true), /项目工作区当前未授权/);
  assert.equal((await f.request(projectPath, 'PATCH', operator, { status: 'active' })).status, 409);
  const again = await (await f.request(`${projectPath}/archive`, 'POST', operator)).json();
  assert.deepEqual(again.lifecycleHistory, archived.lifecycleHistory);
  const sibling = await (await f.request(`/api/projects/${second.projectId}`, 'GET', operator)).json();
  assert.equal(sibling.workspaceBindingStatus, 'bound');
  assert.equal(sibling.hostRuntime.status, 'online');
  assert.equal(sibling.hostRuntime.id, runtimeId);
  assert.equal(sibling.hostRuntime.generation, connected.generation);
});

test('real CLI keeps its Runtime online after Host Project deletion', { concurrency: true }, async t => {
  await Promise.all([2, 1].map(count => t.test(count === 2 ? 'another Workspace stays online' : 'empty inventory keeps heartbeating and discovers a new registration',
    { timeout: 75_000 }, async t => {
      const f = await fixture();
      const { receipts, register, up } = await hostCli(f);
      const grants: WorkspaceRegistration[] = [];
      t.after(() => f.close());
      for (let i = 0; i < count; i++) {
        const path = join(f.directory, 'workspace-' + i);
        await mkdir(path);
        await writeFile(join(path, 'marker'), 'Host file');
        grants.push(await register(path));
      }
      if (count === 1) {
        // Load a receipt left on disk by the original v1 CLI.
        const [file] = await readdir(receipts);
        const { workspaceId, path } = grants[0];
        await writeFile(join(receipts, workspaceId), JSON.stringify({ workspaceId, path }), { mode: 0o600 });
        if (file !== workspaceId) await rm(join(receipts, file));
      }
      const heartbeats = t.mock.method(f.store, 'heartbeat');
      const claims = () => heartbeats.mock.calls.map(call => call.arguments[2]?.workspaceId ?? null);
      const child = up();
      const exited = once(child, 'exit');
      t.after(async () => { child.kill(); await exited; });
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      const whileOnline = async (check: () => void | Promise<void>, timeout: number) => {
        await t.waitFor(async () => { if (child.exitCode === null && !child.signalCode) await check(); }, { timeout, interval: 75 });
        assert.equal(child.exitCode, null, 'up exited: ' + output);
        assert.equal(child.signalCode, null);
      };
      await whileOnline(() => assert.match(output, /generation=1\b/), 5000);
      const kept = count === 2 ? grants.find(g => g.workspaceId === claims()[0]) : undefined;
      if (count === 2) assert.ok(kept, 'the second registered Workspace exists');
      const dropped = grants.find(g => g !== kept)!;
      const runtimeStatus = async () => (await (await f.request('/api/runtimes', 'GET', operator)).json() as HostRuntimeSummary[])[0];
      const lastSeen = (await runtimeStatus()).lastSeenAt!;
      const deleted = await f.request('/api/projects/' + dropped.projectId, 'DELETE', operator);
      assert.equal(deleted.status, 200, await deleted.text());
      f.advance(1000);
      const afterDelete = claims().length;
      await whileOnline(async () => {
        const files = await readdir(receipts);
        const ids = await Promise.all(files.map(async file => JSON.parse(await readFile(join(receipts, file), 'utf8')).workspaceId));
        assert.deepEqual(ids, kept ? [kept.workspaceId] : []);
      }, 3 * v1.heartbeatMs + 2000);
      const rejected = claims().indexOf(dropped.workspaceId, afterDelete);
      assert.ok(rejected >= afterDelete, 'up advertised the deleted workspace and received its rejection');
      const afterNack = (await runtimeStatus()).lastSeenAt!;
      assert.ok(afterNack > lastSeen, 'rejecting the deleted binding renewed the Runtime heartbeat');
      f.advance(1000);
      if (kept) {
        await whileOnline(() => assert.ok(claims().slice(rejected + 1).includes(kept.workspaceId), 'the other Workspace kept heartbeating'), 3 * v1.heartbeatMs);
      } else {
        await whileOnline(() => assert.ok(claims().length >= rejected + 3, 'the empty Runtime sent two subsequent heartbeats'), 3 * v1.heartbeatMs);
        assert.ok(claims().slice(rejected + 1).every(scope => scope === null), 'an empty inventory sent only unscoped heartbeats');
      }
      assert.equal(claims().slice(rejected + 1).includes(dropped.workspaceId), false);
      assert.equal(await readFile(join(dropped.path, 'marker'), 'utf8'), 'Host file');
      const projects = await (await f.request('/api/projects', 'GET', operator)).json();
      assert.deepEqual(projects.map((p: { id: string }) => p.id), kept ? [kept.projectId] : []);
      if (kept) assert.equal(projects[0].hostRuntime.status, 'online');
      else {
        const beforeRegister = claims().length;
        const replacement = await register(dropped.path);
        assert.notEqual(replacement.projectId, dropped.projectId);
        await whileOnline(() => assert.ok(claims().slice(beforeRegister).includes(replacement.workspaceId), 'up discovered the new registration'), 2 * v1.heartbeatMs);
      }
      const runtime = await runtimeStatus();
      assert.ok(runtime.lastSeenAt! > afterNack, 'later heartbeats renewed the same connection');
      assert.deepEqual([runtime.id, runtime.status, runtime.generation], [dropped.runtimeId, 'online', 1]);
    })));
});

test('a delayed workspace rejection preserves a concurrent registration of the same path', { timeout: 12_000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { receipts, register, up } = await hostCli(f);
  const path = join(f.directory, 'src');
  await mkdir(path);
  const old = await register(path);
  assert.equal((await f.request('/api/projects/' + old.projectId, 'DELETE', operator)).status, 200);
  let nackReady = false, sendNack!: () => void;
  const holdNack = new Promise<void>(resolve => { sendNack = resolve; });
  const heartbeat = f.store.heartbeat.bind(f.store);
  t.mock.method(f.store, 'heartbeat', async (...args: Parameters<typeof heartbeat>) => {
    const rejected = await heartbeat(...args);
    if (rejected) {
      assert.equal(args[2]?.projectId, old.projectId, 'the CLI included the Project ID negotiated during upgrade');
      nackReady = true;
      await holdNack;
    }
    return rejected;
  });
  const child = up();
  const exited = once(child, 'exit');
  t.after(async () => { sendNack(); child.kill(); await exited; });
  try {
    await t.waitFor(() => assert.ok(nackReady, 'the Gateway produced a rejection for the old binding'), { timeout: 5000 });
    const fresh = await register(path);
    assert.equal(fresh.workspaceId, old.workspaceId);
    assert.notEqual(fresh.projectId, old.projectId);
    sendNack();
    await t.waitFor(async () => {
      const files = await readdir(receipts);
      const contents = await Promise.all(files.map(async file => JSON.parse(await readFile(join(receipts, file), 'utf8'))));
      assert.deepEqual(contents, [{ workspaceId: fresh.workspaceId, projectId: fresh.projectId, path }]);
    }, { timeout: 5000 });
    assert.equal(child.exitCode, null);
    const [runtime] = await (await f.request('/api/runtimes', 'GET', operator)).json();
    assert.deepEqual([runtime.status, runtime.generation], ['online', 1]);
  } finally { sendNack(); }
});

test('Box credentials are generation-fenced and are rejected by the WSL v1 protocol', async () => {
  const { db, pool } = database();
  try {
    const store = new HostRuntimeStore(pool);
    await store.init();
    const projectId = 'b0a55d07-7b64-4279-b22d-0d0e331e068d';
    db.prepare('INSERT INTO projects (id,current_box_id,status,execution_mode) VALUES (?,?,?,?)').run(projectId, 'box-test', 'active', 'sandbox');
    const first = await store.bindBox({ projectId, boxId: 'box-test', boxGeneration: 1 }, operator);
    const same = await store.bindBox({ projectId, boxId: 'box-test', boxGeneration: 1 }, operator);
    assert.equal(first.credential, same.credential);
    await assert.rejects(store.authenticate(first.credential), { code: 'UNAUTHORIZED' });
    const live = await store.connect(first.credential, true);
    assert.equal((await store.boxScope(first.binding)).generation, live.generation);
    const second = await store.bindBox({ ...first.binding, boxGeneration: 2 }, operator);
    await assert.rejects(store.connect(first.credential, true), { code: 'UNAUTHORIZED' });
    await assert.rejects(store.boxScope(first.binding), { code: 'STALE_GENERATION' });
    await assert.rejects(store.bindBox(first.binding, operator), { code: 'STALE_GENERATION' });
    assert.equal(second.binding.runtimeId, first.binding.runtimeId);
    assert.deepEqual(await store.list(), []);
    await store.revoke(second.binding.runtimeId);
    await assert.rejects(store.connect(second.credential, true), { code: 'UNAUTHORIZED' });
  } finally { db.close(); }
});

test('one Box Connector carries concurrent Codex and Claude sessions through the Gateway peer', { timeout: 15_000 }, async t => {
  const { db, pool } = database();
  const store = new HostRuntimeStore(pool);
  await store.init();
  const projectId = randomUUID(), boxId = 'box-connector-test', first = randomUUID(), second = randomUUID();
  db.prepare('INSERT INTO projects (id,current_box_id,status,execution_mode) VALUES (?,?,?,?)').run(projectId, boxId, 'active', 'sandbox');

  const servers: ReturnType<typeof createServer>[] = [];
  async function listen(server: ReturnType<typeof createServer>) {
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  const codex = new WebSocketServer({ noServer: true });
  const codexServer = createServer();
  codexServer.on('upgrade', (request, socket, head) => codex.handleUpgrade(request, socket, head, ws => codex.emit('connection', ws)));
  const codexUrl = (await listen(codexServer)).replace('http:', 'ws:');
  let answerCodex!: (value: unknown) => void;
  const codexAnswer = new Promise(resolve => { answerCodex = resolve; });
  codex.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.id === 900) { answerCodex(message.result); return; }
    if (message.id === undefined) return;
    const result = ['thread/read', 'thread/resume'].includes(message.method)
      ? { thread: { id: message.params.threadId, status: { type: 'idle' },
        turns: [{ id: 'existing', status: 'completed', items: [{ type: 'agentMessage', text: 'history' }] }] } }
      : message.method === 'model/list' ? { data: [{ id: 'fake-model' }] } : { data: [] };
    ws.send(JSON.stringify({ id: message.id, result }));
    if (message.method === 'thread/resume' && message.params.threadId === first) {
      ws.send(JSON.stringify({ method: 'turn/started', params: { threadId: message.params.threadId } }));
      ws.send(JSON.stringify({ id: 900, method: 'item/tool/requestUserInput', params: { threadId: message.params.threadId } }));
    }
  }));

  let cancellationArrived!: () => void, cancellationClosed!: () => void, writeArrived!: () => void;
  const cancelRead = new Promise<void>(resolve => { cancellationArrived = resolve; });
  const cancelled = new Promise<void>(resolve => { cancellationClosed = resolve; });
  const writeSent = new Promise<void>(resolve => { writeArrived = resolve; });
  const answers: unknown[] = [];
  let writes = 0;
  const takeoverToken = randomUUID();
  const claudeUrl = await listen(createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const session = request.url?.split('/')[2];
    const json = (value: unknown) => response.end(JSON.stringify(value));
    response.setHeader('content-type', 'application/json');
    if (request.url === '/sessions/' + second + '/writer') {
      assert.equal(request.headers['x-cocell-takeover'], takeoverToken);
      return json({ threadId: second, lastTurn: null, occupancy: 'idle', killable: false });
    }
    assert.equal(request.headers['x-cocell-takeover'], undefined);
    if (request.url === '/health') return json({ protocol: 'cocell-claude-acp-v1', active: false });
    if (request.url === '/model-defaults') return json({ model: 'fake-claude' });
    if (request.url?.endsWith('/answers')) { answers.push(JSON.parse(Buffer.concat(body).toString())); return json({}); }
    if (request.url?.endsWith('/stop')) { writes++; writeArrived(); return; }
    if (session === 'cancel-read') {
      response.once('close', cancellationClosed);
      cancellationArrived();
      return;
    }
    if (request.headers['if-none-match'] === '"snapshot-1"') { response.writeHead(304).end(); return; }
    response.setHeader('etag', '"snapshot-1"');
    return json({ threadId: session, turns: [] });
  }));

  const ownerServer = createServer();
  const url = await listen(ownerServer);
  const owner = new HostGateway(store, url);
  ownerServer.on('request', getRequestListener(gatewayApp(owner, operator).fetch));
  const ownerUpgrade = gatewayUpgrades(owner, operator);
  ownerServer.on('upgrade', (req, socket, head) => { void ownerUpgrade(req, socket, head).catch(() => socket.destroy()); });
  const api = new HostGateway(store, url, undefined, createGatewayPeer(url, operator));
  const product = new BoxConnectorRuntime(api, url, operator, true, [projectId]);
  assert.equal(product.enablesNewBox(projectId), true);
  assert.equal(product.enablesNewBox(randomUUID()), false);
  assert.equal(product.enablesNewBox(undefined), false);
  let credential = await product.provision({ projectId, boxId, boxGeneration: 1 });
  const daemonAbort = new AbortController();
  const started = runBoxConnector({ boxId, signal: daemonAbort.signal, credential: async () => credential, codexUrl, claudeUrl, takeoverToken });
  const appServer = async (id: string) => {
    const endpoint = await product.appServer(id);
    assert.ok(endpoint);
    return endpoint;
  };
  const reader = new AppServerReader(appServer, () => {});
  let legacyCalls = 0;
  const claude = new ClaudeBoxClient(async () => { legacyCalls++; throw new Error('Unexpected legacy call'); },
    undefined, undefined, (id, path, options) => product.claude(id, path, options));
  const browserServer = createServer();
  const browserUrl = await listen(browserServer);
  const relay = createNativeRelay({ publicUrl: browserUrl, token: operator, canRenew: async () => true,
    open: async () => ({ ...await appServer(boxId), sandboxId: boxId, release: async () => {} }), onError: () => {} });
  browserServer.on('upgrade', (req, socket, head) => { void relay.upgrade(req, socket as import('node:net').Socket, head); });
  t.after(async () => {
    daemonAbort.abort();
    await started;
    await Promise.all([relay.close(), reader.close(), owner.close(), api.close()]);
    for (const ws of codex.clients) ws.terminate();
    codex.close();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    db.close();
  });

  await runBoxConnector({ signal: daemonAbort.signal, credential: async () => assert.fail('Unassigned Warm Box read a credential') });
  await Promise.all([reader.waitUntilReady(boxId), product.waitClaude(boxId, AbortSignal.timeout(4_000))]);
  const browser = new WebSocket(browserUrl.replace('http:', 'ws:') + '/api/sessions/' + first + '/app-server',
    { headers: { authorization: 'Bearer ' + operator } });
  await once(browser, 'open');
  browser.send(JSON.stringify({ method: 'thread/resume', id: 42, params: { threadId: first } }));
  const notifications: string[] = [];
  browser.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.method) notifications.push(message.method);
    if (message.id === 900) browser.send(JSON.stringify({ id: 900, result: 'browser-answer' }));
  });
  const [history, model, snapshot, claudeModel] = await Promise.all([
    reader.read(boxId, c => c.request('thread/read', { threadId: second })),
    reader.read(boxId, c => c.request('model/list')),
    claude.snapshot(boxId, second),
    claude.defaultModel(boxId, AbortSignal.timeout(3000)),
  ]);
  assert.equal(await codexAnswer, 'browser-answer');
  assert.deepEqual(notifications, ['turn/started', 'item/tool/requestUserInput']);
  assert.equal(history.thread.id, second);
  assert.deepEqual(model.data, [{ id: 'fake-model' }]);
  assert.equal(snapshot?.snapshot.threadId, second);
  assert.equal(snapshot?.etag, '"snapshot-1"');
  assert.equal(claudeModel, 'fake-claude');
  assert.equal((await claude.writerState(boxId, second, AbortSignal.timeout(3000))).threadId, second);
  assert.equal(await claude.snapshot(boxId, second, snapshot.etag), undefined);
  await claude.answer(boxId, { id: second, settings: { workingDirectory: '/work' } } as Session, undefined, 'turn', 'request', ['answer']);
  assert.deepEqual(answers, [{ ownerTurnId: 'turn', requestId: 'request', answers: ['answer'], cwd: '/work' }]);
  assert.equal((await store.boxScope({ projectId, boxId, boxGeneration: 1 })).generation, 1);

  // The Box shares a Gateway with registered Hosts, but has its own writer protocol.
  const sandbox = { id: boxId, generation: 1, status: 'ready' } as const;
  const session = { id: randomUUID(), projectId, threadId: second, settings: { executionMode: 'sandbox' } } as Session;
  const bind = t.mock.method(store, 'bindConversation');
  const resumed = await runTakeover(projectId, session.id, { action: 'takeover', to: 'local' }, AbortSignal.timeout(3000), {
    lookup: async () => ({ session, project: { id: projectId, sandbox } as Project }),
    observe: async box => box, reader,
  });
  assert.equal(resumed.threadId, second);
  assert.equal(resumed.occupancy, 'idle');
  assert.equal(bind.mock.callCount(), 0);
  assert.deepEqual(db.prepare('SELECT session_id FROM host_conversation_bindings').all(), []);

  const route = { projectId, boxId, boxGeneration: 1 };
  await assert.rejects(owner.requestBoxClaude({ ...route, projectId: randomUUID() },
    { method: 'GET', path: '/health', headers: {} }), { code: 'UNAUTHORIZED' });
  await assert.rejects(owner.requestBoxClaude(route, { method: 'GET', path: '//other/health', headers: {} }),
    { code: 'INVALID_REQUEST' });
  const overflow = [];
  try {
    for (let index = 0; index < boxConnector.maxChannels - 2; index++) overflow.push(await owner.openBoxCodex(route, []));
    await assert.rejects(owner.openBoxCodex(route, []), { code: 'RUNTIME_BUSY' });
  } finally { for (const channel of overflow) channel.terminate(); }

  const cancel = new AbortController();
  const read = assert.rejects(claude.snapshot(boxId, 'cancel-read', undefined, cancel.signal));
  await cancelRead;
  cancel.abort();
  await read;
  await cancelled;

  const unknown = assert.rejects(claude.stop(boxId, second), { code: 'RESULT_UNKNOWN' });
  await writeSent;
  const browserClosed = once(browser, 'close');
  const staleCredential = credential.credential;
  credential = await product.provision({ projectId, boxId, boxGeneration: 2 });
  await unknown;
  await browserClosed;
  await assert.rejects(store.authenticate(staleCredential, true), { code: 'UNAUTHORIZED' });
  await Promise.all([reader.waitUntilReady(boxId), product.waitClaude(boxId, AbortSignal.timeout(4000))]);
  await delay(100);
  assert.equal(writes, 1);
  assert.equal(legacyCalls, 0);
  assert.equal((await store.boxScope({ projectId, boxId, boxGeneration: 2 })).generation, 2);
  await product.revoke(boxId);
  await assert.rejects(claude.health(boxId), { code: 'UNAUTHORIZED' });

  const pairing = await store.issueCode();
  const wsl = await store.register(pairing.code, 'existing WSL');
  const denied = new WebSocket(url.replace('http:', 'ws:') + v1.connect, boxConnector.subprotocol,
    { headers: { authorization: 'Bearer ' + wsl.credential } });
  await assert.rejects(once(denied, 'open'), /401/);
});

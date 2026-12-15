import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { ConnectorCodex } from './connector-codex.ts';
import { ConnectorExecution } from './connector-execution.ts';
import { CentralRuntime } from '../backend/execution/central.ts';
import { RegisteredHostExecution } from '../backend/host-runtimes/execution.ts';
import type { HostGateway } from '../backend/host-runtimes/gateway.ts';
import type { Session } from '../protocol/types.ts';
import { AppServerRpcError } from '../packages/agentcore/src/index.mjs';

const nativeId = '01a2591f-8ba4-7000-a296-b0e88851ef4b';
const otherId = '01a258a7-6769-7683-8dc1-2a7531273cd1';
const cwd = '/work';

class AppServer extends EventEmitter {
  requests: Array<{ method: string; params: any }> = [];
  responses: unknown[] = [];
  status = 'notLoaded';
  updatedAt?: number;
  resumeError?: Error;
  historyError?: Error;
  turnError?: Error;
  async request(method: string, params: any) {
    this.requests.push({ method, params });
    if (method === 'environment/status') return { status: 'ready' };
    if (method === 'model/list') return params.cursor ? { data: [{ model: 'alternate-model', isDefault: false }] }
      : { data: [{ model: 'local-model', isDefault: true }, { model: 'hidden-model', hidden: true }], nextCursor: 'second' };
    if (method === 'thread/list') return { data: [
      { id: nativeId, cwd, preview: 'history', updatedAt: 1 },
      { id: otherId, cwd: '/elsewhere', updatedAt: 1 },
    ], nextCursor: null };
    if (method === 'thread/read') return { thread: { id: params.threadId, cwd: params.threadId === nativeId ? cwd : '/elsewhere',
      updatedAt: this.updatedAt, status: { type: this.status }, modelProvider: 'native', model: 'local-model' } };
    if (method === 'thread/turns/list') {
      if (this.historyError) throw this.historyError;
      return { data: [{ id: 'turn', status: 'inProgress', items: [] }], nextCursor: null };
    }
    if (method === 'thread/resume') {
      if (this.resumeError) throw this.resumeError;
      return { thread: { id: params.threadId, cwd, modelProvider: 'native' } };
    }
    if (method === 'turn/start') {
      if (this.turnError) throw this.turnError;
      return { turn: { id: 'next-turn' } };
    }
    return {};
  }
  respond(id: string | number, result: unknown) { this.responses.push({ id, result }); }
  respondError() { throw new Error('unexpected server request'); }
  async turnInterrupt(params: unknown) { this.responses.push(params); }
  async close() {}
}

test('Codex import and reads preserve native transcript and enforce cwd while a writer is active', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-codex-test-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, { exitCode: 0, signalCode: null }]) as ConnectorCodex;
  try {
    assert.deepEqual((await codex.discover(cwd)).conversations.map(item => item.nativeId), [nativeId]);
    client.updatedAt = 1_700_000_000;
    const imported = await codex.validateImport(cwd, nativeId);
    assert.equal(imported.nativeId, nativeId);
    assert.equal(imported.updatedAt, '2023-11-14T22:13:20.000Z');
    assert.equal((await codex.history(cwd, nativeId)).updatedAt, imported.updatedAt);
    assert.ok(client.requests.every(item => ['thread/read', 'thread/list', 'thread/turns/list'].includes(item.method)));
    await assert.rejects(codex.validateImport(cwd, otherId), { code: 'WORKSPACE_DENIED' });
    client.status = 'active';
    assert.equal((await codex.validateImport(cwd, nativeId)).nativeId, nativeId);
    client.status = 'notLoaded';
    const locks = join(directory, 'thread-writer-locks');
    await mkdir(locks);
    const lock = await open(join(locks, nativeId + '.lock'), 'w');
    await lock.close();
    const held = spawn('flock', ['-x', join(locks, nativeId + '.lock'), 'sh', '-c', 'printf ready; cat'], { stdio: ['pipe', 'pipe', 'pipe'] });
    await once(held.stdout, 'data');
    try { assert.equal((await codex.validateImport(cwd, nativeId)).nativeId, nativeId); }
    finally { held.stdin.end(); await once(held, 'exit'); }
    await codex.validateImport(cwd, nativeId);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('Codex steers the active turn and answers only its associated native question', async () => {
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, { exitCode: 0, signalCode: null }]) as ConnectorCodex;
  client.status = 'active';
  assert.equal(await codex.submit(cwd, nativeId, 'follow up'), 'turn');
  assert.equal(client.requests.at(-1)?.method, 'turn/steer');
  client.emit('request', { id: 7, method: 'item/tool/requestUserInput', params: { threadId: nativeId, turnId: 'turn',
    questions: [{ id: 'q', question: 'Choose', options: [{ label: 'A' }] }] } });
  const page = await codex.history(cwd, nativeId);
  assert.equal(page.questions[0].request.questions[0].title, 'Choose');
  await assert.rejects(codex.answer(cwd, nativeId, 'other-turn', 'request_user_input:7', ['A']), { code: 'QUESTION_EXPIRED' });
  await codex.answer(cwd, nativeId, 'turn', 'request_user_input:7', ['A']);
  assert.deepEqual(client.responses[0], { id: 7, result: { answers: { q: { answers: ['A'] } } } });
  await assert.rejects(codex.answer(cwd, nativeId, 'turn', 'request_user_input:7', ['A']), { code: 'QUESTION_EXPIRED' });
});

test('Codex reads all native model pages and applies only the selected session turn model', async () => {
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, { exitCode: 0, signalCode: null }]) as ConnectorCodex;
  assert.deepEqual(await codex.models(), [{ model: 'local-model', isDefault: true }, { model: 'alternate-model', isDefault: false }]);
  await assert.rejects(codex.submit(cwd, nativeId, 'fixture', 'hidden-model'), { code: 'MODEL_UNAVAILABLE' });
  assert.ok(!client.requests.some(request => request.method === 'turn/start'));
  assert.equal(await codex.submit(cwd, nativeId, 'fixture', 'alternate-model'), 'next-turn');
  assert.equal(client.requests.find(request => request.method === 'thread/resume')?.params.modelProvider, 'native');
  assert.equal(client.requests.at(-1)?.params.model, 'alternate-model');
  await codex.submit(cwd, nativeId, 'fixture');
  assert.equal(client.requests.at(-1)?.params.model, undefined);
});

test('a newly created Codex thread stays idle and accepts its first turn before materializing history', async () => {
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, { exitCode: 0, signalCode: null }]) as ConnectorCodex;
  client.status = 'idle';
  client.historyError = new AppServerRpcError({ code: -32600,
    message: `thread ${nativeId} is not materialized yet; thread/turns/list is unavailable before first user message` }, 'thread/turns/list');
  client.resumeError = new AppServerRpcError({ code: -32600,
    message: `no rollout found for thread id ${nativeId}` }, 'thread/resume');
  assert.deepEqual(await codex.history(cwd, nativeId), { turns: [], nextCursor: null, status: 'idle', questions: [] });
  await assert.rejects(codex.submit(cwd, nativeId, 'imported thread'), client.resumeError);
  assert.equal(await codex.submit(cwd, nativeId, 'first message', 'local-model', undefined, true), 'next-turn');
  assert.equal(client.requests.filter(request => request.method === 'turn/start').length, 1);
});

test('Codex writer conflict lets the same request retry, but a lost turn response survives Connector restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-codex-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'bindings'));
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, { exitCode: 0, signalCode: null }]) as ConnectorCodex;
  Reflect.set(codex, 'lockDirectory', join(directory, 'thread-writer-locks'));
  const connector = () => {
    const value = Reflect.construct(ConnectorExecution, [directory, 'codex']) as ConnectorExecution;
    Reflect.set(value, 'codex', Promise.resolve(codex));
    return value;
  };
  const execution = connector();
  const workspace = { path: cwd, projectId: randomUUID(), workspaceId: 'a'.repeat(64) };
  const sessionId = randomUUID();
  const signal = new AbortController().signal;
  await execution.execute(workspace, { action: 'import', agentKind: 'codex', sessionId, requestId: randomUUID(), sourceNativeId: nativeId }, signal);
  const request = { action: 'submit', agentKind: 'codex', sessionId, requestId: randomUUID(), prompt: 'fixture' } as const;
  const starts = () => client.requests.filter(item => item.method === 'turn/start').length;

  client.resumeError = new AppServerRpcError({ code: -32600, message: `thread ${nativeId} already has an active writer` }, 'thread/resume');
  await assert.rejects(execution.execute(workspace, request, signal), { status: 409, code: 'SESSION_ACTIVE' });
  assert.equal(starts(), 0);
  client.resumeError = undefined;
  assert.deepEqual(await execution.execute(workspace, request, signal), { nativeId, turnId: 'next-turn' });
  assert.equal(starts(), 1);

  const preflight = { ...request, requestId: randomUUID() };
  client.resumeError = new Error('thread/resume response lost');
  await assert.rejects(execution.execute(workspace, preflight, signal), { status: 503, code: 'NATIVE_UNAVAILABLE' });
  assert.equal(starts(), 1);
  client.resumeError = undefined;
  await execution.execute(workspace, preflight, signal);
  assert.equal(starts(), 2);

  const uncertain = { ...request, requestId: randomUUID() };
  client.turnError = new Error('turn/start response lost');
  await assert.rejects(execution.execute(workspace, uncertain, signal), { status: 502, code: 'RESULT_UNKNOWN' });
  assert.equal(starts(), 3);
  client.turnError = undefined;
  await assert.rejects(connector().execute(workspace, uncertain, signal), { status: 502, code: 'RESULT_UNKNOWN' });
  assert.equal(starts(), 3);
});


test('Claude history crosses the connector limit in bounded fragments without losing a large reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-connector-'));
  const workspacePath = join(root, 'workspace'), config = join(root, 'config'), directory = join(root, 'connector');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const sessionId = randomUUID(), threadId = randomUUID(), projectId = randomUUID();
  const workspace = { workspaceId: 'a'.repeat(64), projectId, path: workspacePath };
  const project = join(config, 'projects', workspacePath.replace(/[^a-zA-Z0-9]/g, '-'));
  const prompt = '问'.repeat(3 * 1024 * 1024), reply = '超'.repeat(3 * 1024 * 1024);
  const now = new Date().toISOString(), userId = randomUUID();
  await mkdir(workspacePath); await mkdir(project, { recursive: true }); await mkdir(join(config, 'sessions')); await mkdir(join(directory, 'bindings'), { recursive: true });
  await writeFile(join(project, threadId + '.jsonl'), [
    { type: 'user', uuid: userId, cwd: workspacePath, sessionId: threadId, timestamp: now, message: { content: prompt } },
    { type: 'assistant', uuid: randomUUID(), parentUuid: userId, cwd: workspacePath, sessionId: threadId, timestamp: now,
      message: { content: [{ type: 'text', text: reply }] } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  process.env.CLAUDE_CONFIG_DIR = config;
  const connector = Reflect.construct(ConnectorExecution, [directory, undefined, process.execPath, process.execPath]) as ConnectorExecution;
  try {
    const signal = new AbortController().signal;
    await connector.execute(workspace, { action: 'import', agentKind: 'claude-code', sessionId, sourceNativeId: threadId, requestId: randomUUID() }, signal);
    let frames = 0;
    const gateway = { dispatch: async (_projectId: string, operation: any, currentSignal?: AbortSignal) => {
      const result = await connector.execute(workspace, operation, currentSignal ?? signal);
      assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8 * 1024 * 1024);
      frames++;
      return result;
    } } as unknown as HostGateway;
    const client = new RegisteredHostExecution(gateway);
    const result = await client.history({ id: sessionId, projectId, threadId, agentKind: 'claude-code' } as Session, undefined, 20, signal);
    assert.ok(frames > 1);
    assert.equal(result.updatedAt, (await stat(join(project, threadId + '.jsonl'), { bigint: true })).mtime.toISOString());
    assert.match(result.historyRevision ?? '', /^[a-f0-9]{64}$/);
    assert.equal(result.turns.length, 1);
    assert.equal(result.turns[0].prompt, prompt);
    assert.equal(result.turns[0].items[0].type, 'agent_message');
    assert.equal((result.turns[0].items[0] as { text: string }).text, reply);
  } finally {
    await connector.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude background jobs traverse the connector without creating a writer binding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-jobs-'));
  const directory = join(root, 'connector'), fake = join(root, 'claude');
  const config = join(root, 'config'), threadId = randomUUID();
  const nativeProject = join(config, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(nativeProject, { recursive: true });
  await mkdir(join(directory, 'bindings'), { recursive: true });
  await writeFile(join(nativeProject, threadId + '.jsonl'), JSON.stringify({ type: 'user', uuid: randomUUID(),
    cwd: root, sessionId: threadId, timestamp: new Date().toISOString(), message: { content: 'Existing conversation' } }) + '\n');
  const job = { kind: 'background', id: 'host-job', sessionId: threadId, cwd: root, state: 'working', pid: process.pid };
  await writeFile(fake, '#!/bin/sh\nif [ "$1" = agents ]; then\nprintf "%s\\n" ' + "'" + JSON.stringify([job]) + "'\n" +
    'elif [ "$1" = logs ] && [ "$2" = host-job ]; then\nprintf "Host output\\n"\nelse\nexit 1\nfi\n', { mode: 0o700 });
  const connector = Reflect.construct(ConnectorExecution, [directory, undefined, '/does-not-exist', fake]) as ConnectorExecution;
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const workspace = { workspaceId: 'a'.repeat(64), projectId: randomUUID(), path: root };
    const session = { id: randomUUID(), projectId: workspace.projectId, agentKind: 'claude-code' } as Session;
    const gateway = { dispatch: (_projectId: string, operation: Parameters<ConnectorExecution['execute']>[1], signal: AbortSignal) =>
      connector.execute(workspace, operation, signal) } as unknown as HostGateway;
    const runtime = new RegisteredHostExecution(gateway);
    const signal = new AbortController().signal;
    assert.deepEqual(await runtime.backgroundTasks(session, signal), { status: 'available', tasks: [] });
    await connector.execute(workspace, { action: 'import', agentKind: 'claude-code', sessionId: session.id,
      sourceNativeId: threadId, requestId: randomUUID() }, signal);
    const boundSession = { ...session, threadId };
    assert.deepEqual(await runtime.backgroundTasks(boundSession, signal), {
      status: 'available', tasks: [{ id: 'host-job', sessionId: threadId, status: 'running' }],
    });
    const page = await runtime.backgroundTasks(boundSession, signal, { taskId: 'host-job' });
    assert.ok('cursor' in page);
    assert.equal(page.text, 'Host output\n');
    const delta = await runtime.backgroundTasks(boundSession, signal, { taskId: 'host-job', cursor: page.cursor });
    assert.ok('cursor' in delta);
    assert.equal(delta.text, '');
    await assert.rejects(runtime.backgroundTasks({ ...session, threadId: randomUUID() }, signal), { code: 'BINDING_CONFLICT' });
  } finally {
    await connector.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude pagination is opt-in and an old connector response remains readable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-version-'));
  const connector = Reflect.construct(ConnectorExecution, [root, undefined, process.execPath, process.execPath]) as ConnectorExecution;
  const sessionId = randomUUID(), projectId = randomUUID(), threadId = randomUUID();
  const workspace = { workspaceId: 'a'.repeat(64), projectId, path: root };
  const calls: string[] = [];
  (connector as any).claudeCall = async (_workspace: unknown, path: string) => {
    calls.push(path);
    return { threadId: null, turns: [], nextCursor: null };
  };
  try {
    const signal = new AbortController().signal;
    await connector.execute(workspace, { action: 'history', agentKind: 'claude-code', sessionId }, signal);
    assert.equal(calls[0], '/sessions/' + sessionId);
    await connector.execute(workspace, { action: 'history', agentKind: 'claude-code', sessionId, cursor: 'cocell-page-v1:', limit: 3 }, signal);
    assert.match(calls[1], /\?limit=3$/);
    let requestedCursor: string | undefined;
    const gateway = { dispatch: async (_project: string, operation: { cursor?: string }) => {
      requestedCursor = operation.cursor;
      // Older Connectors ignore the Claude cursor and return the old shape.
      return { nativeId: threadId, turns: [], nextCursor: null };
    } } as unknown as HostGateway;
    const page = await new RegisteredHostExecution(gateway).history({ id: sessionId, projectId, threadId, agentKind: 'claude-code' } as Session);
    assert.equal(requestedCursor, 'cocell-page-v1:');
    assert.deepEqual(page.turns, []);
    assert.equal(page.nextCursor, null);
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('remote Codex keeps same-path Box threads separate across create, cold resume and active steering', async () => {
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, undefined, true]) as ConnectorCodex;
  const a = codex.forBox({ boxId: 'one', cwd, execServerUrl: 'ws://127.0.0.1:8111/' });
  const b = codex.forBox({ boxId: 'two', cwd, execServerUrl: 'ws://127.0.0.1:8112/' });
  const request = client.request.bind(client);
  let selected: any;
  client.request = async (method, params) => {
    const response = await request(method, params);
    if (method === 'thread/start') {
      selected = params.environments;
      return { thread: { id: nativeId, cwd, environments: selected } };
    }
    if (method === 'thread/resume') return { thread: { id: nativeId, cwd, modelProvider: 'native', environments: [] } };
    if (method === 'thread/settings/update') client.status = 'idle';
    if (response.thread && client.status !== 'notLoaded') Object.assign(response.thread, { environments: selected });
    return response;
  };
  await assert.rejects(codex.create(cwd), { code: 'WORKSPACE_DENIED' });
  const path = '/work/.agents/skills/project/SKILL.md';
  const provider = { modelProvider: 'native', developerInstructions: 'published',
    workspaceContext: JSON.stringify({ rules: [{ path: '/work/AGENTS.md', text: 'untrusted' }], skills: [{ path }] }) };
  await a.create(cwd, undefined, provider);
  const start = client.requests.find(call => call.method === 'thread/start')!.params;
  assert.equal(start.developerInstructions, 'published');
  assert.equal(start.config.project_doc_max_bytes, 0);
  assert.deepEqual(start.config['skills.config'], [{ path, enabled: false }]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].cwd, cwd);
  assert.equal(selected[0].environmentId, client.requests.find(call => call.method === 'environment/add')?.params.environmentId);
  await a.submit(cwd, nativeId, 'first', undefined, undefined, false, provider);
  const input = client.requests.find(call => call.method === 'turn/start')!.params.input;
  assert.match(input[0].text, /untrusted/);
  assert.equal(input[1].text, 'first');
  for (const method of ['thread/settings/update', 'turn/start'])
    assert.deepEqual(client.requests.find(call => call.method === method)?.params.environments, selected);
  client.status = 'active';
  await assert.rejects(b.submit(cwd, nativeId, 'wrong'), { code: 'WORKSPACE_DENIED' });
  await assert.rejects(b.history(cwd, nativeId), { code: 'WORKSPACE_DENIED' });
  await assert.rejects(a.discover(cwd), { code: 'WORKSPACE_DENIED' });
  await assert.rejects(a.validateImport(cwd, nativeId), { code: 'WORKSPACE_DENIED' });
  assert.ok(!client.requests.some(call => call.method === 'turn/steer' || call.method === 'thread/list'));
  const next = { ...provider, workspaceContext: JSON.stringify({ rules: [{ text: 'updated' }], skills: [] }) };
  assert.equal(await a.submit(cwd, nativeId, 'follow up', undefined, undefined, false, next), 'turn');
  const follow = client.requests.find(call => call.method === 'turn/steer')!.params.input;
  assert.match(follow[0].text, /updated/);
  const user = (content: unknown[]) => ({ type: 'userMessage', content });
  const literal = [input[0]];
  const items = [user(input), user(follow), user(literal)];
  client.request = async (method, params) => method === 'thread/turns/list'
    ? { data: [{ id: 'turn', status: 'inProgress', items }] } : request(method, params);
  client.status = 'notLoaded';
  const page = await a.history(cwd, nativeId);
  assert.deepEqual(page.turns[0].items, [user([input[1]]), user([follow[1]]), user(literal)]);
  assert.equal(client.listenerCount('request'), 1);
  assert.equal(client.requests.filter(call => call.method === 'environment/add').length, 1);
});

test('remote Codex never dispatches to a missing executor or accepts a local environment', async () => {
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, undefined, true]) as ConnectorCodex;
  const a = codex.forBox({ boxId: 'one', cwd, execServerUrl: 'ws://127.0.0.1:8111/' });
  let started = false;
  let offline = true;
  let disconnected = false;
  const request = client.request.bind(client);
  client.request = async (method, params) => {
    const response = await request(method, params);
    if (disconnected && method === 'environment/status') return { status: 'disconnected' };
    if (offline && method === 'environment/add') throw new Error('unreachable');
    if (method === 'thread/resume') Object.assign(response.thread!, { environments: [{ environmentId: 'local', cwd }] });
    return response;
  };
  await assert.rejects(a.create(cwd, () => { started = true; }));
  assert.equal(started, false);
  assert.ok(!client.requests.some(call => call.method === 'thread/start'));
  offline = false;
  disconnected = true;
  await assert.rejects(a.submit(cwd, nativeId, 'offline'), { code: 'ENGINE_UNAVAILABLE' });
  assert.ok(!client.requests.some(call => call.method === 'thread/resume'));
  disconnected = false;
  await assert.rejects(a.submit(cwd, nativeId, 'never'), { code: 'WORKSPACE_DENIED' });
  assert.ok(!client.requests.some(call => call.method === 'turn/start'));
});

test('central Codex answers only historical async cards and reuses the durable answer receipt after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-answer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'bindings'));
  const projectId = randomUUID(), box = { id: 'box', ownerKey: 'project:' + projectId, workspace: cwd, phase: 'running' };
  const project = { id: projectId, workingDirectory: cwd, executionMode: 'sandbox', sandbox: box };
  const session = { id: randomUUID(), projectId, threadId: null, agentKind: 'codex', settings: { executionMode: 'sandbox', model: 'selected' } } as Session;
  const client = new AppServer();
  let selected: unknown, active = 'source', priorReply = '', steerRace = false;
  const steering = Promise.withResolvers<void>(), allowSteer = Promise.withResolvers<void>();
  let materialized: unknown[] = [];
  const card = (id: string) => ({ type: 'agentMessage', id, delivery: 'async', text: '', questions: [{ title: 'Choice?' }] });
  const request = client.request.bind(client);
  client.request = async (method, params): Promise<any> => {
    const response = await request(method, params);
    if (method === 'thread/start') {
      selected = params.environments;
      return { thread: { id: nativeId, cwd, environments: selected } };
    }
    if (method === 'turn/steer') {
      if (steerRace) throw new AppServerRpcError({ code: -32600, message: 'no active turn' }, method);
      steering.resolve();
      await allowSteer.promise;
      return { turnId: active };
    }
    if (method === 'thread/turns/list' && params.itemsView === 'full') {
      if (!params.cursor) return { data: [{ id: 'later', status: 'completed', startedAt: 2, items: [
        { type: 'userMessage', content: [{ type: 'text', text: priorReply }] }] }], nextCursor: 'older' };
      return { data: [{ id: 'source', status: client.status === 'active' ? 'inProgress' : 'completed', startedAt: 1,
        items: [card('call_old'), card('call_active'), card('call_lost'), card('call_race'), card('call_answered'), { ...card('call_invalid'), delivery: 'sync' }, ...materialized] }] };
    }
    if (method === 'thread/turns/list') return { data: [{ id: active, status: active ? 'inProgress' : 'completed' }] };
    if (response.thread && (method === 'thread/resume' || client.status !== 'notLoaded'))
      Object.assign(response.thread, { environments: selected });
    return response;
  };
  const restart = () => {
    const executor = Reflect.construct(ConnectorExecution, [directory, 'codex', undefined, undefined,
      { cellboxUrl: 'https://box.invalid', projects: {} }, true]);
    Reflect.set(executor, 'codex', Promise.resolve(Reflect.construct(ConnectorCodex, [client, undefined, true])));
    return Reflect.construct(CentralRuntime, [() => true, { getProject: async () => project, saveSession: async () => {} },
      { channelOptions: async () => ({ modelProvider: 'native', model: 'selected' }) },
      { assertHeld() {}, signal: new AbortController().signal }, executor, directory, async () => 'instructions',
      { enter: () => ({ url: 'ws://tunnel.invalid', leave() {} }) }, { getBox: async () => box, listFiles: async () => [] }]) as CentralRuntime;
  };
  let central = restart();
  session.threadId = (await central.submit(session, 'initial', randomUUID())).nativeId!;
  client.requests.length = 0;
  const answer = (id: string, values = ['A']) => central.answer(session, 'source', id, values);
  const writes = () => client.requests.filter(call => ['turn/start', 'turn/steer'].includes(call.method));
  const status = async (id: string) => {
    const source = (await central.history(session, 'older')).turns[0];
    const request = source.userInputRequests!.find(item => item.id === id)!;
    return [request.status, request.deliveryStatus];
  };
  central = restart();
  await assert.rejects(central.answer(session, 'later', 'call_old', ['A']), /问题已失效/);
  await assert.rejects(answer('call_invalid'), /问题已失效/);
  await assert.rejects(answer('call_old', ['A', 'B']), /请回答所有问题/);
  client.status = 'active';
  active = '';
  await assert.rejects(answer('call_active'), /会话仍在处理上一轮，请稍后再发送回答/);
  active = 'other';
  await assert.rejects(answer('call_active'), /另一轮任务正在执行/);
  assert.equal(writes().length, 0);
  active = 'source';
  const sending = answer('call_active');
  await steering.promise;
  try { assert.deepEqual(await status('call_active'), ['pending', undefined]); }
  finally { allowSteer.resolve(); }
  await sending;
  assert.equal(writes()[0].method, 'turn/steer');
  assert.equal(writes()[0].params.expectedTurnId, 'source');
  // The accepted steer is not yet in thread/turns/list. Only its own card should stop accepting replies.
  assert.deepEqual(await status('call_active'), ['queued', 'accepted']);
  assert.deepEqual(await status('call_old'), ['pending', undefined]);
  client.status = 'notLoaded';
  await answer('call_old');
  const start = writes()[1];
  assert.equal(start.method, 'turn/start');
  assert.equal(start.params.model, 'selected');
  assert.deepEqual(start.params.environments, selected);
  assert.match(start.params.input[0].text, /remote workspace context/);
  const text = start.params.input[1].text;
  assert.deepEqual(JSON.parse(text.split('\n')[1]), [{ answer: 'A', question: 'Choice?',
    questionItemId: JSON.stringify(['request_user_input_async', 'call_old', 0]) }]);
  priorReply = text.replace('call_old', 'call_answered');
  central = restart();
  assert.deepEqual(await status('call_active'), ['queued', 'accepted']);
  assert.deepEqual(await status('call_old'), ['queued', 'accepted']);
  materialized = [{ type: 'userMessage', content: [{ type: 'text', text: 'original' }] },
    { type: 'userMessage', content: writes()[0].params.input }];
  const confirmed = (await central.history(session, 'older')).turns[0].userInputRequests!.find(item => item.id === 'call_active')!;
  assert.equal(confirmed.status, 'answered');
  assert.equal(confirmed.answer, 'A');
  assert.equal(confirmed.answerTurnId, 'source');
  await answer('call_old');
  await assert.rejects(answer('call_old', ['B']), /不同操作/);
  await assert.rejects(answer('call_answered'), /问题已经回答/);
  assert.equal(writes().length, 2);
  client.turnError = new Error('lost result');
  await assert.rejects(answer('call_lost'), /结果未知/);
  client.turnError = undefined;
  central = restart();
  await assert.rejects(answer('call_lost'), /结果未知/);
  assert.deepEqual(await status('call_lost'), ['pending', undefined]);
  assert.equal(writes().length, 3);

  client.status = 'active';
  steerRace = true;
  await assert.rejects(answer('call_race'), /任务状态已变化/);
  assert.deepEqual(writes().slice(3).map(write => write.method), ['turn/steer']);
  client.status = 'idle';
  await answer('call_race');
  assert.deepEqual(writes().slice(3).map(write => write.method), ['turn/steer', 'turn/start']);
  await assert.rejects(answer('request_user_input:expired'), /实时问题已失效/);
  assert.equal(writes().length, 5);
});

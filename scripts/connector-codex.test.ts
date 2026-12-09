import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { ConnectorCodex } from './connector-codex.ts';
import { ConnectorExecution } from './connector-execution.ts';
import { AppServerRpcError } from '../packages/agentcore/src/index.mjs';

const nativeId = '01a2591f-8ba4-7000-a296-b0e88851ef4b';
const otherId = '01a258a7-6769-7683-8dc1-2a7531273cd1';
const cwd = '/work';

class AppServer extends EventEmitter {
  requests: Array<{ method: string; params: any }> = [];
  responses: unknown[] = [];
  status = 'notLoaded';
  resumeError?: Error;
  historyError?: Error;
  turnError?: Error;
  async request(method: string, params: any) {
    this.requests.push({ method, params });
    if (method === 'model/list') return params.cursor ? { data: [{ model: 'alternate-model', isDefault: false }] }
      : { data: [{ model: 'local-model', isDefault: true }, { model: 'hidden-model', hidden: true }], nextCursor: 'second' };
    if (method === 'thread/list') return { data: [
      { id: nativeId, cwd, preview: 'history', updatedAt: 1 },
      { id: otherId, cwd: '/elsewhere', updatedAt: 1 },
    ], nextCursor: null };
    if (method === 'thread/read') return { thread: { id: params.threadId, cwd: params.threadId === nativeId ? cwd : '/elsewhere',
      status: { type: this.status }, modelProvider: 'native', model: 'local-model' } };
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

test('Codex import and reads preserve native transcript and enforce cwd and writer lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-codex-test-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  const client = new AppServer();
  const codex = Reflect.construct(ConnectorCodex, [client, { exitCode: 0, signalCode: null }]) as ConnectorCodex;
  try {
    assert.deepEqual((await codex.discover(cwd)).conversations.map(item => item.nativeId), [nativeId]);
    assert.equal((await codex.validateImport(cwd, nativeId)).nativeId, nativeId);
    await codex.history(cwd, nativeId);
    assert.ok(client.requests.every(item => ['thread/read', 'thread/list', 'thread/turns/list'].includes(item.method)));
    await assert.rejects(codex.validateImport(cwd, otherId), { code: 'WORKSPACE_DENIED' });
    client.status = 'active';
    await assert.rejects(codex.validateImport(cwd, nativeId), { code: 'SESSION_ACTIVE' });
    client.status = 'notLoaded';
    const locks = join(directory, 'thread-writer-locks');
    await mkdir(locks);
    const lock = await open(join(locks, nativeId + '.lock'), 'w');
    await lock.close();
    const held = spawn('flock', ['-x', join(locks, nativeId + '.lock'), 'sh', '-c', 'printf ready; cat'], { stdio: ['pipe', 'pipe', 'pipe'] });
    await once(held.stdout, 'data');
    try { await assert.rejects(codex.validateImport(cwd, nativeId), { code: 'SESSION_ACTIVE' }); }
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
  await assert.rejects(codex.answer(cwd, nativeId, 'other-turn', 'request_user_input:7', ['A']), { code: 'ACTIVITY_UNKNOWN' });
  await codex.answer(cwd, nativeId, 'turn', 'request_user_input:7', ['A']);
  assert.deepEqual(client.responses[0], { id: 7, result: { answers: { q: { answers: ['A'] } } } });
  await assert.rejects(codex.answer(cwd, nativeId, 'turn', 'request_user_input:7', ['A']), { code: 'ACTIVITY_UNKNOWN' });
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

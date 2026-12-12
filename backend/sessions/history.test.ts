import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { startClaudeAcpHost } from '../../deploy/box-wrap/acp/server.mjs';
import type { AppConfig, Session, Settings, StreamMessage, Turn } from '../../protocol/types.js';
import { ClaudeBoxClient } from '../execution/claude-box.js';
import type { SandboxRuntime } from '../execution/container-runtime.js';
import { SessionManager } from './manager.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';
import { MemoryCoordinator } from '../infra/storage/coordination.js';
import { historyWindow, installSessionsRoutes } from './routes.js';

const defaults: Settings = { executionMode: 'sandbox', workingDirectory: '/home/agent/workspace', model: 'test',
  modelReasoningEffort: 'low', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
const answer = { id: 'answer', type: 'agent_message' as const, text: '2' };

async function fixture() {
  const state = new MemoryWebStateStore();
  const directory = await mkdtemp(join(tmpdir(), 'hive-history-'));
  const providerSandboxes = new Map<string, NonNullable<Session['sandbox']>>();
  const runtime = {
    async close() {},
    async rebuild(_target: Parameters<SandboxRuntime['rebuild']>[0], save: Parameters<SandboxRuntime['rebuild']>[1]) {
      const sandbox = { id: 'test-sandbox', template: 'test', status: 'ready' as const, workingDirectory: defaults.workingDirectory };
      providerSandboxes.set(sandbox.id, sandbox);
      await save(sandbox);
    },
    async querySandbox(sandbox: NonNullable<Session['sandbox']>) {
      const provider = providerSandboxes.get(sandbox.id);
      if (!provider) throw new Error('Sandbox provider state unavailable');
      return { ...sandbox, status: provider.status };
    },
    async verifySandbox() {},
    async *run(_session: Session, _turn: Turn, _signal: AbortSignal, onSandbox: (value: Session['sandbox']) => Promise<void>) {
      const sandbox = { id: 'test-sandbox', template: 'test', status: 'ready' as const, workingDirectory: defaults.workingDirectory };
      providerSandboxes.set(sandbox.id, sandbox);
      await onSandbox(sandbox);
      yield { type: 'thread.started' as const, thread_id: 'original-thread' };
      yield { type: 'turn.started' as const, turn_id: 'native-turn' };
      yield { type: 'item.completed' as const, item: answer };
      yield { type: 'turn.completed' as const, usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 1, reasoning_output_tokens: 0 } };
    },
    async history() { throw new Error('Sandbox is unavailable'); },
  } as unknown as SandboxRuntime;
  const managers: SessionManager[] = [];
  const start = async () => {
    const manager = new SessionManager(directory, defaults, state, runtime);
    managers.push(manager);
    await manager.init();
    return manager;
  };
  return { directory, runtime, state, start, async close() {
    for (const manager of managers) await manager.close();
    await rm(directory, { recursive: true, force: true });
  } };
}

test('Sandbox Claude GET and SSE expose a cursor and older history preserves steer positions', async () => {
  const f = await fixture();
  const stateDirectory = join(f.directory, 'claude-acp');
  const id = randomUUID();
  const turns: Turn[] = Array.from({ length: 21 }, (_, index) => ({
    id: randomUUID(), prompt: `Turn ${index}`, status: 'completed', images: [], items: [answer],
    startedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  }));
  const steer = turns[0];
  // A single older turn may be larger than a Connector history fragment.
  steer.items = [{ ...answer, text: '中'.repeat(360_000) }];
  steer.additionalUserInputs = ['Steered'];
  steer.additionalUserInputPositions = [{ beforeItemIndex: 0, itemId: randomUUID() }];
  let host: Awaited<ReturnType<typeof startClaudeAcpHost>> | undefined;
  try {
    await mkdir(stateDirectory);
    await writeFile(join(stateDirectory, `${id}.json`), JSON.stringify({ id, cwd: defaults.workingDirectory,
      threadId: randomUUID(), turns }));
    host = await startClaudeAcpHost({ directory: stateDirectory, workspace: f.directory, port: 0 });
    const url = `http://127.0.0.1:${host.port}`;
    const client = new ClaudeBoxClient(async () => ({ url, headers: {} }));
    f.runtime.querySandbox = async sandbox => ({ ...sandbox, status: 'ready' });
    const now = turns[0].startedAt;
    await f.state.saveSession({ id, title: 'Fixture', threadId: id, agentKind: 'claude-code', settings: defaults,
      status: 'completed', startedAt: now, createdAt: now, updatedAt: now, archivedAt: null, turns: [],
      sandbox: { id: 'test-sandbox', template: 'test', status: 'ready', workingDirectory: defaults.workingDirectory } });
    const manager = await f.start();
    manager.setClaudeRuntime(client);
    const app = new Hono();
    installSessionsRoutes(app, manager, {} as AppConfig);
    const path = `/api/sessions/${id}`;
    const latest = await (await app.request(path)).json();
    assert.equal(latest.updatedAt, turns.at(-1)!.startedAt);
    assert.equal(latest.historyNextCursor, `before:${turns[1].id}`);
    assert.deepEqual(latest.turns, turns.slice(1));
    assert.equal(latest.turnCount, 21);
    assert.equal(latest.hasMore, true);
    const displaced = { ...steer, status: 'running' };
    const projected = historyWindow({ ...latest, turns: [displaced, ...latest.turns] });
    assert.deepEqual(projected.turns, latest.turns);
    assert.deepEqual(projected.extraRunningTurns, [displaced]);
    const small = await (await app.request(path + '?limit=3')).json();
    assert.deepEqual(small.turns, turns.slice(-3));
    assert.deepEqual(small.extraRunningTurns, []);
    assert.equal(small.historyNextCursor, `before:${turns[18].id}`);
    const page = await app.request(`${path}/turns?cursor=${encodeURIComponent(latest.historyNextCursor)}`);
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), { turns: [steer], nextCursor: null });
    assert.equal((await manager.listStored())[0].updatedAt, latest.updatedAt);
    const events = await app.request(`${path}/events`);
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    const deadline = setTimeout(() => { void reader.cancel(); }, 8000);
    try {
      let buffer = '';
      while (!buffer.includes(latest.historyNextCursor)) {
        const { done, value } = await reader.read();
        assert.ok(!done, 'SSE closed before the paged state');
        buffer += value;
      }
    } finally { clearTimeout(deadline); await reader.cancel(); }
    assert.deepEqual((await client.snapshot('test-sandbox', id))?.snapshot.turns, turns);
  } finally { await f.close(); await host?.close(); }
});

test('Claude GET and SSE project incomplete and completed notifications from the Box snapshot', async () => {
  const f = await fixture();
  const stateDirectory = join(f.directory, 'claude-acp');
  const reportPath = join(f.directory, 'task.output');
  const projectDirectory = join(f.directory, 'claude', 'projects', '-home-agent-workspace');
  const fixturePath = new URL('../../deploy/box-wrap/acp/fixtures/task-notifications.jsonl', import.meta.url);
  const lines = (await readFile(fixturePath, 'utf8')).trimEnd().split('\n').map((line, index) => {
    const row = JSON.parse(line);
    if (index >= 7) row.cwd = '/home/agent/workspace/subdir';
    if (index === 7) row.message.content = row.message.content.replace('/redacted/task.log', reportPath);
    return JSON.stringify(row);
  });
  const rows = lines.map(line => JSON.parse(line));
  const webId = randomUUID(), nativeId = rows[0].sessionId;
  const transcript = join(projectDirectory, nativeId + '.jsonl');
  const statePath = join(stateDirectory, webId + '.json');
  const acpTurns: Turn[] = [[0, 1], [2, 4], [5, 6]].map(([input, reply]) => ({
    id: randomUUID(), prompt: input === 5 ? 'Already mapped input' : rows[input].message.content,
    status: 'completed', images: [], startedAt: rows[input].timestamp, completedAt: rows[reply].timestamp,
    items: [{ id: 'agent_message_chunk:' + rows[reply].message.id, type: 'agent_message', text: rows[reply].message.content[0].text }],
  }));
  const state = JSON.stringify({ id: webId, cwd: defaults.workingDirectory, threadId: nativeId, turns: acpTurns });
  const session: Session = { id: webId, threadId: webId, agentKind: 'claude-code', title: 'Fixture',
    settings: defaults, status: 'completed', startedAt: acpTurns[0].startedAt, createdAt: acpTurns[0].startedAt,
    updatedAt: acpTurns[0].startedAt, archivedAt: null, turns: [],
    sandbox: { id: 'test-sandbox', template: 'test', status: 'ready', workingDirectory: defaults.workingDirectory } };
  let host: Awaited<ReturnType<typeof startClaudeAcpHost>> | undefined;
  try {
    await mkdir(stateDirectory);
    await mkdir(projectDirectory, { recursive: true });
    await writeFile(statePath, state);
    const first = lines.slice(0, 13).join('\n') + '\n';
    await writeFile(transcript, first);
    // An unusable adapter proves reads only need the persisted files.
    const claude = join(f.directory, 'fake-claude');
    await writeFile(claude, "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o700 });
    host = await startClaudeAcpHost({ directory: stateDirectory, workspace: f.directory, claude, port: 0,
      command: join(f.directory, 'no-adapter') });
    const boxUrl = `http://127.0.0.1:${host.port}`;
    const client = new ClaudeBoxClient(async () => ({ url: boxUrl, headers: {} }));
    f.runtime.querySandbox = async sandbox => ({ ...sandbox, status: 'ready' });
    await f.state.saveSession(session);
    const manager = await f.start();
    manager.setClaudeRuntime(client);
    const app = new Hono();
    installSessionsRoutes(app, manager, {} as AppConfig);
    const path = '/api/sessions/' + webId;
    const tasks = await app.request(path + '/background-tasks');
    assert.equal(tasks.status, 200);
    assert.equal(tasks.headers.get('cache-control'), 'no-store');
    assert.equal((await tasks.json()).tasks.find((task: { id: string }) => task.id === 'fixture-first')?.status, 'completed');
    assert.deepEqual(await (await app.request(path + '/background-tasks/fixture-first/logs')).json(), { status: 'missing' });
    const initial = (await client.snapshot('test-sandbox', webId))!;
    assert.ok(initial.etag);
    assert.deepEqual(initial.snapshot.turns.filter(turn => turn.turnOrigin !== 'task_notification'), acpTurns);
    assert.equal(initial.snapshot.turns.find(turn => turn.id === rows[7].uuid)?.taskNotification?.reporting, 'incomplete');
    const eventResponse = await app.request(path + '/events');
    assert.match(eventResponse.headers.get('content-type') ?? '', /^text\/event-stream/);
    const reader = eventResponse.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function nextState(turnCount: number, completed = false, report?: string) {
      for (;;) {
        const frameEnd = buffer.indexOf('\n\n');
        if (frameEnd < 0) {
          const { done, value } = await reader.read();
          assert.ok(!done, `SSE closed before a state with ${turnCount} turns`);
          buffer += value;
          continue;
        }
        const frame = buffer.slice(0, frameEnd);
        buffer = buffer.slice(frameEnd + 2);
        if (!frame.startsWith('data: ')) continue;
        const message = JSON.parse(frame.slice(6)) as StreamMessage;
        if (message.type === 'state' && message.session.turns.length === turnCount
          && (!completed || message.session.turns.find(turn => turn.id === rows[14].uuid)?.taskNotification?.reporting === 'completed')
          && (!report || message.session.turns.find(turn => turn.id === rows[7].uuid)?.taskNotification?.report?.includes(report))) return message.session;
      }
    }
    const deadline = setTimeout(() => { void reader.cancel(); }, 8000);
    try {
      assert.equal((await nextState(5)).turns.find(turn => turn.id === rows[7].uuid)?.taskNotification?.reporting, 'incomplete');
      await writeFile(reportPath, 'Report written after the notification');
      const reportState = await nextState(5, false, 'Report written after the notification');
      assert.equal(reportState.turns.find(turn => turn.id === rows[7].uuid)?.taskNotification?.reporting, 'incomplete');
      const appended = lines.slice(13, 16).join('\n') + '\n';
      const lastLine = lines[16] + '\n';
      const split = Math.floor(lastLine.length / 2);
      await appendFile(transcript, appended + lastLine.slice(0, split));
      const partial = (await client.snapshot('test-sandbox', webId, initial.etag))!;
      assert.ok(partial.etag && partial.etag !== initial.etag);
      assert.equal(partial.snapshot.turns.filter(turn => turn.turnOrigin === 'task_notification').length, 3);
      assert.equal(partial.snapshot.turns.find(turn => turn.id === rows[14].uuid)?.taskNotification?.reporting, 'incomplete');
      assert.equal(await client.snapshot('test-sandbox', webId, partial.etag), undefined);
      await appendFile(transcript, lastLine.slice(split));
      const complete = (await client.snapshot('test-sandbox', webId, partial.etag))!;
      assert.ok(complete.etag && complete.etag !== partial.etag);
      assert.equal(await client.snapshot('test-sandbox', webId, complete.etag), undefined);
      const viaGet = await (await app.request(path)).json() as Session;
      const viaSse = await nextState(6, true);
      assert.deepEqual(viaGet.turns, complete.snapshot.turns);
      assert.deepEqual(viaSse.turns, viaGet.turns);
      const [ordinary, firstWake, secondWake, attached, mapped, mappedNotice] = viaGet.turns;
      assert.deepEqual([ordinary, attached, mapped], acpTurns);
      assert.equal(mappedNotice.id, rows[5].uuid);
      assert.deepEqual(mappedNotice.items, []);
      assert.deepEqual([firstWake.id, secondWake.id], [rows[7].uuid, rows[14].uuid]);
      assert.deepEqual([firstWake.prompt, secondWake.prompt], ['后台任务通知 · fixture-first · 已完成', '后台任务通知 · fixture-second · 已完成']);
      assert.deepEqual([firstWake.items, secondWake.items].map(items =>
        items.map(item => item.type === 'agent_message' ? [item.id, item.text] : item.type)), [
        [['agent_message_chunk:msg_first', 'First wake reply'], ['agent_message_chunk:msg_first_final', 'First wake finished']],
        [['agent_message_chunk:msg_second', 'Second wake reply'], ['agent_message_chunk:msg_second_final', 'Second wake finished']],
      ]);
      assert.equal(await readFile(statePath, 'utf8'), state);
      assert.equal(await readFile(transcript, 'utf8'), first + appended + lastLine);
    } finally { clearTimeout(deadline); await reader.cancel(); }
  } finally {
    await host?.close();
    await f.close();
  }
});

test('Sandbox subagent history dispatches by agent kind and the bound native thread', async () => {
  const f = await fixture();
  const now = new Date().toISOString();
  const webId = randomUUID(), nativeId = randomUUID();
  const claude: Session = { id: webId, agentKind: 'claude-code', threadId: webId, title: 'Claude',
    settings: defaults, status: 'idle', startedAt: now, createdAt: now, updatedAt: now, archivedAt: null, turns: [],
    sandbox: { id: 'test-sandbox', template: 'test', status: 'ready', workingDirectory: defaults.workingDirectory } };
  const codex: Session = { ...claude, id: randomUUID(), threadId: randomUUID(), agentKind: 'codex' };
  const child = { threadId: randomUUID(), parentThreadId: nativeId, path: 'codex', depth: 1, startedAt: now, turns: [] };
  const calls: string[] = [];
  try {
    await f.state.saveSession(claude);
    await f.state.saveSession(codex);
    const manager = await f.start();
    let binding: string | null = nativeId;
    const client = new ClaudeBoxClient(async () => assert.fail('unexpected ACP connection'));
    client.snapshot = async () => assert.fail('subagent lookup requested the full Claude snapshot');
    client.binding = async (box, id, signal) => {
      assert.equal(box, claude.sandbox!.id);
      assert.equal(id, webId);
      assert.ok(signal && !signal.aborted);
      calls.push('binding');
      return { threadId: binding };
    };
    manager.setClaudeRuntime(client);
    f.runtime.subagents = async (session, signal) => {
      assert.equal(session.threadId, codex.threadId);
      assert.ok(signal && !signal.aborted);
      calls.push('native');
      return [];
    };
    assert.deepEqual(await manager.subagents(claude.id), []);
    f.runtime.externalSubagents = async (session, signal) => {
      assert.equal(session.id, webId);
      assert.equal(session.threadId, nativeId);
      assert.equal(session.settings.workingDirectory, defaults.workingDirectory);
      assert.ok(signal && !signal.aborted);
      calls.push('external');
      return [child];
    };
    assert.deepEqual(await manager.subagents(claude.id), [child]);
    assert.equal((await f.state.getSession(webId))?.threadId, webId);
    assert.deepEqual(await manager.subagents(codex.id), []);
    binding = null;
    assert.deepEqual(await manager.subagents(claude.id), []);
    const unavailable = new Error('ACP binding unavailable');
    client.binding = async () => { calls.push('binding error'); throw unavailable; };
    await assert.rejects(manager.subagents(claude.id), unavailable);
    await f.state.saveSession({ ...claude, threadId: null });
    assert.deepEqual(await manager.subagents(claude.id), []);
    assert.deepEqual(calls, ['binding', 'external', 'native', 'binding', 'binding error']);
  } finally { await f.close(); }
});

test('async answers recover from native history across reload and pagination without stored output', async () => {
  const f = await fixture();
  try {
    let launches = 0;
    const question = { id: 'question', type: 'agent_message' as const, delivery: 'async', text: '',
      questions: [{ title: '检查哪项？', options: ['网络', '容器'] }] };
    f.runtime.run = async function* () {
      const count = ++launches;
      yield { type: 'thread.started', thread_id: 'original-thread' };
      yield { type: 'turn.started', turn_id: `native-${count}` };
      yield { type: 'item.completed', item: count === 1 ? question : answer };
      yield { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 1, reasoning_output_tokens: 0 } };
    };
    const first = await f.start();
    const session = await first.create();
    const turnId = await first.startTurn(session.id, '检查环境');
    await first.waitForIdle(session.id);
    const nativeQuestion = { ...first.get(session.id).turns[0], id: 'native-1', userInputRequests: undefined };
    f.runtime.history = async () => ({ turns: [nativeQuestion] });
    const posted = await first.answerUserInput(session.id, turnId, question.id, '网络', ['网络']);
    await first.waitForIdle(session.id);
    assert.equal(posted.turns.find(turn => turn.id === turnId)?.userInputRequests?.[0].status, 'answered');
    const replyTurn = first.get(session.id).turns.find(turn => turn.nativeTurnId === 'native-2');
    assert.ok(replyTurn);
    const nativeReply = { ...replyTurn, id: 'native-2', userInputRequests: undefined };
    f.runtime.history = async () => ({ turns: [nativeReply, nativeQuestion] });
    assert.equal((await first.read(session.id)).turns.find(turn => turn.items.some(item => item.id === question.id))?.userInputRequests?.[0].status, 'answered');
    await first.close();
    const stored = await f.state.getSession(session.id);
    assert.ok(stored);
    assert(stored.turns.length > 0);
    assert(stored.turns.every(turn => turn.items.length === 0));
    // Question cards are derived from native items and accepted input records.
    // Clear the in-memory store's UI projections before testing reconstruction.
    for (const turn of stored.turns) delete turn.userInputRequests;
    await f.state.saveSession(stored);

    f.runtime.history = async (_session, options) => options?.cursor
      ? { turns: [nativeQuestion], nextCursor: null }
      : { turns: [nativeReply], nextCursor: 'older' };
    const second = await f.start();
    const reloaded = await second.read(session.id);
    const older = await second.olderTurns(session.id, reloaded.historyNextCursor!);
    assert.equal(older.turns[0].userInputRequests?.[0].answer, '网络');
    assert.equal(older.turns[0].userInputRequests?.[0].status, 'answered');
    await assert.rejects(second.answerUserInput(session.id, turnId, question.id, '容器'), { status: 409 });
    assert.equal(launches, 2);
  } finally { await f.close(); }
});

for (const outcome of ['accepted', 'accepted-before-finish', 'finished', 'error'] as const) test(`async input delivery during a turn: ${outcome}`, async () => {
  const f = await fixture();
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  let questionReady!: () => void;
  const ready = new Promise<void>(resolve => { questionReady = resolve; });
  let releaseSteer!: () => void;
  const steering = new Promise<void>(resolve => { releaseSteer = resolve; });
  let steerStarted!: () => void;
  const started = new Promise<void>(resolve => { steerStarted = resolve; });
  let launches = 0;
  const question = { id: 'live-question', type: 'agent_message' as const, delivery: 'async', text: '',
    questions: [{ title: '检查哪项？', options: ['网络', '容器'] }] };
  f.runtime.run = async function* () {
    const count = ++launches;
    yield { type: 'thread.started', thread_id: 'original-thread' };
    yield { type: 'turn.started', turn_id: `native-${count}` };
    if (count === 1) {
      yield { type: 'item.completed', item: question };
      questionReady();
      await running;
    }
    yield { type: 'turn.completed', usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0 } };
  };
  f.runtime.history = async session => ({ turns: structuredClone(session.turns) });
  f.runtime.steer = async (_session, turn, text) => {
    assert.equal(turn.nativeTurnId, 'native-1');
    assert(text.includes('live-question') && text.includes('网络'));
    steerStarted();
    await steering;
    if (outcome === 'error') throw new Error('transport failed');
    return outcome === 'accepted' || outcome === 'accepted-before-finish';
  };
  try {
    const manager = await f.start();
    const session = await manager.create();
    const turnId = await manager.startTurn(session.id, '检查环境');
    await ready;
    const response = manager.answerUserInput(session.id, turnId, question.id, '网络');
    const rejected = outcome === 'error' ? assert.rejects(response, /transport failed/) : undefined;
    await started;
    if (outcome === 'finished' || outcome === 'accepted-before-finish') {
      finish();
      await manager.waitForIdle(session.id);
    }
    releaseSteer();
    if (rejected) await rejected;
    else {
      const result = await response;
      const saved = result.turns.find(turn => turn.id === turnId)?.userInputRequests?.[0];
      assert.equal(saved?.status, 'answered');
      if (outcome === 'accepted') {
        assert.equal(saved?.answerTurnId, turnId);
        assert.equal(result.status, 'running');
        assert.equal(launches, 1);
      }
    }
    finish();
    await manager.waitForIdle(session.id);
    assert.equal(launches, outcome === 'finished' ? 2 : 1);
    if (outcome === 'error') assert.equal(manager.get(session.id).turns[0].userInputRequests?.[0].status, 'pending');
  } finally { finish(); releaseSteer(); await f.close(); }
});

test('Sandbox history failure shows an error without serving the saved transcript', async () => {
  const f = await fixture();
  try {
    const first = await f.start();
    const session = await first.create();
    await first.startTurn(session.id, '1+1等于几');
    await first.waitForIdle(session.id);
    await first.close();

    const second = await f.start();
    const snapshot = await second.read(session.id);
    assert.deepEqual(snapshot.turns, []);
    assert.match(snapshot.historyError!, /历史消息暂时无法/);
  } finally { await f.close(); }
});

test('session read returns App Server history before the saved transcript', async () => {
  const f = await fixture();
  try {
    const first = await f.start();
    const session = await first.create();
    await first.startTurn(session.id, '1+1等于几');
    await first.waitForIdle(session.id);
    const completed = first.get(session.id);
    await first.close();

    const remoteAnswer = { ...answer, text: '来自 App Server 的回复' };
    f.runtime.history = async () => ({ turns: [{ ...completed.turns[0], id: 'native-turn', items: [remoteAnswer] }] });
    const second = await f.start();
    const snapshot = await second.read(session.id);
    assert.deepEqual(snapshot.turns[0].items, [remoteAnswer]);
    assert.equal(snapshot.historyError, undefined);
  } finally { await f.close(); }
});

test('Sandbox detail and older turns use App Server cursors', async () => {
  const f = await fixture();
  try {
    const manager = await f.start();
    const created = await manager.create();
    await manager.startTurn(created.id, 'first');
    await manager.waitForIdle(created.id);
    assert.equal(manager.list().find(item => item.id === created.id)?.turnCount, 1);
    const original = manager.get(created.id).turns[0];
    const seen: Array<{ cursor?: string; limit?: number } | undefined> = [];
    f.runtime.history = async (_session, options) => {
      seen.push(options ? { ...(options.cursor ? { cursor: options.cursor } : {}), limit: options.limit } : undefined);
      return options?.cursor === 'older'
        ? { turns: [{ ...original, id: 'old-turn', prompt: 'older' }], nextCursor: null }
        : { turns: [{ ...original, id: 'new-turn', prompt: 'newer' }], nextCursor: 'older' };
    };
    const detail = await manager.read(created.id);
    assert.deepEqual(detail.turns.map(turn => turn.prompt), ['newer']);
    assert.equal(detail.historyNextCursor, 'older');
    const older = await manager.olderTurns(created.id, detail.historyNextCursor!);
    assert.deepEqual(older.turns.map(turn => turn.prompt), ['older']);
    assert.equal(older.nextCursor, null);
    assert.deepEqual(seen, [{ limit: 20 }, { cursor: 'older', limit: 20 }]);
  } finally { await f.close(); }
});

test('a rejected submission keeps its session without being resubmitted after restart', async () => {
  const f = await fixture();
  try {
    let launches = 0;
    f.runtime.run = async function* () { launches++; throw new Error('Sandbox creation failed'); };
    const first = await f.start();
    const created = await first.create();
    await first.startTurn(created.id, 'not delivered');
    await first.waitForIdle(created.id);
    assert.equal(first.get(created.id).turns[0].codexAccepted, false);
    await first.close();
    const second = await f.start();
    await second.waitForIdle(created.id);
    assert.equal(second.list().some(session => session.id === created.id), true);
    assert.equal(second.get(created.id).status, 'failed');
    assert.equal(second.get(created.id).turns[0].codexAccepted, false);
    assert.equal(launches, 1);
  } finally { await f.close(); }
});

test('a successful App Server retry clears the history warning', async () => {
  const f = await fixture();
  try {
    const first = await f.start();
    const session = await first.create();
    await first.startTurn(session.id, '1+1等于几');
    await first.waitForIdle(session.id);
    const complete = first.get(session.id);
    await first.close();
    const legacy = (await f.state.listSessions()).find(value => value.id === session.id)!;
    legacy.turns[0].prompt = '';
    legacy.turns[0].items = [];
    await f.state.saveSession(legacy);

    const second = await f.start();
    await second.read(session.id);
    assert.ok((await second.read(session.id)).historyError);
    f.runtime.history = async () => ({ turns: [{ ...complete.turns[0], id: 'native-turn' }] });
    const restored = await second.read(session.id);
    assert.equal(restored.historyError, undefined);
    assert.equal(restored.turns[0].prompt, '1+1等于几');
    const stored = (await f.state.listSessions()).find(value => value.id === session.id)!;
    assert.equal(stored.turns[0].prompt, '');
    await second.close();

    f.runtime.history = async () => { throw new Error('Sandbox is unavailable again'); };
    const third = await f.start();
    assert.deepEqual((await third.read(session.id)).turns, []);
  } finally { await f.close(); }
});

test('a native history page does not append saved turns outside that page', async () => {
  const f = await fixture();
  try {
    const first = await f.start();
    const session = await first.create();
    await first.startTurn(session.id, '1+1等于几');
    await first.waitForIdle(session.id);
    await first.close();
    const stored = (await f.state.listSessions()).find(value => value.id === session.id)!;
    const later: Turn = { ...stored.turns[0], id: 'later-turn', nativeTurnId: 'later-native', prompt: 'later prompt',
      startedAt: new Date(Date.parse(stored.turns[0].completedAt!) + 1000).toISOString(),
      completedAt: new Date(Date.parse(stored.turns[0].completedAt!) + 2000).toISOString() };
    stored.turns.push(later);
    await f.state.saveSession(stored);
    f.runtime.history = async () => ({ turns: [{ ...stored.turns[0], id: 'native-turn' }] });
    const second = await f.start();
    const page = await second.read(session.id);
    assert.equal(page.turns.length, 1);
    assert.equal(page.turns[0].id, stored.turns[0].id);
    assert.equal(page.turns[0].nativeTurnId, 'native-turn');
    assert.equal((await f.state.listSessions()).find(value => value.id === session.id)!.turns.length, 2);
  } finally { await f.close(); }
});

test('an archived Sandbox reports that history cannot be loaded until restoration', async () => {
  const f = await fixture();
  try {
    const first = await f.start();
    const session = await first.create();
    await first.startTurn(session.id, '1+1等于几');
    await first.waitForIdle(session.id);
    await first.close();
    const project = (await f.state.listProjects()).find(value => value.id === session.projectId)!;
    delete project.sandbox;
    project.status = 'archived';
    project.archivedAt = new Date().toISOString();
    await f.state.saveProject(project);
    f.runtime.history = async () => { assert.fail('must not try to wake an archived Sandbox'); };

    const second = await f.start();
    const snapshot = await second.read(session.id);
    assert.match(snapshot.historyError!, /Sandbox 尚未恢复/);
    assert.deepEqual(snapshot.turns, []);
  } finally { await f.close(); }
});

test('history remains readable while a project lifecycle operation is pending', async () => {
  const f = await fixture();
  let finishRead!: () => void;
  let entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { finishRead = resolve; });
  try {
    const manager = await f.start();
    const session = await manager.create();
    await manager.startTurn(session.id, 'first');
    await manager.waitForIdle(session.id);
    const old = manager.get(session.id).turns[0];
    let signal!: AbortSignal;
    f.runtime.history = async (_session, options) => {
      signal = options!.signal!;
      entered();
      await pending;
      return { turns: [{ ...old, prompt: 'stale history' }] };
    };
    const read = manager.read(session.id);
    await reading;
    const projects = (manager as unknown as { projects: import('../projects/service.js').ProjectService }).projects;
    {
      assert.equal(signal.aborted, false);
      const additionalRead = projects.beginRead(session.projectId);
      assert.equal(additionalRead.signal.aborted, false);
      finishRead();
      const snapshot = await read;
      assert.equal(snapshot.historyError, undefined);
      assert.ok(snapshot.turns.some(turn => turn.id === old.id), 'the saved/native history remains available during the operation');
      additionalRead.release();
    }
  } finally { finishRead?.(); await f.close(); }
});

test('preview and file streams remain available while a project lifecycle operation is pending', async () => {
  const f = await fixture();
  try {
    const manager = await f.start();
    const session = await manager.create();
    const projectId = session.projectId!;
    const projects = (manager as unknown as { projects: import('../projects/service.js').ProjectService }).projects;
    let cancelled = 0;
    const stream = () => new Response(new ReadableStream({ cancel() { cancelled++; } }));
    f.runtime.service = async () => stream();
    f.runtime.fileResponse = async () => stream();
    const responses = [
      await manager.projectService(projectId, 8000, '/', new Request('http://localhost/')),
      await manager.projectFileResponse(projectId, '/home/agent/workspace/file.txt', new Request('http://localhost/file')),
    ];
    for (const response of responses) {
      assert.ok(response.body);
    }
    assert.equal(cancelled, 0, 'project maintenance does not cancel reads locally');
    assert.equal(projects.beginRead(projectId).signal.aborted, false);
    await Promise.all([responses[0].body!.cancel(), responses[1].body!.cancel()]);
    assert.equal(cancelled, 2);
    const finishTask = projects.startSession(projectId, session.id);
    finishTask();
  } finally { await f.close(); }
});

for (const scenario of ['late-answer', 'unknown-outcome', 'unknown-unconfirmed', 'queued-recovery'] as const) {
  test(`native async question ${scenario} preserves one delivery across API instances`, async () => {
    const state = new MemoryWebStateStore();
    const coordinator = new MemoryCoordinator();
    const directory = await mkdtemp(join(tmpdir(), 'cocell-native-answer-'));
    const id = randomUUID(), sourceTurnId = randomUUID(), otherTurnId = randomUUID();
    const questionId = 'question-1';
    const now = new Date().toISOString();
    const session: Session = { id, threadId: randomUUID(), title: '对话', settings: defaults,
      status: 'idle', startedAt: now, createdAt: now, updatedAt: now, archivedAt: null, turns: [],
      sandbox: { id: 'test-sandbox', template: 'test', status: 'ready', workingDirectory: defaults.workingDirectory } };
    const source: Turn = { id: sourceTurnId, status: 'completed', prompt: '提问', images: [], codexAccepted: true,
      startedAt: now, items: [{ id: questionId, type: 'agent_message', text: '请选择', delivery: 'async',
        questions: [{ title: '数据库？', options: ['PostgreSQL', 'MySQL'] }] }] };
    const other: Turn = { id: otherTurnId, status: 'running', prompt: '另一个任务', images: [], items: [],
      codexAccepted: true, startedAt: now };
    const queue: Array<{ id: string; clientUserMessageId: string }> = [];
    const sent: string[] = [];
    let unknown = scenario === 'unknown-outcome' || scenario === 'unknown-unconfirmed';
    const runtime = {
      async close() {},
      async prepareNativeSession() { return { threadId: session.threadId!, threadOptions: {}, turnOptions: {} }; },
      async openNativeConnection() { return { url: '', async release() {} }; },
      async querySandbox(value: NonNullable<Session['sandbox']>) { return value; },
      async history(_session: Session, options?: { limit?: number }) {
        return { turns: options?.limit === 1 ? [other] : [source, other] };
      },
      async nativeRequest(_session: Session, method: string, params: any) {
        if (method === 'thread/queue/list') return { data: queue };
        sent.push(method);
        if (method !== 'thread/queue/add') throw new Error('late answer was steered into another turn');
        const queuedSubmission = { id: randomUUID(), clientUserMessageId: params.clientUserMessageId };
        queue.push(queuedSubmission);
        if (unknown) {
          unknown = false;
          if (scenario === 'unknown-unconfirmed') queue.pop();
          throw new Error('connection lost after submission');
        }
        return { queuedSubmission };
      },
    } as unknown as SandboxRuntime;
    await state.saveSession(session);
    const managers = [0, 1].map(() => new SessionManager(directory, defaults, state, runtime,
      undefined, undefined, undefined, {}, undefined, coordinator));
    try {
      await Promise.all(managers.map(manager => manager.init()));
      const answer = (manager: SessionManager) => manager.answerUserInput(id, sourceTurnId, questionId, 'PostgreSQL', ['PostgreSQL']);
      if (scenario === 'late-answer') {
        await Promise.all(managers.map(answer));
      } else if (scenario === 'unknown-outcome' || scenario === 'unknown-unconfirmed') {
        await assert.rejects(answer(managers[0]), /connection lost/);
        if (scenario === 'unknown-unconfirmed') {
          await assert.rejects(answer(managers[1]), /尚未确认/);
        } else {
          const result = await answer(managers[1]);
          assert.equal(result.turns[0].userInputRequests?.[0].status, 'answered');
        }
      } else {
        const prompt = '<send_user_message_question_reply>\n' + JSON.stringify([{
          answer: 'PostgreSQL', question: '数据库？',
          questionItemId: JSON.stringify(['request_user_input_async', questionId, 0]),
        }]) + '\n</send_user_message_question_reply>';
        await state.saveInputRequest({ id: randomUUID(), sessionId: id, turnId: sourceTurnId, requestId: questionId,
          type: 'question_reply', status: 'queued', input: prompt, createdAt: now });
        await Promise.all(managers.map(manager => manager.read(id)));
        const deadline = Date.now() + 3000;
        while (!(await state.listInputRequests(id)).some(input => input.status === 'accepted')) {
          if (Date.now() >= deadline) throw new Error('Queued reply was not recovered');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      assert.deepEqual(sent, ['thread/queue/add']);
      assert.equal(queue.length, scenario === 'unknown-unconfirmed' ? 0 : 1);
      const inputs = await state.listInputRequests(id);
      assert.equal(inputs[0].status, scenario === 'unknown-unconfirmed' ? 'unknown' : 'accepted');
    } finally {
      await Promise.all(managers.map(manager => manager.close()));
      await coordinator.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

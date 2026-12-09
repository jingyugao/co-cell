import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AppServerRpcError, CodexAppServerClient } from '../../packages/agentcore/src/index.mjs';
import type { Session } from '../../protocol/types.js';
import type { AppServerReader } from './app-server-reader.js';
import { ClaudeBoxClient } from './claude-box.js';
import { ContainerCodexRuntime, type ContainerRuntimeOptions } from './container-runtime.js';
import { readCodexExecLinks } from './codex-exec-links.js';

const workspace = '/home/agent/workspace/project';
const registry = workspace + '/.cocell/codex-exec-links';
const claudeId = randomUUID();
const startedAt = '2026-12-08T12:00:00.000Z';
const transcript = (id: string) => `/home/agent/.codex/sessions/2026/12/08/rollout-2026-12-08T12-00-00-${id}.jsonl`;
const link = (id: string) => ({ version: 1, claudeSessionId: claudeId, codexSessionId: id,
  transcriptPath: transcript(id), startedAt });
const line = (type: string, payload: object) => JSON.stringify({ type, timestamp: startedAt, payload }) + '\n';
const meta = (id: string) => line('session_meta', { id });
const event = (type: string, fields: object = {}) => line('event_msg', { type, ...fields });
const turn = (id: string, prompt: string) => event('task_started', { turn_id: id })
  + event('user_message', { message: prompt });
const base64 = (source: string) => Buffer.from(source).toString('base64');
const file = (fileName: string) => ({ fileName, isFile: true, isDirectory: false });
const directory = (fileName: string) => ({ fileName, isFile: false, isDirectory: true });

function fixture() {
  const entries = new Map<string, ReturnType<typeof file>[]>([
    [workspace, [directory('.cocell')]], [workspace + '/.cocell', [directory('codex-exec-links')]], [registry, []],
  ]);
  const files = new Map<string, string>();
  const symlinks = new Set<string>();
  const metadataReads: string[] = [];
  const reads: string[] = [];
  const client = Object.assign(new CodexAppServerClient(), {
    async request(method: string, params: { path: string }) {
      assert.deepEqual(Object.keys(params), ['path']);
      if (method === 'fs/getMetadata') {
        metadataReads.push(params.path);
        if (entries.has(params.path) || files.has(params.path)) return {
          isDirectory: entries.has(params.path), isFile: files.has(params.path), isSymlink: symlinks.has(params.path),
        };
      } else if (method === 'fs/readDirectory') {
        if (entries.has(params.path)) return { entries: entries.get(params.path) };
      } else if (method === 'fs/readFile') {
        reads.push(params.path);
        if (files.has(params.path)) return { dataBase64: files.get(params.path) };
      } else assert.fail(`Unexpected RPC ${method}`);
      throw new AppServerRpcError({ code: -32603, message: 'No such file or directory (os error 2)' }, method);
    },
  });
  function record(id: string, fields: Record<string, unknown> = {}) {
    entries.get(registry)!.push(file(id + '.json'));
    files.set(`${registry}/${id}.json`, base64(JSON.stringify({ ...link(id), ...fields })));
  }
  return { client, entries, files, symlinks, metadataReads, reads, record,
    read: (signal?: AbortSignal) => readCodexExecLinks(client, workspace, claudeId, signal) };
}

test('reads one linked conversation across exec resume with visible native inputs, replies and tool results', async () => {
  const f = fixture();
  const id = randomUUID(), first = randomUUID(), resumed = randomUUID();
  f.record(id, { lastTurnId: first });
  f.files.set(transcript(id), base64(meta(id) + event('task_started', { turn_id: first })
    + line('response_item', { type: 'message', role: 'user', content: [{ text: 'injected workspace instructions' }] })
    + event('user_message', { message: '检查第一轮\n保留换行' })
    + line('response_item', { type: 'function_call', call_id: 'call', name: 'lookup', arguments: '{"n":1}' })
    + line('response_item', { type: 'function_call_output', call_id: 'call', output: 'found' })
    + event('user_message', { message: '补充条件' })
    + event('task_complete', { turn_id: first, last_agent_message: '第一轮完成' })
    + turn(resumed, '继续第二轮') + '{"type":"event_msg","payload":'));

  const agents = await f.read();
  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.deepEqual([agent.threadId, agent.parentThreadId, agent.depth, agent.startedAt], [id, claudeId, 1, startedAt]);
  assert.deepEqual(agent.turns.map(t => [t.id, t.status]), [[first, 'completed'], [resumed, 'running']]);
  const [initial, next] = agent.turns;
  const visible = (t: typeof initial) => t.items.map(item => item.type === 'agent_message' ? item.text : item.type);
  assert.deepEqual(visible(initial), ['用户：\n\n检查第一轮\n保留换行', 'mcp_tool_call', '用户：\n\n补充条件', '第一轮完成']);
  assert.deepEqual(visible(next), ['用户：\n\n继续第二轮']);
  assert.equal(new Set(initial.items.map(item => item.id)).size, initial.items.length);
  const tool = initial.items[1];
  assert.ok(tool.type === 'mcp_tool_call');
  assert.equal(tool.result?.structured_content, 'found');
});

test('validates the v1 fields, parent and record filename before requesting any transcript', async () => {
  const f = fixture();
  const invalidFields = [
    { version: 2 }, { claudeSessionId: randomUUID() }, { claudeSessionId: null }, { codexSessionId: randomUUID() },
    { startedAt: 'yesterday' }, { lastTurnId: 'invalid' }, { endedAt: 123 },
    { transcriptPath: '../native.jsonl' }, { transcriptPath: '/native/../outside/rollout.jsonl' },
    { transcriptPath: '/native/rollout.json' }, { transcriptPath: '/native/rollout\0.jsonl' },
  ];
  for (const fields of invalidFields) f.record(randomUUID(), fields);
  const malformed = randomUUID();
  f.record(malformed);
  f.files.set(`${registry}/${malformed}.json`, base64('{"version":'));
  const valid = randomUUID(), nativePath = '/absolute/native/rollout.jsonl';
  f.record(valid, { transcriptPath: nativePath, endedAt: startedAt });
  f.files.set(nativePath, base64(meta(valid)));

  const agents = await f.read();
  assert.deepEqual(agents.map(agent => [agent.threadId, agent.turns]), [[valid, []]]);
  assert.deepEqual(f.metadataReads.filter(path => !path.startsWith(workspace)), [nativePath]);
  assert.deepEqual(f.reads.filter(path => !path.startsWith(registry + '/')), [nativePath]);
});

test('only reads regular UUID.json entries from the workspace registry', async () => {
  const f = fixture(), name = randomUUID() + '.json';
  f.entries.set(registry, [file('../' + name), file('/outside/' + name), file('temp.json'), file(name + '.tmp'),
    directory(name), { fileName: name, isFile: false, isDirectory: false }]);
  assert.deepEqual(await f.read(), []);
  assert.deepEqual(f.reads, []);
});

test('rejects linked registry directories, records and transcript files even when the listing reports their target type', async () => {
  const f = fixture(), id = randomUUID();
  f.record(id);
  f.files.set(transcript(id), base64(meta(id)));
  const recordPath = `${registry}/${id}.json`;
  for (const path of [workspace, workspace + '/.cocell', registry, recordPath, transcript(id)]) {
    f.reads.length = 0;
    f.symlinks.add(path);
    assert.deepEqual(await f.read(), []);
    assert.deepEqual(f.reads, path === transcript(id) ? [recordPath] : []);
    f.symlinks.delete(path);
  }
});

test('an observed session end without a native terminal event leaves that turn unknown across a later resume', async () => {
  const f = fixture(), id = randomUUID(), first = randomUUID(), resumed = randomUUID();
  f.record(id, { endedAt: '2026-12-08T12:01:00.000Z', lastTurnId: first });
  const later = turn(resumed, 'resume').replaceAll(startedAt, '2026-12-08T12:02:00.000Z');
  f.files.set(transcript(id), base64(meta(id) + turn(first, 'original') + later));
  const [agent] = await f.read();
  assert.deepEqual(agent.turns.map(t => [t.id, t.status]), [[first, 'unknown'], [resumed, 'running']]);
});

test('rejects invalid lookup inputs before I/O and bounds the number of records per read', async t => {
  const f = fixture();
  const request = t.mock.method(f.client, 'request');
  for (const [cwd, parent] of [['relative', claudeId], [workspace + '/../other', claudeId], [workspace, 'invalid']]) {
    assert.deepEqual(await readCodexExecLinks(f.client, cwd, parent), []);
  }
  assert.equal(request.mock.callCount(), 0);
  f.entries.set(registry, Array.from({ length: 1025 }, () => file(randomUUID() + '.json')));
  await assert.rejects(f.read(), /1024/);
  assert.deepEqual(f.reads, []);
});

test('missing files, corrupt JSONL and mismatched session_meta are isolated to their links', async () => {
  const f = fixture();
  f.entries.delete(registry);
  assert.deepEqual(await f.read(), []);
  f.entries.set(registry, [file(randomUUID() + '.json')]);
  f.record(randomUUID()); // Transcript disappeared after the hook wrote its record.
  for (const badHeader of [meta(randomUUID()), line('event_msg', { id: 'not metadata' }), '{"type":"session_meta"']) {
    const id = randomUUID();
    f.record(id);
    f.files.set(transcript(id), base64(badHeader + turn(randomUUID(), 'unrelated text')));
  }
  const corrupt = randomUUID();
  f.record(corrupt);
  f.files.set(transcript(corrupt), base64(meta(corrupt) + 'broken complete line\n'));
  const valid = randomUUID();
  f.record(valid);
  f.files.set(transcript(valid), base64(meta(valid) + turn(randomUUID(), 'still available')
    + JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })));
  const agents = await f.read();
  assert.deepEqual(agents.map(agent => [agent.threadId, agent.turns[0].status]), [[valid, 'running']]);
});

test('rejects otherwise valid records and transcripts one decoded byte above 64 MiB', async () => {
  const f = fixture();
  const oversized = (content: string) => {
    const spaces = 64 * 1024 * 1024 + 1 - Buffer.byteLength(content);
    return 'ICAg'.repeat(Math.floor(spaces / 3)) + base64(' '.repeat(spaces % 3) + content);
  };
  const largeRecord = randomUUID(), largeTranscript = randomUUID();
  f.record(largeRecord);
  f.files.set(`${registry}/${largeRecord}.json`, oversized(JSON.stringify(link(largeRecord))));
  f.record(largeTranscript);
  f.files.set(transcript(largeTranscript), oversized(meta(largeTranscript) + turn(randomUUID(), 'oversized')));
  assert.deepEqual(await f.read(), []);
  assert.ok(!f.metadataReads.includes(transcript(largeRecord)));
  assert.ok(!f.reads.includes(transcript(largeRecord)));
  assert.ok(f.reads.includes(transcript(largeTranscript)));
});

test('propagates transport failures and stops in-flight reads on cancellation', async t => {
  const f = fixture();
  const offline = new Error('App Server WebSocket closed');
  const request = t.mock.method(f.client, 'request', async () => { throw offline; });
  await assert.rejects(f.read(), offline);
  const controller = new AbortController();
  const cancelled = new Error('read cancelled');
  request.mock.mockImplementation(async () => {
    controller.abort(cancelled);
    return new Promise<never>(() => {});
  });
  await assert.rejects(f.read(controller.signal), cancelled);
  await assert.rejects(f.read(controller.signal), cancelled);
  assert.equal(request.mock.callCount(), 2);
});

test('Cellbox reads the bound Claude thread through its own Sandbox App Server', async () => {
  const f = fixture(), id = randomUUID();
  f.record(id);
  f.files.set(transcript(id), base64(meta(id)));
  const boxes: string[] = [];
  const reader = { async read<T>(box: string, action: (client: CodexAppServerClient) => Promise<T>) {
    boxes.push(box);
    return action(f.client);
  } } as AppServerReader;
  const runtime = new ContainerCodexRuntime({ appServerReader: reader } as ContainerRuntimeOptions);
  const session = { id: randomUUID(), threadId: claudeId, agentKind: 'claude-code', settings: { workingDirectory: workspace },
    sandbox: { id: 'claude-box' } } as Session;
  assert.deepEqual((await runtime.externalSubagents(session)).map(child => child.threadId), [id]);
  assert.deepEqual(await runtime.externalSubagents({ ...session, agentKind: 'codex' }), []);
  assert.deepEqual(await runtime.externalSubagents({ ...session, sandbox: undefined }), []);
  assert.deepEqual(boxes, ['claude-box']);
});

test('the Claude binding client reads the native ID and surfaces missing, malformed and failed responses', async t => {
  const webId = randomUUID();
  const claude = new ClaudeBoxClient(async () => ({ url: 'http://box.test', headers: {} }));
  let response = Response.json({ threadId: claudeId });
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(String(url), `http://box.test/sessions/${webId}/binding`);
    assert.equal(init?.method ?? 'GET', 'GET');
    return response;
  });
  const read = () => claude.binding('box', webId);
  assert.deepEqual(await read(), { threadId: claudeId });
  response = Response.json({ threadId: null });
  assert.deepEqual(await read(), { threadId: null });
  response = Response.json({ error: '会话不存在' }, { status: 404 });
  await assert.rejects(read(), { status: 404, message: '会话不存在' });
  response = Response.json({ error: '宿主暂不可用' }, { status: 500 });
  await assert.rejects(read(), { status: 502 });
  for (const malformed of [Response.json({}), Response.json({ threadId: 'invalid' }), new Response('invalid JSON')]) {
    response = malformed;
    await assert.rejects(read(), { status: 502 });
  }
});

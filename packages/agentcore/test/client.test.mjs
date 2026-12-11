import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { AppServerEventAdapter, CodexAppServerClient } from '../src/index.mjs';
const fake = fileURLToPath(new URL('./fake-server.mjs', import.meta.url));
const open = () => CodexAppServerClient.spawn({ command: process.execPath, args: [fake], requestTimeoutMs: 2000 });
test('borrowed transport isolates concurrent threads and survives observer close and reuse', async () => {
 const { Codex } = await import('../src/index.mjs');
 const client = await open();
 const first = new Codex({ appServerClient: client });
 const second = new Codex({ appServerClient: client });
 const collect = async (codex, id) => {
  const events = [];
  for await (const event of (await codex.resumeThread(id).runStreamed('hello')).events) events.push(event);
  assert.equal(events[0].thread_id, id);
  assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
  assert.equal(events.filter(event => event.type === 'item.updated').length, 1);
 };
 try {
  // Suspend one observer after subscription; closing it must not close the
  // shared socket or submit its prompt when iteration resumes.
  const abandoned = (await first.resumeThread('abandoned').runStreamed('hello')).events;
  assert.equal((await abandoned.next()).value.type, 'thread.started');
  await first.close();
  await assert.rejects(abandoned.next(), /observer is closed/);
  await Promise.all([collect(second, 'thread-a'), collect(second, 'thread-b')]);
  await collect(second, 'thread-a');
  await second.close();
  assert.deepEqual(await client.request('echo', { alive: true }), { alive: true });
  assert.equal(client.listenerCount('notification'), 0);
 } finally { await first.close(); await second.close(); await client.close(); }
});
test('WebSocket close waits for peer acknowledgement and concurrent callers share completion', async () => {
 const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
 const received = gate(), acknowledge = gate();
 const server = createServer();
 let peer;
 server.on('upgrade', (request, socket) => {
  peer = socket;
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.once('data', () => { received.resolve(); void acknowledge.promise.then(() => socket.end(Buffer.from([0x88, 2, 3, 232]))); });
 });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const client = new CodexAppServerClient();
 client.socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
 try {
  await new Promise((resolve, reject) => { client.socket.addEventListener('open', resolve, { once: true }); client.socket.addEventListener('error', reject, { once: true }); });
  let finished = false;
  const first = client.close(); first.then(() => { finished = true; });
  assert.equal(client.close(), first);
  await received.promise; assert.equal(finished, false);
  acknowledge.resolve(); await first;
  assert.equal(client.socket.readyState, WebSocket.CLOSED);
 } finally { acknowledge.resolve(); peer?.destroy(); await client.close(); await new Promise(resolve => server.close(resolve)); }
});
test('concurrent request correlation, early notifications, server request replies', async () => {
 const client = await open();
 try {
  const stream = client.events();
  assert.deepEqual(await Promise.all([client.request('echo', { v: 1 }), client.request('echo', { v: 2 })]), [{ v: 1 }, { v: 2 }]);
  await client.request('burst');
  assert.equal((await stream.next()).value.params.value, 1);
  client.on('request', message => client.respond(message.id, { accepted: true }));
  await client.request('serverRequest');
  assert.deepEqual((await stream.next()).value.params.result, { accepted: true });
  const waiting = stream.next();
  await client.close();
  assert.equal((await waiting).done, true);
 } finally { await client.close(); }
});
test('exit rejects pending requests and wakes event readers', async () => {
 const client = await open();
 const stream = client.events();
 const read = assert.rejects(stream.next(), /exited|output closed/);
 await assert.rejects(client.request('die'), /exited|output closed/);
 await read;
 await client.close();
});
test('default unhandled server request gets explicit error without hanging', async () => {
 const client = await open();
 try {
  const stream = client.events(); await client.request('serverRequest');
  assert.equal((await stream.next()).value.params.error.code, -32601);
  await stream.return();
 } finally { await client.close(); }
});
test('adapter keeps delta snapshots immutable and emits compaction events', () => {
 const adapter = new AppServerEventAdapter();
 const first = adapter.accept({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'a', text: '' } } })[0];
 const delta = adapter.accept({ method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'hi' } })[0];
 assert.equal(first.item.text, ''); assert.equal(delta.item.text, 'hi');
 assert.deepEqual(adapter.accept({ method: 'item/completed', params: { item: { type: 'contextCompaction', id: 'c' } } }), [{ type: 'item.completed', item: { id: 'c', type: 'context_compaction', status: 'completed' } }]);
 assert.deepEqual(adapter.accept({ method: 'turn/completed', params: { turn: { status: 'interrupted' } } })[0],
  { type: 'turn.failed', cancelled: true, error: { message: 'Turn interrupted' } });
 assert.deepEqual(adapter.accept({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'model error' } } } })[0],
  { type: 'turn.failed', error: { message: 'model error' } });
});
test('native stdio initialize smoke (installed Codex, no model request)', { skip: spawnSync('codex', ['--version']).status !== 0 }, async () => {
 const client = await CodexAppServerClient.spawn({ requestTimeoutMs: 10_000 });
 try { const result = await client.request('model/list', { limit: 1 }); assert.ok(Array.isArray(result.data)); }
 finally { await client.close(); }
});
test('facade captures events arriving before turn/start response and resumes same thread', async () => {
 const { Codex } = await import('../src/index.mjs');
 const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
 const { tmpdir } = await import('node:os');
 const { join } = await import('node:path');
 const directory = await mkdtemp(join(tmpdir(), 'agentcore-'));
 const command = join(directory, 'codex');
 await writeFile(command, `#!${process.execPath}\nimport(${JSON.stringify(new URL('./fake-server.mjs', import.meta.url).href)});\n`);
 await chmod(command, 0o700);
 const codex = new Codex({ codexPathOverride: command });
 try {
  const thread = codex.startThread();
  const events = [];
  for await (const event of (await thread.runStreamed('hello')).events) events.push(event);
  assert.equal(thread.id, 'thread-1');
  assert.deepEqual(events.map(event => event.type), ['thread.started', 'turn.started', 'item.started', 'item.updated', 'item.completed', 'turn.completed']);
  const resumed = codex.resumeThread(thread.id);
  for await (const event of (await resumed.runStreamed([{ type: 'local_image', path: '/tmp/example.png' }])).events) {}
  assert.equal(resumed.id, thread.id);
 } finally { await codex.close(); await rm(directory, { recursive: true, force: true }); }
});
test('native async questions survive live events and history conversion', () => {
 const adapter = new AppServerEventAdapter();
 const native = { type: 'agentMessage', id: 'call_native', text: '继续吗？', delivery: 'async', questions: [{ title: '继续吗？', options: ['继续', '停止'] }] };
 const event = adapter.accept({ method: 'item/completed', params: { item: native } })[0];
 assert.equal(event.item.delivery, 'async');
 assert.deepEqual(event.item.questions, native.questions);
 assert.deepEqual(new AppServerEventAdapter().convert(native), event.item);
});
test('resuming an existing thread applies the current model to the next turn', async () => {
 const { Codex } = await import('../src/index.mjs');
 const { mkdtemp, writeFile, readFile, chmod, rm } = await import('node:fs/promises');
 const { tmpdir } = await import('node:os');
 const { join } = await import('node:path');
 const directory = await mkdtemp(join(tmpdir(), 'agentcore-model-'));
 const command = join(directory, 'codex'), log = join(directory, 'requests.jsonl');
 await writeFile(command, `#!${process.execPath}\nimport(${JSON.stringify(new URL('./fake-server.mjs', import.meta.url).href)});\n`);
 await chmod(command, 0o700);
 const codex = new Codex({ codexPathOverride: command, env: { ...process.env, AGENTCORE_TEST_REQUEST_LOG: log } });
 try {
  const first = codex.startThread({ model: 'first-model' });
  for await (const event of (await first.runStreamed('first')).events) {}
  const resumed = codex.resumeThread(first.id, { model: 'corrected-model' });
  for await (const event of (await resumed.runStreamed('next')).events) {}
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.filter(call => call.method === 'turn/start').map(call => call.params.model), ['first-model', 'corrected-model']);
  assert.equal(calls.find(call => call.method === 'thread/resume').params.threadId, first.id);
 } finally { await codex.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a rejected WebSocket upgrade preserves its connection error and closes without waiting for peer acknowledgement', async () => {
 const server = createServer((_request, response) => { response.writeHead(502); response.end('upstream unavailable'); });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const start = Date.now();
 try {
  await assert.rejects(CodexAppServerClient.spawn({ url: `ws://127.0.0.1:${server.address().port}`, requestTimeoutMs: 2000 }), /WebSocket connection failed/);
  assert(Date.now() - start < 2000, 'Failed upgrade waited for a nonexistent WebSocket close acknowledgement');
 } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('provider mismatch rejects before starting a turn and leaves the original thread usable', async t => {
 const { Codex } = await import('../src/index.mjs');
 const client = new CodexAppServerClient();
 const calls = [];
 t.mock.method(client, 'request', async (method, params) => {
  calls.push({ method, params });
  return { thread: { id: params.threadId }, modelProvider: 'legacy' };
 });
 t.mock.method(client, 'turnStart', async params => {
  calls.push({ method: 'turn/start', params });
  client.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn', status: 'completed' } } });
  return { turn: { id: 'turn' } };
 });
 const codex = new Codex({ appServerClient: client });
 const options = { model: 'gpt-example', modelProvider: 'session_provider', providerConfig: { 'model_providers.session_provider': { base_url: 'http://gateway/session/v1' } } };
 try {
  const thread = codex.resumeThread('legacy-history', options);
  const { events } = await thread.runStreamed('should not be sent');
  await assert.rejects(events.next(), {
   name: 'CodexThreadProviderMismatchError', code: 'CODEX_THREAD_PROVIDER_MISMATCH',
   threadId: 'legacy-history', expectedProvider: 'session_provider', actualProvider: 'legacy',
   message: /"legacy-history".*"session_provider".*"legacy"/,
  });
  assert.deepEqual(calls.map(call => call.method), ['thread/resume']);
  assert.equal(calls[0].params.threadId, 'legacy-history');
  assert.equal(calls[0].params.config['model_providers.session_provider'].base_url, 'http://gateway/session/v1');
  assert.equal(thread.id, 'legacy-history');
  assert.equal(client.listenerCount('notification'), 0);
  calls.length = 0;
  const sameProvider = codex.resumeThread(thread.id, { modelProvider: 'legacy', model: 'next-model' });
  for await (const _ of (await sameProvider.runStreamed('again')).events) {}
  assert.deepEqual(calls.map(call => call.method), ['thread/resume', 'turn/start']);
  assert.equal(calls[1].params.model, 'next-model');
  assert.equal(calls[1].params.threadId, 'legacy-history');
 } finally { await codex.close(); await client.close(); }
});

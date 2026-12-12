import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { AppServerReader } from '../execution/app-server-reader.js';
import { startClaudeAcpHost } from '../../deploy/box-wrap/acp/server.mjs';
import { ClaudeBoxClient } from '../execution/claude-box.js';
import { RuntimeLog } from '../infra/diagnostics/runtime-log.js';
import type { TakeoverRequest } from '../../protocol/takeover.js';
import type { Project, Session } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { installTakeover, runTakeover } from './takeover.js';

test('operator CLI observes without waking, yields on contention and continues the same daemon history', async t => {
  await mkdir('tmp', { recursive: true });
  const home = await mkdtemp(resolve('tmp/takeover-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projectId = randomUUID(), id = randomUUID(), threadId = randomUUID(), token = randomUUID();
  const sandbox = { id: 'box', generation: 1, status: 'ready' } as const;
  const session = { projectId, id, threadId, sandbox, settings: { executionMode: 'sandbox' } } as Session;
  const daemon = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(daemon, 'listening');
  const methods: string[] = [];
  const turns = [{ id: 'first', status: 'completed', items: [{ type: 'agentMessage', text: 'private' }] }];
  let conflict: 'thread/read' | 'thread/resume' | undefined;
  let paused = true, wrongHistory = false;
  daemon.on('connection', socket => socket.on('message', raw => {
    const { method, params, id } = JSON.parse(raw.toString());
    if (method === 'initialized') return;
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }));
    if (method === 'initialize') return reply({});
    methods.push(method);
    assert.equal(params.threadId, threadId);
    if (method === conflict)
      return socket.send(JSON.stringify({ id, error: { code: -32600, message: 'active writer' } }));
    if (method === 'turn/start') {
      turns.push({ id: 'second', status: 'inProgress', items: params.input });
      return reply({ turn: turns.at(-1) });
    }
    assert.ok(['thread/read', 'thread/resume'].includes(method));
    if (method === 'thread/read') assert.equal(params.includeTurns, true);
    reply({ thread: { id: threadId, status: { type: 'idle' }, turns: wrongHistory && method === 'thread/resume' ? [] : turns } });
  }));
  const port = (daemon.address() as { port: number }).port;
  const reader = new AppServerReader(async boxId => {
    assert.equal(boxId, sandbox.id);
    return { url: 'ws://127.0.0.1:' + port };
  }, error => assert.fail(String(error)));
  t.after(async () => { await reader.close(); daemon.close(); });
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 409 : 500));
  installTakeover(app, token, (p, s, request, signal) => runTakeover(p, s, request, signal, {
    lookup: async () => ({ session, project: { id: projectId, sandbox } as Project }),
    observe: async box => ({ ...box, status: paused ? 'paused' : 'ready' }), reader,
  }));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  // A Box operator may have no Host execution installation at all.
  const noHost = join(home, 'no-host.mjs');
  await writeFile(noHost, `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.endsWith('/connector-execution.ts')) throw Error('Unexpected Host binding path');
      return next(specifier, context);
    } });
  `);
  const cli = async (command: string, ...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ['--import', noHost, 'scripts/cocell.ts', command, projectId, id, ...args], { timeout: 8000, env: { PATH: process.env.PATH, HOME: home,
      CODEX_HOME: home, COCELL_ACCESS_TOKEN: token, COCELL_SERVER_URL: origin } })).stdout);
  assert.equal((await fetch(origin + '/api/projects/' + projectId + '/sessions/' + id + '/takeover')).status, 403);
  await assert.rejects(cli('takeover-kill', '--expected', 'a'.repeat(64), '--reason', 'stuck'), /--force/);
  assert.equal((await cli('takeover-status')).occupancy, 'unknown');
  assert.deepEqual(methods, []);
  paused = false;
  const status = await cli('takeover-status');
  assert.deepEqual(methods, ['thread/read']);
  assert.equal(JSON.stringify(status).includes('private'), false);
  await assert.rejects(cli('takeover-kill', '--force', '--expected', status.snapshot, '--reason', 'stuck'), /共享 daemon/);
  assert.equal(methods.pop(), 'thread/read');
  const local = (...args: string[]) => cli('takeover', '--to', 'local', ...args);
  const take = () => cli('takeover', '--to', 'client', '--prompt', 'continue');
  turns[0].status = 'inProgress';
  await assert.rejects(take(), /first/);
  await assert.rejects(local('--prompt', 'continue'), /HTTP 409.*first/);
  assert.deepEqual(methods, ['thread/read', 'thread/read', 'thread/read']);
  turns[0].status = 'completed';
  for (const method of ['thread/read', 'thread/resume'] as const) {
    conflict = method;
    await assert.rejects(local(), /HTTP 409.*active writer/);
  }
  conflict = undefined;
  wrongHistory = true;
  await assert.rejects(take(), /历史/);
  wrongHistory = false;
  // A Host claim with the same native ID belongs to another project.
  const bindings = join(home, '.config', 'cocell', 'execution', 'bindings');
  await mkdir(bindings, { recursive: true });
  const file = join(bindings, 'codex-' + threadId + '.json');
  const claim = JSON.stringify({ kind: 'codex', nativeId: threadId, projectId: randomUUID(), sessionId: randomUUID() });
  await writeFile(file, claim, { mode: 0o600 });
  const resumed = await local();
  assert.equal(resumed.to, 'local');
  assert.equal(resumed.boxId, sandbox.id);
  assert.equal(resumed.threadId, threadId);
  assert.equal(resumed.occupancy, 'idle');
  const continued = await local('--expected', resumed.snapshot, '--prompt', 'continue');
  assert.equal(continued.submittedTurnId, 'second');
  assert.equal(continued.threadId, threadId);
  assert.equal(await readFile(file, 'utf8'), claim);
  assert.deepEqual(methods.slice(-7), ['thread/read', 'thread/resume', 'thread/read',
    'thread/read', 'thread/resume', 'thread/read', 'turn/start']);
  assert.equal(turns[1].items[0].text, 'continue');
  assert.equal(methods.filter(m => m === 'turn/start').length, 1);
  assert.equal((await cli('takeover-status')).lastTurn.id, 'second');
});

test('Claude ACP loads the original transcript and only kills the observed active worker', async t => {
  await mkdir('tmp', { recursive: true });
  const root = await mkdtemp(resolve('tmp/acp-takeover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'claude-acp'), command = join(root, 'worker.mjs');
  const id = randomUUID(), native = randomUUID(), projectId = randomUUID(), takeoverToken = randomUUID();
  const transcript = join(root, 'claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(directory);
  await mkdir(transcript, { recursive: true });
  await writeFile(join(transcript, native + '.jsonl'), JSON.stringify({ sessionId: native, uuid: randomUUID(), type: 'user' }) + '\n');
  await writeFile(join(directory, id + '.json'), JSON.stringify({ id, threadId: native, cwd: root,
    turns: [{ id: randomUUID(), prompt: 'earlier', items: [], status: 'completed' }] }));
  await writeFile(command, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line);
  appendFileSync('calls', method + ' ' + params.sessionId + '\\n');
  if (method !== 'session/prompt') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
});`, { mode: 0o700 });
  const host = await startClaudeAcpHost({ directory, workspace: root, agentHome: root, command, port: 0, takeoverToken });
  t.after(() => host.close());
  const url = 'http://127.0.0.1:' + host.port;
  const claude = new ClaudeBoxClient(async () => ({ url, headers: { 'x-cocell-takeover': takeoverToken } }));
  const session = { projectId, id, threadId: id, settings: { workingDirectory: root, executionMode: 'sandbox' },
    agentKind: 'claude-code' } as Session;
  const project = { id: projectId, sandbox: { id: 'box', generation: 1, status: 'ready' } } as Project;
  const logger = new RuntimeLog({ directory: join(root, 'logs') });
  const run = (request: TakeoverRequest) => runTakeover(projectId, id, request, AbortSignal.timeout(5000), {
    lookup: async () => ({ session, project }), observe: async box => box, claude, logger,
    model: async () => ({ model: 'test', modelEntryId: 'test', channelId: 'test', endpoint: 'http://localhost', apiKey: 'model-secret' }),
  });
  const status = () => run({ action: 'status' });
  const kill = (expected: string) => run({ action: 'kill', force: true, expected, reason: 'Bearer private-reason' });
  const idle = await status();
  assert.equal(idle.threadId, native);
  const registry = join(root, 'claude/sessions');
  await mkdir(registry);
  const terminal = join(registry, process.pid + '.json');
  await writeFile(terminal, JSON.stringify({ pid: process.pid, sessionId: native }));
  await assert.rejects(run({ action: 'takeover', to: 'client' }), /会话占用/);
  await rm(terminal);
  const loaded = await run({ action: 'takeover', to: 'local' });
  assert.match(await readFile(join(root, 'calls'), 'utf8'), new RegExp('session/load ' + native));
  const accepted = await run({ action: 'takeover', to: 'client', expected: loaded.snapshot, prompt: 'private-prompt' });
  let busy = await status();
  for (let i = 0; !busy.killable && i < 50; i++) {
    await new Promise(done => setTimeout(done, 20));
    busy = await status();
  }
  assert.equal(busy.killable, true);
  assert.equal(busy.lastTurn?.id, accepted.submittedTurnId);
  await assert.rejects(run({ action: 'takeover', to: 'client' }), new RegExp(accepted.submittedTurnId!));
  await assert.rejects(kill(idle.snapshot!), /快照/);
  assert.equal((await fetch(url + '/sessions/' + id + '/kill-writer', { method: 'POST', body: '{}' })).status, 403);
  const direct = new ClaudeBoxClient(async () => ({ url, headers: {} }));
  assert.equal((await direct.writerState('box', id, AbortSignal.timeout(2000))).killable, false);
  project.sandbox!.generation = 2;
  await assert.rejects(kill(busy.snapshot!), /快照/);
  project.sandbox!.generation = 1;
  await assert.rejects(claude.killWriter('box', id, { ...busy, threadId: native, writer: randomUUID() }, AbortSignal.timeout(2000)), /快照/);
  assert.equal((await status()).snapshot, busy.snapshot);
  const stopped = await kill(busy.snapshot!);
  assert.equal(stopped.writerExited, true);
  assert.equal(stopped.occupancy, 'idle');
  await assert.rejects(kill(busy.snapshot!), /快照/);
  const log = await readFile(join(root, 'logs/runtime-' + new Date().toISOString().slice(0, 10) + '.jsonl'), 'utf8');
  assert.match(log, /"outcome":"intent"/);
  assert.match(log, /"outcome":"exited"/);
  assert.doesNotMatch(log, /private-reason|private-prompt|model-secret/);
});

test('isolated Codex daemon retains first answer across clients with a loopback Responses provider', { timeout: 30000 }, async t => {
  await mkdir('tmp', { recursive: true });
  const home = await mkdtemp(resolve('tmp/codex-takeover-'));
  const marker = randomUUID();
  const requests: string[] = [];
  const provider = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') return res.writeHead(404).end();
    let data = '';
    for await (const chunk of req) data += chunk;
    const index = requests.push(data);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'r' + index } },
      { type: 'response.output_item.done', item: { id: 'i' + index, type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: index === 1 ? marker : 'continued' }] } },
      { type: 'response.completed', response: { id: 'r' + index, status: 'completed' } },
    ]) res.write('data: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  t.after(async () => { provider.close(); await rm(home, { recursive: true, force: true }); });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert(address && typeof address === 'object');
  await writeFile(join(home, 'config.toml'), `model_provider="mock"
model="gpt-5"
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${address.port}/v1"
wire_api="responses"
`);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const endpoint = reservation.address();
  assert(endpoint && typeof endpoint === 'object');
  await new Promise<void>(done => reservation.close(() => done()));
  const url = 'ws://127.0.0.1:' + endpoint.port;
  const daemon = spawn(resolve('node_modules/.bin/codex'), ['app-server', '--listen', url], {
    cwd: home, env: { PATH: process.env.PATH, CODEX_HOME: home, HOME: home }, stdio: 'ignore',
  });
  const connect = () => new AppServerReader(async () => ({ url }), error => assert.fail(String(error)));
  let reader = connect();
  const signal = AbortSignal.timeout(20000);
  try {
    await reader.waitUntilReady('box', signal, 8000);
    const threadId = await reader.read('box', async client => {
      const { thread } = await client.request('thread/start', { cwd: home, sandbox: 'read-only', approvalPolicy: 'never', modelProvider: 'mock' });
      await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'first' }] });
      return thread.id;
    }, signal);
    const waitCompleted = async (count: number) => {
      for (;;) {
        await new Promise(done => setTimeout(done, 100));
        const { thread } = await reader.read('box', c => c.request('thread/read', { threadId, includeTurns: true }), signal);
        if (thread.turns.length < count || thread.turns.at(-1).status === 'inProgress') continue;
        assert.equal(thread.turns.length, count);
        assert.equal(thread.turns.at(-1).status, 'completed');
        return thread.turns.at(-1).id;
      }
    };
    await waitCompleted(1);
    await reader.close();
    reader = connect();
    const session = { projectId: 'p', id: 's', threadId, settings: { executionMode: 'sandbox', workingDirectory: home } } as Session;
    const project = { id: 'p', sandbox: { id: 'box', status: 'ready' } } as Project;
    const local = (request: TakeoverRequest) => runTakeover('p', 's', request, signal, {
      lookup: async () => ({ session, project }), observe: async box => box, reader,
    });
    const claim = await local({ action: 'takeover', to: 'local' });
    assert.equal(claim.threadId, threadId);
    assert.ok(claim.snapshot);
    assert.equal(requests.length, 1);
    const result = await local({ action: 'takeover', to: 'local', expected: claim.snapshot, prompt: 'continue' });
    assert.equal(await waitCompleted(2), result.submittedTurnId);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].includes(marker));
  } finally {
    await reader.close();
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit');
      daemon.kill('SIGKILL');
      await exited;
    }
  }
});

test('kill fails closed on missing intent log and does not grant or repeat when another writer appears', async t => {
  const projectId = randomUUID(), id = randomUUID(), threadId = randomUUID();
  const session = { projectId, id, threadId: id, agentKind: 'claude-code', settings: { executionMode: 'sandbox' } } as Session;
  const project = { id: projectId, sandbox: { id: 'box', status: 'ready', generation: 1 } } as Project;
  const worker = () => ({ threadId, writer: randomUUID(), occupancy: 'busy', killable: true,
    lastTurn: { id: randomUUID(), status: 'running' } });
  const first = worker(), second = worker();
  let kills = 0;
  const claude = new ClaudeBoxClient(async () => assert.fail('unexpected fallback'), undefined, undefined, async (_, path) => {
    if (path.endsWith('/writer')) return Response.json(kills ? second : first);
    assert.ok(path.endsWith('/kill-writer'));
    kills++;
    return Response.json({ writerExited: true });
  });
  const logger = new RuntimeLog();
  t.mock.method(logger, 'write', async () => {});
  const log = t.mock.method(logger, 'writeRequired', async () => {});
  const run = (request: TakeoverRequest) => runTakeover(projectId, id, request, AbortSignal.timeout(3000), {
    lookup: async () => ({ session, project }), observe: async box => box, claude, logger,
  });
  const expected = (await run({ action: 'status' })).snapshot!;
  const kill = () => run({ action: 'kill', force: true, reason: 'stuck', expected });
  log.mock.mockImplementationOnce(async () => { throw new Error('log unavailable'); });
  await assert.rejects(kill(), /意图/);
  assert.equal(kills, 0);
  await assert.rejects(kill(), new RegExp('未接管.*' + second.lastTurn.id));
  await assert.rejects(kill(), /快照/);
  assert.equal(kills, 1);
});

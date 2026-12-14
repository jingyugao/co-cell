import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

test('Host session CLI isolates runs, matches the submitted turn and never retries uncertain writes', async t => {
  const projectId = randomUUID();
  const calls: string[] = [];
  const sessions = new Map<string, { engine: string; prompt: string; turnId: string }>();
  const app = new Hono();
  app.use('*', async (c, next) => {
    calls.push(c.req.method + ' ' + c.req.path);
    if (c.req.header('authorization') !== 'Bearer operator') return c.text('Unauthorized', 401);
    await next();
  });
  app.get('/api/projects/:id', c => c.json({ id: projectId, status: 'active', workspaceId: 'ws',
    runtimeType: 'wsl', hostExecution: 'connector', hostRuntime: { status: 'online', engines: ['codex', 'claude-code'] } }));
  app.post('/api/sessions', async c => {
    const input = await c.req.json();
    assert.equal(input.projectId, projectId);
    assert(input.clientRequestId);
    const id = randomUUID();
    sessions.set(id, { engine: input.agentKind, prompt: '', turnId: randomUUID() });
    return c.json({ id, projectId, agentKind: input.agentKind, status: 'idle', threadId: null,
      settings: { executionMode: 'local' }, turns: [] }, 201);
  });
  app.post('/api/sessions/:id/turns', async c => {
    const session = sessions.get(c.req.param('id'))!;
    assert.equal(session.prompt, '');
    const input = await c.req.json();
    assert(input.clientRequestId);
    session.prompt = input.prompt;
    if (session.prompt === 'unknown') return c.json({ error: 'unknown' }, 502);
    return c.json({ turnId: session.turnId }, 202);
  });
  app.get('/api/sessions/:id', c => {
    const id = c.req.param('id');
    const { engine, prompt, turnId } = sessions.get(id)!;
    const turn = { id: randomUUID(), nativeTurnId: turnId, prompt, status: prompt === 'slow' ? 'running' : 'completed',
      items: [{ type: 'agent_message', text: engine + '-' + prompt }] };
    return c.json({ id, projectId, settings: { executionMode: 'local' }, agentKind: engine,
      turns: [turn, { ...turn, id: randomUUID(), nativeTurnId: randomUUID(), items: [{ type: 'agent_message', text: 'wrong' }] }] });
  });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const run = async (input: string, ...args: string[]) => {
    const child = spawn(process.execPath, ['scripts/cocell.ts', 'session', ...args], {
      env: { ...process.env, COCELL_SERVER_URL: 'http://127.0.0.1:' + address.port, COCELL_ACCESS_TOKEN: 'operator' }, timeout: 8000,
    });
    let out = '', err = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stderr.on('data', chunk => err += chunk);
    child.stdin.end(input);
    const [code] = await once(child, 'close');
    return { code, out, err };
  };
  const flags = ['run', projectId, '--stdin', '--engine'];
  assert.equal((await run('   ', ...flags, 'codex')).code, 1);
  assert.equal(calls.length, 0);
  const a = await run('abc', ...flags, 'codex');
  assert.equal(a.code, 0, a.err);
  assert.equal(a.out, 'codex-abc\n');
  const b = await run(a.out, ...flags, 'claude-code', '--json');
  assert.equal(b.code, 0, b.err);
  const { sessionId, turnId, text } = JSON.parse(b.out);
  assert.equal(text, 'claude-code-codex-abc');
  assert.equal(sessions.size, 2);
  assert.equal((await run('', 'result', sessionId, '--turn-id', turnId)).out, text + '\n');
  assert.equal((await run('', 'result', sessionId, '--turn-id', turnId, '--message', 'oops')).code, 1);
  for (const prompt of ['slow', 'unknown']) {
    const result = await run(prompt, ...flags, 'codex', '--timeout-ms', '500');
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert(result.err.includes([...sessions.keys()].at(-1)!));
  }
  assert.equal(calls.filter(call => call.startsWith('POST ')).length, 8);
});

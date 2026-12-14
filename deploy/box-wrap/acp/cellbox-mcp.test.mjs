import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cellboxTools } from './cellbox-mcp.mjs';
import { startClaudeAcpHost } from './server.mjs';

const target = { boxId: 'box-a', cwd: '/remote', cellboxUrl: 'http://127.0.0.1:1' };

test('remote ACP isolates its Claude home and restricts both new and reloaded sessions to configured MCP tools', async t => {
  const root = await mkdtemp(join(tmpdir(), 'remote-acp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace'), directory = join(root, 'state'), command = join(root, 'acp.mjs');
  const localToken = randomUUID(), session = randomUUID(), native = randomUUID();
  await mkdir(workspace);
  await writeFile(command, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const sessionId = '${native}';
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  const config = process.env.CLAUDE_CONFIG_DIR;
  if (method === 'session/new' || method === 'session/load') {
    appendFileSync('calls', JSON.stringify({ method, params, config, home: process.env.HOME }) + '\\n');
  }
  if (method === 'session/prompt') {
    const cwd = process.cwd(), dir = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, sessionId + '.jsonl');
    const parentUuid = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').trim().split('\\n').at(-1)).uuid : null;
    appendFileSync(path, JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid, cwd,
      sessionId, timestamp: new Date().toISOString(), message: { content: params.prompt[0].text } }) + '\\n');
    if (params.prompt[0].text === 'new') {
      appendFileSync('written', 'yes');
      while (!existsSync('release')) await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  const result = method === 'initialize' ? { agentInfo: {
    name: '@agentclientprotocol/claude-agent-acp', version: readFileSync('version', 'utf8'),
  } } : { sessionId };
  if (id) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`, { mode: 0o700 });
  const headers = { authorization: 'Bearer ' + localToken, 'content-type': 'application/json' };
  for (const prompt of ['old-agent', 'new', 'resume']) {
    await writeFile(join(workspace, 'version'), prompt === 'old-agent' ? '0.108.0' : '0.109.0');
    const host = await startClaudeAcpHost({ workspace, directory, command, localToken, port: 0, remote: target });
    try {
      const url = 'http://127.0.0.1:' + host.port + '/sessions/' + session;
      const id = randomUUID();
      const response = await fetch(url + '/turns', { method: 'POST', headers, body: JSON.stringify({ id, cwd: workspace, prompt, instructions: 'project-skill-index' }) });
      assert.equal(response.status, 200);
      if (prompt === 'new') {
        try {
          await t.waitFor(() => readFile(join(workspace, 'written')));
          const active = await (await fetch(url + '?limit=1', { headers })).json();
          assert.deepEqual(active.turns.map(turn => [turn.id, turn.status]), [[id, 'running']]);
          assert.equal(active.status, 'running');
        } finally { await writeFile(join(workspace, 'release'), 'yes'); }
      }
      await t.waitFor(async () => {
        const snapshot = await (await fetch(url, { headers })).json();
        if (prompt === 'old-agent') {
          assert.equal(snapshot.threadId, null);
          assert.equal(snapshot.turns[0].status, 'failed');
          assert.match(snapshot.turns[0].error, /0\.109\.0/);
          return;
        }
        assert.equal(snapshot.threadId, native);
        assert.equal(snapshot.turns.filter(turn => turn.prompt === prompt).length, 1);
        assert.equal(snapshot.turns.find(turn => turn.id === id)?.status, 'completed');
      });
    } finally { await host.close(); }
  }
  const calls = (await readFile(join(workspace, 'calls'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.method), ['session/new', 'session/load']);
  assert.equal(calls[1].params.sessionId, native);
  for (const { params, config, home } of calls) {
    assert.equal(home, directory);
    assert.equal(config, join(directory, '.claude'));
    const options = params._meta.claudeCode.options;
    assert.deepEqual(options.tools, []);
    assert.doesNotMatch(options.systemPrompt, /sandbox_id/);
    assert.match(options.systemPrompt, /project-skill-index/);
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(params.mcpServers.map(s => s.name), ['cocell-user-input', 'cellbox']);
    assert.deepEqual(JSON.parse(params.mcpServers[1].env[0].value), target);
  }
});

test('single Box MCP rejects other targets, traversal and mismatched execution results', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const values = {
      '/proxy/v1/boxes/box-a': { id: 'box-a', phase: 'running', workspace: '/remote', generation: 2 },
      '/proxy/v1/boxes/box-a/execs': { id: 'op', result: { execId: 'exec' } },
      '/proxy/v1/execs/exec': { id: 'exec', operationId: 'op', boxId: 'box-b', state: 'exited', result: { stdout: 'wrong' } },
    };
    res.end(JSON.stringify(values[req.url]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { call } = cellboxTools({ ...target, cellboxUrl: 'http://127.0.0.1:' + server.address().port + '/proxy' });
  const run = args => call({ name: 'command_run', arguments: { command: 'pwd', ...args } });
  await assert.rejects(run({ sandbox_id: 'box-b' }), /Invalid tool arguments/);
  await assert.rejects(run({ boxId: 'box-b' }), /Invalid tool arguments/);
  await assert.rejects(call({ name: 'sandbox_connect', arguments: { sandbox_id: 'current' } }), /Invalid tool arguments/);
  await assert.rejects(call({ name: 'file_write', arguments: { sandbox_id: 'box-b', path: 'x', content: '' } }), /Invalid tool arguments/);
  await assert.rejects(call({ name: 'file_read', arguments: { sandbox_id: null, path: 'x' } }), /Invalid tool arguments/);
  await assert.rejects(call({ name: 'file_read', arguments: { sandbox_id: 'current', path: '../file' } }), /Invalid remote path/);
  assert.deepEqual(requests, []);
  await assert.rejects(run({}), /identity mismatch/);
  assert.deepEqual(requests, ['/proxy/v1/boxes/box-a', '/proxy/v1/boxes/box-a/execs', '/proxy/v1/execs/exec']);
});

test('the three basic OpenSandbox tools use only the bound workspace without model-supplied routing', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    if (req.url.includes('/files?')) return res.end('hello');
    const values = {
      '/v1/boxes/box-a': { id: 'box-a', phase: 'running', workspace: '/remote', generation: 3 },
      '/v1/boxes/box-a/execs': { id: 'op', result: { execId: 'exec' } },
      '/v1/execs/exec': { id: 'exec', boxId: 'box-a', operationId: 'op', state: 'exited', result: { stdout: 'hello', exitCode: 0 } },
    };
    res.end(JSON.stringify(values[req.url]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { tools, call } = cellboxTools({ ...target, cellboxUrl: 'http://127.0.0.1:' + server.address().port });
  assert.deepEqual(tools.map(t => [t.name, t.inputSchema.required]), [
    ['command_run', ['command']], ['file_read', ['path']], ['file_write', ['path', 'content']],
  ]);
  for (const tool of tools) assert.ok(!Object.hasOwn(tool.inputSchema.properties, 'sandbox_id'));
  assert.deepEqual(await call({ name: 'file_write', arguments: { path: 'x', content: 'hello' } }), { status: 'written' });
  for (const args of [{ path: '/remote/x' }, { path: 'x', sandbox_id: 'current' }]) {
    assert.deepEqual(await call({ name: 'file_read', arguments: args }), { path: args.path, content: 'hello' });
  }
  const result = await call({ name: 'command_run', arguments: { command: 'cat x' } });
  assert.equal(result.logs.stdout[0].text, 'hello');
  assert.equal(result.exit_code, 0);
  assert.deepEqual(result.result, []);
  assert.deepEqual(requests, [
    ['PUT', '/v1/boxes/box-a/files?path=x'], ['GET', '/v1/boxes/box-a/files?path=x'], ['GET', '/v1/boxes/box-a/files?path=x'],
    ['GET', '/v1/boxes/box-a'], ['POST', '/v1/boxes/box-a/execs'], ['GET', '/v1/execs/exec'],
  ]);
});

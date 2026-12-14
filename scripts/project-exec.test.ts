import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { installProjectExec, type BoxExec } from '../backend/projects/exec.js';
import { parseExec } from './project-exec.ts';

test('only the prefix belongs to cocell', () => {
  const args = ['exec', '--json', '--timeout-ms', '0', '--', '', '$HOME'];
  assert.deepEqual(parseExec(['x', 'codex', ...args]).input?.argv, args);
  assert.deepEqual(parseExec(['x', '--', 'claude', ...args]).input?.argv, ['claude', ...args]);
  for (const invalid of [['--timeout-ms', '300001', 'claude'], ['--timeout-ms', '0', 'codex'],
    ['exec', 'receipt'], ['--'], ['sh'], ['--request-id', 'bad', '--', 'true']])
    assert.throws(() => parseExec(['x', ...invalid]));
});

test('real CLI, local supervisor and operator Box routes preserve execution identity', async t => {
  await mkdir('tmp', { recursive: true });
  const root = await mkdtemp(resolve('tmp/exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = { id: randomUUID(), name: 'dup', executionMode: 'local', workingDirectory: root };
  const box = { id: randomUUID(), name: 'box', executionMode: 'sandbox', sandbox: { id: 'box1' } };
  const revision = 'f'.repeat(64);
  await mkdir(join(root, 'harness/boxes'), { recursive: true });
  await writeFile(join(root, 'harness/boxes/box1'), revision + '\n');
  const app = new Hono();
  app.get('/api/projects', c => c.json([local, { ...local, id: randomUUID() }, box]));
  app.onError((error, c) => c.json({ error: error.message }, (error as any).status || 500));
  const calls: any[] = [];
  let central = false;
  installProjectExec(app, 'operator', { shared: root, centralRuntime: () => central, project: async () => box,
    client: {
      getBox: async () => ({ id: 'box1', generation: 9, workspace: '/workspace', phase: 'running' }),
      exec: async (_: string, input: any) => {
        calls.push(input);
        if (input.argv[0] === 'lost') throw new Error('sensitive transport detail');
        return { id: 'op' };
      },
      getOperation: async () => ({ id: 'op', status: 'succeeded', result: { execId: 'e' } }),
      getExec: async () => ({ id: 'e', boxId: 'box1', operationId: 'op', state: 'exited',
        result: { stdout: '好'.repeat(30000), stderr: 'extra', exitCode: 0 } }),
    } } as unknown as BoxExec);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await new Promise(done => server.once('listening', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const env = { ...process.env, COCELL_SERVER_URL: 'http://127.0.0.1:' + address.port,
    COCELL_ACCESS_TOKEN: 'operator', COCELL_CONNECTOR_HOME: join(root, 'config') };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, ['scripts/cocell.ts', '--proj', ...args],
    { env, timeout: 8000 }).then(({ stdout }) => JSON.parse(stdout));
  await assert.rejects(run('dup', '--', 'true'), /精确 ID/);
  const requestId = randomUUID();
  const flags = ['--request-id', requestId, '--json'];
  const command = [local.id, ...flags, '--', process.execPath, '-e',
    "require('fs').appendFileSync('count','1'); console.log(process.argv[1], process.env.COCELL_ACCESS_TOKEN)", '$(false)'];
  const results = await Promise.all([run(...command), run(...command)]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].result.stdout, '$(false) undefined\n');
  assert.equal(await readFile(join(root, 'count'), 'utf8'), '1');
  await assert.rejects(run(local.id, ...flags, '--', 'true'), /不同的执行请求/);
  const detached = await run(local.id, '--json', '--detach', '--timeout-ms', '100', '--',
    process.execPath, '-e', 'setTimeout(()=>{},5000)');
  assert.equal(detached.state, 'running');
  const lookup = (target: string, id: string) => run(target, 'exec', 'receipt', '--request-id', id, '--json');
  let timedOut;
  for (let i = 0; i < 10; i++) {
    const result = await lookup(local.id, detached.requestId).catch(error => JSON.parse(error.stdout));
    if (result.state === 'running') continue;
    timedOut = result;
    break;
  }
  assert.equal(timedOut?.result.exitCode, 124);
  const args = ['box', ...flags, 'claude', '-p', 'a b', '--json'];
  const submitted = await run('box', '--detach', ...args.slice(1));
  assert.equal(submitted.operationId, 'op');
  const receipt = await lookup('box', requestId);
  assert.equal(receipt.result.truncated, true);
  assert.equal(receipt.result.stdout, '好'.repeat(21845));
  assert.equal(receipt.result.stderr, '');
  assert.deepEqual(await run(...args), receipt);
  assert.deepEqual(calls, [{ expectedGeneration: 9, cwd: '/workspace', timeoutMs: 30000,
    argv: ['/var/lib/cellbox/shared/harness/versions/' + revision + '/agent-cli/claude', '-p', 'a b', '--json'] }]);
  central = true;
  await assert.rejects(run('box', 'claude', '-p', 'task'), /cocell session run .* --engine claude-code/);
  const lost = ['box', '--json', '--request-id', randomUUID(), '--', 'lost', 'a b'];
  for (let i = 0; i < 2; i++) await assert.rejects(run(...lost), (error: any) =>
    JSON.parse(error.stdout).state === 'unknown' && !error.stderr.includes('sensitive'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].argv, ['lost', 'a b']);

  // Even a loopback operator endpoint must not grant a local shell in remote mode.
  await writeFile(join(env.COCELL_CONNECTOR_HOME, 'remote-boxes.json'), JSON.stringify({
    cellboxUrl: 'http://127.0.0.1:8090', projects: { [local.id]: { boxId: 'box-a', cwd: '/workspace' } },
  }), { mode: 0o600 });
  await assert.rejects(run(local.id, '--json', '--', 'true'), /禁止 --proj 本机执行/);
});

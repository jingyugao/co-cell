import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { decodeCliResult, runCliGateway } from './cli-gateway.mjs';
import { createRelay } from './oauth-relay.mjs';

const input = { tool: 'lark-cli', args: ['--help'], timeoutMs: 3000 };

async function relay(t, tool, launch) {
  const dir = await mkdtemp('/tmp/cocell-runner-test-');
  const socketPath = dir + '/relay.sock';
  const server = createRelay(tool, launch).listen(socketPath);
  await once(server, 'listening');
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  return (body, signal) => new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    request({ socketPath, method: 'POST', path: '/run', agent: false, signal,
      headers: { 'content-type': 'application/json', 'content-length': bytes.length } }, async response => {
      resolve({ status: response.statusCode, bytes: await buffer(response) });
    }).on('error', reject).end(bytes);
  });
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return new URL('http://127.0.0.1:' + server.address().port);
}

async function capture(child) {
  const [stdout, stderr, [exitCode]] = await Promise.all([buffer(child.stdout), buffer(child.stderr), once(child, 'close')]);
  return { stdout, stderr, exitCode };
}

test('CLI round trip matches direct execution for opaque argv, both binary streams and a nonzero exit', async t => {
  const args = ['future-command', '', '汉字 and spaces', '"quotes"', "'quoted'", '$USER', ';', '--', '--unknown', 'a\nb'];
  const fixture = [
    "process.stdout.write(Buffer.from([0xff, 0, 0xfe]));",
    "process.stdout.write(process.argv.slice(1).join('\\0'));",
    "process.stderr.write(Buffer.from([0, 13, 10, 0xff])); process.exitCode = 19;",
  ].join('\n');
  const direct = await capture(spawn(process.execPath, ['-e', fixture, '--', ...args], { env: {} }));
  for (const tool of ['lark-cli', 'meegle']) {
    let options, executable;
    const send = await relay(t, tool, (file, argv, settings) => {
      options = settings; executable = file;
      return spawn(process.execPath, ['-e', fixture, '--', ...argv], settings);
    });
    const origin = await listen(t, async (req, res) => {
      assert.equal(req.url, '/proxy/_cocell/tools/' + tool + '/run');
      const body = JSON.parse(await buffer(req));
      assert.deepEqual(body, { args });
      const result = await send({ ...body, tool, timeoutMs: 3000, ...(tool === 'meegle' && { user: 'fixture' }) });
      res.writeHead(result.status, { 'content-type': 'application/json' }).end(result.bytes);
    });
    const script = 'import {runCliGateway} from ' + JSON.stringify(new URL('./cli-gateway.mjs', import.meta.url).href) +
      '; await runCliGateway(new URL(process.argv[1]), process.argv[2], process.argv.slice(3));';
    assert.deepEqual(await capture(spawn(process.execPath, ['--input-type=module', '-e', script, '--', origin.href, tool, ...args], { env: {} })), direct);
    assert.equal(executable, tool === 'lark-cli' ? '/usr/local/lib/node_modules/@larksuite/cli/bin/lark-cli'
      : '/usr/local/lib/node_modules/@lark-project/meegle/bin/meegle-linux-' + process.arch);
    assert.equal(options.env.USER, tool === 'meegle' ? 'fixture' : undefined);
    assert.equal(options.env.HOME, '/home/debug');
    assert.equal(options.env.PATH, undefined);
    assert.equal(options.env.TMPDIR, options.cwd);
    assert.equal(options.stdio[0], 'ignore');
    await assert.rejects(stat(options.cwd), { code: 'ENOENT' });
  }
});

test('runner rejects wrong tool, caller environment, paths, invalid limits and oversize output', async t => {
  let calls = 0;
  const send = await relay(t, input.tool, (_file, _args, options) => {
    calls++;
    return spawn(process.execPath, ['-e', "process.stdout.write(Buffer.alloc(1024*1024)); process.stderr.write('private');"], options);
  });
  for (const override of [
    { tool: 'meegle', user: 'fixture' }, { tool: 'glab' }, { user: 'other' }, { env: {} }, { cwd: '/tmp' },
    { executable: '/bin/sh' }, { timeoutMs: 30001 }, { args: [null] }, { args: ['bad\0arg'] },
    { args: Array(33).fill('') }, { args: ['汉'.repeat(3000)] },
  ]) assert.equal((await send({ ...input, ...override })).status, 400);
  assert.equal(calls, 0);
  const result = await send(input);
  assert.equal(result.status, 502);
  assert.doesNotMatch(result.bytes.toString(), /private/);
  assert.equal(calls, 1);
});

test('timeout and client disconnect kill the running process without re-execution', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const children = [];
  const send = await relay(t, input.tool, (_file, _args, options) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    children.push(once(child, 'close'));
    if (children.length === 2) started.resolve();
    return child;
  });
  assert.equal((await send({ ...input, timeoutMs: 150 })).status, 504);
  assert.deepEqual(await children[0], [null, 'SIGKILL']);
  const abort = new AbortController();
  const second = send(input, abort.signal);
  await started.promise;
  assert.equal((await send(input)).status, 409);
  abort.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.deepEqual(await children[1], [null, 'SIGKILL']);
  assert.equal(children.length, 2);
});

test('only an explicit rollout skip returns to native execution, malformed or failed responses never retry', async t => {
  const routes = [[204, { 'X-CoCell-Tool': 'native' }], [204], [302, { location: '/' }], [502, {}, 'private'],
    [200, {}, '{"private":'], [200, {}, '{"stdout":"cHJpdmF0ZQ==","exitCode":0}']];
  const origin = await listen(t, (_req, res) => {
    const [status, headers, body] = routes.shift();
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body);
  });
  const send = () => runCliGateway(origin, 'lark-cli', input.args);
  assert.equal(await send(), false);
  for (let i = 0; i < 5; i++) await assert.rejects(send(), error => !error.message.includes('private'));
  assert.equal(routes.length, 0);
  for (const override of [{ stdout: '?' }, { stderr: 'AA' }, { exitCode: 256 }, { extra: true },
    { stdout: Buffer.alloc(1024 * 1024).toString('base64'), stderr: 'AA==' }])
    assert.throws(() => decodeCliResult({ stdout: '', stderr: '', exitCode: 0, ...override }));
});

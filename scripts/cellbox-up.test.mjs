// pnpm build:cli && node --test scripts/cellbox-up.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

const fixture = '/fixture.mjs';
const home = '/home/agent';
const work = home + '/workspace';
const runtime = '/var/lib/cellbox/shared/runtime';
const bundle = resolve(process.env.COCELL_TEST_CLI || 'dist/cocell.mjs');

if (fileURLToPath(import.meta.url) !== fixture) {
  test('packaged CLI requires a bound Box and an acknowledged Gateway before opening engines', t => {
    if (!existsSync(bundle)) return t.skip('Run pnpm build:cli first');
    const args = ['--unshare-all', '--die-with-parent', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
    for (const dir of ['/usr', '/bin', '/lib', '/lib64']) args.push('--ro-bind-try', dir, dir);
    if (!process.getuid?.() || spawnSync('bwrap', [...args, '--', '/bin/true']).status !== 0)
      return t.skip('Requires non-root Linux and bubblewrap');
    const ws = dirname(fileURLToPath(import.meta.resolve('ws')));
    const run = spawnSync('bwrap', [...args, '--clearenv', '--setenv', 'HOME', home, '--setenv', 'PATH', '/native:/usr/bin:/bin',
      '--dir', work, '--dir', runtime + '/connectors', '--dir', '/opt/cellbox/bin',
      '--ro-bind', process.execPath, '/native/node', '--ro-bind', bundle, '/cli.mjs', '--ro-bind', ws, '/node_modules/ws',
      '--ro-bind', resolve('deploy/box-wrap'), '/installer', '--ro-bind', fileURLToPath(import.meta.url), fixture,
      '--chdir', work, '--', '/native/node', fixture], { timeout: 15_000, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  });
} else if (process.argv[2] === 'app-server') {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 4500 });
  server.on('connection', socket => socket.on('message', raw => {
    const { method, id } = JSON.parse(raw.toString());
    if (method === 'initialize') socket.send(JSON.stringify({ id, result: {} }));
  }));
  writeFileSync('/tmp/engine', String(process.pid));
} else {
  const boxId = 'managed-test', ready = '/tmp/ready', revision = 'a'.repeat(64);
  const assets = work + '/.cocell/agent-versions/' + revision + '/assets';
  const env = { ...process.env, CELLBOX_BOX_ID: boxId, CELLBOX_WORKLOAD_READY_FILE: ready };
  const run = (...args) => spawnSync('node', ['/cli.mjs', 'up', ...args], { env, encoding: 'utf8', timeout: 3000 });
  const write = (path, value) => writeFileSync(path, JSON.stringify(value));
  writeFileSync('/native/codex', '#!/bin/sh\nexec node /fixture.mjs "$@"\n', { mode: 0o755 });
  for (const name of ['claude', 'claude-agent-acp']) symlinkSync('/bin/true', '/native/' + name);
  writeFileSync('/opt/cellbox/bin/cellbox-container-agent',
    '#!/bin/sh\n[ "$3" = @connector ] && cat /tmp/slot\n', { mode: 0o755 });
  mkdirSync(assets + '/docs', { recursive: true });
  writeFileSync(assets + '/AGENTS.md', 'test');
  const install = spawnSync('node', ['/installer/apply-agent.mjs', assets, work, home],
    { env: { ...env, COCELL_AGENT_RUNTIME_0: Buffer.from(JSON.stringify({ revision, harnesses: {} })).toString('base64') } });
  assert.equal(install.status, 0);
  write(runtime + '/config.json', { version: 1, appServerArgs: [], env: {} });
  assert.match(run().stderr, /register/);
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(gateway, 'listening');
  const slot = { boxId, boxGeneration: 1, url: 'http://127.0.0.1:' + gateway.address().port, credential: 'x'.repeat(43) };
  write('/tmp/slot', slot);
  assert.equal(run('--cellbox').status, 1);
  write(runtime + '/connectors/' + boxId, {});
  write('/tmp/slot', { ...slot, boxId: 'other' });
  assert.equal(run('--cellbox').status, 1);
  write('/tmp/slot', slot);
  const child = spawn('node', ['/cli.mjs', 'up', '--cellbox'], { env, stdio: 'inherit' });
  const closed = once(child, 'exit');
  const [socket] = await once(gateway, 'connection');
  const send = frame => socket.send(JSON.stringify({ ...frame, generation: 1 }));
  const receive = async () => JSON.parse(String((await once(socket, 'message'))[0]));
  const health = () => send({ type: 'open', channelId: randomUUID(), service: 'claude-http',
    request: { method: 'GET', path: '/health', headers: {} } });
  send({ type: 'connected', protocolVersion: 2, capabilities: ['codex-ws', 'claude-http'] });
  assert.equal((await receive()).type, 'heartbeat');
  health();
  assert.equal((await receive()).code, 'RUNTIME_BUSY');
  assert(!existsSync(ready) && !existsSync('/tmp/engine'));
  await assert.rejects(fetch('http://127.0.0.1:4501/health'));
  send({ type: 'heartbeatAck' });
  while (!existsSync(ready)) await delay(10);
  health();
  assert.equal((await receive()).status, 200);
  assert.match(run('--cellbox').stderr, /already running/);
  child.kill('SIGTERM');
  assert.equal((await closed)[0], 0);
  await assert.rejects(fetch('http://127.0.0.1:4501/health'));
  gateway.close();
}

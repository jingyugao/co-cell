import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const home = '/home/agent';
const workspace = home + '/workspace';
const runtime = '/var/lib/cellbox/shared/runtime';
const boxId = 'serve-test-box';
const token = 'X'.repeat(43);
const protocol = 'cocell.connector.v2';
const appPids = home + '/app-pids';
const acpPid = home + '/acp-pid';
const appStartup = home + '/app-startup';
const modes = process.argv[2];

if (modes === 'codex') {
  assert.equal(process.argv[3], 'app-server');
  console.error(process.env.CODEX_API_KEY);
  appendFileSync(appPids, process.pid + '\n');
  if (process.env.FIXTURE_MODE === 'exit') process.exit(7);
  const { WebSocketServer } = createRequire('/release/bin/co-cell')('ws');
  const { stdout, status } = spawnSync('co-cell', ['--help'], { encoding: 'utf8' });
  assert.equal(status, 0);
  assert.match(stdout, /co-cell serve/);
  assert.equal(process.env.COCELL_HARNESS_BIN, '/release/bin');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 4500 });
  server.on('listening', () => writeFileSync(appStartup, 'listening'));
  process.on('SIGTERM', () => {
    if (process.env.FIXTURE_MODE !== 'ignore-term') process.exit(0);
  });
  server.on('connection', socket => socket.on('message', raw => {
    const request = JSON.parse(raw.toString());
    if (request.method === 'initialize' && existsSync(home + '/allow-app-ready')) {
      socket.send(JSON.stringify({ id: request.id, result: { userAgent: 'fake-codex' } }));
    }
  }));
} else if (modes === 'acp') {
  writeFileSync(acpPid, String(process.pid));
  process.on('SIGTERM', () => {}); // Exercise forced cleanup of a detached ACP worker.
  setInterval(() => {}, 1000);
  const methods = {
    initialize: { protocolVersion: 1 },
    'session/new': { sessionId: randomUUID() },
    'session/set_mode': {},
    'session/prompt': { stopReason: 'end_turn' },
  };
  createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.id !== undefined) {
      assert.ok(Object.hasOwn(methods, request.method), request.method);
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: methods[request.method] }));
    }
  });
} else {
  async function until(check, description) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await check()) return;
      await delay(25);
    }
    assert.fail('Timed out waiting for ' + description);
  }

  const start = (ready, command = '/release/co-cell', args = ['serve'], assignedBox = boxId) => {
    const child = spawn(command, args, { cwd: workspace, env: { ...process.env,
      PATH: command === 'co-cell' ? process.env.PATH : '/usr/bin:/bin', CELLBOX_BOX_ID: assignedBox,
      CELLBOX_WORKLOAD_READY_FILE: ready }, stdio: ['ignore', 'pipe', 'pipe'] });
    const logs = [];
    child.stdout.on('data', data => logs.push(String(data)));
    child.stderr.on('data', data => logs.push(String(data)));
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, logs: logs.join('') }));
    });
    return { child, exit };
  };

  function assertStopped(pid) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }

  const writeConfig = mode => writeFile(runtime + '/config.json', JSON.stringify({
    version: 1, appServerArgs: [], env: { FIXTURE_MODE: mode, CODEX_API_KEY: 'fake-native-credential' },
  }));
  const readPids = async () => (await readFile(appPids, 'utf8')).trim().split('\n').map(Number);

  test('packed co-cell serve gates readiness, relays ACP, reconnects, and drains both engines', {
    skip: !process.env.COCELL_TEST_PACKED_SERVE, timeout: 25_000,
  }, async t => {
    const { WebSocketServer } = createRequire('/release/bin/co-cell')('ws');
    await mkdir(workspace);
    await mkdir(runtime + '/connectors', { recursive: true });
    await writeFile(runtime + '/connectors/' + boxId, '');
    await writeConfig('ignore-term');
    const bootstrapToken = 'a'.repeat(64);
    const gitCredentials = 'https://agent:fixture-token@lab.yuebai.site\n';
    const fixture = home + '/fixture-key';
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', fixture]).status, 0);
    const key = await readFile(fixture, 'base64');
    const pub = await readFile(fixture + '.pub', 'utf8');
    const hosts = 'github.com ' + pub + 'lab.yuebai.site ' + pub;
    let bootstraps = 0;
    const broker = createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/tool-runtime/bootstrap');
      assert.equal(req.headers.authorization, 'Bearer ' + bootstrapToken);
      assert.deepEqual(JSON.parse(Buffer.concat(parts).toString()), bootstraps ? { boxId, files: ['.git-credentials'] } : { boxId });
      bootstraps++;
      res.end(JSON.stringify({
        ...(bootstraps > 1 && { '.git-credentials': Buffer.from(gitCredentials).toString('base64') }),
        '.ssh/id_ed25519': key,
        '.ssh/known_hosts': Buffer.from(hosts).toString('base64'),
        '.mylogin.cnf': Buffer.from('mysql fixture').toString('base64'),
      }));
    });
    broker.listen(0, '127.0.0.1');
    await new Promise(resolve => broker.once('listening', resolve));
    t.after(() => new Promise(resolve => broker.close(resolve)));
    await writeFile(home + '/bootstrap-identity', JSON.stringify({
      url: 'http://127.0.0.1:' + broker.address().port, boxId, token: bootstrapToken,
    }));

    let attempts = 0;
    const clients = [], messages = [];
    const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient({ req }) {
      assert.equal(req.url, '/api/connector/v1/connect');
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      return ++attempts > 1; // Authenticate successfully only after one retry.
    } });
    await new Promise(resolve => gateway.once('listening', resolve));
    t.after(() => {
      for (const client of gateway.clients) client.terminate();
      gateway.close();
    });
    gateway.on('connection', socket => {
      const generation = clients.push(socket);
      assert.equal(socket.protocol, protocol);
      socket.on('message', raw => messages.push(JSON.parse(raw.toString())));
      socket.send(JSON.stringify({ type: 'connected', protocolVersion: 2, generation, capabilities: ['codex-ws', 'claude-http'] }));
    });
    const credential = JSON.stringify({
      url: 'http://127.0.0.1:' + gateway.address().port, boxId, boxGeneration: 1, credential: token,
    });
    await writeFile(home + '/credential', credential);

    const help = await start('', 'co-cell', ['--help']).exit;
    assert.equal(help.code, 0, help.logs);
    assert.match(help.logs, /co-cell serve/);
    for (const command of ['project', 'api']) {
      const result = await start('', 'co-cell', [command, '--help']).exit;
      assert.equal(result.code, 0, result.logs);
      assert.match(result.logs, new RegExp('co-cell ' + command));
    }
    const catalog = await start('', 'co-cell', ['tool', 'list']).exit;
    assert.equal(catalog.code, 0, catalog.logs);
    assert.match(catalog.logs, /@catalog/);
    const agents = await start('', 'co-cell', ['agents', '--help']).exit;
    assert.equal(agents.code, 0, agents.logs);
    assert.match(agents.logs, /^tool\ncocell_tool\nagents\n--cocell-working-directory=\/home\/agent\/workspace\n--help\n/);
    const wrappers = '/var/lib/cellbox/shared/tools/current/bin';
    await mkdir(wrappers, { recursive: true });
    await writeFile(wrappers + '/git', '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    await mkdir(home + '/bin');
    await writeFile(home + '/bin/git', '#!/bin/sh\necho "$PATH"\n', { mode: 0o755 });
    const path = wrappers + ':' + home + '/bin:/usr/bin:/bin';
    const native = spawnSync('/release/co-cell', ['git', '--version'], { env: { ...process.env, PATH: path }, encoding: 'utf8' });
    assert.equal(native.status, 0, native.stderr);
    assert.equal(native.stdout.trim(), path);
    const ready = home + '/ready';
    const instance = start(ready, '/release/co-cell', ['serve'], '');
    t.after(() => instance.child.kill('SIGTERM'));
    await until(() => existsSync(appStartup), 'fake App Server listening');
    assert.equal(bootstraps, 1);
    assert.ok(!existsSync(home + '/.git-credentials'));
    assert.ok(await readFile(home + '/.ssh/id_ed25519', 'base64') === key);
    assert.equal(await readFile(home + '/.ssh/known_hosts', 'utf8'), hosts + '[ssh.github.com]:443 ' + pub);
    for (const host of ['github.com', 'lab.yuebai.site']) {
      const result = spawnSync('git', ['ls-remote', '--get-url', 'https://' + host + '/group/repo'], { encoding: 'utf8' });
      assert.equal(result.stdout, host === 'github.com' ? 'git@' + host + ':group/repo\n' : 'https://lab.yuebai.site/group/repo\n');
    }
    const marker = home + '/.cocell-tool-credentials-v1';
    const state = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(state['.ssh/id_ed25519'], 'ready');
    assert.equal(state['.ssh/known_hosts'], 'ready');
    assert.equal(state['.mylogin.cnf'], 'ready');
    assert.equal(state['.git-credentials'], 'missing');
    assert.equal(await readFile(home + '/.mylogin.cnf', 'utf8'), 'mysql fixture');
    assert.equal(attempts, 0);
    assert.ok(!existsSync(ready));

    const duplicate = await start(home + '/duplicate-ready', '/release/launch', []).exit;
    assert.equal(duplicate.code, 1);
    assert.match(duplicate.logs, /already running/);
    assert.ok(!existsSync(home + '/duplicate-ready'));
    assert.equal((await readPids()).length, 1);

    await writeFile(home + '/allow-app-ready', '');
    await until(() => messages.some(frame => frame.type === 'heartbeat'), 'Gateway heartbeat after rejected connection');
    assert.equal(attempts, 2);
    assert.ok(!existsSync(ready));
    clients[0].send(JSON.stringify({ type: 'heartbeatAck', generation: 1 }));
    await until(() => existsSync(ready), 'Cellbox ready file');
    const login = spawnSync('/bin/sh', ['-c', '. "$HOME/.cocell-release-path"; command -v co-cell; co-cell serve --help'],
      { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
    assert.equal(login.status, 0, login.stderr);
    assert.match(login.stdout, /^\/release\/commands\/co-cell\nUsage: co-cell serve/);

    const channelId = randomUUID();
    clients[0].send(JSON.stringify({ type: 'open', generation: 1, channelId, service: 'claude-http',
      request: { method: 'GET', path: '/health', headers: {} } }));
    const health = () => messages.find(frame => frame.type === 'result' && frame.channelId === channelId);
    await until(health, 'ACP health via the Gateway');
    assert.equal(health().status, 200);
    assert.equal(JSON.parse(Buffer.from(health().body, 'base64')).protocol, 'cocell-claude-acp-v1');

    const sessionId = randomUUID();
    const response = await fetch('http://127.0.0.1:4501/sessions/' + sessionId + '/turns', {
      method: 'POST', body: JSON.stringify({ id: randomUUID(), cwd: workspace, prompt: 'fixture' }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200, await response.text());
    await until(() => existsSync(acpPid), 'fake ACP worker');
    const worker = Number(await readFile(acpPid, 'utf8'));

    clients[0].terminate();
    await until(() => messages.some(frame => frame.type === 'heartbeat' && frame.generation === 2), 'Gateway reconnect');
    clients[1].send(JSON.stringify({ type: 'heartbeatAck', generation: 2 }));
    assert.equal(gateway.clients.size, 1);
    const [engine] = await readPids();
    instance.child.kill('SIGTERM');
    const stopped = await instance.exit;
    assert.equal(stopped.code, 0, stopped.logs);
    assert.doesNotMatch(stopped.logs, new RegExp([token, bootstrapToken, 'fixture-token', 'fake-native-credential'].join('|')));
    assert.ok(!stopped.logs.includes(key) && !stopped.logs.includes('PRIVATE KEY'));
    assert.match(stopped.logs, /Credential bootstrap: git missing, mysql ready/);
    assert.doesNotMatch(stopped.logs, /bootstrap incomplete|bootstrap unavailable/);
    assertStopped(engine);
    assertStopped(worker);
    await until(() => gateway.clients.size === 0, 'Gateway socket cleanup');
    await assert.rejects(fetch('http://127.0.0.1:4501/health'));

    // An unbound restart can become ready without the Gateway.
    await writeConfig('normal');
    await rm(home + '/credential');
    const unbound = start(home + '/unbound-ready', 'co-cell', ['serve'], '');
    t.after(() => unbound.child.kill('SIGTERM'));
    await until(() => existsSync(home + '/unbound-ready'), 'unbound restart');
    assert.equal(bootstraps, 1);
    assert.equal(attempts, 3);
    unbound.child.kill('SIGINT');
    assert.equal((await unbound.exit).code, 0);
    assertStopped((await readPids()).at(-1));

    // A native startup error exits nonzero, publishes no ready file and closes ACP.
    await writeFile(marker, JSON.stringify({ ...state, retryAt: 0 }));
    await writeConfig('exit');
    const failedReady = home + '/failed-ready';
    const failed = await start(failedReady).exit;
    assert.equal(failed.code, 7, failed.logs);
    assert.equal(bootstraps, 2);
    assert.equal(await readFile(home + '/.git-credentials', 'utf8'), gitCredentials);
    assert.doesNotMatch(failed.logs, /fake-native-credential/);
    assert.ok(!existsSync(failedReady));
    await assert.rejects(fetch('http://127.0.0.1:4501/health'));

    // Interrupt a bound workload while the Gateway is unavailable.
    await writeConfig('normal');
    await writeFile(home + '/credential', credential);
    await rm(appStartup);
    await new Promise(resolve => gateway.close(resolve));
    const offline = start(home + '/offline-ready');
    t.after(() => offline.child.kill('SIGTERM'));
    await until(() => existsSync(appStartup), 'offline instance App Server');
    await delay(700);
    assert.ok(!existsSync(home + '/offline-ready'));
    offline.child.kill('SIGTERM');
    assert.equal((await offline.exit).code, 0);
    assertStopped((await readPids()).at(-1));
  });
}

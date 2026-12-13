import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { toolCredentialBootstrap as wire } from '../../protocol/tool-credential-bootstrap.mjs';
import { bootstrapToolCredentials } from './tool-credential-bootstrap.mjs';

const exec = promisify(execFile);
const gitCredentials = 'https://fixture-user:fixture-token@git.example.test\n';

test('installs native credentials, retries only incomplete HOME setup, and preserves local changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-bootstrap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'agent');
  const mysqlFixture = join(root, '.mylogin.cnf');
  const mysqlEnv = { ...process.env, HOME: root, MYSQL_TEST_LOGIN_FILE: mysqlFixture };
  let mysqlBytes;
  try {
    await exec('mysql_config_editor', ['set', '--login-path=fixture', '--host=db.example.test', '--user=fixture', '--port=3307'], { env: mysqlEnv });
    mysqlBytes = await readFile(mysqlFixture);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('mysql_config_editor is required for the native login-path fixture');
    return;
  }
  await mkdir(home);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    MYSQL_TEST_LOGIN_FILE: join(home, '.mylogin.cnf'), GIT_TERMINAL_PROMPT: '0' };
  await exec('git', ['config', '--global', '--add', 'credential.helper', 'cache'], { env });
  const requests = [];
  let responseFiles;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push([req.method, req.url, req.headers.authorization, JSON.parse(Buffer.concat(parts).toString())]);
    res.writeHead(responseFiles ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(responseFiles ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const logs = [];
  const token = 'a'.repeat(64);
  const config = { home, assignedBoxId: 'test-box', signal: new AbortController().signal,
    log: message => logs.push(message),
    identity: async () => ({ boxId: 'test-box', url: 'http://127.0.0.1:' + server.address().port, token }) };

  await bootstrapToolCredentials(config);
  assert.deepEqual(logs, ['Tool credential bootstrap unavailable']);
  responseFiles = { '.git-credentials': Buffer.from(gitCredentials).toString('base64') };
  await bootstrapToolCredentials(config);
  assert.equal(logs.at(-1), 'Credential bootstrap: git ready, mysql missing, ssh missing, known_hosts missing');
  assert.equal((await stat(join(home, '.git-credentials'))).mode & 0o777, 0o600);
  const git = await new Promise((resolve, reject) => {
    const command = execFile('git', ['credential', 'fill'], { env }, (error, stdout) => error ? reject(error) : resolve(stdout));
    command.stdin.end('protocol=https\nhost=git.example.test\n\n');
  });
  assert.match(git, /username=fixture-user\npassword=fixture-token/);

  const marker = join(home, '.cocell-tool-credentials-v1');
  const state = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(state['.git-credentials'], 'ready');
  assert.equal(state['.mylogin.cnf'], 'missing');
  await bootstrapToolCredentials(config);
  assert.equal(requests.length, 2);
  await writeFile(marker, JSON.stringify({ ...state, retryAt: 0 }));
  await writeFile(join(home, '.git-credentials'), 'user change\n');
  responseFiles['.mylogin.cnf'] = mysqlBytes.toString('base64');
  await bootstrapToolCredentials(config);
  await bootstrapToolCredentials({ ...config, identity: () => assert.fail('A completed HOME must skip identity lookup') });
  assert.equal(await readFile(join(home, '.git-credentials'), 'utf8'), 'user change\n');
  assert.equal((await stat(join(home, '.mylogin.cnf'))).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(join(home, '.mylogin.cnf')), mysqlBytes);
  // Check that native MySQL reads the HOME file with no option-file override.
  delete env.MYSQL_TEST_LOGIN_FILE;
  const { stdout } = await exec('mysql', ['--login-path=fixture', '--print-defaults'], { env });
  assert.match(stdout, /--user=fixture --host=db\.example\.test --port=3307/);
  assert.equal((await exec('git', ['config', '--global', '--get-all', 'credential.helper'], { env })).stdout,
    'cache\nstore --file "$HOME/.git-credentials"\n');
  assert.deepEqual(requests.map(r => r.slice(0, 3)), Array(3).fill(['POST', wire.path, 'Bearer ' + token]));
  assert.deepEqual(requests.map(r => r[3]), [{ boxId: 'test-box' }, { boxId: 'test-box' },
    { boxId: 'test-box', files: ['.mylogin.cnf', '.ssh/id_ed25519', '.ssh/known_hosts'] }]);
});

test('missing Git leaves local authentication intact and does not re-fetch MySQL on restart', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cocell-mysql-only-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_TERMINAL_PROMPT: '0' };
  const local = join(home, 'local-store');
  await writeFile(local, gitCredentials, { mode: 0o600 });
  await exec('git', ['config', '--global', 'credential.helper', 'store --file=' + local], { env });
  const before = await readFile(join(home, '.gitconfig'));
  const logs = [], requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push(JSON.parse(Buffer.concat(parts).toString()));
    res.end(JSON.stringify({ '.mylogin.cnf': Buffer.from('fixture').toString('base64') }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { home, assignedBoxId: 'test-box', signal: new AbortController().signal,
    log: message => logs.push(message),
    identity: () => ({ boxId: 'test-box', url: 'http://127.0.0.1:' + server.address().port, token: 'a'.repeat(64) }) };
  const path = process.env.PATH;
  await bootstrapToolCredentials(config);
  await bootstrapToolCredentials(config);
  assert.equal(process.env.PATH, path);
  assert.deepEqual(requests, [{ boxId: 'test-box' }]);
  assert.deepEqual(logs, ['Credential bootstrap: git missing, mysql ready, ssh missing, known_hosts missing']);
  assert.deepEqual(await readFile(join(home, '.gitconfig')), before);
  assert.equal(await readFile(join(home, '.mylogin.cnf'), 'utf8'), 'fixture');
  const marker = join(home, '.cocell-tool-credentials-v1');
  assert.equal((await stat(marker)).mode & 0o777, 0o600);
  const git = await new Promise((resolve, reject) => {
    const command = execFile('git', ['credential', 'fill'], { env }, (error, stdout) => error ? reject(error) : resolve(stdout));
    command.stdin.end('protocol=https\nhost=git.example.test\n\n');
  });
  assert.match(git, /username=fixture-user\npassword=fixture-token/);
  await writeFile(marker, '1\n');
  await bootstrapToolCredentials(config);
  assert.deepEqual(requests.at(-1).files, ['.ssh/id_ed25519', '.ssh/known_hosts']);
});

test('upgrades a partial marker, preserves user SSH keys and rewrites only GitHub URLs to SSH', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cocell-ssh-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
  const marker = join(home, '.cocell-tool-credentials-v1');
  const ssh = join(home, '.ssh');
  const key = join(ssh, 'id_ed25519');
  const hosts = join(ssh, 'known_hosts');
  const fixture = join(home, 'fixture');
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', fixture]);
  const privateKey = await readFile(fixture, 'base64');
  const publicKey = await readFile(fixture + '.pub', 'utf8');
  const domains = ['github.com', 'lab.yuebai.site'];
  const known = domains.map(host => host + ' ' + publicKey).join('');
  const previous = { '.git-credentials': 'ready', '.mylogin.cnf': 'missing', retryAt: Date.now() + 3600000 };
  await writeFile(marker, JSON.stringify(previous), { mode: 0o600 });
  const requests = [], logs = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push(JSON.parse(Buffer.concat(parts).toString()).files);
    res.end(JSON.stringify({ '.ssh/id_ed25519': requests.length === 4 ? Buffer.from('invalid').toString('base64') : privateKey,
      '.ssh/known_hosts': requests.length === 1 ? 'invalid!' : Buffer.from(known).toString('base64') }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { home, signal: new AbortController().signal, log: message => logs.push(message),
    identity: () => ({ boxId: 'test-box', url: 'http://127.0.0.1:' + server.address().port, token: 'a'.repeat(64) }) };
  await bootstrapToolCredentials(config);
  assert.deepEqual(requests[0], ['.ssh/id_ed25519', '.ssh/known_hosts']);
  assert.equal((await stat(ssh)).mode & 0o777, 0o700);
  assert.equal((await stat(key)).mode & 0o777, 0o600);
  assert.ok(await readFile(key, 'base64') === privateKey);
  await assert.rejects(stat(join(home, '.gitconfig')), { code: 'ENOENT' });
  await bootstrapToolCredentials(config);
  assert.deepEqual(requests[1], ['.ssh/known_hosts']);
  assert.equal((await stat(hosts)).mode & 0o777, 0o644);
  const routed = known + '[ssh.github.com]:443 ' + publicKey;
  const sshConfig = join(ssh, 'config');
  const route = 'Host github.com\n  HostName ssh.github.com\n  Port 443\n';
  assert.equal(await readFile(hosts, 'utf8'), routed);
  assert.equal(await readFile(sshConfig, 'utf8'), route);
  assert.equal((await stat(sshConfig)).mode & 0o777, 0o600);
  // Simulate the ready marker and files left by the previous release.
  await writeFile(hosts, known);
  await rm(sshConfig);
  await exec('git', ['config', '--global', '--unset', 'core.sshCommand'], { env });
  await writeFile(marker, JSON.stringify({ ...previous, '.ssh/id_ed25519': 'ready', '.ssh/known_hosts': 'ready' }));
  await bootstrapToolCredentials(config);
  assert.equal(await readFile(hosts, 'utf8'), routed);
  assert.equal(await readFile(sshConfig, 'utf8'), route);
  assert.deepEqual(requests[2], ['.ssh/known_hosts']);
  const before = await stat(marker);
  await bootstrapToolCredentials(config);
  assert.equal((await stat(marker)).ino, before.ino);
  await writeFile(sshConfig, 'Host custom\n  Port 2222\n');
  await rm(key);
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const userKey = await readFile(key);
  await writeFile(marker, JSON.stringify(previous));
  await bootstrapToolCredentials(config);
  assert.equal(await readFile(sshConfig, 'utf8'), 'Host custom\n  Port 2222\n');
  assert.equal((await exec('git', ['config', '--global', '--get-all', 'core.sshCommand'], { env })).stdout, '/usr/bin/ssh\n');
  assert.ok(userKey.equals(await readFile(key)));
  assert.equal(requests.length, 3);
  const githubUrl = 'https://github.com/group/repo.git';
  const gitlabUrl = 'https://lab.yuebai.site/group/repo.git';
  assert.equal((await exec('git', ['ls-remote', '--get-url', githubUrl], { env })).stdout, 'git@github.com:group/repo.git\n');
  assert.equal((await exec('git', ['ls-remote', '--get-url', gitlabUrl], { env })).stdout, gitlabUrl + '\n');
  assert.equal((await exec('git', ['config', '--global', '--get-all', 'url.git@github.com:.insteadOf'], { env })).stdout,
    'https://github.com/\n');
  await rm(key);
  await writeFile(hosts, 'other.example ' + publicKey);
  await writeFile(marker, JSON.stringify(previous));
  await bootstrapToolCredentials(config);
  await assert.rejects(stat(key), { code: 'ENOENT' });
  assert.equal(await readFile(hosts, 'utf8'), 'other.example ' + publicKey + routed);
  await bootstrapToolCredentials(config);
  assert.deepEqual(requests[4], ['.ssh/id_ed25519']);
  assert.ok(await readFile(key, 'base64') === privateKey);
  assert.ok(!logs.join('').includes(privateKey));
});

test('an unsafe SSH directory cannot redirect installation or delay MySQL', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cocell-unsafe-ssh-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await symlink(home, join(home, '.ssh'));
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push(JSON.parse(Buffer.concat(parts).toString()).files);
    res.end(JSON.stringify({ '.mylogin.cnf': Buffer.from('fixture').toString('base64') }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await bootstrapToolCredentials({ home, signal: new AbortController().signal, log: () => {},
    identity: () => ({ boxId: 'test-box', url: 'http://127.0.0.1:' + server.address().port, token: 'a'.repeat(64) }) });
  assert.deepEqual(requests, [['.git-credentials', '.mylogin.cnf']]);
  const state = JSON.parse(await readFile(join(home, '.cocell-tool-credentials-v1'), 'utf8'));
  assert.equal(state['.ssh/id_ed25519'], 'failed');
  assert.equal(state['.ssh/known_hosts'], 'failed');
  assert.equal(state['.mylogin.cnf'], 'ready');
});

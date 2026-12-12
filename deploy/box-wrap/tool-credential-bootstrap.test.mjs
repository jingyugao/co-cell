import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  assert.deepEqual(logs, ['Git/MySQL credential bootstrap unavailable']);
  responseFiles = { '.git-credentials': Buffer.from(gitCredentials).toString('base64') };
  await bootstrapToolCredentials(config);
  assert.equal(logs.at(-1), 'Git/MySQL credential bootstrap incomplete');
  assert.equal((await stat(join(home, '.git-credentials'))).mode & 0o777, 0o600);
  const git = await new Promise((resolve, reject) => {
    const command = execFile('git', ['credential', 'fill'], { env }, (error, stdout) => error ? reject(error) : resolve(stdout));
    command.stdin.end('protocol=https\nhost=git.example.test\n\n');
  });
  assert.match(git, /username=fixture-user\npassword=fixture-token/);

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
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ['POST', wire.path, 'Bearer ' + token, { boxId: 'test-box' }]));
});

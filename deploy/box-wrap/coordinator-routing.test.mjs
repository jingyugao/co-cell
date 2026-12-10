import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, readFile, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { codexAgentArgs } from './agent-cli.mjs';

const entry = new URL('./coordinator-codex.mjs', import.meta.url);

test('coordinator dispatch passes the chosen profile or explicit model to Codex', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'coordinator-routing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capture = join(dir, 'args.json');
  const codex = join(dir, 'codex');
  for (const name of ['terra', 'sol']) await writeFile(join(dir, name + '.config.toml'), 'fixture');
  await writeFile(codex, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)))\n');
  await chmod(codex, 0o755);
  for (const [kind, expected] of [['simple', ['--profile', 'terra']],
    ['complex', ['--profile', 'sol']], ['uncertain', ['--profile', 'sol']]]) {
    const result = spawnSync(process.execPath, [entry.pathname, '--task', kind, '--', 'a prompt'], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, CODEX_HOME: dir, CAPTURE: capture }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), ['exec', ...expected, '--', 'a prompt']);
  }
  const override = spawnSync(process.execPath, [entry.pathname, '--task', 'simple', '--model', 'user-model', '--', 'a prompt'], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, CODEX_HOME: dir, CAPTURE: capture }, encoding: 'utf8',
  });
  assert.equal(override.status, 0, override.stderr);
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), ['exec', '--model', 'user-model', '--', 'a prompt']);
  await rm(join(dir, 'terra.config.toml'));
  const missing = spawnSync(process.execPath, [entry.pathname, '--task', 'simple', '--', 'a prompt'], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, CODEX_HOME: dir, CAPTURE: capture }, encoding: 'utf8',
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /terra.*profile/i);
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), ['exec', '--model', 'user-model', '--', 'a prompt']);
  const explicit = spawnSync(process.execPath, [entry.pathname, '--task', 'simple', '--model', 'user-model', '--', 'a prompt'], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, CODEX_HOME: dir, CAPTURE: capture }, encoding: 'utf8',
  });
  assert.equal(explicit.status, 0, explicit.stderr);
  const bad = spawnSync(process.execPath, [entry.pathname, '--task', 'simple', '--', '--model', 'other'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

test('real Codex loads routed profiles with the managed provider and explicit model wins', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cocell-routing-native-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['sol', 'terra']) await copyFile(new URL(`./codex/${name}.config.toml`, import.meta.url), join(dir, name + '.config.toml'));
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: JSON.parse(body) });
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"offline fixture"}}');
  });
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const entry = { provider: 'fixture', model: 'managed-default', endpoint: `http://127.0.0.1:${server.address().port}/v1` };
  for (const [selection, model, effort] of [
    [['--profile', 'terra'], 'gpt-6.1-terra', 'high'],
    [['--profile', 'sol'], 'gpt-6.2-sol', 'xhigh'],
    [['--model', 'explicit-user-model'], 'explicit-user-model', undefined],
  ]) {
    const args = ['exec', ...selection, '--skip-git-repo-check', '--', 'offline fixture'];
    const child = spawn(resolve('node_modules/.bin/codex'), [...codexAgentArgs(entry, dir, args), ...args], {
      cwd: dir, stdio: 'ignore', env: { ...process.env, HOME: dir, CODEX_HOME: dir,
        OPENAI_API_KEY: '', CODEX_API_KEY: '', CODEX_ACCESS_TOKEN: '', NO_PROXY: '*', no_proxy: '*' },
    });
    const [code] = await new Promise((resolvePromise, reject) => {
      child.once('error', reject);
      child.once('exit', (...result) => resolvePromise(result));
    });
    assert.equal(code, 1); // The loopback fixture intentionally rejects the request.
    const request = requests.shift();
    assert.equal(request?.path, '/v1/responses');
    assert.equal(request.body.model, model);
    if (effort) assert.equal(request.body.reasoning?.effort, effort);
  }
  assert.equal(requests.length, 0);
});

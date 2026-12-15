import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { checkProfile, createRelay } from './oauth-relay.mjs';

const read = { tool: 'lark-cli', args: ['docs', '+fetch', '--doc', 'Demo123', '--as', 'user'], timeoutMs: 2000 };
const get = { tool: 'meegle', args: ['workitem', 'get', '--project-key', 'demo', '--work-item-id', '23'],
  user: 'fixture', timeoutMs: 2000 };
const output = Buffer.from('{"ok": true, "identity":"user", "data":{"revision_id":9007199254740993,"text":"测试"}}\n');

async function temporary(t) {
  const dir = await mkdtemp('/tmp/oauth-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function relay(t, run) {
  const socketPath = (await temporary(t)) + '/relay.sock';
  const server = createRelay(run).listen(socketPath);
  await once(server, 'listening');
  t.after(() => server.close());
  return (input, signal) => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(input));
    request({ socketPath, method: 'POST', path: '/read', agent: false, signal,
      headers: { 'content-type': 'application/json', 'content-length': body.length } }, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve({ status: response.statusCode, body: Buffer.concat(chunks) });
    }).on('error', reject).end(body);
  });
}

test('relay validates the protocol again before dispatch and passes through exact native JSON', async t => {
  const calls = [];
  const send = await relay(t, async input => { calls.push(input); return output; });
  for (const input of [
    { ...read, cwd: '/tmp' }, { ...read, user: 'privileged' }, { ...get, user: 'a/b' }, { ...read, timeoutMs: 30001 },
    { ...read, args: [...read.args, '--as', 'bot'] }, { ...get, args: ['auth', 'status'] },
  ]) assert.equal((await send(input)).status, 400);
  assert.deepEqual(await send(read), { status: 200, body: output });
  assert.deepEqual(calls, [read]);
});

test('failed, truncated or wrong-identity results never expose stdout or diagnostics', async t => {
  const outputs = ['{"identity":"bot","ok":true,"data":{"private":1}}', '{"private":', '{"ok":false,"error":"private"}',
    '{"ok":true,"identity":"user","data":{"access_token":"private"}}',
    '{"ok":true,"identity":"user","data":{"private":"' + 'x'.repeat(4 * 1024 * 1024) + '"}}'];
  const send = await relay(t, async () => {
    if (!outputs.length) throw new Error('private');
    return Buffer.from(outputs.shift());
  });
  for (let i = outputs.length; i >= 0; i--) {
    const { status, body } = await send(read);
    assert.equal(status, 502);
    assert.doesNotMatch(body.toString(), /private/);
  }
});

test('disconnection and timeout cancel reads, blocking overlapping use of the same identity only', async t => {
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const send = await relay(t, async ({ tool }, signal) => {
    if (tool === 'meegle') return Buffer.from('{"work_item_attribute":{"work_item_id":"23"}}');
    started.resolve();
    await once(signal, 'abort');
    stopped.resolve();
    throw new Error();
  });
  const abort = new AbortController();
  const first = send(read, abort.signal);
  await started.promise;
  assert.equal((await send(read)).status, 409);
  assert.equal((await send(get)).status, 200);
  abort.abort();
  await assert.rejects(first, { name: 'AbortError' });
  await stopped.promise;
  assert.equal((await send({ ...read, timeoutMs: 20 })).status, 504);
});

test('profile checks reject file-based secrets, multiple profiles, proxy overrides and symlinks', async t => {
  const root = await temporary(t);
  await mkdir(root + '/.lark-cli');
  await mkdir(root + '/.meegle');
  const setLark = appSecret => writeFile(root + '/.lark-cli/config.json',
    JSON.stringify({ apps: [{ appId: 'demo', appSecret, brand: 'feishu', users: [{}] }] }));
  await setLark({ source: 'file', id: 'fixture' });
  await assert.rejects(checkProfile('lark-cli', root));
  await setLark({ source: 'keychain', id: 'appsecret:demo' });
  await checkProfile('lark-cli', root);
  await writeFile(root + '/.lark-cli/proxy_config.json', '{}');
  await assert.rejects(checkProfile('lark-cli', root));
  const path = root + '/.meegle/config.json';
  const setMeegle = profiles => writeFile(path, JSON.stringify({ current: 'default', profiles }));
  const profile = { host: 'project.feishu.cn' };
  await setMeegle({ default: profile });
  await checkProfile('meegle', root);
  await setMeegle({ default: profile, another: profile });
  await assert.rejects(checkProfile('meegle', root));
  await setMeegle({ default: { host: 'example.org' } });
  await assert.rejects(checkProfile('meegle', root));
  await rm(path);
  await symlink(root + '/.lark-cli/config.json', path);
  await assert.rejects(checkProfile('meegle', root));
});

test('client preserves complete bytes and only returns to native on an explicit rollout skip', async t => {
  const routes = [[200, {}, output], [204, { 'X-CoCell-Tool': 'native' }], [204], [302, { location: '/' }],
    [502, {}, 'private'], [200, {}, '{"private":']];
  const server = createServer((req, res) => {
    assert.equal(req.url, '/proxy/_cocell/tools/lark-cli');
    const [status, headers, body] = routes.shift();
    res.writeHead(status, headers).end(body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = new URL('./api-resource-client.mjs', import.meta.url);
  const script = [
    "import fs from 'node:fs/promises'; import {syncBuiltinESMExports} from 'node:module';",
    "fs.readFile = async () => 'http://127.0.0.1:" + server.address().port + "'; syncBuiltinESMExports();",
    'const {runManagedTool} = await import(' + JSON.stringify(client.href) + ');',
    'const call = () => runManagedTool("lark-cli",' + JSON.stringify(read.args) + ');',
    "if (!await call() || await call()) throw Error('unexpected rollout');",
    "for (let i = 0; i < 4; i++) if (!await call().then(() => false, () => true)) throw Error('unexpected retry');",
  ].join('\n');
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, output.toString());
  assert.equal(routes.length, 0);
});

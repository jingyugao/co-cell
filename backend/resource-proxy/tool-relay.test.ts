import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { HTTP_TOOL_NAMES } from '../../protocol/tool-types.js';
import { HttpError } from '../../util/errors.js';
import { createResourceProxy } from './proxy.js';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

test('real CLI relays only to the authorized resource, with no credential or native fallback on errors', async t => {
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    calls++;
    assert.equal(req.headers.authorization, 'Bearer fixture-token');
    assert.equal(req.headers['x-tenant'], 'fixture-tenant');
    assert.equal(req.headers.cookie, undefined);
    res.setHeader('set-cookie', 'bad');
    res.setHeader('x-tenant', 'modified');
    res.setHeader('x-echo', 'echo: fixture-token');
    if (req.url === '/v4/redirect') res.writeHead(302, { location: '/v4/other' });
    if (req.url === '/v4/error') { res.statusCode = 500; return res.end('fixture-token'); }
    res.end(JSON.stringify({ method: req.method, url: req.url, body: await text(req) }));
  });
  const endpoint = await listen(upstream) + '/v4/';
  t.after(() => upstream.close());
  let granted = true;
  const proxy = createServer(createResourceProxy({
    projectForBox: async id => { assert.equal(id, 'verified-box'); return 'caller'; },
    available: async () => [],
    upstream: async (project, name) => {
      assert.equal(project, 'caller');
      if (!granted || !['glab-http', 'lark-cli', 'meegle-http', 'sample'].includes(name)) throw new HttpError(403, 'denied');
      return { endpoint, headers: { authorization: 'Bearer fixture-token', 'x-tenant': 'fixture-tenant' }, authHeader: 'authorization' };
    },
  }, async peer => { assert.equal(peer, '127.0.0.1'); return 'verified-box'; }));
  const origin = await listen(proxy);
  t.after(() => proxy.close());
  // Emulate just the read-only shared catalog and broker origin in a real CLI process.
  const preload = `import fs from 'node:fs';
    import fsp from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const sync = fs.readFileSync, read = fsp.readFile;
    fs.readFileSync = (path, ...args) => path === '/var/lib/cellbox/shared/tools/current/catalog.json'
      ? JSON.stringify(${JSON.stringify(HTTP_TOOL_NAMES)}.map(name => ({ name, httpResource: name }))) : sync(path, ...args);
    fsp.readFile = (path, ...args) => path === '/var/lib/cellbox/shared/runtime/api-proxy-origin'
      ? Promise.resolve(${JSON.stringify(origin)}) : read(path, ...args);
    syncBuiltinESMExports();`;
  // Credentials and hosts in a checkout's remote must never enter the relay path or CLI output.
  const bin = await mkdtemp(join(tmpdir(), 'cocell-relay-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, 'git'), '#!/bin/sh\necho https://user:fixture-token@other.invalid/team/repo.git\n', { mode: 0o755 });
  async function cli(args: string[], stdin = '') {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      'deploy/box-wrap/tool-client.mjs', ...args], { env: { PATH: bin }, timeout: 5000 });
    child.stdin.end(stdin);
    const [stdout, stderr, code] = await Promise.all([text(child.stdout), text(child.stderr),
      new Promise(resolve => child.once('close', resolve))]);
    assert.doesNotMatch(stdout + stderr, /fixture-token|fixture-tenant|Cellbox tool unavailable/);
    if (code !== 0) throw new Error(stderr);
    return JSON.parse(stdout);
  }
  assert.deepEqual(await cli(['glab-http', 'api', 'projects/42', '--input', '-', '-X', 'PATCH', '-f', 'key=a b'], '{"ok":true}'),
    { method: 'PATCH', url: '/v4/projects/42?key=a+b', body: '{"ok":true}' });
  assert.equal((await cli(['glab-http', 'mr', 'view', '12', '-R', 'team/repo'])).url, '/v4/projects/team%2Frepo/merge_requests/12');
  assert.deepEqual(await cli(['glab-http', 'mr', 'list', '-R', 'group/sub/repo', '-M', '-s', 'feat/a', '-t', 'main',
    '-p', '2', '-P', '15', '--search', 'fix & docs']), { method: 'GET', body: '',
    url: '/v4/projects/group%2Fsub%2Frepo/merge_requests?page=2&per_page=15&search=fix+%26+docs&source_branch=feat%2Fa&state=merged&target_branch=main' });
  assert.equal((await cli(['glab-http', 'issue', 'list', '-R', 'team/repo', '-l', 'bug', '-l', 'ui', '-c'])).url,
    '/v4/projects/team%2Frepo/issues?in=title%2Cdescription&labels=bug%2Cui&page=1&per_page=30&state=closed');
  assert.equal((await cli(['glab-http', 'issue', 'view', '54'])).url, '/v4/projects/team%2Frepo/issues/54');
  for (const args of [['mr', 'list', '-R', 'team/../repo'], ['issue', 'list', '-R', 'https://fixture-token@other.invalid/team/repo'],
    ['issue', 'view', '4/notes', '-R', 'team/repo'], ['issue', 'list', '-M'], ['mr', 'list', '--hostname', 'other.invalid'],
    ['api', 'https://other.invalid/api/v4/user']]) await assert.rejects(cli(['glab-http', ...args]), /Usage|Unsupported/);
  assert.equal((await cli(['lark-cli', 'api', 'GET', '/docs', '--params', '{"id":42}'])).url, '/v4/docs?id=42');
  assert.equal((await cli(['lark-cli', 'wiki', 'spaces', 'get_node', '--token', 'doc123', '--obj-type', 'docx'])).url,
    '/v4/open-apis/wiki/v2/spaces/get_node?token=doc123&obj_type=docx');
  assert.equal((await cli(['meegle-http', 'workitem', 'meta-create-fields', '--project-key', 'demo', '--work-item-type', 'story'])).url,
    '/v4/open_api/demo/work_item/story/meta');
  assert.equal((await cli(['api', 'request', 'sample', 'POST', '/echo', '--data', '{"ok":true}'])).body, '{"ok":true}');
  const res = await fetch(origin + '/proxy/sample/check', { headers: { cookie: 'ignored', authorization: 'ignored' } });
  for (const header of ['x-tenant', 'x-echo', 'set-cookie']) assert.equal(res.headers.has(header), false);
  await res.text();
  await assert.rejects(cli(['glab-http', 'api', 'upload', '--input', '-'], 'a'.repeat(16 * 1024 * 1024 + 1)), /16 MiB/);
  await assert.rejects(cli(['glab-http', 'api', 'redirect']), /HTTP 302/);
  await assert.rejects(cli(['glab-http', 'api', 'error']), /HTTP 500/);
  await assert.rejects(cli(['glab-http', 'api', '%252e%252e/secret']), /HTTP 400/);
  await assert.rejects(cli(['glab-http', 'auth', 'status']), /Usage/);
  await assert.rejects(cli(['meegle', 'api', 'GET', '/items']), /HTTP 403/);
  granted = false;
  await assert.rejects(cli(['glab-http', 'api', 'projects/42']), /HTTP 403/);
  await assert.rejects(cli(['glab-http', 'mr', 'list', '-R', 'team/repo']), /HTTP 403/);
  assert.equal(calls, 12);
});

test('managed reads bind the peer, preserve raw bytes and never accept an upstream or Box from the client', async t => {
  const bytes = Buffer.from([0, 1, 2, 255, 254, 10]);
  let requests = 0;
  const proxy = createServer(createResourceProxy({
    projectForBox: async box => { assert.equal(box, 'peer'); return 'project'; },
    available: async () => [],
    upstream: async () => assert.fail('must not use a same-named API resource'),
  }, async () => 'peer', undefined, async (box, project, tool, args, _signal, host) => {
    requests++;
    assert.deepEqual([box, project, tool, args, host], ['peer', 'project', 'glab', ['api', 'projects/42/jobs/34/trace'], 'git.example']);
    return bytes;
  }));
  const url = await listen(proxy) + '/proxy/_cocell/tools/glab';
  t.after(() => proxy.close());
  const call = (extra = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args: ['api', 'projects/42/jobs/34/trace'], originHost: 'git.example', ...extra }) });
  assert.equal((await call({ boxId: 'other' })).status, 400);
  assert.equal((await call({ endpoint: 'https://other.invalid' })).status, 400);
  assert.equal((await fetch(url)).status, 405);
  const result = await call();
  assert.equal(result.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  assert.equal(requests, 1);
});

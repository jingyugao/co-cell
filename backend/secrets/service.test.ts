import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { installOperatorAccess } from '../access/operator.js';
import { toolCredentialBootstrap } from '../../protocol/tool-credential-bootstrap.mjs';
import { HttpError } from '../../util/errors.js';
import { installSecretRoutes } from './routes.js';
import type { DynamicTool, DynamicToolInput } from '../../protocol/tool-types.js';
import type { ToolScript, ToolScriptInput } from '../../protocol/tool-script-types.js';
import { MemoryRoleRepository } from './role-repository.js';
import { SecretService } from './service.js';
import type { SecretRepository } from './repository.js';
import { installToolRoutes } from '../tools/routes.js';
import { DynamicTools } from '../tools/service.js';
import type { ToolRepository } from '../tools/repository.js';
import type { ToolScriptRepository } from '../tools/script-repository.js';

class MemoryRepository implements SecretRepository {
  readonly projects = new Set<string>();
  readonly roles = new MemoryRoleRepository(() => [...this.projects]);
  private runtimes = new Map<string, { projectId: string; generation: number }>();
  private configs = new Map<string, Record<string, string>>();
  async init() { await this.roles.init(); }
  async registerRuntime(boxId: string, projectId: string, generation: number) { this.runtimes.set(boxId, { projectId, generation }); }
  async runtime(boxId: string) { return this.runtimes.get(boxId) ?? null; }
  async runtimeConfig(boxId: string, generation: number) { return { ...this.configs.get(`${boxId}:${generation}`) }; }
  async markRuntimeConfig(boxId: string, generation: number, slot: string, digest: string) {
    await this.markRuntimeConfigs(boxId, generation, { [slot]: digest });
  }
  async markRuntimeConfigs(boxId: string, generation: number, digests: Record<string, string>) {
    const key = `${boxId}:${generation}`;
    this.configs.set(key, { ...this.configs.get(key), ...digests });
  }
  async forgetRuntime(boxId: string) {
    this.runtimes.delete(boxId);
    for (const key of this.configs.keys()) if (key.startsWith(`${boxId}:`)) this.configs.delete(key);
  }
}

class MemoryScripts implements ToolScriptRepository {
  records = new Map<string, ToolScript>();
  async init() {}
  async list() { return [...this.records.values()]; }
  async get(id: string) { return this.records.get(id); }
  async save(input: ToolScriptInput, id?: string, version?: number) {
    const scriptId = id ?? randomUUID();
    const previous = this.records.get(scriptId);
    if (id && version !== undefined && previous?.version !== version) throw new Error('stale script');
    const script = { ...input, id: scriptId, version: (previous?.version ?? 0) + 1,
      createdAt: previous?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() };
    this.records.set(scriptId, script);
    return script;
  }
  async delete(id: string, _version: number) { this.records.delete(id); }
}

class MemoryTools implements ToolRepository {
  readonly scripts = new MemoryScripts();
  constructor(private definitions: Map<string, DynamicTool>) {}
  async init() {}
  async list() { return [...this.definitions.values()]; }
  async get(name: string) { return this.definitions.get(name); }
  async save(input: DynamicToolInput) {
    const tool = definition(input.name, input);
    this.definitions.set(tool.name, tool);
    return tool;
  }
  async delete(name: string, _version: number) { this.definitions.delete(name); }
}

function definition(name: string, input: Partial<DynamicToolInput> = {}): DynamicTool {
  return { name, description: '', instructions: '', enabled: true, executable: `/usr/bin/${name}`, args: [], env: {}, timeoutMs: 20_000,
    version: 1, createdAt: '', updatedAt: '', ...input };
}

export function fixture(initial: DynamicTool[] = [definition('sample')], oauth?: import('../resource-proxy/oauth.js').OAuthRelay) {
  const repository = new MemoryRepository();
  const definitions = new Map(initial.map(tool => [tool.name, tool]));
  const toolRepository = new MemoryTools(definitions);
  const root = join(tmpdir(), `cocell-dynamic-tools-${randomUUID()}`);
  const tools = new DynamicTools(toolRepository, root, undefined, oauth);
  const service = new SecretService(repository, tools, 'runtime-catalog-test-key');
  const projectId = randomUUID();
  repository.projects.add(projectId);
  return { repository, scripts: toolRepository.scripts, definitions, service, projectId, tools, toolRoot: root };
}

test('role grants are checked on every invocation and follow definition/runtime lifecycle', async t => {
  const { repository, definitions, service, projectId, toolRoot } = fixture();
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await service.tools.init();
  await service.init();
  const role = await service.roles.save({ name: 'Sample users', permissions: [{ tool: 'sample', enabled: true }] });
  await service.roles.assign(projectId, role.id);
  await service.registerRuntime('sample-box', projectId, 1);

  const auth = await service.authorize('sample-box', 'sample', ['run']);
  assert.deepEqual(auth, {
    tool: 'sample', args: ['run'], home: '/home/debug',
    execution: { executable: '/usr/bin/sample', args: [], env: {}, timeoutMs: 20_000 }, credentialPaths: [],
  });
  await service.roles.assign(projectId, null);
  await assert.rejects(service.authorize('sample-box', 'sample', ['run']), /未授权/);

  await service.roles.assign(projectId, role.id);
  definitions.set('sample', definition('sample', { enabled: false }));
  await assert.rejects(service.authorize('sample-box', 'sample', ['run']), /停用/);
  definitions.delete('sample');
  await assert.rejects(service.authorize('sample-box', 'sample', ['run']), /未注册|删除/);
  await repository.forgetRuntime('sample-box');
  await assert.rejects(service.authorize('sample-box', 'sample', ['run']), /未绑定/);
});

test('named credentials are discovered by Load hooks and checked against project grants per call', async t => {
  const permissionScriptId = randomUUID(), loadScriptId = randomUUID();
  const tool = definition('ssh', {
    executable: '/usr/bin/ssh', credentialMode: 'named', credentialPath: '.ssh/config', credentialPaths: ['.ssh'],
    permissionScriptId, credentialParseScriptId: loadScriptId,
  });
  const { repository, scripts, definitions, service, projectId, tools, toolRoot } = fixture([tool]);
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await scripts.save({ name: 'ssh select credential', language: 'typescript', source: 'return { allow: true, credential: input.args[0] };' }, permissionScriptId);
  await scripts.save({ name: 'ssh discover hosts', language: 'typescript', source: "return { content: codec.utf8.decode(input.content), encoding: 'utf8', names: ['prod', 'stage'] };" }, loadScriptId);
  await tools.init();
  await service.init();
  const root = await mkdtemp(join(tmpdir(), 'cocell-dynamic-credentials-'));
  try {
    await service.mountHomes(root);
    const home = join(root, 'runtime/debug-homes');
    await mkdir(join(home, '.ssh'), { recursive: true });
    await writeFile(join(home, '.ssh/config'), 'Host prod\n HostName prod.example.test\n Host stage\n HostName stage.example.test\n');
    assert.deepEqual(await service.toolCatalog(), [{ name: 'ssh', kind: 'tool-with-credential', credentials: ['prod', 'stage'] }]);

    const role = await service.roles.save({ name: 'Prod SSH', permissions: [{ tool: 'ssh', enabled: true, credentials: ['prod'] }] });
    await service.roles.assign(projectId, role.id);
    await service.registerRuntime('ssh-box', projectId, 1);

    const token = service.runtimeCatalogToken('ssh-box')!;
    await assert.rejects(service.runtimeToolCatalog('ssh-box', service.runtimeCatalogToken('other-box')!), /无效的工具目录凭据/);
    assert.deepEqual(await service.runtimeToolCatalog('ssh-box', token), [
      { name: 'ssh', kind: 'tool-with-credential', credentials: ['prod'] },
    ]);
    const auth = await service.authorize('ssh-box', 'ssh', ['prod', 'uptime']);
    assert.equal(auth.path, '.ssh/config');
    assert.deepEqual(auth.credentialPaths, ['.ssh']);
    // Authorization must rely on the permission hook and current role grant,
    // without reopening the credential file after catalog discovery.
    service.credentialFiles!.read = async () => { throw new Error('authorization must not read credential files'); };
    assert.equal((await service.authorize('ssh-box', 'ssh', ['prod', 'uptime'])).path, '.ssh/config');
    await assert.rejects(service.authorize('ssh-box', 'ssh', ['stage', 'uptime']), /未授权|必须选择项目已授权/);
    const permission = scripts.records.get(permissionScriptId)!;
    scripts.records.set(permissionScriptId, { ...permission, source: 'return true;' });
    await assert.rejects(service.authorize('ssh-box', 'ssh', ['prod', 'uptime']), /必须选择项目已授权/);
    scripts.records.set(permissionScriptId, permission);
    definitions.set('ssh', { ...tool, credentialMode: 'shared' });
    await assert.rejects(service.authorize('ssh-box', 'ssh', ['prod', 'uptime']), /模式不匹配/);
    definitions.set('ssh', tool);
    await service.roles.assign(projectId, null);
    await assert.rejects(service.authorize('ssh-box', 'ssh', ['prod', 'uptime']), /未授权/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('bootstrap accepts only the bound Box identity and delivers only allowlisted files including the named SSH key', async t => {
  const { service, repository, projectId, toolRoot } = fixture([]);
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await service.mountHomes(toolRoot);
  const home = join(toolRoot, 'runtime', 'debug-homes');
  const keyPath = '.ssh/cocell-box-deploy_ed25519';
  await mkdir(join(home, '.ssh'));
  await writeFile(join(home, '.ssh/id_ed25519'), 'unrelated debug identity');
  const git = Buffer.from('https://test:fixture@git.example.test\n');
  const mysql = Buffer.from([0, 0, 0, 0, 1, 2, 255]);
  await Promise.all([
    writeFile(join(home, '.git-credentials'), git),
    writeFile(join(home, '.mylogin.cnf'), mysql),
    writeFile(join(home, 'unrelated'), 'excluded'),
  ]);
  const box = 'bootstrap-box';
  const identity = { projectId, generation: 7 };
  await service.registerRuntime(box, projectId, identity.generation);
  const token = service.runtimeBootstrapToken(box, identity)!;
  const app = new Hono();
  app.onError((error, c) => error instanceof HttpError ? c.json({ error: error.message }, error.status as 403) : c.text('Unexpected error', 500));
  installOperatorAccess(app, { publicUrl: 'https://web.example.test', token: 'x'.repeat(32), projects: () => [] });
  installSecretRoutes(app, service, () => true);
  installToolRoutes(app, service.tools, service);
  const request = (credential: string, files?: string[]) => app.request('http://broker.example.test' + toolCredentialBootstrap.path, {
    method: 'POST', headers: { authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    body: JSON.stringify({ boxId: box, files }),
  });
  assert.equal((await request(service.runtimeCatalogToken(box)!)).status, 403);
  assert.equal((await request(service.runtimeBootstrapToken('another-box', identity)!)).status, 403);
  const response = await request(token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { '.ssh/known_hosts': hosts, ...other } = await response.json();
  assert.deepEqual(other, { '.git-credentials': git.toString('base64'), '.mylogin.cnf': mysql.toString('base64') });
  const known = Buffer.from(hosts, 'base64').toString();
  assert.match(known, /^github\.com ssh-ed25519 /m);
  assert.match(known, /^lab\.yuebai\.site ssh-ed25519 /m);
  const operator = (path: string, data?: unknown) => app.request('https://web.example.test/api/' + path, {
    method: data ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + 'x'.repeat(32), 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  assert.equal((await operator('tool-definitions', { name: 'box-deploy', enabled: false, executable: '/usr/bin/ssh',
    credentialPath: keyPath })).status, 201);
  const path = 'tools/box-deploy/credentials';
  const { version } = await (await operator(path)).json();
  const key = Buffer.from('dedicated fixture').toString('base64');
  const initialized = await operator(path + '/initialize', { version, directories: [],
    files: [{ path: keyPath, encoding: 'base64', content: key }] });
  assert.equal(initialized.status, 200);
  assert.ok(!(await initialized.text()).includes(key));
  assert.deepEqual(await (await request(token, ['.ssh/id_ed25519'])).json(), { '.ssh/id_ed25519': key });
  assert.deepEqual(await (await request(token, ['.git-credentials'])).json(), { '.git-credentials': git.toString('base64') });
  await repository.forgetRuntime(box);
  assert.equal((await request(token)).status, 403);
});

test('HTTP aliases require resource grants and refuse the native path even with legacy tool grants', async t => {
  const { service, tools, projectId, toolRoot, repository } = fixture([definition('glab'), definition('meegle')]);
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await tools.init();
  await service.init();
  await service.registerRuntime('box', projectId, 1);
  const permissions = ['glab', 'meegle'].map(tool => ({ tool, enabled: true }));
  const old = await service.roles.save({ name: 'old', permissions });
  await service.roles.assign(projectId, old.id);
  const token = service.runtimeCatalogToken('box')!;
  await service.authorize('box', 'glab', ['api', 'user']);
  for (const tool of ['glab', 'meegle']) await tools.save(definition(tool, { credentialMode: 'http' }), 1);
  await assert.rejects(service.authorize('box', 'glab', ['api', 'user']), /HTTP/);
  await assert.rejects(service.authorize('box', 'meegle', ['auth', 'status', '--format', 'json']), /HTTP/);
  assert.deepEqual(await service.runtimeToolCatalog('box', token), []);
  const role = await service.roles.save({ name: 'api access', permissions: [], apiResources: ['glab'] });
  await service.roles.assign(projectId, role.id);
  assert.deepEqual(await service.runtimeToolCatalog('box', token), [{ name: 'glab', kind: 'tool', httpResource: 'glab' }]);
  await service.roles.assign(projectId, null);
  assert.deepEqual(await service.runtimeToolCatalog('box', token), []);
  await assert.rejects(tools.create({ name: 'ssh', credentialMode: 'http' }), /HTTP/);
  await assert.rejects(tools.save(definition('glab'), 1), /不能隐式退出/);
  await tools.create({ name: 'glab-http', credentialMode: 'http' });
  assert.equal((await tools.get('glab-http'))?.credentialMode, 'http');

  const internal = new SecretService(repository, tools, undefined, async (_, box, peer) => box === 'box' && peer === 'verified');
  const status = ['auth', 'status', '--format', 'json'];
  await assert.rejects(internal.authorize('box', 'meegle', status, 'verified'), /未授权/);
  await internal.roles.assign(projectId, old.id);
  await assert.rejects(internal.authorize('box', 'meegle', status, 'other'), /HTTP/);
  await assert.rejects(internal.authorize('box', 'meegle', ['auth', 'logout'], 'verified'), /HTTP/);
  assert.deepEqual((await internal.authorize('box', 'meegle', status, 'verified')).args, status);
});

test('managed GitLab reads check the pinned Box, role and permission script before loading credentials', async t => {
  const { createManagedTools } = await import('../resource-proxy/managed.js');
  const { tools, service, toolRoot, definitions, projectId, scripts } = fixture([]);
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await tools.init();
  await service.init();
  await service.mountHomes(toolRoot);
  await service.registerRuntime('box', projectId, 1);
  const permissionScriptId = randomUUID();
  await scripts.save({ name: 'read only', language: 'typescript',
    source: "return input.args[1] === 'user' ? true : {allow:false,reason:'sensitive denial'};" }, permissionScriptId);
  const glab = definition('glab', { credentialPath: '.config/glab-cli/config.yml', permissionScriptId,
    env: { GLAB_CREDENTIAL_FILE: '${CREDENTIAL}' } });
  await tools.save(glab);
  const role = await service.roles.save({ name: 'gitlab', permissions: [{ tool: 'glab', enabled: true }] });
  let reads = 0, calls = 0;
  let host = 'git.example', token = 'fixture-secret';
  t.mock.method(service.homes!, 'read', async (path: string) => {
    reads++;
    assert.equal(path, glab.credentialPath);
    return Buffer.from(JSON.stringify({ host: 'git.example', hosts: {
      'git.example': { token, api_host: host, api_protocol: 'https' },
    } }));
  });
  const handler = createManagedTools(service, async (url, init) => {
    calls++;
    assert.equal(String(url), 'https://git.example/api/v4/user');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('private-token'), token);
    if (calls === 3) return Response.json({ leak: token });
    if (calls === 4) return Response.json({ error: token }, { status: 500 });
    return Response.json({ id: 7 });
  });
  const run = (args = ['api', 'user'], project: string = projectId, originHost?: string) =>
    handler('box', project, 'glab', args, new AbortController().signal, originHost);
  await assert.rejects(run(), { status: 403 });
  await service.roles.assign(projectId, role.id);
  await assert.rejects(run(undefined, 'another-project'), { status: 403 });
  await assert.rejects(run(['api', 'projects/42']), { status: 403 });
  await assert.rejects(run(['api', 'user', '-X', 'POST']), { status: 400 });
  assert.equal(reads, 0);
  assert.equal(await run(), '{"id":7}');
  token = 'rotated-secret';
  assert.equal(await run(), '{"id":7}');
  await assert.rejects(run(), { status: 502 });
  await assert.rejects(run(), { status: 502 });
  await assert.rejects(run(undefined, projectId, 'another.example'), { status: 403 });
  host = 'other.example';
  await assert.rejects(run(), { status: 503 });
  definitions.set('glab', { ...glab, enabled: false });
  await assert.rejects(run(), { status: 403 });
  definitions.set('glab', glab);
  await service.roles.assign(projectId, null);
  await assert.rejects(run(), { status: 403 });
  assert.equal(reads, 6);
  assert.equal(calls, 4);

  await service.roles.assign(projectId, role.id);
  definitions.set('glab', { ...glab, permissionScriptId: undefined });
  host = 'git.example';
  const binary = Buffer.from([0, 0xff, 0xfe, 10]);
  const raw = createManagedTools(service, async url => {
    assert.equal(String(url), 'https://git.example/api/v4/projects/a%2Fb/repository/files/src%2Fapp/raw?ref=main');
    return new Response(binary, { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  assert.deepEqual(await raw('box', projectId, 'glab', ['api', 'projects/a%2Fb/repository/files/src%2Fapp/raw?ref=main'],
    new AbortController().signal), binary);
});

test('managed recall rejects a denied bank or missing hook before touching the HOME', async t => {
  const { createManagedTools } = await import('../resource-proxy/managed.js');
  const { service, tools, toolRoot, definitions, projectId, scripts } = fixture([]);
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await tools.init();
  await service.init();
  await service.mountHomes(toolRoot);
  await service.registerRuntime('box', projectId, 1);
  const permissionScriptId = randomUUID();
  await scripts.save({ name: 'bank', language: 'typescript', source: "return input.args[2] === 'allowed';" }, permissionScriptId);
  const tool = definition('hindsight', { credentialPath: '.hindsight/config', executable: 'hindsight', permissionScriptId });
  await tools.save(tool);
  const role = await service.roles.save({ name: 'recall', permissions: [{ tool: 'hindsight', enabled: true }] });
  await service.roles.assign(projectId, role.id);
  let reads = 0;
  t.mock.method(service.homes!, 'read', async () => {
    reads++;
    return Buffer.from('api_url = "http://example.invalid:8888"\napi_key = "fixture-secret"');
  });
  const handler = createManagedTools(service, async (url, init) => {
    assert.equal(String(url), 'http://example.invalid:8888/v1/default/banks/allowed/memories/recall');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-secret');
    return Response.json({ results: [], internal: 'not-for-box' });
  });
  const run = (bank: string) => handler('box', projectId, 'hindsight',
    ['memory', 'recall', bank, 'query', '--budget', 'low', '--max-tokens', '120'], new AbortController().signal);
  await assert.rejects(run('forbidden'), { status: 403 });
  definitions.set('hindsight', { ...tool, permissionScriptId: undefined });
  await assert.rejects(run('allowed'), { status: 403 });
  assert.equal(reads, 0);
  definitions.set('hindsight', tool);
  assert.equal(await run('allowed'), '{"results":[]}');
  assert.equal(reads, 1);
});

test('CLI gateway routes old and new callers once, preserves argv and exits, and keeps native leases outside rollout', async t => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { text, buffer } = await import('node:stream/consumers');
  const { MemoryCoordinator } = await import('../infra/storage/coordination.js');
  const { OAuthRelay } = await import('../resource-proxy/oauth.js');
  const { createResourceProxy } = await import('../resource-proxy/proxy.js');
  const shared = new MemoryCoordinator();
  const projects = new Set<string>();
  const sockets = await mkdtemp(join(tmpdir(), 'cli-'));
  t.after(() => rm(sockets, { recursive: true, force: true }));
  await mkdir(join(sockets, 'meegle'));
  const pins = { 'lark-cli': 'a'.repeat(64), meegle: 'b'.repeat(64) };
  const oauth = new OAuthRelay(shared, sockets, projects, pins);
  const { service, tools, toolRoot, projectId, definitions } = fixture([], oauth);
  t.after(() => rm(toolRoot, { recursive: true, force: true }));
  await tools.init();
  await service.init();
  const pkg = await tools.packages.upload({ files: [{ path: 'meegle.mjs', executable: true, encoding: 'utf8',
    content: '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2))); process.stdin.resume();' }] });
  pins.meegle = pkg.version;
  const tool = 'meegle';
  await tools.save(definition(tool, { packageVersion: pkg.version, executable: 'meegle.mjs', env: { USER: 'fixture' },
    credentialPath: '.meegle/config.json', credentialPaths: ['.meegle'] }));
  const args = ['new-command', '', 'a b', '--output', 'X', '--', '中文 $HOME'];
  const role = await service.roles.save({ name: 'Readers', permissions: [{ tool, enabled: true }] });
  await service.registerRuntime('caller', projectId, 1);
  const calls: string[][] = [];
  const output = { stdout: Buffer.from([255, 0, 12]).toString('base64'), stderr: Buffer.from('cli error').toString('base64'), exitCode: 29 };
  const runner = createServer(async (req, res) => {
    assert.equal(await shared.tryAcquire('oauth:meegle'), null);
    assert.equal(req.url, '/run');
    const input = JSON.parse(await text(req));
    assert.deepEqual(input, { tool, args: input.args, timeoutMs: 20_000, user: 'fixture' });
    calls.push(input.args);
    res.setHeader('content-type', 'application/json');
    if (calls.length === 4) return res.writeHead(502).end('sensitive');
    if (calls.length === 5) return res.end(JSON.stringify({ ...output, exitCode: -1 }));
    res.end(JSON.stringify(output));
  }).listen(join(sockets, 'meegle', 'relay.sock'));
  t.after(() => runner.close());
  const server = createServer(createResourceProxy({
    projectForBox: async () => projectId, available: async () => [], upstream: async () => { throw new Error(); },
  }, async () => 'caller', undefined, undefined, service)).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const post = (body: object, path = '/run') => fetch(origin + '/proxy/_cocell/tools/meegle' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(origin + '/proxy/_cocell/tools/meegle/lease', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: '.',
  })).status, 403);
  assert.equal((await post({ args })).status, 403);
  await service.roles.assign(projectId, role.id);
  const skipped = await post({ args });
  assert.equal(skipped.status, 204);
  assert.equal(skipped.headers.get('x-cocell-tool'), 'native');
  // Launch the exact immutable wrapper, only remapping fixture mounts.
  const auth = await service.authorize('caller', tool, ['auth', 'status']);
  assert.equal(auth.execution.executable, 'node');
  const preload = `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFile;
    fs.readFile = (path, ...args) => path === '/var/lib/cellbox/shared/runtime/api-proxy-origin'
      ? Promise.resolve('${origin}') : read(path, ...args);
    syncBuiltinESMExports();`;
  const launch = (setup = auth) => spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    ...setup.execution.args.map(arg => arg.replace('/var/lib/cellbox/shared', toolRoot)), ...setup.args],
    { detached: true, timeout: 7000, env: { PATH: process.env.PATH } });
  const child = launch();
  const closed = once(child, 'close');
  const [line] = await once(child.stdout, 'data');
  assert.deepEqual(JSON.parse(line.toString()), ['auth', 'status']);
  assert.equal(await shared.tryAcquire('oauth:meegle'), null);
  projects.add(projectId);
  const read = post({ args });
  child.stdin.end();
  assert.equal((await closed)[0], 0);
  assert.equal(await text(child.stderr), '');
  assert.deepEqual(await (await read).json(), output);
  for (const bad of [{ args, tool: 'lark-cli' }, { args, cwd: '/' }, { args, env: {} }, { args, originHost: 'foo' },
    { args: Array(33).fill('') }, { args: ['a\0b'] }, { args: ['中'.repeat(2800)] }])
    assert.equal((await post(bad)).status, 400);
  assert.deepEqual(await (await post({ args: [] })).json(), output);
  assert.equal((await fetch(origin + '/proxy/_cocell/tools/meegle/lease', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: '.',
  })).status, 403, 'a migrated project cannot obtain a native lease');
  const legacy = await post({ args }, '');
  assert.equal(legacy.status, 204);
  assert.equal(legacy.headers.get('x-cocell-tool'), 'native');
  const viaBroker = await service.authorize('caller', tool, args);
  const old = launch(viaBroker);
  const [status, stdout, stderr] = await Promise.all([once(old, 'close'), buffer(old.stdout), text(old.stderr)]);
  assert.equal(status[0], output.exitCode);
  assert.equal(stdout.toString('base64'), output.stdout);
  assert.equal(stderr, 'cli error');
  assert.deepEqual(calls, [args, [], args]);
  const failed = await post({ args });
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /sensitive/);
  assert.equal((await post({ args })).status, 502);
  await service.roles.assign(projectId, null);
  assert.equal((await post({ args })).status, 403);
  await service.roles.assign(projectId, role.id);
  pins.meegle = 'b'.repeat(64);
  assert.equal((await post({ args })).status, 403);
  assert.notEqual((await service.authorize('caller', tool, args)).execution.executable, 'node');
  pins.meegle = pkg.version;
  definitions.get(tool)!.permissionScriptId = randomUUID();
  assert.equal((await post({ args })).status, 403);
  assert.equal(calls.length, 5);
  projects.delete(projectId);
  delete definitions.get(tool)!.permissionScriptId;
  const stale = launch(viaBroker);
  assert.equal((await once(stale, 'close'))[0], 1, 'a stale gateway launcher must not dispatch twice after a rollout change');
  assert.equal(calls.length, 5);
  const interrupted = launch();
  const exited = once(interrupted, 'close');
  await once(interrupted.stdout, 'data');
  server.closeAllConnections();
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.equal(await shared.tryAcquire('oauth:meegle'), null, 'retain lease through the client watchdog interval');
});

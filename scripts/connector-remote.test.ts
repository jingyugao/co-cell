import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ConnectorExecution } from './connector-execution.ts';
import { autoBindProjects, readRemoteBoxes } from './connector-remote.ts';

const cwd = '/home/agent/workspace';
const project = () => ({ path: '/not-an-execution-directory', workspaceId: 'b'.repeat(64), projectId: randomUUID() });

test('shared Host connector routes two projects and pins a session across restart, even before a native binding exists', async t => {
  const home = await mkdtemp(join(tmpdir(), 'remote-connector-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const a = project(), b = project();
  const config = join(home, 'remote-boxes.json');
  const routes = { [a.projectId]: { boxId: 'box-a', cwd }, [b.projectId]: { boxId: 'box-b', cwd } };
  const configure = () => writeFile(config, JSON.stringify({ cellboxUrl: 'http://cellbox.internal/api/', projects: routes }), { mode: 0o600 });
  const selected: string[] = [];
  const open = async () => {
    const remote = await readRemoteBoxes(home);
    assert(remote && 'projects' in remote);
    const connector = await ConnectorExecution.create(join(home, 'execution'), remote);
    t.after(() => connector.close());
    Reflect.set(connector, 'engines', ['codex', 'claude-code']);
    Reflect.set(connector, 'codexCommand', 'unused');
    Reflect.set(connector, 'codex', Promise.resolve({
      forBox(box: { execServerUrl: string }) {
        return {
          async create(path: string, begin: () => void) { begin(); assert.equal(path, cwd); return randomUUID(); },
          async submit(path: string) { assert.equal(path, cwd); selected.push(box.execServerUrl); return randomUUID(); },
        };
      },
    }));
    return connector;
  };
  await configure();
  const runtime = await open();
  const signal = new AbortController().signal;
  const submit = () => ({ action: 'submit', agentKind: 'codex', sessionId: randomUUID(), requestId: randomUUID(), prompt: 'test' } as const);
  const first = submit();
  await Promise.all([runtime.execute(a, first, signal), runtime.execute(b, submit(), signal)]);
  assert.deepEqual(selected.sort(), ['box-a', 'box-b'].map(id => 'ws://cellbox.internal/api/v1/boxes/' + id + '/services/39001/'));
  await assert.rejects(runtime.execute(b, first, signal), { code: 'BINDING_CONFLICT' });
  await assert.rejects(runtime.execute(project(), submit(), signal), { code: 'WORKSPACE_DENIED' });
  await assert.rejects(runtime.execute(a, { agentKind: 'claude-code', action: 'discover' }, signal), { code: 'WORKSPACE_DENIED' });
  const history = { action: 'history', agentKind: 'codex', sessionId: randomUUID() } as const;
  await runtime.execute(a, history, signal);
  await runtime.close();
  routes[a.projectId].boxId = 'box-replaced';
  await configure();
  const restarted = await open();
  await assert.rejects(restarted.execute(a, first, signal), { code: 'BINDING_CONFLICT' });
  await assert.rejects(restarted.execute(a, history, signal), { code: 'BINDING_CONFLICT' });
  assert.equal(selected.length, 2);
  routes[a.projectId].boxId = 'box-b';
  await configure();
  await assert.rejects(readRemoteBoxes(home));
  await unlink(config);
  await assert.rejects(readRemoteBoxes(home));
});

test('remote mode validates one common HTTP(S) endpoint and rejects mismatched namespaces without exposing secrets', async t => {
  const home = await mkdtemp(join(tmpdir(), 'remote-endpoint-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'remote-boxes.json');
  const projectId = randomUUID();
  const settings = { cellboxUrl: 'https://cellbox.example/proxy/', projects: { [projectId]: { boxId: 'box-a', cwd } } };
  for (const override of [{ clientId: 'other' }, { cellboxUrl: 'http://user:secret@localhost' },
    { cellboxUrl: 'file:///tmp/target' }, { cellboxUrl: 'https://localhost?key=secret' },
    { cellboxUrl: 'http://service', projects: { [projectId]: { boxId: 'box-a', cwd, authBearerToken: 'secret' } } }]) {
    await writeFile(file, JSON.stringify({ ...settings, ...override }), { mode: 0o600 });
    await assert.rejects(readRemoteBoxes(home), (err: Error) => !err.message.includes('secret'));
  }
  await writeFile(file, JSON.stringify(settings));
  assert.equal((await readRemoteBoxes(home))?.cellboxUrl, 'https://cellbox.example/proxy');
});

test('auto binding resolves only authorized, unique live owners and preserves the existing session pin', async t => {
  const home = await mkdtemp(join(tmpdir(), 'remote-auto-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const a = project(), b = project(), ambiguous = project(), paused = project(), unknown = project();
  const inventory = [
    { id: 'box-a', ownerKey: 'project:' + a.projectId, workspace: cwd, phase: 'running' },
    { id: 'old', ownerKey: 'project:' + a.projectId, workspace: cwd, phase: 'deleted' },
    { id: 'box-b', ownerKey: 'project:' + b.projectId, workspace: '/work', phase: 'running' },
    { id: 'extra', ownerKey: 'project:' + unknown.projectId, workspace: cwd, phase: 'running' },
    { id: 'box-c', ownerKey: 'project:' + ambiguous.projectId, workspace: cwd, phase: 'running' },
    { id: 'box-d', ownerKey: 'project:' + ambiguous.projectId, workspace: cwd, phase: 'suspended' },
    { id: 'box-e', ownerKey: 'project:' + paused.projectId, workspace: cwd, phase: 'suspended' },
  ];
  let calls = 0;
  let partial = false;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/prefix/v1/boxes');
    calls++;
    if (partial) res.setHeader('Content-Range', 'items 0-6/8');
    res.end(JSON.stringify(inventory));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const settings = { cellboxUrl: 'http://127.0.0.1:' + address.port + '/prefix', autoBind: true };
  const config = join(home, 'remote-boxes.json');
  await writeFile(config, JSON.stringify(settings), { mode: 0o600 });
  assert.deepEqual(await readRemoteBoxes(home), settings);
  const ids = new Set([a.projectId, b.projectId, ambiguous.projectId, paused.projectId]);
  const resolveBoxes = () => autoBindProjects(settings.cellboxUrl, ids);
  const remote = await resolveBoxes();
  assert.deepEqual(remote.projects, {
    [a.projectId]: { boxId: 'box-a', cwd, execServerPort: 39001 },
    [b.projectId]: { boxId: 'box-b', cwd: '/work', execServerPort: 39001 },
  });
  const runtime = async (bindings: typeof remote) => {
    const connector = await ConnectorExecution.create(join(home, 'execution'), bindings);
    t.after(() => connector.close());
    Reflect.set(connector, 'engines', ['codex']);
    return connector;
  };
  const first = await runtime(remote);
  const request = { action: 'history', agentKind: 'codex', sessionId: randomUUID() } as const;
  const signal = new AbortController().signal;
  inventory[0].id = 'replacement';
  await first.execute(a, request, signal);
  for (const denied of [ambiguous, paused, unknown]) {
    await assert.rejects(first.execute(denied, request, signal), { code: 'WORKSPACE_DENIED' });
  }
  assert.equal(calls, 1);
  await first.close();
  const restarted = await runtime(await resolveBoxes());
  await assert.rejects(restarted.execute(a, request, signal), { code: 'BINDING_CONFLICT' });
  partial = true;
  await assert.rejects(resolveBoxes());
  partial = false;
  inventory[0].id = 'box-b';
  await assert.rejects(resolveBoxes());
  inventory[0].id = 'replacement';
  inventory[0].ownerKey = '';
  await assert.rejects(resolveBoxes());
  await writeFile(config, JSON.stringify({ ...settings, projects: remote.projects }));
  await assert.rejects(readRemoteBoxes(home));
});

test('auto binding requires a private local grant before querying Cellbox', async t => {
  const home = await mkdtemp(join(tmpdir(), 'remote-receipt-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const scope = { ...project(), path: home };
  await mkdir(join(home, 'workspaces'), { mode: 0o700 });
  const receipt = join(home, 'workspaces', scope.workspaceId + '-' + scope.projectId);
  await writeFile(receipt, JSON.stringify(scope));
  await chmod(receipt, 0o644);
  await writeFile(join(home, 'identity.json'), JSON.stringify({
    server: 'http://127.0.0.1:1', runtimeId: randomUUID(), credential: 'x'.repeat(43),
  }), { mode: 0o600 });
  await writeFile(join(home, 'remote-boxes.json'), JSON.stringify({
    cellboxUrl: 'http://127.0.0.1:1', autoBind: true,
  }), { mode: 0o600 });
  await assert.rejects(promisify(execFile)(process.execPath, ['scripts/cocell.ts', 'up', '--remote-boxes'],
    { env: { ...process.env, COCELL_CONNECTOR_HOME: home, COCELL_SERVER_URL: '' }, timeout: 5000 }),
  /需要至少一个已登记的 Host 项目/);
});

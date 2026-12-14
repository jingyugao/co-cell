import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConnectorExecution } from './connector-execution.ts';
import { readRemoteBoxes } from './connector-remote.ts';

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
    const connector = await ConnectorExecution.create(join(home, 'execution'), await readRemoteBoxes(home));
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

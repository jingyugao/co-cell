import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const id = 'd3e8c027-2277-40ed-8cc8-c724c5ed98e1';
const runtimeId = '28670bf0-f3aa-414d-ad54-4bb265e00143';
const workspaceId = 'a'.repeat(64);

test('project CLI resolves explicit projects and only trusted registered cwd bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-project-cli-'));
  const config = join(root, 'config');
  const workspace = join(root, 'workspace');
  await mkdir(join(config, 'workspaces'), { recursive: true, mode: 0o700 });
  await mkdir(workspace);
  const projects = [{ id, workspaceId, runtimeId, name: 'one', status: 'active', runtimeType: 'wsl', workingDirectory: workspace },
    { id: 'second', name: 'duplicate', status: 'active', workingDirectory: '/other' },
    { id: 'third', name: 'duplicate', status: 'active', workingDirectory: '/other2' }];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-token') { res.writeHead(401).end(); return; }
    res.setHeader('content-type', 'application/json');
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/projects') return res.end(JSON.stringify(projects));
    if (url.pathname === '/api/projects/overview') {
      const ids = url.searchParams.getAll('id');
      return res.end(JSON.stringify(projects.filter(project => !ids.length || ids.includes(project.id)).map(project => ({ ...project, sessions: [] }))));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const env = { ...process.env, COCELL_CONNECTOR_HOME: config, COCELL_SERVER_URL: origin, COCELL_ACCESS_TOKEN: 'test-token' };
  const run = (args: string[]) => exec(process.execPath, ['scripts/cocell.ts', 'project', ...args], {
    cwd: process.cwd(), env, timeout: 10_000,
  });
  // Execute via an absolute script path to exercise an arbitrary caller cwd.
  const runAt = (args: string[], cwd = workspace) => exec(process.execPath, [join(process.cwd(), 'scripts/cocell.ts'), 'project', ...args], { cwd, env, timeout: 10_000 });
  try {
    assert.equal(JSON.parse((await run(['overview', id, 'second', '--json'])).stdout).length, 2);
    await assert.rejects(run(['status', 'duplicate']), /项目名称不唯一/);
    await assert.rejects(runAt(['status']), /没有可信的项目绑定/);
    await writeFile(join(config, 'identity.json'), JSON.stringify({ runtimeId, credential: 'a'.repeat(43), server: origin }), { mode: 0o600 });
    await writeFile(join(config, 'workspaces', `${workspaceId}-${id}`), JSON.stringify({ workspaceId, projectId: id, path: workspace }), { mode: 0o600 });
    assert.equal(JSON.parse((await runAt(['status', '--json'])).stdout).id, id);
    const other = '0b649537-89e8-4731-a8e3-9a240bde40dc';
    projects.push({ id: other, workspaceId: 'b'.repeat(64), runtimeId, name: 'another', status: 'active', runtimeType: 'wsl', workingDirectory: workspace });
    await writeFile(join(config, 'workspaces', `${'b'.repeat(64)}-${other}`), JSON.stringify({ workspaceId: 'b'.repeat(64), projectId: other, path: workspace }), { mode: 0o600 });
    await assert.rejects(runAt(['current']), /匹配多个项目/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

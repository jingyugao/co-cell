import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const id = 'd3e8c027-2277-40ed-8cc8-c724c5ed98e1';
const runtimeId = '28670bf0-f3aa-414d-ad54-4bb265e00143';
const workspaceId = 'a'.repeat(64);

test('installed Host command names expose the same project and Connector CLI', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-bins-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bin } = JSON.parse(await readFile('package.json', 'utf8'));
  const names = ['co-cell', 'cocell'];
  for (const name of names) {
    assert.equal(bin[name], './scripts/cocell.ts');
    await symlink(join(process.cwd(), bin[name]), join(root, name));
  }
  const run = (name: string, args: string[]) => exec(join(root, name), args, { cwd: root })
    .catch(({ stdout, stderr, code }) => ({ stdout, stderr, code }));
  for (const args of [['project', '--help'], ['project', '--invalid'], ['register', '--help'], ['up', '--help']]) {
    assert.deepEqual(await run(names[0], args), await run(names[1], args));
  }
});

test('project CLI resolves explicit projects and only trusted registered cwd bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-project-cli-'));
  const config = join(root, 'config');
  const workspace = join(root, 'workspace');
  await mkdir(join(config, 'workspaces'), { recursive: true, mode: 0o700 });
  await mkdir(workspace);
  const projects = [{ id, workspaceId, runtimeId, name: 'one', status: 'active', runtimeType: 'wsl', workingDirectory: workspace },
    { id: 'second', name: 'duplicate', status: 'active', workingDirectory: '/other' },
    { id: 'third', name: 'duplicate', status: 'active', workingDirectory: '/other2' }];
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const latest = new Map([[id, '2026-12-10T16:30:00Z'], ['second', '2026-12-11T00:00:00Z'], ['third', '2026-12-10T15:59:59Z']]);
  const requestId = 'd9c16f7a-1d18-49c5-a261-4d280135eaef';
  let directoryAvailable = true;
  let projectListed = true;
  const refreshes: string[][] = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-token') { res.writeHead(401).end(); return; }
    res.setHeader('content-type', 'application/json');
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/projects') {
      if (!directoryAvailable) return res.writeHead(503).end(JSON.stringify({ error: 'directory unavailable' }));
      return res.end(JSON.stringify(projectListed ? projects : projects.filter(project => project.id !== id)));
    }
    if (url.pathname === '/api/projects/overview') {
      const ids = url.searchParams.getAll('id');
      if (url.searchParams.get('refreshHistory') === 'true') refreshes.push(ids);
      if (ids.includes('third')) { res.writeHead(503).end(JSON.stringify({ error: 'unavailable' })); return; }
      return res.end(JSON.stringify(projects.filter(project => !ids.length || ids.includes(project.id)).map(({ id, name, status, runtimeType, workingDirectory }) => ({
        id, name, status, runtimeType, workingDirectory, activity: 'not_observed',
        lastActivityAt: id === 'third' ? '2026-12-11T00:00:00Z' : latest.get(id) ?? null,
        lastKnownActivityAt: latest.get(id) ?? null, activitySource: 'session_metadata', observedAt: null,
        historyCoverage: name === 'one' ? 'unavailable' : 'not_observed',
        coordinatorSessionId: null, generation: 0, latestProgress: null, needsAttention: false, attentionReasons: [],
        sessionCount: 1, sessionCounts: { running: 0, idle: 0, unknown: 1 },
        delivery: { queued: 0, submitting: 0, accepted: 0, unknown: 0 }, runtime: { status: name === 'one' ? 'offline' : 'unknown' },
        ...(url.searchParams.get('includeSessions') === 'true' ? { sessions: [{ id: 'test-session', title: 'old-thread', status: 'unknown' }] } : {}),
      }))));
    }
    if (url.pathname.startsWith(`/api/projects/${id}/messages/`)) {
      const requested = url.pathname.split('/').at(-1);
      if (requested === 'invalid') return res.writeHead(400).end(JSON.stringify({ error: 'invalid request ID' }));
      const found = requested === requestId;
      return res.end(JSON.stringify({ requestId: requested, found,
        messages: found ? [{ status: 'unknown', kind: 'message', error: 'connection lost' }] : [],
        reports: found ? [{ activity: 'blocked', summary: '人工汇报', blockers: [], generation: 1 }] : [] }));
    }
    if (req.method === 'POST' && url.pathname.startsWith(`/api/projects/${id}/`)) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { const value = JSON.parse(body); writes.push({ path: url.pathname, body: value }); res.end(JSON.stringify(value)); });
      return;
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
  const runToday = (action: string, options: string[] = []) => exec(process.execPath, [
    '--import=data:text/javascript,Date.now=()=>Date.parse("2026-12-11T00:30:00Z")',
    'scripts/cocell.ts', 'project', action, '--today', '--json', ...options,
  ], { env, timeout: 10_000 });
  // Execute via an absolute script path to exercise an arbitrary caller cwd.
  const runAt = (args: string[], cwd = workspace) => exec(process.execPath, [join(process.cwd(), 'scripts/cocell.ts'), 'project', ...args], { cwd, env, timeout: 10_000 });
  try {
    const overviews = JSON.parse((await run(['overview', id, 'second', '--json'])).stdout);
    assert.equal(overviews.length, 2);
    assert.equal(overviews.some((project: { sessions?: unknown }) => 'sessions' in project), false);
    directoryAvailable = false;
    assert.deepEqual(JSON.parse((await run(['overview', id, 'second', '--json'])).stdout), overviews);
    assert.equal(JSON.parse((await run(['current', id, '--json'])).stdout).coordinatorSessionId, null);
    assert.match((await run(['current', id])).stdout, /未分配/);
    directoryAvailable = true;
    projectListed = false;
    assert.equal(JSON.parse((await run(['current', id, '--json'])).stdout).coordinatorSessionId, null);
    projectListed = true;
    const text = (await run(['overview', id])).stdout;
    assert.match(text, /not_observed/);
    assert.match(text, /wsl\/offline/);
    assert.match(text, /session_metadata/);
    assert.match(text, /unavailable/);
    assert.doesNotMatch(text, /"sessionCounts"|old-thread/);
    assert.match((await run(['overview', id, '--include-sessions'])).stdout, /old-thread/);
    const included = JSON.parse((await run(['overview', id, '--include-sessions', '--json'])).stdout);
    assert.equal(included[0].sessions[0].title, 'old-thread');
    await run(['current', id, '--refresh-history', '--json']);
    assert.deepEqual(refreshes, [[id]]);
    await assert.rejects(run(['overview', '--refresh-history']), /指定一个项目/);
    await assert.rejects(run(['overview', id, 'third', 'missing', '--json']), (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout ?? '').map((project: { id: string }) => project.id), [id]);
      assert.match(error.stderr ?? '', /third.*503/);
      assert.match(error.stderr ?? '', /missing/);
      return true;
    });
    await assert.rejects(run(['status', 'duplicate']), /项目名称不唯一/);
    await assert.rejects(runAt(['status']), /没有可信的项目绑定/);
    await writeFile(join(config, 'identity.json'), JSON.stringify({ runtimeId, credential: 'a'.repeat(43), server: origin }), { mode: 0o600 });
    await writeFile(join(config, 'workspaces', `${workspaceId}-${id}`), JSON.stringify({ workspaceId, projectId: id, path: workspace }), { mode: 0o600 });
    assert.equal(JSON.parse((await runAt(['status', '--json'])).stdout).id, id);
    const sessionId = '7c777b12-8a4e-4f11-b28a-27fb63a489ad';
    await run(['ensure', id, '--json']);
    assert.deepEqual(writes.at(-1), { path: `/api/projects/${id}/coordinator/ensure`, body: {} });
    await run(['ensure', id, '--session', sessionId, '--json']);
    assert.deepEqual(writes.at(-1)?.body, { sessionId });
    await run(['assign', id, '--session', sessionId, '--json']);
    assert.equal(writes.at(-1)?.body.sessionId, sessionId);
    const receipt = JSON.parse((await run(['send', id, '--message', 'hello', '--request-id', requestId, '--json'])).stdout);
    assert.equal(receipt.messageId, requestId);
    await runToday('overview').then(({ stdout }) => assert.deepEqual(JSON.parse(stdout).map((p: { id: string }) => p.id), [id, 'second']));
    await runToday('list').then(({ stdout, stderr }) => {
      const rows = JSON.parse(stdout);
      assert.deepEqual(rows.map((p: { id: string }) => p.id), [id, 'second']);
      assert.equal(rows[0].runtime.status, 'offline');
      assert.equal(rows[0].lastKnownActivityAt, latest.get(id));
      assert.equal(rows[0].activitySource, 'session_metadata');
      assert.equal(rows[0].historyCoverage, 'unavailable');
      assert.equal(rows[0].observedAt, null);
      assert.match(stderr, /not_observed.*1/);
    });
    await runToday('list', ['--time-zone', 'UTC']).then(({ stdout, stderr }) => {
      assert.deepEqual(JSON.parse(stdout).map((p: { id: string }) => p.id), ['second']);
      assert.match(stderr, /unavailable.*1/);
    });
    const delivery = await run(['result', id, '--request-id', requestId]);
    assert.match(delivery.stdout, /投递.*未知.*connection lost/);
    assert.match(delivery.stdout, /汇报.*blocked.*人工汇报/);
    const missingId = '00000000-0000-4000-8000-000000000000';
    await assert.rejects(run(['result', id, '--request-id', missingId, '--json']), (error: { code: number; stdout: string }) => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stdout).found, false);
      return true;
    });
    await assert.rejects(run(['result', id, '--request-id', 'invalid']), /HTTP 400/);
    await assert.rejects(run(['report', id, '--generation', '1', '--summary', 's', '--activity', 'working']), /无法识别调用 Session/);
    await run(['report', id, '--session', sessionId, '--generation', '1', '--summary', 's', '--activity', 'working', '--request-id', requestId, '--json']);
    assert.equal(writes.at(-1)?.body.generation, 1);
    const agentEnv = { ...env, COCELL_PROJECT_ID: id, COCELL_SESSION_ID: sessionId };
    await exec(process.execPath, ['scripts/cocell.ts', 'project', 'join', id, '--json'], { cwd: process.cwd(), env: agentEnv, timeout: 10_000 });
    assert.equal(writes.at(-1)?.body.sessionId, sessionId);
    const other = '0b649537-89e8-4731-a8e3-9a240bde40dc';
    projects.push({ id: other, workspaceId: 'b'.repeat(64), runtimeId, name: 'another', status: 'active', runtimeType: 'wsl', workingDirectory: workspace });
    await assert.rejects(exec(process.execPath, ['scripts/cocell.ts', 'project', 'join', other, '--json'], {
      cwd: process.cwd(), env: agentEnv, timeout: 10_000,
    }), /调用 Session 不属于目标项目/);
    await writeFile(join(config, 'workspaces', `${'b'.repeat(64)}-${other}`), JSON.stringify({ workspaceId: 'b'.repeat(64), projectId: other, path: workspace }), { mode: 0o600 });
    await assert.rejects(runAt(['current']), /匹配多个项目/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

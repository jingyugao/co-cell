import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RegisteredHostExecution } from '../host-runtimes/execution.js';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { validClaudeRequest } from '../../protocol/cellbox-connector.mjs';
import type { ProjectOverview } from '../../protocol/project-overview.js';
import type { AppConfig, Project, ProjectSummary, Settings } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { createApp } from '../app.js';
import { ClaudeBoxClient } from '../execution/claude-box.js';
import type { SandboxRuntime } from '../execution/container-runtime.js';
import { SessionManager } from '../sessions/manager.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';
import { installProjectsRoutes } from './routes.js';
import type { ProjectInput } from './service.js';

test('project overview separates business and runtime status and opts into legacy session summaries', async () => {
  const store = new MemoryWebStateStore();
  const at = '2026-12-10T01:00:00.000Z';
  const observedAt = '2026-12-10T02:00:00.000Z';
  const defaults = { executionMode: 'local', workingDirectory: '/workspace' } as Settings;
  const base = { executionMode: 'local', workingDirectory: '/workspace', requirementUrl: null,
    createdAt: at, updatedAt: at } as const;
  const box = { id: 'box', status: 'unknown', template: 'base', workingDirectory: '/workspace' } as const;
  await store.saveProject({ ...base, id: 'p1', name: 'one', executionMode: 'sandbox', sandbox: box });
  await store.saveProject({ ...base, id: 'p2', name: 'two' });
  await store.saveProject({ ...base, id: 'p3', name: 'empty' });
  const session = { startedAt: at, createdAt: at, updatedAt: at, archivedAt: null, turns: [] };
  await store.saveSession({ ...session, id: 's1', projectId: 'p1', title: 'session', agentKind: 'claude-code',
    threadId: 'thread', status: 'idle', settings: { ...defaults, executionMode: 'sandbox' } });
  await store.saveSession({ ...session, id: 's2', projectId: 'p2', title: 'worker', threadId: null, status: 'running', settings: defaults });
  await store.saveSession({ ...session, id: 's3', projectId: 'p2', title: 'done', threadId: null, status: 'completed', settings: defaults,
    turns: [{ id: 'turn', prompt: 'run', images: [], items: [], status: 'completed', startedAt: at, completedAt: observedAt }] });
  let boxPhase = 'failed';
  const runtime = { async querySandboxes(boxes) {
    return boxes.map(value => ({ ...value, phase: boxPhase, status: boxPhase === 'failed' ? 'unavailable' : 'ready', observedAt }));
  } } satisfies Partial<SandboxRuntime>;
  const manager = new SessionManager('/unused', defaults, store, runtime as SandboxRuntime);
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 400 : 400));
  installProjectsRoutes(app, manager);
  const response = await app.request('/api/projects/overview?id=p1&id=p2');
  assert.equal(response.status, 200);
  const [first, second] = await response.json();
  assert.equal('sessions' in first, false);
  assert.equal('sessions' in second, false);
  assert.equal(first.sessionCount, 1);
  assert.deepEqual(first.sessionCounts, { running: 0, idle: 0, unknown: 1 });
  assert.equal(first.activity, 'not_observed');
  assert.equal(first.lastActivityAt, at);
  assert.equal(first.historyCoverage, 'unavailable');
  assert.equal(first.latestProgress, null);
  assert.equal(first.coordinatorSessionId, null);
  assert.equal(first.generation, 0);
  assert.deepEqual(first.runtime, { status: 'failed', sandboxId: 'box', phase: 'failed', observedAt });
  assert.equal(first.needsAttention, true);
  assert.deepEqual(first.attentionReasons, ['box_failed']);
  assert.equal(second.activity, 'running');
  assert.equal(second.lastActivityAt, observedAt);
  assert.equal(second.activitySource, 'stored_turn');
  assert.deepEqual(second.sessionCounts, { running: 1, idle: 1, unknown: 0 });
  assert.equal(second.needsAttention, false);
  boxPhase = 'running';
  const [online] = await (await app.request('/api/projects/overview?id=p1&includeSessions=false')).json();
  assert.equal(online.runtime.status, 'ready');
  assert.equal(online.lastActivityAt, at);
  assert.equal(online.activity, 'not_observed');
  assert.equal(online.needsAttention, false);
  assert.equal('sessions' in online, false);
  const [included] = await (await app.request('/api/projects/overview?id=p1&includeSessions=true')).json();
  assert.deepEqual(included.sessions, [
    { id: 's1', threadId: 'thread', title: 'session', status: 'unknown', archivedAt: null, agentKind: 'claude-code' },
  ]);
  const [empty] = await (await app.request('/api/projects/overview?id=p3')).json();
  assert.equal(empty.lastActivityAt, null);
  assert.equal(empty.activity, 'not_observed');
  assert.equal(empty.activitySource, 'not_observed');
  assert.equal((await app.request('/api/projects/overview?id=missing')).status, 404);
  assert.equal((await app.request('/api/projects/overview?' + Array(101).fill('id=p1').join('&'))).status, 400);
});

test('concurrent overviews of 1,041 bound Box sessions use stored activity while still observing Host Turns', async () => {
  const store = new MemoryWebStateStore();
  const staleAt = '2026-12-09T11:40:09.969Z';
  const boxAt = '2026-12-10T15:45:00.000Z';
  const nativeAt = '2026-12-10T15:44:53.058Z';
  const defaults = { executionMode: 'local', workingDirectory: '/workspace' } as Settings;
  const project = { workingDirectory: '/workspace', requirementUrl: null, status: 'active' } as const;
  const session = { id: 'host-session', projectId: 'host', threadId: 'host-thread', title: 'Host Session',
    startedAt: staleAt, createdAt: staleAt, updatedAt: staleAt, status: 'idle', archivedAt: null, settings: defaults } as const;
  await store.saveProject({ ...project, id: 'host', name: 'WSL', executionMode: 'local', workspaceId: 'workspace',
    runtimeId: 'runtime', createdAt: staleAt, updatedAt: staleAt });
  await store.saveSession({ ...session, turns: [] });
  await store.saveProject({ ...project, id: 'box', name: 'Box', executionMode: 'sandbox', updatedAt: boxAt, createdAt: staleAt,
    sandbox: { id: 'box', status: 'ready', template: 'base', workingDirectory: '/workspace' } });
  for (let i = 0; i < 1_041; i++) {
    await store.saveSession({ ...session, id: 'box-session-' + i, projectId: 'box', threadId: 'box-thread-' + i,
      updatedAt: i === 1_040 ? boxAt : staleAt, settings: { ...defaults, executionMode: 'sandbox' }, turns: [] });
  }
  const reads: string[] = [];
  const boxReads: string[] = [];
  const runtime = {
    async querySandboxes(boxes) {
      await delay(30);
      assert.ok(reads.length, 'Host observation starts before Box discovery completes');
      return boxes;
    },
    async history(session) {
      boxReads.push(session.id);
      return { turns: [] };
    },
  } satisfies Partial<SandboxRuntime>;
  const manager = new SessionManager('/unused', defaults, store, runtime as unknown as SandboxRuntime);
  manager.setRegisteredHostExecution({
    store: { async list() { return [{ id: 'runtime', status: 'online' }]; } },
    async history({ id }: { id: string }) {
      reads.push(id);
      await delay(80);
      return { turns: [{ id: 'native-turn', status: 'completed', startedAt: staleAt, completedAt: nativeAt }] };
    },
  } as unknown as RegisteredHostExecution);
  const app = new Hono();
  installProjectsRoutes(app, manager);

  const requests = ['', '?id=host&includeSessions=true', '?includeSessions=true', '?id=box'];
  const batches = await Promise.all(requests.map(async query => {
    const response = await app.request('/api/projects/overview' + query);
    assert.equal(response.status, 200);
    return await response.json() as ProjectOverview[];
  }));
  assert.equal(boxReads.length, 0);
  const rows = batches.slice(0, 3).map(batch => batch.find(item => item.id === 'host')!);
  assert.deepEqual(rows.map(row => row.lastKnownActivityAt), [nativeAt, nativeAt, nativeAt]);
  assert.ok(rows.every(row => row.activitySource === 'native_turn' && row.historyCoverage === 'complete'));
  assert.deepEqual(rows.slice(1).map(row => row.sessions?.[0]?.status), ['completed', 'completed']);
  assert.deepEqual(reads, ['host-session', 'host-session', 'host-session']);
  for (const batch of [batches[0], batches[2], batches[3]]) {
    const box = batch.find(item => item.id === 'box')!;
    assert.equal(box.runtime.status, 'ready');
    assert.equal(box.sessionCount, 1_041);
    assert.equal(box.lastKnownActivityAt, boxAt);
    assert.equal(box.activitySource, 'session_metadata');
    assert.equal(box.historyCoverage, 'not_observed');
    assert.equal(box.observedAt, null);
  }
  assert.equal((await app.request('/api/projects/overview?refreshHistory=true')).status, 400);
  const refreshed = await app.request('/api/projects/overview?id=box&refreshHistory=true');
  assert.equal(refreshed.status, 200);
  assert.equal(boxReads.length, 16);
  assert.equal(boxReads[0], 'box-session-1040');
  const [box] = await refreshed.json();
  assert.equal(box.historyCoverage, 'partial');
  assert.ok(box.observedAt);
});

test('default overview follows bound workers and pending request IDs across a handoff without reading history', async () => {
  const store = new MemoryWebStateStore();
  const at = '2026-12-11T01:00:00Z', finishedAt = '2026-12-11T01:00:15Z';
  const settings = { executionMode: 'sandbox', workingDirectory: '/workspace' } as Settings;
  const sandbox = { id: 'box', status: 'ready', template: 'base', workingDirectory: '/workspace' } as const;
  const nativeClaude = '20000000-0000-4000-8000-000000000001';
  await store.saveProject({ id: 'p', name: 'Handoff', status: 'active', requirementUrl: null, sandbox,
    executionMode: 'sandbox', workingDirectory: '/workspace', createdAt: at, updatedAt: at, coordinator: {
      coordinatorSessionId: 'old', generation: 1,
      handoff: { handoffId: 'handoff', documentRef: 'handoff.md', targetSessionId: 'next', generation: 1 },
      participants: ['old', 'next', 'claude', 'codex', 'stored', 'archived', 'foreign'].map(sessionId => ({ sessionId, joinedAt: at, inboxStart: at })),
      messages: [
        { kind: 'handoff', messageId: 'handoff-message', requestId: 'handoff', sessionId: 'old', message: 'Handoff', status: 'accepted', generation: 1, createdAt: at },
        { kind: 'message', messageId: 'queued', requestId: 'pending-one', sourceSessionId: 'claude', message: 'Request', status: 'queued', createdAt: at },
        { kind: 'message', messageId: 'accepted', requestId: 'pending-two', sourceSessionId: 'codex', message: 'Request', status: 'accepted', createdAt: at },
        { kind: 'message', messageId: 'reported', requestId: 'answered', message: 'Request', status: 'accepted', createdAt: at },
      ],
      reports: [{ sessionId: 'old', generation: 1, requestId: 'answered', summary: 'Done', activity: 'completed', blockers: [], reportedAt: at }],
    } });
  for (const id of ['old', 'next', 'claude', 'codex', 'stored', 'unrelated', 'archived', 'foreign']) {
    await store.saveSession({ id, projectId: id === 'foreign' ? 'other' : 'p', agentKind: id === 'codex' ? 'codex' : 'claude-code',
      title: id, status: 'unknown', threadId: id, archivedAt: id === 'archived' ? at : null, createdAt: at, startedAt: at,
      updatedAt: at, settings, turns: id === 'stored' ? [{ id: 'stored-turn', status: 'running', prompt: 'Run', items: [], images: [], startedAt: at }] : [] });
  }
  let done = false;
  const reads: string[] = [];
  const runtime = { async querySandbox(box) { return box; }, async history() { assert.fail('must not read Box history'); },
    async nativeRequest(session, method, params) {
      reads.push(session.id);
      assert.equal(session.sandbox?.id, 'box');
      assert.equal(method, 'thread/turns/list');
      assert.deepEqual(params, { threadId: 'codex', itemsView: 'notLoaded', sortDirection: 'desc', limit: 1 });
      return { data: [{ id: 'codex-turn', status: done ? 'completed' : 'inProgress', startedAt: Date.parse(at) / 1000,
        completedAt: done ? Date.parse(finishedAt) / 1000 : null }] };
    } } satisfies Partial<SandboxRuntime>;
  const manager = new SessionManager('/unused', settings, store, runtime as unknown as SandboxRuntime);
  manager.setClaudeRuntime(new ClaudeBoxClient(async () => assert.fail('must use the bound Box'), undefined, undefined, async (box, path) => {
    assert.equal(box, 'box');
    assert.ok(validClaudeRequest({ path, method: 'GET', headers: {} }), 'the Box Connector must accept the activity request');
    const match = /^\/sessions\/(claude|stored)\/binding\?activity=true$/.exec(path);
    assert.ok(match, path);
    reads.push(match[1]);
    if (match[1] === 'stored') return new Response(null, { status: 503 });
    return Response.json({ threadId: nativeClaude, turnId: 'claude-turn', status: done ? 'completed' : 'running',
      activityAt: done ? finishedAt : at });
  }));
  const app = new Hono();
  installProjectsRoutes(app, manager);
  const get = async (include = '') => (await (await app.request('/api/projects/overview?id=p' + include)).json())[0];
  const during = await get();
  assert.equal(during.activeWorkerCount, 3);
  assert.equal(during.sessions, undefined);
  assert.deepEqual(Object.fromEntries(during.workers.map((w: { sessionId: string }) => [w.sessionId, w])), {
    claude: { sessionId: 'claude', threadId: nativeClaude, turnId: 'claude-turn', status: 'running', activityAt: at },
    codex: { sessionId: 'codex', threadId: 'codex', turnId: 'codex-turn', status: 'running', activityAt: new Date(at).toISOString() },
    stored: { sessionId: 'stored', threadId: 'stored', turnId: 'stored-turn', status: 'running', activityAt: at },
  });
  assert.deepEqual(during.pendingRequests, [
    { requestId: 'pending-one', status: 'queued', sourceSessionId: 'claude' },
    { requestId: 'pending-two', status: 'accepted', sourceSessionId: 'codex' },
  ]);
  assert.equal(during.historyCoverage, 'not_observed');
  assert.deepEqual([...reads].sort(), ['claude', 'codex', 'stored']);
  await store.mutateProject('p', project => {
    const state = project.coordinator!;
    delete state.handoff;
    state.coordinatorSessionId = 'next';
    state.generation++;
    state.messages[1].status = 'submitting';
  });
  const switched = await get();
  assert.deepEqual(switched.workers.find((w: { sessionId: string }) => w.sessionId === 'codex'),
    during.workers.find((w: { sessionId: string }) => w.sessionId === 'codex'));
  done = true;
  const after = await get('&includeSessions=true');
  assert.equal(after.activeWorkerCount, 1);
  assert.equal(after.workers.find((w: { sessionId: string }) => w.sessionId === 'claude').status, 'completed');
  assert.equal(after.sessions.find((s: { id: string }) => s.id === 'claude').status, 'completed');
  assert.equal(after.sessions.find((s: { id: string }) => s.id === 'unrelated').status, 'unknown');
  assert.deepEqual(after.workers.find((w: { sessionId: string }) => w.sessionId === 'codex'),
    { sessionId: 'codex', threadId: 'codex', turnId: 'codex-turn', status: 'completed', activityAt: new Date(finishedAt).toISOString() });
  assert.deepEqual(after.pendingRequests.map(({ status }: { status: string }) => status), ['submitting', 'accepted']);
  assert.deepEqual([...reads].sort(), ['claude', 'claude', 'claude', 'codex', 'codex', 'codex', 'stored', 'stored', 'stored']);
});

test('overview exposes partial, unavailable and offline native history separately from the last known time', async () => {
  const store = new MemoryWebStateStore();
  const oldAt = '2026-12-10T15:59:00Z';
  const storedAt = '2026-12-10T15:59:30Z';
  const newAt = '2026-12-10T16:00:30Z';
  const defaults = { executionMode: 'local', workingDirectory: '/workspace' } as Settings;
  await store.saveProject({ id: 'host', name: 'WSL', workingDirectory: '/workspace', requirementUrl: null,
    executionMode: 'local', workspaceId: 'workspace', runtimeId: 'runtime', createdAt: oldAt, updatedAt: oldAt });
  const turn = { id: 'turn', status: 'completed' as const, startedAt: oldAt, completedAt: storedAt, items: [], images: [], prompt: '' };
  const saved = { id: 'saved', projectId: 'host', threadId: 'old-thread', title: 'Saved', startedAt: oldAt,
    createdAt: oldAt, updatedAt: oldAt, agentKind: 'claude-code', status: 'idle', archivedAt: null, settings: defaults } as const;
  await store.saveSession({ ...saved, turns: [turn] });
  await store.saveSession({ ...saved, id: 'native', threadId: 'new-thread', turns: [] });
  let status = 'online';
  let missing = new Set(['saved', 'native']);
  let reads = 0;
  const manager = new SessionManager('/unused', defaults, store);
  manager.setRegisteredHostExecution({
    store: { async list() { return [{ id: 'runtime', status }]; } },
    async history({ id }: { id: string }) {
      reads++;
      if (missing.has(id)) throw new Error('native history unavailable');
      return { turns: [{ ...turn, completedAt: id === 'saved' ? oldAt : newAt }] };
    },
  } as unknown as RegisteredHostExecution);
  const app = new Hono();
  installProjectsRoutes(app, manager);
  const read = async () => {
    const response = await app.request('/api/projects/overview?id=host&includeSessions=true');
    assert.equal(response.status, 200);
    return (await response.json())[0];
  };
  const lost = await read();
  assert.equal(lost.runtime.status, 'online');
  assert.equal(lost.lastKnownActivityAt, storedAt);
  assert.equal(lost.lastActivityAt, storedAt);
  assert.equal(lost.activitySource, 'stored_turn');
  assert.equal(lost.historyCoverage, 'unavailable');
  assert.equal(lost.observedAt, null);
  assert.equal(lost.sessionCounts.unknown, 2);

  status = 'offline';
  reads = 0;
  const offline = await read();
  assert.equal(reads, 0);
  assert.equal(offline.runtime.status, 'offline');
  assert.equal(offline.historyCoverage, 'unavailable');
  assert.equal(offline.lastKnownActivityAt, storedAt);
  assert.equal(offline.observedAt, null);

  status = 'online';
  missing.delete('saved');
  const partial = await read();
  assert.equal(partial.historyCoverage, 'partial');
  assert.equal(partial.lastKnownActivityAt, storedAt);
  assert.equal(partial.activitySource, 'stored_turn');
  const restoredAfter = Date.now();
  missing.clear();
  const restored = await read();
  assert.equal(restored.historyCoverage, 'complete');
  assert.equal(restored.activitySource, 'native_turn');
  assert.equal(restored.lastKnownActivityAt, newAt);
  assert.ok(Date.parse(restored.observedAt) >= restoredAfter);
});

function fixture(upstream: (request: Request) => Response, filePath = '/workspace/test.html') {
  let calls = 0;
  const app = new Hono();
  installProjectsRoutes(app, { projectFileResponse: async (id: string, path: string, request: Request) => {
    assert.equal(id, 'test-project'); assert.equal(path, filePath);
    calls++; return upstream(request);
  } } as unknown as Parameters<typeof installProjectsRoutes>[1]);
  return { app, url: `/api/projects/test-project/files/content?path=${encodeURIComponent(filePath)}`, calls: () => calls };
}

test('file content is streamed as safe bytes, including the legacy URL', async () => {
  for (const legacy of [false, true]) {
    const { app, url, calls } = fixture(() => new Response('<script>example</script>', {
      headers: { 'Content-Type': 'text/html', 'Content-Length': '24', 'Last-Modified': 'Thu, 01 Oct 2026 00:00:00 GMT' },
    }));
    const response = await app.request(legacy ? url.replace('/content', '') : url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(response.headers.get('content-disposition')!, /^inline;/);
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(await response.text(), '<script>example</script>');
    assert.equal(calls(), 1);
  }
});

test('HEAD forwards the method and returns full length without a body', async () => {
  const { app, url } = fixture(request => {
    assert.equal(request.method, 'HEAD');
    return new Response(null, { headers: { 'Content-Length': '20000000', 'Accept-Ranges': 'bytes' } });
  });
  const response = await app.request(url, { method: 'HEAD' });
  assert.equal(response.headers.get('content-length'), '20000000');
  assert.equal(response.body, null);
});

test('Range and conditional responses preserve upstream status and headers', async () => {
  for (const status of [206, 304, 416]) {
    const { app, url } = fixture(request => {
      assert.equal(request.headers.get('range'), 'bytes=0-4');
      assert.equal(request.headers.get('if-range'), '"version"');
      return new Response(status === 304 ? null : status === 206 ? 'hello' : '', { status,
        headers: { 'Content-Range': status === 416 ? 'bytes */13' : 'bytes 0-4/13', 'Accept-Ranges': 'bytes', ETag: '"version"' } });
    });
    const response = await app.request(url, { headers: { Range: 'bytes=0-4', 'If-Range': '"version"' } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('etag'), '"version"');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-range'), status === 416 ? 'bytes */13' : 'bytes 0-4/13');
    if (status === 304) assert.equal(response.headers.get('content-disposition'), null);
    if (status === 206) assert.equal(await response.text(), 'hello');
  }
});

test('downloads preserve the entire stream above the old 16 MiB limit', async () => {
  const contents = Buffer.alloc(17 * 1024 * 1024, 'x');
  const { app, url } = fixture(() => new Response(contents, { headers: { 'Content-Length': String(contents.length) } }));
  const response = await app.request(url + '&download=1');
  assert.match(response.headers.get('content-disposition')!, /^attachment;/);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(contents));
});

test('native PDF and media viewing is inline, preserves ranges, and allows forced download', async () => {
  for (const mime of ['application/pdf', 'audio/mpeg', 'video/mp4']) {
    for (const download of [false, true]) {
      const { app, url } = fixture(() => new Response('hello', { status: 206, headers: {
        'Content-Type': mime, 'Content-Range': 'bytes 0-4/100', 'Content-Length': '5', 'Accept-Ranges': 'bytes',
      } }), '/workspace/view.pdf');
      const response = await app.request(url + (download ? '&download=1' : ''), { headers: { Range: 'bytes=0-4' } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-type'), mime);
      assert.match(response.headers.get('content-disposition')!, download ? /^attachment;/ : /^inline;/);
      assert.equal(response.headers.get('content-range'), 'bytes 0-4/100');
      assert.equal(response.headers.get('content-length'), '5');
      assert.ok(!response.headers.get('content-security-policy')!.includes('sandbox'));
      assert.match(response.headers.get('content-security-policy')!, /media-src 'self' blob:/);
      assert.equal(await response.text(), 'hello');
    }
  }
});

test('rebuild endpoint returns the newly bound Sandbox for an archived project', async () => {
  const calls: string[] = [];
  const app = new Hono();
  installProjectsRoutes(app, {
    rebuildProjectSandbox: async (projectId: string) => {
      calls.push(projectId);
      return { id: projectId, sandbox: { id: 'new-sandbox', status: 'ready' } } as never;
    },
  } as unknown as Parameters<typeof installProjectsRoutes>[1]);

  const response = await app.request('/api/projects/project-to-rebuild/sandbox/rebuild', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ['project-to-rebuild']);
  assert.deepEqual(await response.json(), {
    id: 'project-to-rebuild',
    sandbox: { id: 'new-sandbox', status: 'ready' },
  });

  for (const removed of ['archive', 'reclaim']) {
    assert.equal((await app.request(`/api/projects/project-to-rebuild/sandbox/${removed}`, { method: 'POST' })).status, 404);
  }
});

test('resume endpoint returns 200 after its operation reaches a terminal state', async () => {
  const app = new Hono();
  installProjectsRoutes(app, {
    resumeProjectSandbox: async (id: string, _signal: AbortSignal, _progress: unknown, key: string) => {
      assert.equal(key, 'wake-1');
      return { id, sandbox: { id: 'same-sandbox', status: 'ready' } };
    },
  } as unknown as Parameters<typeof installProjectsRoutes>[1]);
  const response = await app.request('/api/projects/project-to-resume/sandbox/resume', { method: 'POST', headers: { 'Idempotency-Key': 'wake-1' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'project-to-resume', sandbox: { id: 'same-sandbox', status: 'ready' } });
});

test('open endpoint returns the current snapshot even while a lifecycle operation is running', async () => {
  const app = new Hono();
  let operationStatus: 'succeeded' | 'failed' | 'running' = 'succeeded';
  installProjectsRoutes(app, { enterProject: async (id: string) => ({ id,
    sandboxOperation: { id: 'op-1', kind: 'resume', status: operationStatus, phase: '恢复中', updatedAt: new Date().toISOString() },
  }) as never } as unknown as Parameters<typeof installProjectsRoutes>[1]);
  const completed = await app.request('/api/projects/project-1/open', { method: 'POST' });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json() as { sandboxOperation: { status: string } }).sandboxOperation.status, 'succeeded');
  operationStatus = 'running';
  const running = await app.request('/api/projects/project-1/open', { method: 'POST' });
  assert.equal(running.status, 200);
  assert.equal((await running.json() as { sandboxOperation: { status: string } }).sandboxOperation.status, 'running');
  operationStatus = 'failed';
  const failed = await app.request('/api/projects/project-1/open', { method: 'POST' });
  assert.equal(failed.status, 200, 'terminal lifecycle failures carry their operation snapshot');
  assert.equal((await failed.json() as { sandboxOperation: { status: string } }).sandboxOperation.status, 'failed');
});

test('project reads forward an exact bounded operation wait and reject unbounded waits', async () => {
  const app = new Hono();
  const calls: unknown[] = [];
  app.onError((_error, c) => c.json({ error: 'invalid request' }, 400));
  const manager: Pick<Parameters<typeof installProjectsRoutes>[1], 'readProject'> = { async readProject(id, options, signal) {
    calls.push({ id, options }); assert(signal instanceof AbortSignal); return { id } as never;
  } };
  installProjectsRoutes(app, manager as unknown as Parameters<typeof installProjectsRoutes>[1]);
  const response = await app.request('/api/projects/project-1?waitForOperation=operation-1&waitMs=10000');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(calls, [{ id: 'project-1', options: { waitForOperation: 'operation-1', waitMs: 10_000 } }]);
  for (const query of ['waitMs=10', 'waitForOperation=', 'waitForOperation=operation-1&waitMs=10001',
    'waitForOperation=operation-1&waitMs=-1', 'waitForOperation=operation-1&waitMs=1.5']) {
    assert.equal((await app.request(`/api/projects/project-1?${query}`)).status, 400);
  }
  assert.equal(calls.length, 1);
});


test('installed Agent metadata is available on project reads only', async t => {
  const box = { id: 'box', status: 'paused', template: 'default', workingDirectory: '/workspace' } as const;
  const project: ProjectSummary = {
    id: 'installed', name: 'Project', requirementUrl: null, executionMode: 'sandbox',
    workingDirectory: '/workspace', createdAt: '', updatedAt: '', sessionCount: 0, activeSessionId: null,
    agentProfileId: 'selected-agent', sandbox: box,
  };
  const rebound = { ...project, id: 'rebound', sandbox: { ...box, id: 'rebound-box' } };
  const uninstalled = { ...project, id: 'uninstalled', sandbox: { ...box, id: 'box-without-pin' } };
  const projects = [rebound, project, uninstalled];
  const installation = { agentId: 'installed-agent', revision: 'a'.repeat(64) };
  const manager: Pick<Parameters<typeof createApp>[0], 'listProjectsWithArchives' | 'readProject' | 'updateProject'> = {
    async listProjectsWithArchives() { return projects; },
    async readProject(id) {
      const match = projects.find(item => item.id === id);
      assert.ok(match);
      return match;
    },
    async updateProject() { return rebound; },
  };
  const app = createApp(manager as Parameters<typeof createApp>[0], {} as AppConfig, ['localhost'],
    { read: async () => ({ enabled: true, fetchedAt: '', sandboxes: [] }) },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { async installationFor(input: Pick<Project, 'id' | 'sandbox'>) {
      if (input.sandbox?.id === rebound.sandbox.id) throw new HttpError(409, 'Sandbox 的 Agent 安装记录与项目不匹配');
      if (input.sandbox?.id !== box.id) return undefined;
      assert.equal(input.id, project.id);
      return installation;
    } });
  const request = (path: string, init?: RequestInit) => app.request(path, { ...init, headers: { host: 'localhost' } });
  const installed = { ...project, agentInstallation: installation };

  await t.test('list preserves every row and healthy installation when a pin conflicts', async () => {
    const response = await request('/api/projects');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), [rebound, installed, uninstalled]);
  });
  await t.test('detail includes the installed revision only when available', async () => {
    for (const expected of [installed, uninstalled]) {
      const response = await request(`/api/projects/${expected.id}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), expected);
    }
  });
  await t.test('a pin ownership mismatch returns 409 on project detail', async () => {
    const response = await request(`/api/projects/${rebound.id}`);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'Sandbox 的 Agent 安装记录与项目不匹配' });
  });
  await t.test('a project update skips the lookup and retains its response shape', async () => {
    const response = await request(`/api/projects/${rebound.id}`, { method: 'PATCH', body: '{}' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), rebound);
    assert.equal(Object.hasOwn(project, 'agentInstallation'), false);
  });
});

test('explicit create and restore routes submit the chosen action once', async () => {
  const calls: unknown[] = [];
  const app = new Hono();
  app.onError((error, c) => c.json({}, error instanceof ZodError ? 400 : 500));
  installProjectsRoutes(app, {
    async createProjectSandbox(id: string) { calls.push(['create', id]); return { id } as never; },
    async restoreProjectSandbox(id: string, versionId?: string) { calls.push(['restore', id, versionId]); return { id } as never; },
    async restoreArchivedProject(id: string, versionId?: string) { calls.push(['restore-project', id, versionId]); return { id } as never; },
  } as unknown as Parameters<typeof installProjectsRoutes>[1]);
  assert.equal((await app.request('/api/projects/p/sandbox/create', { method: 'POST' })).status, 200);
  assert.equal((await app.request('/api/projects/p/sandbox/restore', { method: 'POST', body: JSON.stringify({ imageVersionId: 'v2' }) })).status, 200);
  assert.equal((await app.request('/api/projects/p/restore', { method: 'POST', body: JSON.stringify({ imageVersionId: 'v3' }) })).status, 200);
  assert.equal((await app.request('/api/projects/p/restore', { method: 'POST', body: JSON.stringify({ archiveId: 'outside-project' }) })).status, 400);
  assert.equal((await app.request('/api/projects/p/archive', { method: 'POST', body: JSON.stringify({ sandboxId: 'outside-project' }) })).status, 400);
  assert.deepEqual(calls, [['create', 'p'], ['restore', 'p', 'v2'], ['restore-project', 'p', 'v3']]);
});

test('Cellbox registration receives the runtime type while legacy clients can omit it', async () => {
  const calls: unknown[] = [];
  const app = new Hono();
  app.onError((error, c) => c.json({}, error instanceof ZodError ? 400 : 500));
  installProjectsRoutes(app, { assertSandboxConfigured() {}, async createProject(input: ProjectInput) {
    calls.push(input);
    return { id: 'project', runtimeType: input.runtimeType, type: input.type } as ProjectSummary;
  } } as unknown as Parameters<typeof installProjectsRoutes>[1]);
  for (const body of [{ name: 'Box', type: 3, runtimeType: 'cellbox' }, { name: 'Box', type: 3 }]) {
    const response = await app.request('/api/projects', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { id: 'project', runtimeType: 'cellbox', type: 3 });
  }
  assert.equal((await app.request('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'Host', runtimeType: 'wsl' }) })).status, 400);
  assert.deepEqual(calls, Array(2).fill({ name: 'Box', type: 3, runtimeType: 'cellbox' }));
});

test('refresh-runtime forwards the selected Harness release and supports the published default', async () => {
  const calls: (string | undefined)[] = [];
  const app = new Hono();
  installProjectsRoutes(app, { async refreshProjectSandboxRuntime(id: string, revision?: string) {
    assert.equal(id, 'project');
    calls.push(revision);
    return {};
  } } as unknown as Parameters<typeof installProjectsRoutes>[1]);
  const revision = 'f'.repeat(64);
  for (const body of [undefined, JSON.stringify({ revision })]) {
    assert.equal((await app.request('/api/projects/project/sandbox/refresh-runtime', { method: 'POST', body })).status, 200);
  }
  assert.deepEqual(calls, [undefined, revision]);
});

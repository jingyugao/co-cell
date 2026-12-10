import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import type { AppConfig, Project, Session, Settings, Turn } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { createApp } from '../app.js';
import { ClaudeBoxClient } from '../execution/claude-box.js';
import type { SandboxRuntime } from '../execution/container-runtime.js';
import type { ModelService } from '../models/service.js';
import { createResourceProxy } from '../resource-proxy/proxy.js';
import { SessionManager } from '../sessions/manager.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';
import { sandboxProjectHandler } from './coordination-routes.js';
import { ProjectCoordinator } from './coordinator.js';
import { installProjectsRoutes } from './routes.js';

const until = async (check: () => Promise<boolean>, attempts = 100) => {
  for (let i = 0; i < attempts; i++) { if (await check()) return; await delay(5); }
  assert.fail('condition timed out');
};

test('Sandbox CLI coordinates through the shared Box without changing the old chat or restarting the worker', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocell-sandbox-coordination-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new MemoryWebStateStore();
  const projectId = randomUUID(), otherProjectId = randomUUID();
  const old = randomUUID(), next = randomUUID(), worker = randomUUID(), foreign = randomUUID();
  const now = new Date().toISOString();
  const settings: Settings = { executionMode: 'sandbox', workingDirectory: '/home/agent/workspace',
    model: 'test', modelEntryId: 'test-entry', modelReasoningEffort: 'low', sandboxMode: 'danger-full-access',
    webSearchMode: 'disabled', networkAccessEnabled: true };
  const box = { id: 'shared-box', status: 'ready' as const, template: 'test', workingDirectory: settings.workingDirectory };
  await store.saveProject({ id: projectId, name: 'Shared Box', requirementUrl: null, status: 'active', executionMode: 'sandbox',
    workingDirectory: box.workingDirectory, createdAt: now, updatedAt: now, sandbox: box });
  await store.saveProject({ id: otherProjectId, name: 'Other Box', requirementUrl: null, status: 'active', executionMode: 'sandbox',
    workingDirectory: box.workingDirectory, createdAt: now, updatedAt: now, sandbox: { ...box, id: 'other-box' } });
  const session = (id: string): Session => ({
    id, agentKind: 'claude-code', title: id, settings,
    projectId: id === foreign ? otherProjectId : projectId, threadId: id,
    status: 'idle', turns: [], startedAt: now, createdAt: now, updatedAt: now, archivedAt: null,
  });
  for (const id of [old, next, foreign]) await store.saveSession(session(id));
  const submissions: Array<{ sessionId: string; prompt: string }> = [];
  let takeover: Turn | undefined;
  let observedTakeover = false;
  const runtime = {
    async close() {},
    async querySandbox(value) { return { ...value, status: 'ready' }; },
    async *run() { assert.fail('existing Codex worker must continue without a new run'); },
    async nativeRequest() { assert.fail('coordination must not submit a new Codex turn'); },
  } satisfies Partial<SandboxRuntime>;
  const manager = new SessionManager(directory, settings, store, runtime as unknown as SandboxRuntime);
  t.after(() => manager.close());
  class SimulatedClaude extends ClaudeBoxClient {
    override async reserve() { assert.fail('coordinator must use its existing native binding'); }
    override async submit(boxId: string, session: Session, _model: unknown, requestId: string, prompt: string) {
      assert.equal(boxId, box.id);
      submissions.push({ sessionId: session.id, prompt });
      if (prompt.includes('先读取 handoff.md')) takeover = { id: requestId, prompt, images: [], status: 'running', items: [], startedAt: now };
      else if (prompt.endsWith('queued work')) assert.equal(takeover?.status, 'completed');
      return requestId;
    }
    override async snapshot(boxId: string, sessionId: string) {
      assert.equal(boxId, box.id);
      assert.equal(sessionId, next);
      assert(takeover);
      observedTakeover = true;
      return { snapshot: { threadId: next, turns: [takeover] } };
    }
  }
  manager.setModelService({ async claudeSelection() { return {}; } } as unknown as ModelService);
  manager.setClaudeRuntime(new SimulatedClaude(async () => assert.fail('no external ACP connection')));
  await manager.init();
  const running: Turn = { id: randomUUID(), prompt: 'already in flight', images: [], status: 'running', items: [], startedAt: now };
  await store.saveSession({ ...session(worker), agentKind: 'codex', status: 'running', turns: [running] });
  const publicUrl = 'https://cocell.example.test', token = 'operator-test-token-with-at-least-32-characters';
  const operator = createApp(manager, { defaults: settings, sandbox: { enabled: true } } as AppConfig, [], {} as never,
    undefined, undefined, { publicUrl, token, projects: () => [] });
  const operatorPost = (path: string, body: unknown) => operator.request(publicUrl + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await operatorPost(`/api/projects/${projectId}/coordinator`, { sessionId: old })).status, 200);

  let denyPeer = false;
  const proxy = createServer(createResourceProxy({
    async projectForBox(boxId) { assert.equal(boxId, box.id); return projectId; },
    async available() { return []; },
    async upstream() { assert.fail('project calls must stay inside CoCell'); },
  }, async address => {
    assert.equal(address, '127.0.0.1');
    if (denyPeer) throw new HttpError(403, 'unrecognized Box');
    return box.id;
  }, sandboxProjectHandler(manager)));
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve())));
  const address = proxy.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const preload = join(directory, 'box-mount.mjs');
  // Emulate the read-only origin mount in the CLI process without touching the host mount.
  await writeFile(preload, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const readFile = fs.readFile;
fs.readFile = (path, ...args) => path === '/var/lib/cellbox/shared/runtime/api-proxy-origin'
  ? Promise.resolve(${JSON.stringify(origin)}) : readFile(path, ...args);
syncBuiltinESMExports();`);
  const exec = promisify(execFile);
  const cli = async (args: string[], env: NodeJS.ProcessEnv = {}) => JSON.parse((await exec(process.execPath,
    ['--import', preload, 'deploy/box-wrap/tool-client.mjs', 'project', ...args, '--json'],
    { env, timeout: 5000 })).stdout);
  const as = (sessionId: string, ...args: string[]) => cli([...args, '--session', sessionId]);

  await assert.rejects(cli(['current']), /无法识别调用 Session/);
  await assert.rejects(as(foreign, 'status'), /同项目已有的活动 Session/);
  denyPeer = true;
  await assert.rejects(as(worker, 'current'), /HTTP 403.*unrecognized Box/);
  denyPeer = false;
  const base = origin + '/proxy/_cocell/project/api/projects';
  const headers = { 'x-cocell-session-id': worker, 'content-type': 'application/json' };
  assert.equal((await fetch(base)).status, 400);
  assert.equal((await fetch(base + '/overview?id=' + otherProjectId, { headers })).status, 403);
  assert.equal((await fetch(`${base}/${otherProjectId}/join`, { method: 'POST', headers, body: JSON.stringify({ sessionId: worker }) })).status, 403);
  assert.equal((await fetch(`${base}/${projectId}/coordinator`, { method: 'POST', headers, body: JSON.stringify({ sessionId: worker }) })).status, 404);
  assert.equal((await fetch(`${base}/${projectId}/join`, { method: 'POST', headers, body: JSON.stringify({ sessionId: next }) })).status, 400);
  const current = await as(worker, 'current');
  assert.equal(current.coordinatorSessionId, old);
  assert.equal(current.sessionCount, 3);
  assert.equal(current.activity, 'running');
  assert.equal(current.latestProgress, null);
  assert.equal('sessions' in current, false);
  await assert.rejects(cli(['current'], { COCELL_PROJECT_ID: otherProjectId, COCELL_SESSION_ID: worker }), /调用 Session 不属于目标项目/);
  const joined = await as(worker, 'join');
  assert.equal(joined.sessionId, worker);
  assert.deepEqual(await cli(['join'], { COCELL_PROJECT_ID: projectId, COCELL_SESSION_ID: worker }), joined);
  assert.equal((await as(next, 'join')).sessionId, next);
  assert.deepEqual((await manager.projectCoordinator.current(projectId)).participants.map(item => item.sessionId), [worker, next]);

  const sent = await as(worker, 'send', '--message', 'worker progress');
  assert.equal(sent.sourceSessionId, worker);
  await assert.rejects(as(next, 'send', '--message', 'worker progress', '--request-id', sent.requestId), /HTTP 409/);
  await until(async () => (await manager.projectCoordinator.result(projectId, sent.requestId)).messages[0].status === 'accepted');
  assert.equal(submissions[0].sessionId, old);
  assert.ok(submissions[0].prompt.includes(`--session ${old}`) && submissions[0].prompt.includes(sent.requestId));
  const report = ['report', '--generation', '1', '--summary', 'progress', '--activity', 'working', '--request-id', sent.requestId];
  await assert.rejects(as(next, ...report), /HTTP 403.*当前代协调者/);
  assert.equal((await as(old, ...report)).sessionId, old);
  assert.equal((await as(worker, 'result', '--request-id', sent.requestId)).reports[0].sessionId, old);

  const handoff = await as(old, 'handoff', '--generation', '1', '--target', next, '--document', 'handoff.md');
  const queued = await as(worker, 'send', '--message', 'queued work');
  await until(async () => (await manager.projectCoordinator.result(projectId, handoff.handoffId)).messages[0].status === 'accepted');
  assert.equal((await as(worker, 'result', '--request-id', queued.requestId)).messages[0].status, 'queued');
  assert.ok(submissions[1].prompt.includes(`--session ${old} --generation 1 --handoff-id ${handoff.handoffId}`));
  const complete = ['complete', '--generation', '1', '--handoff-id', handoff.handoffId];
  assert.deepEqual(await as(old, ...complete), { coordinatorSessionId: next, generation: 2 });
  await until(async () => observedTakeover);
  assert.equal((await as(worker, 'result', '--request-id', queued.requestId)).messages[0].status, 'queued');
  assert(takeover);
  takeover.status = 'completed';
  await until(async () => (await manager.projectCoordinator.result(projectId, queued.requestId)).messages[0].status === 'accepted', 400);
  assert.deepEqual(submissions.slice(2).map(call => call.sessionId), [next, next]);
  assert.ok(submissions[2].prompt.includes('沿用原 worker') && submissions[2].prompt.includes(`--session ${next}`));
  assert.ok(submissions[3].prompt.endsWith('queued work'));
  await assert.rejects(as(old, ...report), /HTTP 403.*当前代协调者/);
  await assert.rejects(as(old, ...complete), /HTTP 403.*当前代协调者/);
  await assert.rejects(as(old, 'handoff', '--generation', '2', '--target', next, '--document', 'old.md'), /HTTP 403.*当前代协调者/);
  await assert.rejects(as(old, 'resume', '--generation', '2'), /HTTP 403.*当前代协调者/);
  await assert.rejects(as(next, 'resume', '--generation', '1'), /HTTP 403.*当前代协调者/);
  assert.equal((await as(next, 'resume', '--generation', '2')).generation, 2);
  const resumedReport = await as(next, 'report', '--generation', '2', '--summary', 'worker retained',
    '--activity', 'working', '--request-id', queued.requestId);
  assert.equal(resumedReport.sessionId, next);
  assert.deepEqual((await as(worker, 'result', '--request-id', queued.requestId)).reports, [resumedReport]);
  const status = await as(next, 'status', '--include-sessions');
  assert.equal(status.coordinatorSessionId, next);
  assert.deepEqual(status.latestProgress, resumedReport);
  assert.equal(status.sessions.find((session: Session) => session.id === worker).status, 'running');
  assert.equal((await operatorPost(`/api/sessions/${old}/turns`, { prompt: 'ordinary chat after handoff' })).status, 202);
  assert.deepEqual(submissions.at(-1), { sessionId: old, prompt: 'ordinary chat after handoff' });
  assert.equal((await store.getSession(worker))?.threadId, worker);
  assert.deepEqual((await store.getSession(worker))?.turns, [running]);
  assert.equal((await store.listProjectSessions(projectId)).length, 3);
});

test('project coordinator persists delivery, progress, handoff queue and unknown outcomes', async () => {
  const store = new MemoryWebStateStore();
  const id = randomUUID(), old = randomUUID(), next = randomUUID(), worker = randomUUID();
  const now = new Date().toISOString();
  await store.saveProject({ id, name: 'test', requirementUrl: null, status: 'active', executionMode: 'sandbox', workingDirectory: '/workspace', createdAt: now, updatedAt: now } as Project);
  for (const sessionId of [old, next, worker]) await store.saveSession({ id: sessionId, projectId: id, agentKind: sessionId === worker ? 'codex' : 'claude-code', archivedAt: null, settings: { executionMode: 'sandbox' }, turns: [] } as unknown as Session);
  const calls: Array<{ id: string; prompt: string }> = [];
  let fail = false;
  const service = new ProjectCoordinator(store, async (sessionId, prompt) => {
    calls.push({ id: sessionId, prompt });
    if (fail) throw new Error('connection lost');
    return randomUUID();
  });
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, (error instanceof HttpError ? error.status : 400) as 400));
  const manager = new SessionManager('/unused', { executionMode: 'sandbox' } as Settings, store);
  installProjectsRoutes(app, { projectCoordinator: service, listProjectOverviews: manager.listProjectOverviews.bind(manager) } as never);
  const post = (path: string, body: object) => app.request(`/api/projects/${id}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/coordinator', { sessionId: worker })).status, 400);
  assert.equal((await post('/coordinator', { sessionId: old })).status, 200);
  assert.equal((await post('/coordinator', { sessionId: old })).status, 200);
  assert.equal((await service.current(id)).generation, 1);
  assert.equal((await post('/join', { sessionId: worker })).status, 200);
  assert.equal((await post('/join', { sessionId: worker })).status, 200);
  assert.equal((await service.current(id)).participants.length, 1);
  for (const activity of ['blocked', 'waiting_user', 'completed']) {
    const report = await post('/report', { sessionId: old, generation: 1, summary: activity, activity, blockers: [] });
    assert.equal(report.status, 200);
    const [view] = await (await app.request(`/api/projects/overview?id=${id}`)).json();
    assert.equal(view.activity, activity);
    assert.equal(view.needsAttention, activity !== 'completed');
  }
  const requestId = randomUUID(), messageId = randomUUID();
  const message = { requestId, messageId, message: 'start task' };
  assert.equal((await post('/messages', message)).status, 202);
  assert.equal((await post('/messages', message)).status, 202);
  await until(async () => (await service.result(id, requestId)).messages[0]?.status === 'accepted');
  assert.equal(calls.filter(call => call.prompt.endsWith('\n\nstart task')).length, 1);
  assert.equal((await post('/report', { sessionId: old, generation: 1, summary: 'progress', activity: 'working', blockers: ['waiting'], requestId })).status, 200);
  const result = await (await app.request(`/api/projects/${id}/messages/${requestId}`)).json() as { reports: unknown[] };
  assert.equal(result.reports.length, 1);
  const [overview] = await (await app.request(`/api/projects/overview?id=${id}`)).json();
  assert.deepEqual(overview.latestProgress, result.reports[0]);
  assert.equal(overview.activity, 'working');
  assert.equal(overview.lastActivityAt, overview.latestProgress.reportedAt);
  assert.deepEqual(overview.delivery, { queued: 0, submitting: 0, accepted: 1, unknown: 0 });
  assert.deepEqual(overview.attentionReasons, ['reported_blocker']);
  const handoff = await service.handoff(id, next, 'handoff.md');
  const queued = randomUUID();
  await service.send(id, 'queued work', queued, queued);
  await until(async () => (await service.result(id, handoff.handoffId)).messages[0]?.status === 'accepted');
  assert.equal((await service.result(id, queued)).messages[0].status, 'queued');
  await service.complete(id, old, 1, handoff.handoffId);
  await until(async () => (await service.result(id, queued)).messages[0]?.status === 'accepted');
  const takeover = calls.findIndex(call => call.id === next && call.prompt.includes('先读取'));
  const queuedCall = calls.findIndex(call => call.prompt.endsWith('\n\nqueued work'));
  assert(takeover >= 0 && takeover < queuedCall);
  assert.equal(calls[queuedCall].id, next);
  assert.equal(calls.some(call => call.id === worker), false);
  await assert.rejects(service.report(id, old, 1, { summary: 'stale', activity: 'working', blockers: [] }), /不是当前代/);
  fail = true;
  const unknown = randomUUID();
  await service.send(id, 'unknown', unknown, unknown);
  await until(async () => (await service.result(id, unknown)).messages[0]?.status === 'unknown');
  fail = false;
  await service.resume(id);
  await service.send(id, 'unknown', unknown, unknown);
  await delay(20);
  assert.equal(calls.filter(call => call.prompt.endsWith('\n\nunknown')).length, 1);
  const interrupted = randomUUID();
  await store.mutateProject(id, project => { project.coordinator!.messages.push({ messageId: interrupted, requestId: interrupted, message: 'interrupted', kind: 'message', status: 'submitting', createdAt: now, sessionId: next, generation: 2 }); });
  const afterRestart = new ProjectCoordinator(store, async () => { assert.fail('interrupted submission must not be replayed'); });
  assert.equal((await afterRestart.result(id, interrupted)).messages[0].status, 'unknown');
  await afterRestart.resume(id);
  const saved = await store.getProject(id);
  assert.equal(saved?.coordinator?.coordinatorSessionId, next);
  assert.equal(saved?.coordinator?.generation, 2);
  assert.equal(saved?.coordinator?.latestProgress?.summary, 'progress');

  const [withUnknownDelivery] = await manager.listProjectOverviews([id]);
  assert.equal(withUnknownDelivery.delivery.unknown, 1);
  assert.equal(withUnknownDelivery.delivery.submitting, 1);
  assert.ok(withUnknownDelivery.attentionReasons.includes('delivery_unknown'));
});

test('an unknown takeover blocks queued work on subsequent resume', async () => {
  const store = new MemoryWebStateStore(), id = randomUUID(), old = randomUUID(), next = randomUUID(), now = new Date().toISOString();
  await store.saveProject({ id, name: 'test', requirementUrl: null, status: 'active', executionMode: 'sandbox', workingDirectory: '/workspace', createdAt: now, updatedAt: now });
  for (const sessionId of [old, next]) await store.saveSession({ id: sessionId, projectId: id, agentKind: 'claude-code', archivedAt: null, settings: { executionMode: 'sandbox' }, turns: [] } as unknown as Session);
  const calls: string[] = [];
  const service = new ProjectCoordinator(store, async (_id, prompt) => { calls.push(prompt); if (prompt.includes('先读取')) throw new Error('lost'); return randomUUID(); });
  await service.assign(id, old);
  const handoff = await service.handoff(id, next, 'handoff.md');
  const requestId = randomUUID();
  await service.send(id, 'after takeover', requestId, requestId);
  await until(async () => (await service.result(id, handoff.handoffId)).messages.some(message => message.kind === 'handoff' && message.status === 'accepted'));
  await service.complete(id, old, 1, handoff.handoffId);
  await until(async () => (await service.result(id, handoff.handoffId)).messages.some(message => message.kind === 'takeover' && message.status === 'unknown'));
  await service.resume(id);
  assert.equal((await service.result(id, requestId)).messages[0].status, 'queued');
  assert.equal(calls.some(prompt => prompt.endsWith('\n\nafter takeover')), false);
});

test('wake failure keeps a message queued and inactive projects are not resumed', async () => {
  const store = new MemoryWebStateStore(), id = randomUUID(), sessionId = randomUUID(), now = new Date().toISOString();
  await store.saveProject({ id, name: 'test', requirementUrl: null, status: 'active', executionMode: 'sandbox', workingDirectory: '/workspace', createdAt: now, updatedAt: now });
  await store.saveSession({ id: sessionId, projectId: id, agentKind: 'claude-code', archivedAt: null, settings: { executionMode: 'sandbox' }, turns: [] } as unknown as Session);
  let wakes = 0, submits = 0;
  const service = new ProjectCoordinator(store, async () => { submits++; return randomUUID(); }, async () => { wakes++; throw new Error('paused'); });
  await service.assign(id, sessionId);
  await service.resume(id);
  assert.equal(wakes, 0);
  const messageId = randomUUID();
  await service.send(id, 'queued', messageId, messageId);
  await until(async () => wakes > 0 && (await service.result(id, messageId)).messages[0]?.status === 'queued');
  assert.equal(submits, 0);
  const manager = new SessionManager('/unused', { executionMode: 'sandbox' } as Settings, store);
  const [overview] = await manager.listProjectOverviews([id]);
  assert.equal(overview.activity, 'queued');
  assert.equal(overview.needsAttention, true);
  assert.deepEqual(overview.attentionReasons, ['queued_delivery_error']);
  assert.deepEqual(overview.delivery, { queued: 1, submitting: 0, accepted: 0, unknown: 0 });
  await store.mutateProject(id, project => { project.status = 'completed'; });
  await assert.rejects(service.resume(id), /活动状态/);
  assert.equal(wakes, 1);
});

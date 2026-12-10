import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import type { Project, Session } from '../../protocol/types.js';
import { HttpError } from '../../util/errors.js';
import { MemoryWebStateStore } from '../testing/memory-web-state.js';
import { ProjectCoordinator } from './coordinator.js';
import { installProjectsRoutes } from './routes.js';

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await delay(5); }
  assert.fail('condition timed out');
};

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
  installProjectsRoutes(app, { projectCoordinator: service,
    async listProjectsWithArchives() { const project = await store.getProject(id); return project ? [project] : []; },
    async listStored() { return store.listSessions(); } } as never);
  const post = (path: string, body: object) => app.request(`/api/projects/${id}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/coordinator', { sessionId: worker })).status, 400);
  assert.equal((await post('/coordinator', { sessionId: old })).status, 200);
  assert.equal((await post('/coordinator', { sessionId: old })).status, 200);
  assert.equal((await service.current(id)).generation, 1);
  assert.equal((await post('/join', { sessionId: worker })).status, 200);
  assert.equal((await post('/join', { sessionId: worker })).status, 200);
  assert.equal((await service.current(id)).participants.length, 1);
  const requestId = randomUUID(), messageId = randomUUID();
  const message = { requestId, messageId, message: 'start task' };
  assert.equal((await post('/messages', message)).status, 202);
  assert.equal((await post('/messages', message)).status, 202);
  await until(async () => (await service.result(id, requestId)).messages[0]?.status === 'accepted');
  assert.equal(calls.filter(call => call.prompt === 'start task').length, 1);
  assert.equal((await post('/report', { sessionId: old, generation: 1, summary: 'progress', activity: 'working', blockers: ['waiting'], requestId })).status, 200);
  const result = await (await app.request(`/api/projects/${id}/messages/${requestId}`)).json() as { reports: unknown[] };
  assert.equal(result.reports.length, 1);
  const overview = await (await app.request(`/api/projects/overview?id=${id}`)).json() as Array<{ latestProgress: { summary: string } }>;
  assert.equal(overview[0].latestProgress.summary, 'progress');
  const handoff = await service.handoff(id, next, 'handoff.md');
  const queued = randomUUID();
  await service.send(id, 'queued work', queued, queued);
  await until(async () => (await service.result(id, handoff.handoffId)).messages[0]?.status === 'accepted');
  assert.equal((await service.result(id, queued)).messages[0].status, 'queued');
  await service.complete(id, old, 1, handoff.handoffId);
  await until(async () => (await service.result(id, queued)).messages[0]?.status === 'accepted');
  const takeover = calls.findIndex(call => call.id === next && call.prompt.includes('先读取'));
  const queuedCall = calls.findIndex(call => call.prompt === 'queued work');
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
  assert.equal(calls.filter(call => call.prompt === 'unknown').length, 1);
  const interrupted = randomUUID();
  await store.mutateProject(id, project => { project.coordinator!.messages.push({ messageId: interrupted, requestId: interrupted, message: 'interrupted', kind: 'message', status: 'submitting', createdAt: now, sessionId: next, generation: 2 }); });
  const afterRestart = new ProjectCoordinator(store, async () => { assert.fail('interrupted submission must not be replayed'); });
  assert.equal((await afterRestart.result(id, interrupted)).messages[0].status, 'unknown');
  await afterRestart.resume(id);
  const saved = await store.getProject(id);
  assert.equal(saved?.coordinator?.coordinatorSessionId, next);
  assert.equal(saved?.coordinator?.generation, 2);
  assert.equal(saved?.coordinator?.latestProgress?.summary, 'progress');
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
  assert.equal(calls.includes('after takeover'), false);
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
  await store.mutateProject(id, project => { project.status = 'completed'; });
  await assert.rejects(service.resume(id), /活动状态/);
  assert.equal(wakes, 1);
});

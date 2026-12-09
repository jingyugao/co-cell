import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectSummary, SessionSummary } from '../../protocol/types.js';
import { readRoute, resolveSelection, routeUrl } from './navigation.js';

const project = (id: string, archivedAt: string | null): ProjectSummary => ({
  id, name: id, requirementUrl: null, executionMode: 'sandbox', workingDirectory: '/home/agent/workspace',
  archivedAt, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  sessionCount: 0, activeSessionId: null,
  sandbox: { id: `sandbox-${id}`, status: 'ready', template: 'default', workingDirectory: '/home/agent/workspace' },
});

test('workspace and management paths select distinct pages and round-trip', () => {
  const workspace = readRoute(new URL('http://localhost/projects/project_1'));
  assert.equal(workspace.page, 'chat');
  assert.equal(workspace.projectId, 'project_1');
  assert.equal(workspace.projectManage, undefined);
  assert.equal(routeUrl(workspace.page, workspace), '/projects/project_1');

  for (const path of ['/projects/project_1/manage', '/projects/project_1/manage/']) {
    const manage = readRoute(new URL(`http://localhost${path}`));
    assert.deepEqual(manage, {
      page: 'projects', projectId: 'project_1', projectManage: true, sessionId: null, explicit: true, invalid: false,
    });
    assert.equal(routeUrl(manage.page, manage, manage.hashSearch, manage.projectManage), '/projects/project_1/manage');
  }
});

test('management routing leaves session and defect routes intact and rejects malformed paths', () => {
  const defects = readRoute(new URL('http://localhost/projects/project-1/#defects'));
  assert.equal(defects.page, 'defects');
  assert.equal(defects.projectId, 'project-1');
  assert.equal(defects.projectManage, undefined);
  assert.equal(routeUrl(defects.page, defects), '/projects/project-1#defects');

  const session = readRoute(new URL('http://localhost/sessions/session-1/'));
  assert.equal(session.sessionId, 'session-1');
  assert.equal(session.invalid, false);
  for (const path of ['/sessions/session-1/manage', '/projects//manage', '/projects/project.1/manage',
    '/projects/project-1/manage/extra', `/projects/${'a'.repeat(101)}/manage`]) {
    const route = readRoute(new URL(`http://localhost${path}`));
    assert.equal(route.invalid, true, path);
    assert.equal(route.projectManage, undefined, path);
    assert.equal(route.projectId, null, path);
  }
});

test('direct management routes can inspect archived projects and retain the ID of a missing project', () => {
  const archived = project('archived', '2026-09-01T00:00:00.000Z');
  for (const id of [archived.id, 'missing']) {
    const route = readRoute(new URL(`http://localhost/projects/${id}/manage`));
    assert.deepEqual(resolveSelection(route, [], [archived]), { sessionId: null, projectId: id });
  }
});

test('workspace routes open pending and checkpointed projects before their runtime is ready', () => {
  storage.clear();
  const pending = { ...project('pending', null), sandbox: undefined,
    sandboxOperation: { kind: 'create' as const, status: 'running' as const, phase: '创建 Sandbox', updatedAt: '2026-09-30T00:00:00Z' } };
  const paused = project('paused', null); paused.sandbox!.status = 'paused';
  const ready = project('ready', null);
  const route = { page: 'chat' as const, sessionId: null, projectId: null, explicit: false, invalid: false };
  assert.equal(resolveSelection(route, [], [pending, paused, ready]).projectId, pending.id);
  for (const value of [pending, paused, { ...pending, sandboxOperation: undefined }]) {
    const result = resolveSelection({ ...route, projectId: value.id, explicit: true }, [], [value]);
    assert.equal(result.projectId, value.id);
    assert.equal(result.error, undefined);
    const session = { id: `session-${value.id}`, projectId: value.id } as SessionSummary;
    assert.equal(resolveSelection({ ...route, sessionId: session.id, explicit: true }, [session], [value]).sessionId, session.id);
  }
});

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null } });

test('default project selection excludes archived projects and cached archived sessions', () => {
  const archived = project('archived', '2026-09-01T00:00:00.000Z');
  const active = project('active', null);
  const archivedSession = { id: 'session-1', projectId: archived.id } as SessionSummary;
  storage.set('codex-project', archived.id);
  storage.set('codex-session', archivedSession.id);

  const selected = resolveSelection({ page: 'chat', sessionId: null, projectId: null, explicit: false, invalid: false }, [archivedSession], [archived, active]);
  assert.deepEqual(selected, { sessionId: null, projectId: active.id });
});

test('direct project and session routes cannot enter an archived project', () => {
  const archived = project('archived', '2026-09-01T00:00:00.000Z');
  const archivedSession = { id: 'session-1', projectId: archived.id } as SessionSummary;
  const projectRoute = resolveSelection({ page: 'chat', sessionId: null, projectId: archived.id, explicit: true, invalid: false }, [archivedSession], [archived]);
  const sessionRoute = resolveSelection({ page: 'chat', sessionId: archivedSession.id, projectId: null, explicit: true, invalid: false }, [archivedSession], [archived]);

  assert.match(projectRoute.error ?? '', /已归档/);
  assert.match(sessionRoute.error ?? '', /已归档/);
  assert.equal(projectRoute.projectId, null);
  assert.equal(sessionRoute.sessionId, null);
});

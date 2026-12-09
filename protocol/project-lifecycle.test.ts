import assert from 'node:assert/strict';
import test from 'node:test';
import { projectLifecyclePath } from './project-lifecycle.js';
import { serverFrame } from './runtime-connector.js';

test('project lifecycle paths are scoped to the project and encode its identifier', () => {
  assert.equal(projectLifecyclePath('p', 'archive'), '/api/projects/p/archive');
  assert.equal(projectLifecyclePath('p/child', 'restore'), '/api/projects/p%2Fchild/restore');
});

test('a revoked workspace receipt is acknowledged on the current Runtime generation', () => {
  const frame = { type: 'heartbeatAck', generation: 2, rejectedWorkspace: {
    code: 'WORKSPACE_UNREGISTERED', workspaceId: 'a'.repeat(64), projectId: '4122bc7d-05cc-4e54-a5fe-d6b21e45bbdc',
  } };
  assert.deepEqual(serverFrame.parse(frame), frame);
  assert.deepEqual(serverFrame.parse({ type: 'heartbeatAck', generation: 2 }), { type: 'heartbeatAck', generation: 2 });
  assert.equal(serverFrame.safeParse({ ...frame, rejectedWorkspace: { code: 'WORKSPACE_UNREGISTERED' } }).success, false);
});

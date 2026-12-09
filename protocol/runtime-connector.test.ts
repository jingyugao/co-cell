import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { cellboxProjectRegistration, registerHostRequest, registerWorkspaceRequest, workspaceRegistration } from './runtime-connector.js';

test('the runtime registration contracts distinguish WSL and Cellbox and accept legacy requests', () => {
  const host = { code: 'pairing-code', name: 'dev' };
  const workspace = { path: '/src/co-cell' };
  assert.deepEqual(registerHostRequest.parse(host), host);
  assert.deepEqual(registerWorkspaceRequest.parse(workspace), workspace);
  assert.equal(registerHostRequest.parse({ ...host, runtimeType: 'wsl' }).runtimeType, 'wsl');
  assert.equal(registerWorkspaceRequest.parse({ ...workspace, runtimeType: 'wsl' }).runtimeType, 'wsl');
  assert.equal(registerHostRequest.safeParse({ ...host, runtimeType: 'cellbox' }).success, false);
  assert.equal(registerWorkspaceRequest.safeParse({ ...workspace, runtimeType: 1 }).success, false);

  const grant = { ...workspace, runtimeId: randomUUID(), projectId: randomUUID(), workspaceId: 'a'.repeat(64) };
  assert.deepEqual(workspaceRegistration.parse(grant), grant);
  assert.equal(workspaceRegistration.parse({ ...grant, runtimeType: 'wsl' }).runtimeType, 'wsl');
  assert.equal(workspaceRegistration.safeParse({ ...grant, runtimeType: 'cellbox' }).success, false);

  assert.deepEqual(cellboxProjectRegistration.parse({}), { runtimeType: 'cellbox' });
  assert.deepEqual(cellboxProjectRegistration.parse({ runtimeType: 'cellbox' }), { runtimeType: 'cellbox' });
  assert.equal(cellboxProjectRegistration.safeParse({ runtimeType: 'wsl' }).success, false);
});

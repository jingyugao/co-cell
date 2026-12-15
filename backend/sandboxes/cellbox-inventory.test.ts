import assert from 'node:assert/strict';
import test from 'node:test';
import type { CellboxSandboxProvider } from '../../packages/sandbox/src/providers/cellbox/index.js';
import { CellboxSandboxInventory } from './cellbox-inventory.js';
import { sandboxInventoryLabel } from '../../util/sandbox-inventory.js';

test('inventory keeps each Kubernetes and local checkpoint resource and displays intermediate phases', async () => {
  const phases = ['creating', 'checkpointing', 'suspending', 'suspended', 'resuming', 'restoring', 'staged', 'failed', 'deleting', 'deleted'];
  const rows = phases.map(phase => ({ id: `box-${phase}`, profileId: 'k8s', phase, image: 'image', createdAt: '2026-10-01T00:00:00Z' }));
  const provider = { listInventory: async () => ({ boxes: rows, checkpoints: rows }) } as unknown as CellboxSandboxProvider;
  const data = await new CellboxSandboxInventory(provider).read([]);
  assert.equal(data.sandboxes.length, phases.length * 2);
  assert.deepEqual(data.sandboxes.filter(box => box.inventorySource === 'kubernetes').map(box => box.phase), phases);
  assert.deepEqual(data.sandboxes.filter(box => box.inventorySource === 'node').map(box => box.phase), phases);
  assert.equal(sandboxInventoryLabel(data.sandboxes[1]), '保存快照中');
  assert.equal(sandboxInventoryLabel(data.sandboxes[4]), '恢复中');
  assert.equal(sandboxInventoryLabel(data.sandboxes[8]), '删除中');
});

test('a retained volume backup source is not a dangling Box after project cutover', async () => {
  const createdAt = '2026-10-01T00:00:00Z';
  const provider = { listInventory: async () => ({ checkpoints: [], boxes: ['old', 'unowned'].map(id =>
    ({ id, profileId: 'k8s', phase: 'failed', image: 'image', createdAt })) }) } as unknown as CellboxSandboxProvider;
  const data = await new CellboxSandboxInventory(provider).read([], [{
    id: 'one', name: 'One', type: 1, status: 'active', requirementUrl: null, executionMode: 'sandbox',
    createdAt, updatedAt: createdAt, workingDirectory: '/home/agent/workspace', sessionCount: 0, activeSessionId: null,
    sandbox: { id: 'new', template: 'k8s', status: 'ready', workingDirectory: '/home/agent/workspace' },
    remoteArchives: [{ storageType: 'cellbox-volume', id: 'volume:a:b', volumeId: 'a', snapshotId: 'b',
      ownerKey: 'project:one', profileId: 'k8s', sourceSandboxId: 'old', createdAt, mounts: [], threadIds: [] }],
  }]);
  assert.deepEqual(data.sandboxes.map(row => [row.project?.id, row.dangling]), [['one', false], [undefined, true]]);
});

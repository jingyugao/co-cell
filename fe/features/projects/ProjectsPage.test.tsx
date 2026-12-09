import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectSummary } from '../../../protocol/types.js';
import { projectPrimaryAction } from './project-primary-action.js';

// The Node renderer only needs the markup. Browser integration loads the CSS through Vite.
register(`data:text/javascript,${encodeURIComponent(`
  export function resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('.css')) return { url: 'data:text/javascript,', shortCircuit: true };
    return nextResolve(specifier, context);
  }
`)}`);
const { default: ProjectsPage } = await import('./ProjectsPage.js');

const now = '2026-09-20T10:00:00.000Z';
const backup = { createdAt: now, sizeBytes: 42, sha256: 'a'.repeat(64) };

function box(status: NonNullable<ProjectSummary['sandbox']>['status'] = 'ready') {
  return { id: 'current-box', status, template: 'default', workingDirectory: '/workspace' };
}

function project(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'project-1', name: '项目', requirementUrl: null, executionMode: 'sandbox', workingDirectory: '/workspace',
    createdAt: now, updatedAt: now, sessionCount: 0, activeSessionId: null,
    ...overrides,
  };
}

function page(projects: ProjectSummary[], initialView?: 'active' | 'completed' | 'archived') {
  return renderToStaticMarkup(<ProjectsPage
    projects={projects} config={null} loading={false} initialView={initialView}
    onRefresh={async () => projects} onCreate={async () => project()} onUpdate={async () => project()}
    onDelete={async () => {}} onCreateSandbox={async () => project()} onRestoreSandbox={async () => project()} onRestoreProject={async () => project()}
    onReleaseSandbox={async () => project()} onResumeSandbox={async () => project()} onCheckpointSandbox={async () => project()}
    onUpgradeHarness={async () => project()} onBackupSandbox={async () => project()} onArchiveProject={async () => project()}
    onOpenProject={() => {}} onViewBackup={() => {}} onMenu={() => {}} onBack={() => {}}
  />);
}

function row(html: string) {
  const match = html.match(/<article[\s\S]*?<\/article>/);
  assert.ok(match, 'project row is rendered');
  return match[0];
}

test('a running task, paused Box, and ongoing backup are labeled independently', () => {
  const html = row(page([project({
    sandbox: box('paused'), sessionCount: 2, activeSessionId: 'running-session', latestBackup: backup,
    sandboxBackup: { id: 'backup', sandboxId: 'current-box', status: 'running', phase: '上传中', updatedAt: now },
  })]));
  assert.match(html, />进行中<\/span>/);
  assert.match(html, />执行中<\/span>/);
  assert.match(html, />已暂停<\/span>/);
  assert.match(html, />备份中<\/span>/);
  assert.match(html, /最新备份[\s\S]*<time[^>]*>/);
  assert.match(html, /2 个会话/);
});

test('the list shows read-only Agent and Box summaries without the old technical controls', () => {
  const html = row(page([project({
    requirementUrl: 'https://example.test/requirement',
    agentProfileId: 'selected-agent',
    agentInstallation: { agentId: 'installed-agent', revision: 'installed-revision' },
    sandbox: { ...box(), image: { reference: 'example.test/node:2.0', id: 'current', repoDigests: [], version: '2.0' } },
    sandboxMounts: [{ volumeId: 'project-volume', mountPath: '/workspace' }],
    sandboxOperation: { kind: 'checkpoint', phase: '已暂停', status: 'succeeded', updatedAt: now },
  })]));
  assert.match(html, /href="https:\/\/example\.test\/requirement"/);
  assert.match(html, /installed-agent/);
  assert.match(html, /installed-revision/);
  assert.match(html, /2\.0/);
  assert.doesNotMatch(html, /<select|project-volume|Checkpoint|Sandbox 操作|工具权限|磁盘备份|释放运行环境/);
  assert.equal([...html.matchAll(/class="primary-button"/g)].length, 1);
  assert.match(html, /class="primary-button"[^>]*>进入项目<\/button>/);
});

test('latest backup keeps its timestamp when the current backup fails', () => {
  const recentBackup = { ...backup, createdAt: new Date(Date.now() - 23 * 60 * 1000).toISOString() };
  const html = row(page([project({
    latestBackup: recentBackup,
    sandboxBackup: { id: 'failed', status: 'failed', phase: '上传', updatedAt: now },
  })]));
  assert.match(html, />备份失败<\/span>/);
  assert.match(html, /最新备份[\s\S]*23 分前/);
});

test('completed and archived rows keep separate lifecycle labels and one primary control', () => {
  const completed = row(page([project({ status: 'completed', sandbox: box('paused') })], 'completed'));
  assert.match(completed, />已完成<\/span>/);
  assert.match(completed, />空闲<\/span>/);
  assert.match(completed, />已暂停<\/span>/);
  assert.match(completed, /class="primary-button"[^>]*>恢复使用中<\/button>/);
  assert.doesNotMatch(completed, />删除<\/button>|>恢复运行<\/button>/);

  const archived = row(page([project({ archivedAt: now, latestBackup: backup })], 'archived'));
  assert.match(archived, />已归档<\/span>/);
  assert.match(archived, /class="primary-button"[^>]*>恢复项目<\/button>/);
  assert.doesNotMatch(archived, />新建 Sandbox<\/button>|>进入项目<\/button>/);
});

test('deleting projects stay in the dedicated retry section', () => {
  const html = page([project({
    status: 'deleting',
    sandboxOperation: { kind: 'delete', status: 'failed', phase: '清理中', error: '清理失败', updatedAt: now },
  })]);
  assert.match(html, /aria-label="删除中项目"/);
  assert.match(html, /role="alert">清理失败/);
  assert.match(html, />重试删除<\/button>/);
  assert.doesNotMatch(html, /<article/);
});

test('primary actions respect project lifecycle and observed Box availability', () => {
  const paused = box('paused');
  const mounts = [{ volumeId: 'retained-volume', mountPath: '/workspace' }];
  const cases: [string, Partial<ProjectSummary>, ReturnType<typeof projectPrimaryAction>][] = [
    ['local workspace', { executionMode: 'local' }, 'open'],
    ['healthy Box with an active task', { sandbox: box(), activeSessionId: 'task' }, 'open'],
    ['paused Box', { sandbox: paused }, 'resume'],
    ['paused Box with an active task', { sandbox: paused, activeSessionId: 'task' }, 'review'],
    ['Box transition', { sandbox: { ...paused, phase: 'suspending' }, latestBackup: backup }, 'review'],
    ['unknown outcome', { sandbox: paused, sandboxOperation: { kind: 'resume', status: 'unknown', phase: '待确认', updatedAt: now } }, 'review'],
    ['unknown observation with backup', { sandbox: box('unknown'), latestBackup: backup }, 'review'],
    ['failed Box with backup', { sandbox: box('unavailable'), latestBackup: backup }, 'restore'],
    ['failed Box without backup', { sandbox: box('unavailable') }, 'review'],
    ['first Box', {}, 'create'],
    ['released Box with retained disks', { sandboxMounts: mounts, latestBackup: backup }, 'create'],
    ['released Box with only backup', { sandboxReclaimedAt: now, latestBackup: backup }, 'restore'],
    ['pending archive cleanup', { archiveCleanupSourceId: 'box', latestBackup: backup }, 'review'],
    ['completed project', { status: 'completed', sandbox: paused }, 'reactivate'],
    ['archived project without backup', { status: 'archived' }, 'review'],
    ['archived project with backup', { status: 'archived', latestBackup: backup, sandboxMounts: mounts }, 'restore'],
    ['deleting project', { status: 'deleting', latestBackup: backup }, 'review'],
  ];
  for (const [name, overrides, expected] of cases) assert.equal(projectPrimaryAction(project(overrides)), expected, name);
});

const { default: ProjectDetailPage } = await import('./ProjectDetailPage.js');
const { projectEnvironmentState } = await import('./ProjectEnvironmentPanel.js');
const { projectLifecycleActions } = await import('./ProjectLifecyclePanel.js');

test('detail environment keeps task, lifecycle, and unknown outcome guards', () => {
  const paused = box('paused');
  const retained = [{ volumeId: 'disk', mountPath: '/workspace' }];
  const unknown = { kind: 'resume', status: 'unknown', phase: '待确认', updatedAt: now } as const;
  const cases: [string, Partial<ProjectSummary>, string[], boolean, boolean][] = [
    ['running', { sandbox: box() }, ['checkpoint', 'upgradeHarness', 'release'], false, false],
    ['task running', { sandbox: box(), activeSessionId: 'session' }, ['upgradeHarness'], false, false],
    ['paused', { sandbox: paused, latestBackup: backup }, ['resume', 'backup', 'release'], true, true],
    ['unknown mutation', { sandbox: paused, latestBackup: backup, sandboxOperation: unknown }, [], false, false],
    ['unknown observation', { sandbox: box('unknown'), latestBackup: backup }, ['release'], false, true],
    ['backup running', { sandbox: paused, latestBackup: backup, sandboxBackup: {
      id: 'backup', status: 'running', phase: '上传', sandboxId: paused.id, updatedAt: now,
    } }, ['resume', 'release'], false, false],
    ['released with disk', { sandboxMounts: retained, latestBackup: backup }, ['create', 'backup', 'restore'], true, true],
    ['archive cleanup pending', { sandboxMounts: retained, archiveCleanupSourceId: 'old-box', latestBackup: backup }, [], true, false],
    ['legacy archive', { archivedAt: now, latestBackup: backup }, [], false, false],
    ['completed', { status: 'completed', sandbox: paused, latestBackup: backup }, ['backup'], true, true],
    ['deleting', { status: 'deleting', latestBackup: backup }, [], false, false],
    ['removed', { removedAt: now, latestBackup: backup }, [], false, false],
  ];
  for (const [name, overrides, actions, archive, existingBackup] of cases) {
    const item = project(overrides);
    const state = projectEnvironmentState(item);
    const lifecycle = projectLifecycleActions(item, state);
    assert.deepEqual(state.actions.filter(action => !action.disabledReason).map(action => action.id), actions, name);
    assert.equal(lifecycle.archive?.allowed ?? false, archive, name);
    assert.equal(lifecycle.useExistingBackup, existingBackup, name);
  }
});

test('detail overview shows task and progress fallbacks using only observed data', () => {
  const item = project({ activeSessionId: 'not-loaded', sandbox: box('paused') });
  const sameProject = async () => item;
  const html = renderToStaticMarkup(<ProjectDetailPage project={item} sessions={[]} agents={[]}
    onUpdate={sameProject} onRefresh={sameProject} onDelete={async () => {}}
    onCreateSandbox={sameProject} onRestoreSandbox={sameProject} onReleaseSandbox={sameProject}
    onResumeSandbox={sameProject} onCheckpointSandbox={sameProject} onUpgradeHarness={sameProject}
    onBackupSandbox={sameProject} onArchiveProject={sameProject} onRestoreProject={sameProject} onOpenProject={() => {}}
    onOpenSession={() => {}} onOpenFile={() => {}} onBack={() => {}} />);
  assert.match(html, /任务执行中/);
  assert.match(html, /title="打开 PROJECT_STATUS.md"/);
  assert.match(html, /暂无备份/);
  assert.doesNotMatch(html, /有配置待应用/);
});

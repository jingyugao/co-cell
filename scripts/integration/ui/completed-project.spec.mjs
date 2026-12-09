import { test, expect, openProjectDetails } from './fixture.mjs';

async function openCompletedProject(page, ui) {
  ui.addCompletedProject();
  await page.goto('/#projects');
  await page.getByRole('button', { name: /^已完成 \d+$/ }).click();
  const card = page.getByRole('article', { name: '已完成项目', exact: true });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '更多', exact: true }).click();
  return card;
}

test('completed project row offers restore and delete without active lifecycle actions', async ({ page, ui }) => {
  const row = await openCompletedProject(page, ui);
  await expect(row.getByRole('button', { name: '恢复使用中', exact: true })).toBeEnabled();
  const disclosure = row.getByRole('group', { name: '更多项目操作' });
  await expect(disclosure.getByRole('button')).toHaveText(['刷新状态', '删除']);
  await expect(disclosure.getByRole('link', { name: '项目详情', exact: true })).toHaveAttribute('href', '/projects/completed/manage');
  await expect(row.getByRole('button', { name: /工具权限|进入项目|恢复运行|Checkpoint|磁盘备份|归档/ })).toHaveCount(0);
  await disclosure.getByRole('link', { name: '项目详情', exact: true }).click();
  await page.getByRole('tab', { name: '备份与记录', exact: true }).click();
  const backup = page.getByRole('region', { name: '备份', exact: true });
  await expect(backup.getByRole('button', { name: '磁盘备份', exact: true })).toBeEnabled();
  await expect(backup.getByRole('button', { name: /归档/ })).toHaveCount(0);
});

test('restore only moves a completed project to active with PATCH', async ({ page, ui }) => {
  const card = await openCompletedProject(page, ui);
  await card.getByRole('button', { name: '恢复使用中', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '已恢复为使用中' })).toBeVisible();
  const patch = ui.calls.filter(call => call.method === 'PATCH' && call.path === '/api/projects/completed');
  expect(patch).toHaveLength(1);
  expect(ui.projects.get('completed').status).toBe('active');
  expect(ui.calls.filter(call => call.method === 'POST' || call.method === 'DELETE')).toEqual([]);
});

test('canceling completed project deletion makes no request', async ({ page, ui }) => {
  const card = await openCompletedProject(page, ui);
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('先将工作区磁盘数据备份到 S3');
    expect(dialog.message()).toContain('不会使用旧备份兜底');
    await dialog.dismiss();
  });
  await card.getByRole('button', { name: '删除', exact: true }).click();
  expect(ui.count('DELETE', '/api/projects/completed')).toBe(0);
  await expect(card).toBeVisible();
});

test('failed S3 backup keeps the card and sends a single delete request', async ({ page, ui }) => {
  const card = await openCompletedProject(page, ui);
  ui.failDelete('completed', 'S3 备份失败：对象存储不可用');
  page.once('dialog', dialog => dialog.accept());
  await card.getByRole('button', { name: '删除', exact: true }).click();
  await expect(card.getByRole('alert').filter({ hasText: 'S3 备份失败：对象存储不可用' })).toBeVisible();
  expect(ui.count('DELETE', '/api/projects/completed')).toBe(1);
  await expect(card).toBeVisible();
  expect(ui.projects.has('completed')).toBe(true);
});

test('successful delete removes the card after the one request completes', async ({ page, ui }) => {
  const card = await openCompletedProject(page, ui);
  page.once('dialog', dialog => dialog.accept());
  await card.getByRole('button', { name: '删除', exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(ui.count('DELETE', '/api/projects/completed')).toBe(1);
  expect(ui.projects.has('completed')).toBe(false);
});

test('volume snapshots show metadata without opening legacy archive browsing endpoints', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.archiveVersions = [
    { id: 'volume-snapshot-2', version: 2, createdAt: '2026-01-01T00:00:00Z', label: '版本 2', browsable: false, storageType: 'cellbox-volume' },
    { id: 'volume-snapshot-1', version: 1, createdAt: '2025-12-31T00:00:00Z', sizeBytes: 0, bytesAdded: 0, label: '版本 1', browsable: false, storageType: 'cellbox-volume' },
  ];
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目', '备份与记录');
  const versions = detail.getByRole('region', { name: '备份', exact: true }).getByRole('listitem');
  await expect(versions).toHaveCount(2);
  await expect(versions.first()).toContainText('版本 2');
  await expect(versions.first()).toContainText('暂不支持文件浏览');
  await expect(versions.last()).toContainText('版本 1');
  await expect(versions.last().getByText('0 B', { exact: true })).toBeVisible();
  await expect(versions.last().getByText('新增 0 B', { exact: true })).toBeVisible();
  await expect(versions.getByRole('button')).toHaveCount(0);
  await versions.first().getByText('版本 2', { exact: true }).click();
  expect(ui.calls.filter(call => call.path.startsWith('/api/archives/'))).toEqual([]);
  await expect(page.getByRole('dialog', { name: /archive|备份文件/i })).toHaveCount(0);
});

test('volume snapshot retention failure is shown in project backup records', async ({ page, ui }) => {
  ui.projects.get('paused').sandboxBackup = { id: 'volume-snapshot', volumeId: 'volume-1', status: 'succeeded',
    phase: '完成', retentionError: '保留策略清理失败', updatedAt: '2026-01-01T00:00:00Z' };
  ui.projects.get('paused').backupPolicy = { enabled: true, engine: 'restic', scope: 'volume', keepLast: 2 };
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目', '备份与记录');
  await expect(detail.getByRole('alert').filter({ hasText: '备份已完成，但旧快照清理失败' })).toContainText('保留策略清理失败');
  await expect(detail.getByText('每个磁盘保留最近 2 版', { exact: true })).toBeVisible();
});

test('deleting a project from its manage route shows a return-to-list state', async ({ page, ui }) => {
  ui.addCompletedProject();
  await page.goto('/projects/completed/manage');
  await page.getByRole('tab', { name: '配置', exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '删除项目', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('项目不存在或已删除。');
  await expect(page).toHaveURL(/\/projects\/completed\/manage$/);
  expect(ui.count('DELETE', '/api/projects/completed')).toBe(1);
  expect(ui.projects.has('completed')).toBe(false);
  await page.getByRole('button', { name: '返回项目列表', exact: true }).click();
  await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/#projects$/);
});

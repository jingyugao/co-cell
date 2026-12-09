import { test, expect, openProjectDetails } from './fixture.mjs';

test('Cellbox can complete, archive, and restore through project actions kept apart from Sandbox operations', async ({ page, ui }) => {
  ui.projects.get('paused').latestBackup = { createdAt: '2026-01-01T00:00:00Z', sizeBytes: 42 };
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  const lifecycle = detail.getByRole('region', { name: '项目操作' });
  const environment = detail.getByRole('region', { name: '运行环境' });
  await expect(environment.getByRole('button', { name: '手动归档' })).toHaveCount(0);
  await expect(lifecycle.getByRole('button', { name: '恢复运行' })).toHaveCount(0);
  await lifecycle.getByRole('button', { name: '标记已完成' }).click();
  await expect(lifecycle.getByRole('button', { name: '恢复使用中' })).toBeVisible();
  await expect(lifecycle.getByRole('button', { name: '手动归档' })).toBeEnabled();
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('备份已暂停的工作区');
    expect(dialog.message()).toContain('不支持跳过 Checkpoint');
    await dialog.dismiss();
  });
  await detail.getByRole('button', { name: '手动归档', exact: true }).click();
  expect(ui.count('POST', '/api/projects/paused/archive')).toBe(0);
  let input;
  page.on('request', request => { if (request.url().endsWith('/api/projects/paused/archive')) input = request.postDataJSON(); });
  page.once('dialog', dialog => dialog.accept());
  await detail.getByRole('button', { name: '手动归档', exact: true }).click();
  await expect(lifecycle.getByRole('button', { name: '恢复项目', exact: true })).toBeEnabled();
  expect(input).toEqual({});
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
  expect(ui.count('POST', '/api/projects/paused/sandbox/ensure-awake')).toBe(0);
  await expect(detail.getByRole('button', { name: '手动归档', exact: true })).toHaveCount(0);
  await detail.getByRole('button', { name: '返回项目列表', exact: true }).click();
  await page.getByRole('button', { name: /^归档 \d+$/ }).click();
  const archived = page.getByRole('article', { name: '暂停项目', exact: true });
  await expect(archived.getByText('已归档', { exact: true })).toBeVisible();
  expect(ui.count('POST', '/api/projects/paused/archive')).toBe(1);
  const archivedDetail = await openProjectDetails(page, '暂停项目');
  page.once('dialog', dialog => dialog.accept());
  await archivedDetail.getByRole('region', { name: '项目操作' }).getByRole('button', { name: '恢复项目', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/restore')).toBe(1);
  await ui.complete('paused');
  await expect(archivedDetail.getByRole('button', { name: '进入项目', exact: true })).toBeEnabled();
  expect(ui.count('POST', '/api/projects/paused/sandbox/restore')).toBe(0);
});

test('failed sandbox offers an explicit dated-backup archive path', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.sandbox.status = 'unavailable';
  project.latestBackup = { createdAt: '2026-01-01T00:00:00Z', sizeBytes: 42, sha256: 'a'.repeat(64) };
  let input;
  page.on('request', request => { if (request.url().endsWith('/api/projects/paused/archive')) input = request.postDataJSON(); });
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('2026');
    expect(dialog.message()).toContain('未备份的数据不会保存');
    await dialog.accept();
  });
  await detail.getByRole('button', { name: '使用已有备份归档', exact: true }).click();
  await expect.poll(() => input).toEqual({ useExistingBackup: true });
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  await expect(detail.getByText('归档 · 已完成', { exact: true })).toBeVisible();
});

test('completed disk archive reports cleanup pending and exposes a user-controlled cleanup retry', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.latestBackup = { createdAt: '2026-01-01T00:00:00Z', sizeBytes: 42, sha256: 'a'.repeat(64) };
  let attempts = 0, input;
  await page.route('**/api/projects/paused/archive', async route => {
    input = route.request().postDataJSON();
    if (++attempts === 1) {
      project.status = 'archived';
      project.archivedAt = '2026-01-01T00:00:00Z';
      project.archiveCleanupSourceId = 'paused-box';
      delete project.sandbox;
      project.sandboxOperation = { kind: 'archive', status: 'succeeded', phase: '归档已完成，清理待重试', cleanupError: 'Cellbox 清理超时', updatedAt: '2026-01-01T00:00:00Z' };
      await route.fulfill({ status: 200, json: project });
    } else await route.fallback();
  });
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  page.once('dialog', dialog => dialog.accept());
  await detail.getByRole('button', { name: '手动归档', exact: true }).click();
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  await expect(detail.getByText('归档 · 已完成', { exact: true })).toBeVisible();
  expect(input).toEqual({});
  await detail.getByRole('button', { name: '返回项目列表', exact: true }).click();
  await page.getByRole('button', { name: /^归档 \d+$/ }).click();
  await openProjectDetails(page, '暂停项目', '备份与记录');
  const cleanup = detail.getByRole('status').filter({ hasText: '已归档，环境清理待重试' });
  await expect(cleanup).toBeVisible();
  await expect(cleanup).toContainText('Cellbox 清理超时');
  await detail.getByRole('tab', { name: '概览', exact: true }).click();
  await expect(page.getByRole('button', { name: '重试清理', exact: true })).toBeEnabled();
  await expect(detail.getByRole('button', { name: '恢复项目', exact: true })).toHaveCount(0);
  await expect(detail.getByText('请先完成归档清理。', { exact: true })).toBeVisible();
  const retry = detail.getByRole('button', { name: '重试清理', exact: true });
  page.once('dialog', dialog => dialog.accept());
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(detail.getByText('已归档', { exact: true })).toBeVisible();
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  await expect(cleanup).toHaveCount(0);
  expect(input).toEqual({});
  expect(attempts).toBe(2);
});

test('archive from a broken runtime is disabled while running work still permits project inspection', async ({ page, ui }) => {
  ui.projects.get('paused').sandbox.status = 'unavailable';
  ui.projects.get('other').activeSessionId = 'running-session';
  ui.projects.get('other').sandboxOperation = { id: 'checkpoint-op', kind: 'checkpoint', status: 'running', phase: '暂停中', updatedAt: '2026-01-01T00:00:00Z' };
  ui.projects.set('missing', { ...ui.projects.get('other'), id: 'missing', name: '无Sandbox项目', activeSessionId: null, sandbox: undefined, sandboxOperation: undefined });
  await page.goto('/#projects');
  const broken = await openProjectDetails(page, '暂停项目');
  await expect(broken.getByRole('button', { name: '手动归档', exact: true })).toBeDisabled();
  await expect(broken.getByRole('button', { name: '手动归档', exact: true })).toHaveAttribute('title', '请先暂停后归档，或明确选择使用已有备份');
  await broken.getByRole('button', { name: '返回项目列表', exact: true }).click();
  const active = await openProjectDetails(page, '另一个项目');
  await expect(active.getByRole('button', { name: '手动归档', exact: true })).toBeDisabled();
  await expect(active.getByRole('button', { name: '进入项目', exact: true })).toBeEnabled();
  await active.getByRole('tab', { name: '配置', exact: true }).click();
  await expect(active.getByRole('button', { name: '工具权限', exact: true })).toBeEnabled();
  await active.getByRole('button', { name: '返回项目列表', exact: true }).click();
  const missing = await openProjectDetails(page, '无Sandbox项目');
  await expect(missing.getByRole('button', { name: '手动归档', exact: true })).toBeDisabled();
  await expect(missing.getByText('当前没有 Sandbox，也没有成功备份，暂时无法归档。', { exact: true })).toBeVisible();
});

import { test, expect, createThroughUI, projectList, openProjectDetails } from './fixture.mjs';

async function openSavedWorkspace(page, sessionId) {
  await page.addInitScript(savedSession => {
    localStorage.setItem('codex-project', 'paused');
    if (savedSession) localStorage.setItem('codex-session', savedSession);
  }, sessionId);
  await page.goto('/');
}

test('manage detail reads status through navigation history and opens a session only on request', async ({ page, ui }) => {
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  await expect(page).toHaveURL(/\/projects\/paused\/manage$/);
  await expect(ui.editor).toHaveCount(0);
  expect(ui.calls.some(call => call.method === 'GET' && call.path === '/api/projects/paused' && call.status === 200)).toBe(true);
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);

  await page.goBack();
  await expect(page.getByRole('article', { name: '暂停项目', exact: true })).toBeVisible();
  await page.goForward();
  await expect(detail.getByRole('heading', { name: '暂停项目', level: 1, exact: true })).toBeVisible();
  await detail.getByRole('tab', { name: '会话', exact: true }).click();
  await detail.getByRole('button', { name: '旧会话', exact: true }).click();
  await expect(page).toHaveURL(/\/sessions\/old-session$/);
  await expect(ui.editor).toBeEditable();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/ensure-awake')).toBe(1);
  await ui.complete('paused');
  expect(ui.calls.filter(call => call.method !== 'GET').map(call => call.path))
    .toEqual(['/api/projects/paused/sandbox/ensure-awake']);
});

test('the project disclosure and manage sessions both open the existing defects route', async ({ page, ui }) => {
  Object.assign(ui.projects.get('other'), { type: 2, requirementUrl: 'https://example.test/requirement/42' });
  await page.route('**/api/projects/other/defects', route => route.fulfill({ json: [] }));
  await page.goto('/#projects');
  const row = page.getByRole('article', { name: '另一个项目', exact: true });
  await expect(row.getByRole('button', { name: '缺陷列表', exact: true })).toHaveCount(0);
  await row.getByRole('button', { name: '更多', exact: true }).click();
  await row.getByRole('group', { name: '更多项目操作' }).getByRole('button', { name: '缺陷列表', exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/other#defects$/);
  await expect(page.getByText('此需求暂无关联缺陷。', { exact: true })).toBeVisible();

  await page.goBack();
  const detail = await openProjectDetails(page, '另一个项目', '会话');
  await detail.getByRole('button', { name: '缺陷列表', exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/other#defects$/);
  await expect(page.getByText('此需求暂无关联缺陷。', { exact: true })).toBeVisible();
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
});

test('direct archived detail is readable and direct workspace entry stays blocked', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.archivedAt = '2026-01-01T00:00:00Z';
  delete project.status;
  delete project.sandbox;
  await page.goto('/projects/paused/manage/');
  await expect(page).toHaveURL(/\/projects\/paused\/manage$/);
  await expect(page.getByText('已归档', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '进入项目', exact: true })).toHaveCount(0);
  expect(ui.count('GET', '/api/projects/paused')).toBe(1);
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
  await page.goto('/projects/paused');
  await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
  await expect(ui.editor).toHaveCount(0);
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
});

test('direct missing detail gives a return-to-list state after a project GET', async ({ page, ui }) => {
  await page.goto('/projects/gone/manage');
  await expect(page.getByRole('alert')).toHaveText('项目不存在或已删除。');
  expect(ui.count('GET', '/api/projects/gone')).toBe(1);
  await page.getByRole('button', { name: '返回项目列表', exact: true }).click();
  await expect(page.getByRole('heading', { name: '项目', exact: true })).toBeVisible();
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
});

test('opening a running project keeps history visible during an operation and preserves SSE recovery', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.sandbox.status = 'ready';
  project.sandboxOperation = { id: 'checkpoint-op', kind: 'checkpoint', status: 'running', phase: '暂停中', updatedAt: '2026-01-01T00:00:00Z' };
  const session = ui.sessions.get('old-session');
  let streams = 0;
  await page.route('**/api/sessions/old-session/events', async route => {
    streams++;
    const snapshot = { ...session, historyError: '历史同步暂时失败' };
    const state = { ...snapshot, status: 'completed' };
    await route.fulfill({ contentType: 'text/event-stream', body:
      `data: ${JSON.stringify({ type: 'snapshot', session: snapshot })}\n\n`
      + `data: ${JSON.stringify({ type: 'state', session: state })}\n\n` });
  });
  await page.goto('/sessions/old-session');
  await expect.poll(() => ui.count('GET', '/api/projects/paused')).toBe(1);
  await expect.poll(() => streams).toBeGreaterThan(0);
  await expect(page.getByText('历史任务内容', { exact: true })).toBeVisible();
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);
  expect(ui.calls.filter(call => call.waitForOperation)).toEqual([]);
  const afterRead = streams;
  await expect.poll(() => streams).toBeGreaterThan(afterRead);
  await expect(page.getByText('历史任务内容', { exact: true })).toBeVisible();
});

test('marking a checkpointed project completed keeps it paused for explicit restore or deletion', async ({ page, ui }) => {
  await page.goto('/#projects');
  const active = page.getByRole('article', { name: '暂停项目', exact: true });
  await active.getByRole('button', { name: '更多', exact: true }).click();
  await active.getByRole('group', { name: '更多项目操作' }).getByRole('button', { name: '标记已完成', exact: true }).click();
  await page.getByRole('button', { name: /^已完成 \d+$/ }).click();
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await expect(card.getByRole('button', { name: '恢复使用中', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '更多', exact: true }).click();
  await expect(card.getByRole('button', { name: '删除', exact: true })).toBeVisible();
  expect(ui.count('PATCH', '/api/projects/paused')).toBe(1);
  expect(ui.projects.get('paused').status).toBe('completed');
  expect(ui.projects.get('paused').sandbox.status).toBe('paused');
  expect(ui.calls.filter(call => call.method === 'POST')).toEqual([]);
});

test('failed paused disk backup offers an explicit backup retry', async ({ page, ui }) => {
  ui.projects.get('paused').sandboxBackup = { id: 'backup', sandboxId: 'paused-box', status: 'failed', phase: '上传', error: '归档失败', updatedAt: '2026-01-01T00:00:00Z' };
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目', '备份与记录');
  await expect(detail.getByRole('button', { name: '重试磁盘备份', exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '重试磁盘备份', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/backup')).toBe(1);
  expect(ui.calls.find(call => call.path === '/api/projects/paused/backup')?.status).toBe(200);
});

test('an existing disk backup does not block explicit resume; project viewing remains available', async ({ page, ui }) => {
  ui.projects.get('paused').sandboxBackup = { id: 'backup', sandboxId: 'paused-box', status: 'running', phase: '上传中', updatedAt: '2026-01-01T00:00:00Z' };
  await openSavedWorkspace(page);
  await expect.poll(() => ui.count('GET', '/api/projects/paused')).toBe(1);
  await expect(ui.editor).toBeEditable();
  await ui.editor.focus();
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);
  expect(ui.calls.filter(call => call.waitForOperation)).toEqual([]);

  await projectList(page);
  const detail = await openProjectDetails(page, '暂停项目', '备份与记录');
  await expect(detail.getByText('磁盘备份 · 上传中', { exact: true })).toBeVisible();
  await detail.getByRole('tab', { name: '概览', exact: true }).click();
  await expect(detail.getByRole('button', { name: '进入项目', exact: true })).toBeEnabled();
  await expect(detail.getByRole('button', { name: '标记已完成', exact: true })).toBeEnabled();
  await expect(detail.getByRole('button', { name: '恢复运行', exact: true })).toBeEnabled();
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);

  await detail.getByRole('button', { name: '恢复运行', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  await ui.complete('paused');
  await detail.getByRole('button', { name: '进入项目', exact: true }).click();
  await expect(ui.editor).toBeEditable();
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
});

test('active projects keep creation order after status updates, resume, and refresh', async ({ page, ui }) => {
  const paused = ui.projects.get('paused');
  const other = ui.projects.get('other');
  paused.createdAt = '2026-01-02T00:00:00Z';
  other.createdAt = '2026-01-02T00:00:00Z';
  other.sandbox.status = 'paused';
  const newest = { ...other, id: 'newest', name: '最新项目', createdAt: '2026-01-03T00:00:00Z', sandbox: { ...other.sandbox, id: 'newest-box' } };
  ui.projects.set(newest.id, newest);
  const restored = ui.addCompletedProject('restored');
  restored.name = '恢复后项目';
  restored.createdAt = '2026-01-01T00:00:00Z';
  const otherCompleted = ui.addCompletedProject('completed-newer');
  otherCompleted.name = '另一个已完成项目';
  otherCompleted.createdAt = '2026-01-04T00:00:00Z';

  const cardOrder = (label) => page.locator(`section[aria-label="${label}"] > article`).evaluateAll(cards => cards.map(card => card.getAttribute('aria-label')));
  const expectActiveOrder = names => expect.poll(() => cardOrder('使用中项目列表')).toEqual(names);
  await page.goto('/#projects');
  await expectActiveOrder(['最新项目', '另一个项目', '暂停项目']);

  await page.getByRole('button', { name: /^已完成 \d+$/ }).click();
  await expect.poll(() => cardOrder('已完成项目列表')).toEqual(['恢复后项目', '另一个已完成项目']);
  await page.getByRole('article', { name: '恢复后项目', exact: true }).getByRole('button', { name: '恢复使用中', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '已恢复为使用中' })).toBeVisible();
  restored.updatedAt = '2030-01-01T00:00:00Z';
  await page.getByRole('button', { name: /^使用中 \d+$/ }).click();
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expectActiveOrder(['最新项目', '另一个项目', '暂停项目', '恢复后项目']);

  const otherCard = page.getByRole('article', { name: '另一个项目', exact: true });
  await otherCard.getByRole('button', { name: '恢复运行', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/resume')).toBe(1);
  await ui.complete('other');
  const detail = await openProjectDetails(page, '另一个项目', '备份与记录');
  await expect(detail.getByRole('region', { name: '恢复时间线', exact: true }).locator('summary').getByText('恢复完成', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '返回项目列表', exact: true }).click();
  other.updatedAt = '2040-01-01T00:00:00Z';
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expectActiveOrder(['最新项目', '另一个项目', '暂停项目', '恢复后项目']);

  await page.reload();
  await expectActiveOrder(['最新项目', '另一个项目', '暂停项目', '恢复后项目']);
});

for (const viewport of [{ name: 'desktop', width: 1280 }, { name: 'mobile', width: 390 }]) {
  test(`explicit resume shows a transient progress timeline on ${viewport.name}`, async ({ page, ui }) => {
    await page.setViewportSize({ width: viewport.width, height: 900 });
    ui.setResumePath('paused', viewport.name === 'desktop' ? 'warm_pool' : 'standard');
    await page.goto('/#projects');
    const detail = await openProjectDetails(page, '暂停项目');
    await detail.getByRole('button', { name: '恢复运行', exact: true }).click();

    await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
    const timeline = detail.getByRole('region', { name: '恢复时间线', exact: true });
    await expect(timeline.getByText('正在恢复', { exact: true })).toBeVisible();
    await expect(timeline.getByText('提交恢复操作', { exact: true })).toBeVisible();
    expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
    expect(ui.calls.find(call => call.path === '/api/projects/paused/sandbox/resume')?.status).toBeUndefined();

    await ui.complete('paused');
    await expect(timeline.locator('summary').getByText('恢复完成', { exact: true })).toBeVisible();
    await timeline.locator('summary').click();
    await expect(timeline.getByText('等待端口已就绪', { exact: true })).toBeVisible();
    await expect(timeline.locator('.resume-timeline-metadata')).toContainText(viewport.name === 'desktop' ? '本次命中预热池' : '常规恢复（未命中预热池）');
    expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.reload();
    await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
    await expect(detail.getByRole('region', { name: '恢复时间线' })).toHaveCount(0);
    expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  });
}

test('a completed resume without path metadata stays explicitly unknown and clears on reload', async ({ page, ui }) => {
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  await detail.getByRole('button', { name: '恢复运行', exact: true }).click();
  await ui.complete('paused');
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  const timeline = detail.getByRole('region', { name: '恢复时间线', exact: true });
  await expect(timeline.locator('summary').getByText('恢复完成', { exact: true })).toBeVisible();
  await timeline.locator('summary').click();
  await expect(timeline.locator('.resume-timeline-metadata')).toContainText('预热信息未上报');

  await page.reload();
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  await expect(detail.getByRole('region', { name: '恢复时间线' })).toHaveCount(0);
});

test('a dropped resume progress stream is unknown and is never replayed', async ({ page, ui }) => {
  ui.disconnectResume('paused');
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  await detail.getByRole('button', { name: '恢复运行', exact: true }).click();

  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  const timeline = detail.getByRole('region', { name: '恢复时间线', exact: true });
  await expect(timeline.locator('summary').getByText('结果未知', { exact: true })).toBeVisible();
  await timeline.locator('summary').click();
  await expect(timeline.getByText('请刷新项目状态确认结果；不会自动重试恢复请求。', { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
});

test('paused project submits disk backup only after the explicit backup action', async ({ page, ui }) => {
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  await expect(detail.getByRole('button', { name: '恢复运行', exact: true })).toBeEnabled();
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  await expect(detail.getByRole('button', { name: '磁盘备份', exact: true })).toBeEnabled();
  expect(ui.count('POST', '/api/projects/paused/backup')).toBe(0);

  await detail.getByRole('button', { name: '磁盘备份', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/backup')).toBe(1);
  expect(ui.count('POST', '/api/projects/paused/backup')).toBe(1);
  expect(ui.count('POST', '/api/projects/paused/sandbox/checkpoint')).toBe(0);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);
});

test('project creation waits for Sandbox creation, then opens the project', async ({ page, ui }) => {
  await page.goto('/#projects');
  await createThroughUI(page, '创建完成后进入项目');
  await expect.poll(() => ui.count('POST', '/api/projects')).toBe(1);
  await expect(page).not.toHaveURL(/\/projects\/new$/);
  await expect(page.getByRole('form', { name: '创建项目', exact: true })).toBeVisible();
  expect(ui.calls.find(call => call.path === '/api/projects' && call.method === 'POST')?.status).toBeUndefined();
  await ui.complete('new');
  await expect(page).toHaveURL(/\/projects\/new$/);
  await expect(ui.editor).toBeEditable();
  expect(ui.projects.get('new').sandbox.status).toBe('ready');
  expect(ui.calls.find(call => call.path === '/api/projects' && call.method === 'POST')?.status).toBe(201);
  expect(ui.count('POST', '/api/projects/new/open')).toBe(0);
});

test('opening a project with a failed create only rereads status and never creates', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  delete project.sandbox;
  project.sandboxOperation = { id: 'failed-create', kind: 'create', status: 'failed', error: 'Box creation failed', updatedAt: '2026-01-01T00:00:00Z' };
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目');
  await expect(detail.getByRole('region', { name: '运行环境', exact: true }).getByText(/^(尚未创建|已释放|处理中|状态未知)$/)).toHaveText('尚未创建');
  await detail.getByRole('tab', { name: '配置', exact: true }).click();
  await expect(detail.getByRole('button', { name: '新建 Sandbox', exact: true })).toBeEnabled();
  await expect(detail.getByRole('button', { name: '从备份恢复', exact: true })).toHaveCount(0);
  await detail.getByRole('button', { name: '进入项目', exact: true }).click();
  await expect(page.getByRole('button', { name: '重新读取状态', exact: true })).toBeVisible();
  expect(ui.count('GET', '/api/projects/other')).toBeGreaterThan(0);
  expect(ui.count('POST', '/api/projects/other/sandbox/create')).toBe(0);
});

test('a released project backs up retained volume without creating a Sandbox', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  delete project.sandbox;
  project.sandboxMounts = [{ volumeId: 'released-volume', mountPath: '/workspace' }];
  project.sandboxReclaimedAt = '2026-01-01T00:00:00Z';
  project.latestBackup = { createdAt: '2025-12-31T00:00:00Z', sizeBytes: 128, checksum: 'a'.repeat(64) };
  project.remoteArchives = [{ id: 'released-archive', createdAt: project.latestBackup.createdAt, sizeBytes: 128, sha256: 'a'.repeat(64), threadIds: [] }];
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目');
  await expect(detail.getByRole('region', { name: '运行环境', exact: true }).getByText(/^(尚未创建|已释放|处理中|状态未知)$/)).toHaveText('已释放');
  await detail.getByRole('tab', { name: '配置', exact: true }).click();
  await expect(detail.getByRole('button', { name: '新建 Sandbox', exact: true })).toBeEnabled();
  await expect(detail.getByText(/可直接备份保留的挂载盘/)).toBeVisible();
  await expect(detail.getByRole('button', { name: '从备份恢复', exact: true })).toBeEnabled();
  await detail.getByRole('tab', { name: '备份与记录', exact: true }).click();
  await expect(detail.getByRole('button', { name: '磁盘备份', exact: true })).toBeEnabled();
  await detail.getByRole('button', { name: '磁盘备份', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/backup')).toBe(1);
  expect(ui.count('POST', '/api/projects/other/sandbox/create')).toBe(0);
  expect(ui.count('POST', '/api/projects/other/sandbox/restore')).toBe(0);
  expect(ui.count('POST', '/api/projects/other/sandbox/checkpoint')).toBe(0);
});

test('a processing project refreshes through GET only and exposes no lifecycle mutation', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  project.sandbox = { ...project.sandbox, status: 'ready' };
  project.sandboxOperation = { id: 'checkpoint-running', kind: 'checkpoint', status: 'running', phase: 'Cellbox 正在暂停', updatedAt: '2026-01-01T00:00:00Z' };
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目');
  await expect(detail.getByRole('region', { name: '运行环境', exact: true }).getByText(/^(尚未创建|已释放|处理中|状态未知)$/)).toHaveText('处理中');
  const runtimeActions = detail.getByRole('button', { name: /Checkpoint|升级 Harness|恢复运行|释放运行环境|新建 Sandbox|磁盘备份|从备份恢复/ });
  await expect(runtimeActions).toHaveCount(0);
  for (const tab of ['配置', '备份与记录']) {
    await detail.getByRole('tab', { name: tab, exact: true }).click();
    await expect(detail.getByRole('tabpanel', { name: tab, exact: true })).toBeVisible();
    for (const action of await runtimeActions.all()) await expect(action).toBeDisabled();
  }
  await expect(detail.getByRole('button', { name: '刷新状态', exact: true })).toBeEnabled();
  const before = ui.calls.length;
  await detail.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect.poll(() => ui.calls.length).toBeGreaterThan(before);
  expect(ui.calls.slice(before).every(call => call.method === 'GET')).toBe(true);
  expect(ui.calls.filter(call => call.method === 'POST' && /^\/api\/projects\/other\/(sandbox\/create|sandbox\/restore|sandbox\/resume|sandbox\/checkpoint|sandbox\/release|backup)$/.test(call.path))).toEqual([]);
});

test('an unknown Box allows status refresh and release, never create', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  project.sandbox.status = 'unknown';
  project.sandboxOperation = { id: 'resume-unknown', kind: 'resume', status: 'unknown', phase: '请求结果未知', error: 'Cellbox response lost', updatedAt: '2026-01-01T00:00:00Z' };
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目');
  await expect(detail.getByRole('region', { name: '运行环境', exact: true }).getByText(/^(尚未创建|已释放|处理中|状态未知)$/)).toHaveText('状态未知');
  await expect(detail.getByRole('button', { name: '刷新状态', exact: true })).toBeEnabled();
  await expect(detail.getByRole('button', { name: '释放运行环境', exact: true })).toBeDisabled();
  // A successful status read resolves the operation, while Box status is still unknown.
  delete project.sandboxOperation;
  await expect(detail.getByRole('button', { name: '新建 Sandbox', exact: true })).toHaveCount(0);
  const before = ui.calls.length;
  await detail.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect.poll(() => ui.calls.length).toBeGreaterThan(before);
  expect(ui.calls.slice(before).every(call => call.method === 'GET')).toBe(true);
  expect(ui.count('POST', '/api/projects/other/sandbox/create')).toBe(0);

  let confirmation;
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
  await expect(detail.getByRole('button', { name: '释放运行环境', exact: true })).toBeEnabled();
  await detail.getByRole('button', { name: '释放运行环境', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/release')).toBe(1);
  expect(confirmation).toContain('结束其中的进程');
  expect(ui.count('POST', '/api/projects/other/sandbox/create')).toBe(0);
});

for (const path of ['/projects/paused', '/sessions/old-session']) {
  test(`opening and reloading ${path} in the foreground each wake a paused Box once`, async ({ page, ui }) => {
    const wakes = () => ui.count('POST', '/api/projects/paused/sandbox/ensure-awake');
    await page.goto(path);
    await expect.poll(wakes).toBe(1);
    await ui.complete('paused');
    await expect(page.locator('.project-entry-status')).toHaveCount(0);

    await ui.checkpoint('paused', false);
    const reads = ui.count('GET', '/api/projects');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => ui.count('GET', '/api/projects')).toBeGreaterThan(reads);
    await expect(page.locator('.project-entry-status')).toBeVisible();
    expect(wakes()).toBe(1);

    await page.reload();
    await expect.poll(wakes).toBe(2);
    await ui.complete('paused');
    await expect(page.locator('.project-entry-status')).toHaveCount(0);
    expect(wakes()).toBe(2);
  });
}

test('a link loaded in the background stays paused after the tab becomes visible', async ({ page, ui }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  });
  await page.goto('/projects/paused');
  await expect(ui.editor).toBeEditable();
  const reads = ui.count('GET', '/api/projects');
  await page.evaluate(() => {
    delete document.visibilityState;
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => ui.count('GET', '/api/projects')).toBeGreaterThan(reads);
  await expect(page.locator('.project-entry-status')).toBeVisible();
  expect(ui.count('POST', '/api/projects/paused/sandbox/ensure-awake')).toBe(0);
});

test('restoring a saved session and idle refreshes keep a project paused; typing and sending share one wake', async ({ page, ui }) => {
  const wakes = () => ui.count('POST', '/api/projects/paused/sandbox/ensure-awake');
  await openSavedWorkspace(page, 'old-session');
  await expect(ui.editor).toBeEditable();
  await ui.editor.focus();
  const projectReads = () => ui.count('GET', '/api/projects');
  const initialReads = projectReads();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(projectReads).toBeGreaterThan(initialReads);
  const visibleReads = projectReads();
  await expect.poll(projectReads, { timeout: 15_000 }).toBeGreaterThan(visibleReads);
  expect(wakes()).toBe(0);
  expect(ui.historyReads).toHaveLength(0);

  await ui.editor.fill('恢复并发送一次');
  await expect.poll(wakes).toBe(1);
  await expect(ui.editor).toBeEditable();
  await ui.send.click();
  expect(ui.submissions).toHaveLength(0);
  await ui.complete('paused');
  await expect.poll(() => ui.submissions.length).toBe(1);
  expect(ui.submissions[0].prompt).toBe('恢复并发送一次');
  expect(wakes()).toBe(1);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);
});

test('sending from a paused native session waits for its Codex handshake and reuses its thread', async ({ page, ui }) => {
  const session = ui.sessions.get('old-session');
  await page.route('**/api/config**', route => route.fulfill({ json: { defaults: session.settings,
    sandbox: { enabled: true }, capabilities: { nativeWebSocket: true } } }));
  await page.route('**/api/sessions/old-session/connection', route => route.fulfill({ json: {
    session, threadId: session.threadId, websocketPath: '/native-wake-test', turnOptions: {}, threadOptions: {},
  } }));
  const rpc = [];
  await page.routeWebSocket('**/native-wake-test', socket => socket.onMessage(raw => {
    const request = JSON.parse(raw);
    rpc.push(request);
    if (request.id === undefined) return;
    const result = request.method === 'turn/start' ? { turn: { id: 'woken-turn' } }
      : request.method === 'thread/queue/list' ? { data: [] } : {};
    socket.send(JSON.stringify({ id: request.id, result }));
  }));
  await openSavedWorkspace(page, 'old-session');
  await ui.editor.fill('使用原会话继续');
  await ui.send.click();
  expect(rpc).toHaveLength(0);
  await ui.complete('paused');
  await expect(ui.editor).toHaveValue('');
  const calls = rpc.filter(call => ['thread/resume', 'turn/start'].includes(call.method));
  expect(calls.map(call => [call.method, call.params.threadId])).toEqual([
    ['thread/resume', session.threadId], ['turn/start', session.threadId],
  ]);
  expect(calls[1].params.input[0].text).toBe('使用原会话继续');
  expect(ui.count('POST', '/api/sessions')).toBe(0);
});

for (const status of ['idle', 'running']) test(`queued messages preserve draft and images and handle a turn starting first (${status})`, async ({ page, ui }) => {
  ui.projects.get('paused').sandbox.status = 'ready';
  if (status === 'running') ui.setRunning();
  const session = ui.sessions.get('old-session');
  const queue = [
    { id: 'queued-edit', input: [{ type: 'text', text: '排队的消息' }, { type: 'localImage', path: '/tmp/queued.png' }] },
    { id: 'queued-race', input: [{ type: 'text', text: '已经开始' }] },
  ];
  const rpc = [];
  await page.route('**/api/config**', route => route.fulfill({ json: { defaults: session.settings,
    sandbox: { enabled: true }, capabilities: { nativeWebSocket: true } } }));
  await page.route('**/api/sessions/old-session/connection', route => route.fulfill({ json: {
    session, threadId: session.threadId, websocketPath: '/native-queue-test', turnOptions: {}, threadOptions: {},
  } }));
  await page.routeWebSocket('**/native-queue-test', socket => socket.onMessage(raw => {
    const request = JSON.parse(raw);
    rpc.push(request);
    if (request.id === undefined) return;
    let result = {};
    if (request.method === 'thread/queue/list') result = { data: queue };
    if (request.method === 'thread/queue/delete') {
      const index = queue.findIndex(item => item.id === request.params.queuedSubmissionId);
      const deleted = index >= 0 && request.params.queuedSubmissionId !== 'queued-race';
      if (deleted) queue.splice(index, 1);
      result = { deleted };
      setTimeout(() => socket.send(JSON.stringify({ id: request.id, result })), 300);
      return;
    }
    if (request.method === 'turn/start') result = { turn: { id: 'edited-turn' } };
    socket.send(JSON.stringify({ id: request.id, result }));
  }));
  await openSavedWorkspace(page, 'old-session');
  const edit = page.getByRole('button', { name: '编辑待执行消息 1' });
  await expect(edit).toBeEnabled();
  await ui.editor.fill('已有草稿');
  await page.getByRole('button', { name: '删除待执行消息 2' }).click();
  await expect(page.getByText(/待执行消息已开始执行或不存在/)).toBeVisible();
  await expect(ui.editor).toHaveValue('已有草稿');
  await edit.click();
  const send = page.getByRole('button', { name: status === 'running' ? '追加消息' : '发送任务', exact: true });
  await expect(send).toBeDisabled();
  await expect(ui.editor).toHaveValue('已有草稿\n\n排队的消息');
  await expect(page.getByRole('button', { name: '移除 queued.png' })).toBeVisible();
  const method = status === 'running' ? 'turn/steer' : 'turn/start';
  await send.click();
  await expect.poll(() => rpc.find(call => call.method === method)).toBeTruthy();
  expect(rpc.find(call => call.method === method).params.input).toEqual([
    { type: 'text', text: '已有草稿\n\n排队的消息', text_elements: [] },
    { type: 'localImage', path: '/tmp/queued.png' },
  ]);
});

test('choosing a project and switching sessions share its wake without sending the old draft', async ({ page, ui }) => {
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await card.getByRole('button', { name: '更多', exact: true }).click();
  await card.getByRole('button', { name: '进入项目', exact: true }).click();
  const wakes = () => ui.count('POST', '/api/projects/paused/sandbox/ensure-awake');
  await expect.poll(wakes).toBe(1);
  await ui.editor.fill('保留在原项目草稿');
  const nav = page.getByRole('button', { name: '打开导航', exact: true });
  if (await nav.isVisible()) await nav.click();
  await page.getByRole('button', { name: '同项目的另一个会话 · 暂停项目', exact: true }).click();
  await expect(page).toHaveURL(/sessions\/second-session/);
  await expect(ui.editor).toHaveValue('');
  await ui.editor.fill('切回项目时取消这次发送');
  await ui.send.click();
  await page.goBack();
  await expect(ui.editor).toHaveValue('保留在原项目草稿');
  await ui.complete('paused');
  await expect(ui.send).toBeEnabled();
  expect(wakes()).toBe(1);
  expect(ui.submissions).toHaveLength(0);
});

test('a delayed project detail read cannot overwrite a completed wake', async ({ page, ui }) => {
  await page.goto('/#projects');
  const paused = structuredClone(ui.projects.get('paused'));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reading = false;
  await page.route('**/api/projects/paused', async route => {
    reading = true;
    await gate;
    await route.fulfill({ json: paused });
  });
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await card.getByRole('button', { name: '更多', exact: true }).click();
  await card.getByRole('button', { name: '进入项目' }).click();
  await expect.poll(() => reading && ui.count('POST', '/api/projects/paused/sandbox/ensure-awake') === 1).toBe(true);
  await ui.complete('paused');
  await expect(page.locator('.project-entry-status')).toHaveCount(0);
  const completed = page.waitForEvent('requestfinished', req => new URL(req.url()).pathname === '/api/projects/paused');
  release();
  await completed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator('.project-entry-status')).toHaveCount(0);
});

test('uploading a file in a paused session waits for readiness', async ({ page, ui }) => {
  let uploads = 0;
  await page.route('**/api/sessions/old-session/images', async route => {
    uploads++;
    await route.fulfill({ json: { name: 'task.png', path: '/workspace/task.png' } });
  });
  await openSavedWorkspace(page, 'old-session');
  await expect(page.getByRole('button', { name: '添加图片' })).toBeEnabled();
  await page.locator('input[type=file]').setInputFiles({ name: 'task.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) });
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/ensure-awake')).toBe(1);
  expect(uploads).toBe(0);
  await ui.complete('paused');
  await expect(page.getByRole('button', { name: '移除 task.png' })).toBeVisible();
  expect(uploads).toBe(1);
});

test('opening a service preview waits for wake before navigating the new tab', async ({ page, context, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.turns = [{ id: 'preview', prompt: '查看预览', images: [], status: 'completed', startedAt: session.createdAt,
    items: [{ id: 'link', type: 'agent_message', text: '[服务预览](http://localhost:8080/path?x=1#section)' }] }];
  await context.route('**/api/projects/paused/preview?**', route => route.fulfill({ contentType: 'text/html', body: '<main>preview ready</main>' }));
  await page.goto('/sessions/old-session');
  const link = page.getByRole('link', { name: '服务预览' });
  await expect(link).toBeVisible();
  await ui.checkpoint('paused', false);
  expect(ui.count('POST', '/api/projects/paused/sandbox/ensure-awake')).toBe(0);
  const opened = context.waitForEvent('page');
  await link.click();
  const preview = await opened;
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/ensure-awake')).toBe(1);
  await expect(preview).toHaveURL('about:blank');
  await ui.complete('paused');
  await expect(preview.getByText('preview ready')).toBeVisible();
  expect(new URL(preview.url()).searchParams.get('url')).toBe('http://localhost:8080/path?x=1#section');
});

test('switching sessions only reads project state and does not reopen or resume the workspace', async ({ page, ui }) => {
  ui.projects.get('paused').sandbox.status = 'ready';
  await page.goto('/sessions/old-session');
  await expect(ui.editor).toBeEditable();
  const navigation = page.getByRole('button', { name: '打开导航', exact: true });
  if (await navigation.isVisible()) await navigation.click();
  await page.getByRole('button', { name: '同项目的另一个会话 · 暂停项目', exact: true }).click();
  await expect.poll(() => ui.count('GET', '/api/sessions/second-session/events')).toBeGreaterThan(0);
  await expect(ui.editor).toBeEditable();
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);
  expect(ui.calls.filter(call => call.waitForOperation)).toEqual([]);
});

test('a running conversation can be viewed and receive additional input', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.sandbox.status = 'ready';
  project.sandboxOperation = { id: 'checkpoint-op', kind: 'checkpoint', status: 'running', phase: '检查状态', updatedAt: '2026-01-01T00:00:00Z' };
  ui.setRunning();
  await page.goto('/sessions/old-session');
  await expect(page.getByText('原始任务', { exact: true })).toBeVisible();
  await expect(page.locator('.additional-user-message')).toHaveCount(2);
  await expect(ui.editor).toBeEditable();
  const send = page.getByRole('button', { name: '追加消息', exact: true });
  await ui.editor.fill('请同时检查这个边界情况');
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => ui.submissions.length).toBe(1);
  expect(ui.submissions[0]).toEqual({ prompt: '请同时检查这个边界情况', images: [] });
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
  await expect(page.getByRole('button', { name: '停止任务', exact: true })).toBeVisible();
});

test('project drafts remain separate while navigating without a preparation wait', async ({ page, ui }) => {
  ui.projects.get('paused').sandbox.status = 'ready';
  await page.goto('/projects/paused');
  await expect(ui.editor).toBeEditable();
  await ui.editor.fill('第一个项目的草稿');
  await projectList(page);
  await page.getByRole('article', { name: '另一个项目', exact: true }).getByRole('button', { name: '进入项目' }).click();
  await expect(ui.editor).toHaveValue('');
  await ui.editor.fill('第二个项目的草稿');
  expect(ui.calls.filter(call => call.waitForOperation)).toEqual([]);
  await projectList(page);
  const paused = page.getByRole('article', { name: '暂停项目', exact: true });
  const more = paused.getByRole('button', { name: '更多', exact: true });
  if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
  await paused.getByRole('button', { name: '进入项目', exact: true }).click();
  await expect(ui.editor).toHaveValue('第一个项目的草稿');
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
});

test('a broken Sandbox does not offer same-ID rebuild and labels backup restore as explicit', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  project.sandbox.status = 'unavailable';
  project.latestBackup = { createdAt: '2025-01-01T00:00:00Z', sizeBytes: 128, checksum: 'a'.repeat(64) };
  project.remoteArchives = [{ id: 'existing-archive', createdAt: project.latestBackup.createdAt, sizeBytes: 128, sha256: 'a'.repeat(64), threadIds: [] }];
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目', '配置');
  await expect(detail.getByRole('button', { name: '重建环境', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '从备份恢复', exact: true })).toBeEnabled();
  let confirmation;
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
  await detail.getByRole('button', { name: '从备份恢复', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/restore')).toBe(1);
  expect(confirmation).toContain('新的 Sandbox');
  expect(confirmation).toContain('新的挂载盘');
  expect(confirmation).toContain('原挂载盘保留');
  await ui.complete('other');
  expect(ui.projects.get('other').sandbox.id).toBe('other-restored-box');
});

test('creating a Sandbox is independent from restoring an available backup', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  delete project.sandbox;
  project.latestBackup = { createdAt: '2025-01-01T00:00:00Z', sizeBytes: 128, checksum: 'a'.repeat(64) };
  project.remoteArchives = [{ id: 'existing-archive', createdAt: project.latestBackup.createdAt, sizeBytes: 128, sha256: 'a'.repeat(64), threadIds: [] }];
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目', '配置');
  await detail.getByRole('button', { name: '新建 Sandbox', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/create')).toBe(1);
  expect(ui.count('POST', '/api/projects/other/sandbox/restore')).toBe(0);
  await ui.complete('other');
});

test('releasing a runtime confirms process termination and keeps project mounts visible', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.sandboxMounts = [{ volumeId: 'project-volume', mountPath: '/workspace', readOnly: false }];
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '暂停项目');
  let confirmation;
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
  await detail.getByRole('button', { name: '释放运行环境', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/release')).toBe(1);
  expect(confirmation).toContain('结束其中的进程');
  expect(confirmation).toContain('挂载盘');
  await expect(detail.getByText('project-volume')).toBeVisible();
  await expect(detail.getByRole('region', { name: '运行环境' }).getByText('/workspace', { exact: true })).toBeVisible();
  await expect(detail.getByRole('region', { name: '运行环境' }).getByText('已释放', { exact: true })).toHaveText('已释放');
  expect(project.sandbox).toBeUndefined();
});

test('upgrade Harness submits once from a running conversation', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  project.activeSessionId = 'running-session';
  let submissions = 0;
  const dialogs = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await page.route('**/api/projects/other/sandbox/refresh-runtime', async route => {
    expect(route.request().method()).toBe('POST');
    submissions++;
    await route.fulfill({ json: { ...project, sandboxOperation: {
      kind: 'refresh', status: 'succeeded', phase: '完成', updatedAt: new Date().toISOString(),
    } } });
  });
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, '另一个项目');
  const button = detail.getByRole('button', { name: '升级 Harness', exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(() => submissions).toBe(1);
  expect(dialogs).toEqual([]);
});

test('Agent 管理 preserves project Agent selection for existing and new projects', async ({ page, ui }) => {
  const profile = { id: 'default', name: '默认 Agent', description: '', revision: 'a'.repeat(64),
    remoteSkills: [], skills: [], coCellSkillEnabled: true };
  const alternate = { ...profile, id: 'b'.repeat(36), name: '研发 Agent', revision: 'b'.repeat(64) };
  ui.projects.get('other').agentInstallation = { agentId: profile.id, revision: profile.revision };
  await page.route('**/api/agents', route => route.fulfill({ json: [profile, alternate] }));
  await page.goto('/#projects');
  const detail = await openProjectDetails(page, ui.projects.get('other').name, '配置');
  const update = page.waitForRequest(request => new URL(request.url()).pathname === '/api/projects/other' && request.method() === 'PATCH');
  await expect(detail.getByRole('button', { name: '应用最新 Agent 配置' })).toHaveCount(0);
  const selection = detail.getByLabel('项目 Agent');
  await expect(selection).toHaveValue(profile.id);
  await selection.selectOption(alternate.id);
  expect((await update).postDataJSON()).toEqual({ agentProfileId: alternate.id });
  await expect.poll(() => ui.projects.get('other').agentProfileId).toBe(alternate.id);
  await expect(selection).toHaveValue(alternate.id);
  await expect(detail.getByText(profile.revision, { exact: true })).toBeVisible();
  await expect(detail.getByText('有配置待应用', { exact: true })).toBeVisible();

  await detail.getByRole('button', { name: '返回项目列表', exact: true }).click();
  await page.getByRole('button', { name: '＋ 创建项目', exact: true }).click();
  const form = page.getByRole('form', { name: '创建项目', exact: true });
  await expect(form.getByLabel('项目 Agent')).toHaveValue(profile.id);
  await form.getByLabel('项目 Agent').selectOption(alternate.id);
  await form.getByLabel('项目名称', { exact: true }).fill('研发项目');
  const creation = page.waitForRequest(request => new URL(request.url()).pathname === '/api/projects' && request.method() === 'POST');
  await form.getByRole('button', { name: '创建项目', exact: true }).click();
  expect((await creation).postDataJSON()).toMatchObject({ name: '研发项目', agentProfileId: alternate.id });
  await expect.poll(() => ui.count('POST', '/api/projects')).toBe(1);
  await ui.complete('new');
  await expect(page).toHaveURL(/\/projects\/new$/);
});

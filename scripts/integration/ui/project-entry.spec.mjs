import { test, expect, createThroughUI, projectList } from './fixture.mjs';

async function openSavedWorkspace(page, sessionId) {
  await page.addInitScript(savedSession => {
    localStorage.setItem('codex-project', 'paused');
    if (savedSession) localStorage.setItem('codex-session', savedSession);
  }, sessionId);
  await page.goto('/');
}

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
  await page.getByRole('article', { name: '暂停项目', exact: true }).getByRole('button', { name: '标记已完成', exact: true }).click();
  await page.getByRole('button', { name: /^已完成 \d+$/ }).click();
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await expect(card.getByRole('button', { name: '恢复', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: '删除', exact: true })).toBeVisible();
  expect(ui.projects.get('paused').status).toBe('completed');
  expect(ui.projects.get('paused').sandbox.status).toBe('paused');
  expect(ui.calls.filter(call => call.method === 'POST')).toEqual([]);
});

test('failed paused disk backup offers an explicit backup retry', async ({ page, ui }) => {
  ui.projects.get('paused').sandboxBackup = { id: 'backup', sandboxId: 'paused-box', status: 'failed', phase: '上传', error: '归档失败', updatedAt: '2026-01-01T00:00:00Z' };
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await expect(card.getByRole('button', { name: '重试磁盘备份', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '重试磁盘备份', exact: true }).click();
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
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await expect(card.getByText('磁盘备份：上传中', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: '进入项目', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '标记已完成', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '恢复运行', exact: true })).toBeEnabled();
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(0);

  await card.getByRole('button', { name: '恢复运行', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  await ui.complete('paused');
  await projectList(page);
  await card.getByRole('button', { name: '进入项目', exact: true }).click();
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
  await page.getByRole('article', { name: '恢复后项目', exact: true }).getByRole('button', { name: '恢复', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '已恢复为使用中' })).toBeVisible();
  restored.updatedAt = '2030-01-01T00:00:00Z';
  await page.getByRole('button', { name: /^使用中 \d+$/ }).click();
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expectActiveOrder(['最新项目', '另一个项目', '暂停项目', '恢复后项目']);

  const otherCard = page.getByRole('article', { name: '另一个项目', exact: true });
  await otherCard.getByRole('button', { name: '恢复运行', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/resume')).toBe(1);
  await ui.complete('other');
  await expect(otherCard.getByRole('region', { name: '恢复时间线', exact: true }).locator('summary').getByText('恢复完成', { exact: true })).toBeVisible();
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
    const card = page.getByRole('article', { name: '暂停项目', exact: true });
    await card.getByRole('button', { name: '恢复运行', exact: true }).click();

    const timeline = card.getByRole('region', { name: '恢复时间线', exact: true });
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
    await expect(page.getByRole('article', { name: '暂停项目', exact: true }).getByRole('region', { name: '恢复时间线' })).toHaveCount(0);
    expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  });
}

test('a completed resume without path metadata stays explicitly unknown and clears on reload', async ({ page, ui }) => {
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await card.getByRole('button', { name: '恢复运行', exact: true }).click();
  await ui.complete('paused');
  const timeline = card.getByRole('region', { name: '恢复时间线', exact: true });
  await expect(timeline.locator('summary').getByText('恢复完成', { exact: true })).toBeVisible();
  await timeline.locator('summary').click();
  await expect(timeline.locator('.resume-timeline-metadata')).toContainText('预热信息未上报');

  await page.reload();
  await expect(page.getByRole('article', { name: '暂停项目', exact: true }).getByRole('region', { name: '恢复时间线' })).toHaveCount(0);
});

test('a dropped resume progress stream is unknown and is never replayed', async ({ page, ui }) => {
  ui.disconnectResume('paused');
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await card.getByRole('button', { name: '恢复运行', exact: true }).click();

  const timeline = card.getByRole('region', { name: '恢复时间线', exact: true });
  await expect(timeline.locator('summary').getByText('结果未知', { exact: true })).toBeVisible();
  await timeline.locator('summary').click();
  await expect(timeline.getByText('请刷新项目状态确认结果；不会自动重试恢复请求。', { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
});

test('paused project submits disk backup only after the explicit backup action', async ({ page, ui }) => {
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await expect(card.getByRole('button', { name: '恢复运行', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '磁盘备份', exact: true })).toBeEnabled();
  expect(ui.count('POST', '/api/projects/paused/backup')).toBe(0);

  await card.getByRole('button', { name: '磁盘备份', exact: true }).click();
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
  const card = page.getByRole('article', { name: '另一个项目', exact: true });
  await expect(card.locator('.project-card-statuses .project-status')).toHaveText('尚未创建');
  await expect(card.getByRole('button', { name: '新建 Sandbox', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '从备份恢复', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '进入项目', exact: true }).click();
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
  const card = page.getByRole('article', { name: '另一个项目', exact: true });
  await expect(card.locator('.project-card-statuses .project-status')).toHaveText('已释放');
  await expect(card.getByRole('button', { name: '新建 Sandbox', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '磁盘备份', exact: true })).toBeEnabled();
  await expect(card.getByText(/可直接备份保留的挂载盘/)).toBeVisible();
  await expect(card.getByRole('button', { name: '从备份恢复', exact: true })).toBeEnabled();
  await card.getByRole('button', { name: '磁盘备份', exact: true }).click();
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
  const card = page.getByRole('article', { name: '另一个项目', exact: true });
  await expect(card.locator('.project-card-statuses .project-status')).toHaveText('处理中');
  await expect(card.locator('section[aria-label="Sandbox 操作"]').getByRole('button')).toHaveText(['刷新状态']);
  const before = ui.calls.length;
  await card.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect.poll(() => ui.calls.length).toBeGreaterThan(before);
  expect(ui.calls.slice(before).every(call => call.method === 'GET')).toBe(true);
  expect(ui.calls.filter(call => call.method === 'POST' && /^\/api\/projects\/other\/(sandbox\/create|sandbox\/restore|sandbox\/resume|sandbox\/checkpoint|sandbox\/release|backup)$/.test(call.path))).toEqual([]);
});

test('an unknown Box allows status refresh and release, never create', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  project.sandbox.status = 'unknown';
  project.sandboxOperation = { id: 'resume-unknown', kind: 'resume', status: 'unknown', phase: '请求结果未知', error: 'Cellbox response lost', updatedAt: '2026-01-01T00:00:00Z' };
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '另一个项目', exact: true });
  await expect(card.locator('.project-card-statuses .project-status')).toHaveText('状态未知');
  await expect(card.getByRole('button', { name: '刷新状态', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '释放运行环境', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: '新建 Sandbox', exact: true })).toHaveCount(0);
  const before = ui.calls.length;
  await card.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect.poll(() => ui.calls.length).toBeGreaterThan(before);
  expect(ui.calls.slice(before).every(call => call.method === 'GET')).toBe(true);
  expect(ui.count('POST', '/api/projects/other/sandbox/create')).toBe(0);

  let confirmation;
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
  await card.getByRole('button', { name: '释放运行环境', exact: true }).click();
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

test('choosing a project and switching sessions share its wake without sending the old draft', async ({ page, ui }) => {
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  await card.getByRole('button', { name: '进入项目' }).click();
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
  await page.getByRole('article', { name: '暂停项目', exact: true }).getByRole('button', { name: '进入项目' }).click();
  await expect(ui.editor).toHaveValue('第一个项目的草稿');
  expect(ui.count('POST', '/api/projects/paused/open')).toBe(0);
});

test('a broken Sandbox does not offer same-ID rebuild and labels backup restore as explicit', async ({ page, ui }) => {
  const project = ui.projects.get('other');
  project.sandbox.status = 'unavailable';
  project.latestBackup = { createdAt: '2025-01-01T00:00:00Z', sizeBytes: 128, checksum: 'a'.repeat(64) };
  project.remoteArchives = [{ id: 'existing-archive', createdAt: project.latestBackup.createdAt, sizeBytes: 128, sha256: 'a'.repeat(64), threadIds: [] }];
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '另一个项目', exact: true });
  await expect(card.getByRole('button', { name: '重建环境', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: '从备份恢复', exact: true })).toBeEnabled();
  let confirmation;
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
  await card.getByRole('button', { name: '从备份恢复', exact: true }).click();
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
  const card = page.getByRole('article', { name: '另一个项目', exact: true });
  await card.getByRole('button', { name: '新建 Sandbox', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/create')).toBe(1);
  expect(ui.count('POST', '/api/projects/other/sandbox/restore')).toBe(0);
  await ui.complete('other');
});

test('releasing a runtime confirms process termination and keeps project mounts visible', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  project.sandboxMounts = [{ volumeId: 'project-volume', mountPath: '/workspace', readOnly: false }];
  await page.goto('/#projects');
  const card = page.getByRole('article', { name: '暂停项目', exact: true });
  let confirmation;
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
  await card.getByRole('button', { name: '释放运行环境', exact: true }).click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/release')).toBe(1);
  expect(confirmation).toContain('结束其中的进程');
  expect(confirmation).toContain('挂载盘');
  await expect(card.getByText('project-volume')).toBeVisible();
  await expect(card.getByText('/workspace')).toBeVisible();
  await expect(card.locator('.project-card-statuses .project-status')).toHaveText('已释放');
  expect(project.sandbox).toBeUndefined();
});

test('workflow reviews the frozen command before submitting one version-bound decision', async ({ page }) => {
  const runId = '60aa10c6-f002-49a1-a3a2-970a20ab8a79';
  const hash = 'a'.repeat(64);
  const task = {
    key: 'typecheck',
    role: 'worker',
    description: '检查项目类型',
    dependsOn: [],
    ownedPaths: ['src'],
    readPaths: [],
    acceptance: '类型检查通过',
    validation: { argv: ['pnpm', 'typecheck'], cwd: '.', timeoutMs: 30000, outputPaths: [] },
  };
  const plan = {
    id: 'immutable-plan',
    approvalId: 'approval',
    approvalRevision: 1,
    version: 1,
    hash,
    plan: {
      design: '执行类型检查',
      alternatives: '复用项目脚本',
      publicContracts: [],
      risks: '现有类型错误',
      reviewDecisions: '已评审',
      tasks: [task],
    },
  };
  const run = {
    id: runId,
    projectId: 'paused',
    requirement: '验证审批流程',
    model: 'codex',
    parallelism: 2,
    version: 1,
    revision: 4,
    status: 'awaiting_approval',
    jobs: [],
    decisions: [],
    artifacts: [],
    plans: [plan],
    events: [],
  };
  const decisions = [];
  await page.route('**/api/workflow-runs/**', async (route) => {
    if (route.request().method() === 'POST') {
      decisions.push(route.request().postDataJSON());
      run.status = 'executing';
      run.revision++;
      await route.fulfill({ status: 202, json: { id: runId, revision: run.revision } });
    } else await route.fulfill({ json: run });
  });
  await page.goto('/workflows/' + runId);
  await page.getByRole('button', { name: '查看计划并审批' }).click();
  await expect(page.getByText('["pnpm","typecheck"]', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '批准 v1' }).click();
  await expect(page.getByText('并行实施', { exact: true })).toBeVisible();
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).toMatchObject({
    planId: plan.id,
    planHash: hash,
    approvalRevision: 1,
    expectedRevision: 4,
    decision: 'approve',
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.reload();
  await expect(page.getByText('并行实施', { exact: true })).toBeVisible();
  expect(decisions).toHaveLength(1);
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
  const button = page.getByRole('article', { name: '另一个项目', exact: true }).getByRole('button', { name: '升级 Harness' });
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(() => submissions).toBe(1);
  expect(dialogs).toEqual([]);
});

test('Agent 管理编辑技能并为项目选择一个 Agent', async ({ page, ui }) => {
  let profile = {id:'default',name:'默认 Agent',description:'',revision:'a'.repeat(64),remoteSkills:[],coCellSkillEnabled:true};
  const alternate = {...profile,id:'b'.repeat(36),name:'研发 Agent'};
  const files = new Map([['AGENTS.md','原有规则']]);
  const metadata = ([path, content]) => ({path,size:content.length,editable:true,version:profile.revision,updatedAt:'2026-01-01'});
  await page.route('**/api/agents',route=>route.fulfill({json:[profile,alternate]}));
  await page.route('**/api/agents/default/files**',async route=>{
    const request = route.request(), url = new URL(request.url());
    if(url.pathname.endsWith('/content')) {
      const path = url.searchParams.get('path'); await route.fulfill({json:{path,content:files.get(path),version:profile.revision}});
    } else if(request.method()==='POST') {
      const {path,content} = request.postDataJSON(); files.set(path,content); await route.fulfill({status:201,json:{path,content,version:profile.revision}});
    } else await route.fulfill({json:{files:[...files].map(metadata)}});
  });
  await page.goto('/#files');
  await expect(page.getByRole('heading',{name:'Agent 管理'})).toBeVisible();
  await page.route('**/api/agents/default/cocell-skill', async route => {
    expect(route.request().method()).toBe('PUT');
    const input = route.request().postDataJSON();
    expect(input).toEqual({ coCellSkillEnabled: false, expectedRevision: profile.revision });
    profile = { ...profile, coCellSkillEnabled: input.coCellSkillEnabled, revision: 'b'.repeat(64) };
    await route.fulfill({ json: profile });
  });
  const skill = page.getByRole('checkbox', { name: 'CoCell Skill', exact: true });
  const configure = page.getByRole('button', { name: '配置 CoCell Skill', exact: true });
  await configure.click();
  await expect(skill).toBeChecked();
  await skill.uncheck();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'CoCell Skill 已保存' })).toBeVisible();
  await configure.click();
  await expect(skill).not.toBeChecked();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '新建 Agent', exact: true }).click();
  await expect(skill).toBeChecked();
  await page.getByRole('checkbox', { name: /复制「默认 Agent」/ }).check();
  await expect(skill).not.toBeChecked();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button',{name:'新建 skill',exact:true}).click();
  await page.getByLabel('Skill 名称',{exact:true}).fill('review');
  await page.getByLabel('Skill 说明',{exact:true}).fill('Review a patch');
  await page.getByLabel('文件内容',{exact:false}).fill('检查变更');
  await page.getByRole('button',{name:'创建文件',exact:true}).click();
  await expect.poll(()=>files.get('skills/review/SKILL.md') ?? '').toContain('name: review');
  const source = { name: 'brand-guidelines', repository: 'https://github.com/anthropics/skills', directory: 'skills/brand-guidelines', ref: 'main' };
  const requests = [];
  await page.route('**/api/agents/default/remote-skills', async route => {
    const data = route.request().postDataJSON();
    requests.push(data);
    const commit = (requests.length === 1 ? '1' : '2').repeat(40);
    await route.fulfill({ json: { ...profile, revision: commit.padEnd(64, '0'), remoteSkills: [{ ...source, commit }] } });
  });
  await page.getByRole('button', { name: '导入 GitHub skill' }).click();
  await page.getByLabel('Skill 名称', { exact: true }).fill(source.name);
  await page.getByLabel('GitHub 仓库').fill(source.repository);
  await page.getByLabel('Skill 子目录').fill(source.directory);
  await page.getByLabel('分支、标签或 commit').fill(source.ref);
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await expect(page.getByRole('link', { name: /11111111/ })).toBeVisible();
  expect(requests[0]).toEqual({ ...source, expectedRevision: profile.revision });
  await page.getByRole('button', { name: '从远程更新' }).click();
  await expect(page.getByRole('link', { name: /22222222/ })).toBeVisible();
  expect(requests[1].expectedRevision).toBe('1'.repeat(40).padEnd(64, '0'));
  await page.goto('/#projects');
  const card = page.getByRole('article',{name:ui.projects.get('other').name,exact:true});
  const update = page.waitForRequest(r=>new URL(r.url()).pathname==='/api/projects/other' && r.method()==='PATCH');
  await expect(card.getByRole('button', { name: '应用最新 Agent 配置' })).toHaveCount(0);
  await card.getByLabel('项目 Agent').selectOption(alternate.id);
  expect((await update).postDataJSON()).toEqual({agentProfileId:alternate.id});
});
